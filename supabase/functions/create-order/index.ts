import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { corsHeaders } from '../_shared/cors.ts';
import {
  QUOTE_TTL_MINUTES,
  ShippingError,
  assertWithinDeliveryArea,
  calculateShippingQuote,
  computeAddressFingerprint,
  computeOrderPayloadHash,
  computeOriginFingerprint,
  resolveOfficialOriginAndTariff,
  type ShippingAddressInput,
} from '../_shared/shipping.ts';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ClientPaymentMethod =
  | 'abacate_pix'
  | 'card'
  | 'apple_pay'
  | 'google_pay'
  | 'boleto'
  | 'cash_on_delivery';

type DbPaymentMethod = 'abacate_pix' | 'stripe_online' | 'cash_on_delivery';

const ALLOWED_CLIENT_PAYMENT_METHODS = new Set<ClientPaymentMethod>([
  'abacate_pix',
  'card',
  'apple_pay',
  'google_pay',
  'boleto',
  'cash_on_delivery',
]);

interface ConsolidatedOrderItem {
  product_id: string;
  variant_id: string | null;
  quantity: number;
}

interface QuoteRecord {
  id: string;
  user_id: string;
  address_id: string;
  address_fingerprint: string;
  origin_fingerprint: string;
  price_per_km: number | string;
  distance_meters: number;
  distance_km: number | string;
  shipping_cost: number | string;
  provider: 'tomtom' | 'geoapify';
  expires_at: string;
  consumed_at: string | null;
  order_id: string | null;
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function cleanEnvKey(raw: string | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/^["']|["']$/g, '');
}

function mapPaymentMethodToDb(method: ClientPaymentMethod): DbPaymentMethod {
  if (method === 'abacate_pix') return 'abacate_pix';
  if (method === 'cash_on_delivery') return 'cash_on_delivery';
  return 'stripe_online';
}

function isClientPaymentEnabled(
  method: ClientPaymentMethod,
  paymentSettings: Record<string, unknown> | null,
): boolean {
  if (!paymentSettings) return true;
  switch (method) {
    case 'abacate_pix':
      return paymentSettings.pix_enabled !== false;
    case 'card':
      return paymentSettings.card_enabled !== false;
    case 'apple_pay':
      return paymentSettings.apple_pay_enabled !== false;
    case 'google_pay':
      return paymentSettings.google_pay_enabled !== false;
    case 'boleto':
      return paymentSettings.boleto_enabled !== false;
    case 'cash_on_delivery':
      return paymentSettings.cash_on_delivery_enabled !== false;
  }
}

function parseSettingsValue(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function toCents(amount: number): number {
  return Math.round(Number(amount.toFixed(2)) * 100);
}

async function recalculateAndInsertQuote(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  params: {
    userId: string;
    addressId: string;
    address: ShippingAddressInput;
    origin: ReturnType<typeof resolveOfficialOriginAndTariff>['origin'];
    addressFingerprint: string;
    originFingerprint: string;
    pricePerKm: number;
  },
): Promise<{
  quote_id: string;
  quote_expires_at: string;
  distance_meters: number;
  distance_km: number;
  price_per_km: number;
  shipping_cost: number;
  provider: 'tomtom' | 'geoapify';
}> {
  const tomtomApiKey = cleanEnvKey(Deno.env.get('TOMTOM_API_KEY'));
  const geoapifyApiKey = cleanEnvKey(Deno.env.get('GEOAPIFY_API_KEY'));

  const fresh = await calculateShippingQuote({
    address: params.address,
    origin: params.origin,
    pricePerKm: params.pricePerKm,
    tomtomApiKey,
    geoapifyApiKey,
  });

  const expiresAt = new Date(Date.now() + QUOTE_TTL_MINUTES * 60 * 1000).toISOString();

  const { data: inserted, error: insertErr } = await supabaseAdmin
    .from('shipping_quotes')
    .insert({
      user_id: params.userId,
      address_id: params.addressId,
      address_fingerprint: params.addressFingerprint,
      origin_fingerprint: params.originFingerprint,
      price_per_km: fresh.pricePerKm,
      distance_meters: fresh.distanceMeters,
      distance_km: fresh.distanceKm,
      shipping_cost: fresh.shippingCost,
      provider: fresh.provider,
      expires_at: expiresAt,
    })
    .select(
      'id, expires_at, distance_meters, distance_km, price_per_km, shipping_cost, provider',
    )
    .single();

  if (insertErr || !inserted) {
    throw new Error(insertErr?.message || 'Erro ao salvar nova cotação de frete.');
  }

  return {
    quote_id: inserted.id,
    quote_expires_at: inserted.expires_at,
    distance_meters: Number(inserted.distance_meters),
    distance_km: Number(inserted.distance_km),
    price_per_km: Number(inserted.price_per_km),
    shipping_cost: Number(inserted.shipping_cost),
    provider: inserted.provider,
  };
}

function classifyRpcError(message: string): { code: string; status: number } {
  const upper = message.toUpperCase();
  if (upper.includes('IDEMPOTENCY_CONFLICT')) {
    return { code: 'IDEMPOTENCY_CONFLICT', status: 409 };
  }
  if (upper.includes('INSUFFICIENT_STOCK') || upper.includes('ESTOQUE INSUFICIENTE')) {
    return { code: 'INSUFFICIENT_STOCK', status: 409 };
  }
  if (upper.includes('QUOTE_FORBIDDEN')) {
    return { code: 'QUOTE_FORBIDDEN', status: 403 };
  }
  if (upper.includes('ADDRESS_FORBIDDEN')) {
    return { code: 'ADDRESS_FORBIDDEN', status: 403 };
  }
  if (upper.includes('ADDRESS_NOT_FOUND')) {
    return { code: 'ADDRESS_NOT_FOUND_DB', status: 404 };
  }
  if (
    upper.includes('SHIPPING_CHANGED') ||
    upper.includes('COTAÇÃO') ||
    upper.includes('QUOTE_')
  ) {
    return { code: 'SHIPPING_CHANGED', status: 409 };
  }
  if (upper.includes('INVALID_INPUT')) {
    return { code: 'INVALID_INPUT', status: 400 };
  }
  if (upper.includes('VARIANT_REQUIRED')) {
    return { code: 'VARIANT_REQUIRED', status: 422 };
  }
  if (
    upper.includes('INACTIVE_PRODUCT') ||
    upper.includes('PRODUCT_NOT_FOUND') ||
    upper.includes('VARIANT_NOT_FOUND') ||
    upper.includes('INATIV') ||
    upper.includes('INACTIVE') ||
    upper.includes('NAO ENCONTRAD') ||
    upper.includes('NÃO ENCONTRAD') ||
    upper.includes('NOT_FOUND')
  ) {
    return { code: 'UNPROCESSABLE_ENTITY', status: 422 };
  }
  return { code: 'ORDER_CREATION_FAILED', status: 400 };
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse(
      { code: 'METHOD_NOT_ALLOWED', error: 'Método HTTP não permitido. Utilize POST.' },
      405,
    );
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('[CREATE-ORDER] Variáveis SUPABASE_URL/SERVICE_ROLE_KEY ausentes.');
      return jsonResponse(
        { code: 'SERVER_CONFIG_ERROR', error: 'Configuração do servidor incompleta.' },
        500,
      );
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
      return jsonResponse(
        { code: 'UNAUTHORIZED', error: 'Cabeçalho de autorização não fornecido.' },
        401,
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) {
      return jsonResponse(
        { code: 'UNAUTHORIZED', error: 'Token de autenticação não fornecido.' },
        401,
      );
    }

    const {
      data: { user },
      error: userError,
    } = await supabaseAdmin.auth.getUser(token);

    if (userError || !user) {
      return jsonResponse(
        { code: 'UNAUTHORIZED', error: 'Usuário não autenticado ou token inválido.' },
        401,
      );
    }

    // 1. Parse and validate request body strictly
    const rawText = await req.text();
    let parsedBody: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        return jsonResponse(
          { code: 'INVALID_JSON', error: 'Corpo da requisição deve ser um JSON válido.' },
          400,
        );
      }
    }

    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return jsonResponse(
        { code: 'INVALID_PAYLOAD', error: 'Corpo da requisição inválido.' },
        400,
      );
    }

    const body = parsedBody as Record<string, unknown>;

    const deliveryType = body.delivery_type;
    if (deliveryType !== 'delivery' && deliveryType !== 'pickup') {
      return jsonResponse(
        { code: 'INVALID_DELIVERY_TYPE', error: 'Modalidade de recebimento inválida.' },
        400,
      );
    }

    const rawPaymentMethod = body.payment_method;
    if (
      typeof rawPaymentMethod !== 'string' ||
      !ALLOWED_CLIENT_PAYMENT_METHODS.has(rawPaymentMethod as ClientPaymentMethod)
    ) {
      return jsonResponse(
        { code: 'INVALID_PAYMENT_METHOD', error: 'Forma de pagamento inválida.' },
        400,
      );
    }
    const clientPaymentMethod = rawPaymentMethod as ClientPaymentMethod;
    const dbPaymentMethod = mapPaymentMethodToDb(clientPaymentMethod);

    const rawIdempotencyKey = body.idempotency_key;
    if (
      typeof rawIdempotencyKey !== 'string' ||
      rawIdempotencyKey.trim().length === 0 ||
      rawIdempotencyKey.trim().length > 200
    ) {
      return jsonResponse(
        {
          code: 'INVALID_IDEMPOTENCY_KEY',
          error: 'Chave de idempotência (idempotency_key) é obrigatória.',
        },
        400,
      );
    }
    const idempotencyKey = rawIdempotencyKey.trim();

    if (
      body.customer_note !== undefined &&
      body.customer_note !== null &&
      typeof body.customer_note !== 'string'
    ) {
      return jsonResponse(
        { code: 'INVALID_CUSTOMER_NOTE', error: 'Observação do cliente inválida.' },
        400,
      );
    }
    const normalizedNote =
      typeof body.customer_note === 'string' && body.customer_note.trim().length > 0
        ? body.customer_note.trim()
        : null;

    let shippingAddressId: string | null = null;
    let shippingQuoteId: string | null = null;

    if (deliveryType === 'delivery') {
      if (
        typeof body.shipping_address_id !== 'string' ||
        !UUID_REGEX.test(body.shipping_address_id.trim())
      ) {
        return jsonResponse(
          {
            code: 'INVALID_ADDRESS_ID',
            error: 'ID do endereço de entrega (shipping_address_id) é obrigatório e deve ser válido.',
          },
          400,
        );
      }
      shippingAddressId = body.shipping_address_id.trim();

      if (body.shipping_quote_id !== undefined && body.shipping_quote_id !== null) {
        if (typeof body.shipping_quote_id !== 'string') {
          return jsonResponse(
            { code: 'INVALID_QUOTE_ID', error: 'ID da cotação de frete inválido.' },
            400,
          );
        }
        const trimmedQuoteId = body.shipping_quote_id.trim();
        if (trimmedQuoteId.length > 0) {
          if (!UUID_REGEX.test(trimmedQuoteId)) {
            return jsonResponse(
              { code: 'INVALID_QUOTE_ID', error: 'ID da cotação de frete inválido.' },
              400,
            );
          }
          shippingQuoteId = trimmedQuoteId;
        }
      }
    }

    if (!Array.isArray(body.items) || body.items.length === 0) {
      return jsonResponse(
        { code: 'INVALID_ITEMS', error: 'O pedido deve conter ao menos um item.' },
        400,
      );
    }

    const consolidatedMap = new Map<string, ConsolidatedOrderItem>();
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return jsonResponse(
          { code: 'INVALID_ITEMS', error: 'Formato inválido nos itens do pedido.' },
          400,
        );
      }
      const itemObj = rawItem as Record<string, unknown>;
      const rawProductId = itemObj.product_id;
      if (typeof rawProductId !== 'string' || !UUID_REGEX.test(rawProductId.trim())) {
        return jsonResponse(
          { code: 'INVALID_ITEMS', error: 'Todo item deve informar um product_id UUID válido.' },
          400,
        );
      }
      const productId = rawProductId.trim();

      let variantId: string | null = null;
      if (itemObj.variant_id !== undefined && itemObj.variant_id !== null) {
        if (typeof itemObj.variant_id !== 'string') {
          return jsonResponse(
            { code: 'INVALID_ITEMS', error: 'variant_id deve ser uma string UUID válida.' },
            400,
          );
        }
        const trimmedVariant = itemObj.variant_id.trim();
        if (trimmedVariant.length > 0) {
          if (!UUID_REGEX.test(trimmedVariant)) {
            return jsonResponse(
              { code: 'INVALID_ITEMS', error: 'variant_id inválido.' },
              400,
            );
          }
          variantId = trimmedVariant;
        }
      }

      const rawQuantity = itemObj.quantity;
      if (
        typeof rawQuantity !== 'number' ||
        !Number.isInteger(rawQuantity) ||
        rawQuantity <= 0
      ) {
        return jsonResponse(
          {
            code: 'INVALID_ITEMS',
            error: 'A quantidade de cada item deve ser um número inteiro maior que zero.',
          },
          400,
        );
      }

      const mapKey = `${productId}::${variantId ?? ''}`;
      const existing = consolidatedMap.get(mapKey);
      if (existing) {
        existing.quantity += rawQuantity;
      } else {
        consolidatedMap.set(mapKey, {
          product_id: productId,
          variant_id: variantId,
          quantity: rawQuantity,
        });
      }
    }

    const consolidatedItems = Array.from(consolidatedMap.values()).sort((a, b) => {
      const cmp = a.product_id.localeCompare(b.product_id);
      if (cmp !== 0) return cmp;
      return (a.variant_id ?? '').localeCompare(b.variant_id ?? '');
    });

    // 2. Compute deterministic payloadHash & check idempotency FIRST
    const payloadHash = await computeOrderPayloadHash({
      delivery_type: deliveryType,
      shipping_address_id: shippingAddressId,
      payment_method: clientPaymentMethod,
      db_payment_method: dbPaymentMethod,
      shipping_quote_id: shippingQuoteId,
      customer_note: normalizedNote,
      items: consolidatedItems,
    });

    const { data: existingOrder, error: idempError } = await supabaseAdmin
      .from('orders')
      .select('*')
      .eq('user_id', user.id)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();

    if (idempError) {
      console.error('[CREATE-ORDER] Erro ao verificar idempotência:', idempError.message);
      return jsonResponse(
        { code: 'DATABASE_ERROR', error: 'Erro ao verificar idempotência do pedido.' },
        500,
      );
    }

    if (existingOrder) {
      if (existingOrder.idempotency_payload_hash !== payloadHash) {
        return jsonResponse(
          {
            code: 'IDEMPOTENCY_CONFLICT',
            error: 'Chave de idempotência já utilizada para um pedido diferente.',
          },
          409,
        );
      }

      const { data: existingItems, error: existingItemsErr } = await supabaseAdmin
        .from('order_items')
        .select('*')
        .eq('order_id', existingOrder.id)
        .order('product_name', { ascending: true })
        .order('id', { ascending: true });

      if (existingItemsErr) {
        console.error(
          '[CREATE-ORDER] Erro ao buscar itens do pedido idempotente:',
          existingItemsErr.message,
        );
        return jsonResponse(
          { code: 'DATABASE_ERROR', error: 'Erro ao recuperar itens do pedido existente.' },
          500,
        );
      }

      return jsonResponse(
        {
          success: true,
          idempotent_replay: true,
          order: existingOrder,
          items: existingItems || [],
        },
        200,
      );
    }

    // 3. Read store settings and enforce operational rules
    const { data: settingsRows, error: settingsError } = await supabaseAdmin
      .from('settings')
      .select('key, value')
      .in('key', ['delivery_settings', 'pickup_address', 'payment_methods', 'orders_stock']);

    if (settingsError) {
      console.error('[CREATE-ORDER] Erro ao ler configurações:', settingsError.message);
      return jsonResponse(
        { code: 'DATABASE_ERROR', error: 'Erro ao carregar configurações da loja.' },
        500,
      );
    }

    const settingsMap = new Map<string, unknown>();
    for (const row of settingsRows || []) {
      settingsMap.set(row.key, row.value);
    }

    const ordersStock = parseSettingsValue(settingsMap.get('orders_stock'));
    if (ordersStock && ordersStock.accept_orders === false) {
      return jsonResponse(
        {
          code: 'STORE_CLOSED',
          error: 'A loja não está aceitando novos pedidos no momento.',
        },
        422,
      );
    }

    const resolved = resolveOfficialOriginAndTariff(settingsRows || []);

    if (deliveryType === 'delivery' && !resolved.deliveryEnabled) {
      return jsonResponse(
        {
          code: 'DELIVERY_DISABLED',
          error: 'A opção de entrega está desativada no momento.',
        },
        422,
      );
    }

    if (deliveryType === 'pickup' && !resolved.pickupEnabled) {
      return jsonResponse(
        {
          code: 'PICKUP_DISABLED',
          error: 'A opção de retirada na loja está desativada no momento.',
        },
        422,
      );
    }

    const paymentSettings = parseSettingsValue(settingsMap.get('payment_methods'));
    if (!isClientPaymentEnabled(clientPaymentMethod, paymentSettings)) {
      return jsonResponse(
        {
          code: 'PAYMENT_METHOD_DISABLED',
          error: 'A forma de pagamento selecionada foi desativada pela loja.',
        },
        422,
      );
    }

    // 4. Validate delivery address and shipping quote WITHOUT recalculating if valid
    let verifiedAddress: (ShippingAddressInput & { id: string; user_id: string }) | null = null;
    let expectedAddressFingerprint: string | null = null;
    let expectedOriginFingerprint: string | null = null;
    let validQuote: QuoteRecord | null = null;
    let verifiedShippingCost = 0;

    if (deliveryType === 'delivery') {
      const { data: addr, error: addrError } = await supabaseAdmin
        .from('addresses')
        .select('id, user_id, street, number, complement, neighborhood, city, state, zip_code')
        .eq('id', shippingAddressId!)
        .maybeSingle();

      if (addrError) {
        console.error('[CREATE-ORDER] Erro ao consultar endereço:', addrError.message);
        return jsonResponse(
          { code: 'DATABASE_ERROR', error: 'Erro ao consultar endereço de entrega.' },
          500,
        );
      }

      if (!addr) {
        return jsonResponse(
          { code: 'ADDRESS_NOT_FOUND_DB', error: 'Endereço de entrega não encontrado.' },
          404,
        );
      }

      if (addr.user_id !== user.id) {
        return jsonResponse(
          {
            code: 'ADDRESS_FORBIDDEN',
            error: 'Acesso negado: o endereço não pertence ao usuário autenticado.',
          },
          403,
        );
      }

      verifiedAddress = addr;
      expectedAddressFingerprint = await computeAddressFingerprint(addr);
      expectedOriginFingerprint = await computeOriginFingerprint(resolved.origin);

      let invalidReason: string | null = null;
      if (!shippingQuoteId) {
        invalidReason = 'missing_quote';
      } else {
        const { data: quoteRow, error: quoteErr } = await supabaseAdmin
          .from('shipping_quotes')
          .select('*')
          .eq('id', shippingQuoteId)
          .maybeSingle();

        if (quoteErr) {
          console.error('[CREATE-ORDER] Erro ao consultar cotação:', quoteErr.message);
          return jsonResponse(
            { code: 'DATABASE_ERROR', error: 'Erro ao consultar cotação de frete.' },
            500,
          );
        }

        if (!quoteRow) {
          invalidReason = 'quote_not_found';
        } else {
          const quote = quoteRow as QuoteRecord;
          if (quote.user_id !== user.id) {
            return jsonResponse(
              {
                code: 'QUOTE_FORBIDDEN',
                error: 'Acesso negado: esta cotação de frete não pertence ao usuário autenticado.',
              },
              403,
            );
          }

          if (quote.consumed_at !== null || quote.order_id !== null) {
            invalidReason = 'quote_consumed';
          } else if (new Date(quote.expires_at).getTime() <= Date.now()) {
            invalidReason = 'quote_expired';
          } else if (
            quote.address_id !== addr.id ||
            quote.address_fingerprint !== expectedAddressFingerprint
          ) {
            invalidReason = 'address_changed';
          } else if (quote.origin_fingerprint !== expectedOriginFingerprint) {
            invalidReason = 'origin_changed';
          } else if (
            toCents(Number(quote.price_per_km)) !== toCents(resolved.pricePerKm)
          ) {
            invalidReason = 'tariff_changed';
          } else {
            assertWithinDeliveryArea(Number(quote.distance_meters));
            validQuote = quote;
            verifiedShippingCost = Number(quote.shipping_cost);
          }
        }
      }

      if (invalidReason !== null) {
        const freshQuote = await recalculateAndInsertQuote(supabaseAdmin, {
          userId: user.id,
          addressId: addr.id,
          address: addr,
          origin: resolved.origin,
          addressFingerprint: expectedAddressFingerprint,
          originFingerprint: expectedOriginFingerprint,
          pricePerKm: resolved.pricePerKm,
        });

        return jsonResponse(
          {
            code: 'SHIPPING_CHANGED',
            reason: invalidReason,
            error:
              'A cotação de frete expirou ou foi atualizada. Confira o novo valor antes de confirmar o pedido.',
            quote: freshQuote,
          },
          409,
        );
      }
    }

    // 5. Verify DB product/variant prices, active flags, stock, and minimum payment amounts
    const productIds = Array.from(new Set(consolidatedItems.map((i) => i.product_id)));

    const { data: dbProducts, error: prodErr } = await supabaseAdmin
      .from('products')
      .select('id, name, price, stock_quantity, is_active')
      .in('id', productIds);

    if (prodErr || !dbProducts) {
      console.error('[CREATE-ORDER] Erro ao consultar produtos:', prodErr?.message);
      return jsonResponse(
        { code: 'DATABASE_ERROR', error: 'Erro ao consultar catálogo de produtos.' },
        500,
      );
    }

    const productMap = new Map(dbProducts.map((p) => [p.id, p]));

    const productsWithActiveVariants = new Set<string>();
    const variantMap = new Map<
      string,
      {
        id: string;
        product_id: string;
        name: string;
        price: number;
        stock_quantity: number;
        is_active: boolean;
      }
    >();

    if (productIds.length > 0) {
      const { data: dbVariants, error: varErr } = await supabaseAdmin
        .from('product_variants')
        .select('id, product_id, name, price, stock_quantity, is_active')
        .in('product_id', productIds);

      if (varErr || !dbVariants) {
        console.error('[CREATE-ORDER] Erro ao consultar variações:', varErr?.message);
        return jsonResponse(
          { code: 'DATABASE_ERROR', error: 'Erro ao consultar variações dos produtos.' },
          500,
        );
      }

      for (const v of dbVariants) {
        variantMap.set(v.id, v);
        if (v.is_active) {
          productsWithActiveVariants.add(v.product_id);
        }
      }
    }

    let subtotalCents = 0;
    for (const item of consolidatedItems) {
      const prod = productMap.get(item.product_id);
      if (!prod) {
        return jsonResponse(
          { code: 'PRODUCT_NOT_FOUND', error: `Produto não encontrado (${item.product_id}).` },
          422,
        );
      }
      if (!prod.is_active) {
        return jsonResponse(
          {
            code: 'PRODUCT_INACTIVE',
            error: `O produto "${prod.name}" está inativo e não pode ser comprado.`,
          },
          422,
        );
      }

      let unitPrice = Number(prod.price);
      if (item.variant_id) {
        const variant = variantMap.get(item.variant_id);
        if (!variant || variant.product_id !== item.product_id) {
          return jsonResponse(
            {
              code: 'VARIANT_NOT_FOUND',
              error: `Variação não encontrada para o produto "${prod.name}".`,
            },
            422,
          );
        }
        if (!variant.is_active) {
          return jsonResponse(
            {
              code: 'VARIANT_INACTIVE',
              error: `A variação "${variant.name}" de "${prod.name}" está inativa.`,
            },
            422,
          );
        }
        if (variant.stock_quantity < item.quantity) {
          return jsonResponse(
            {
              code: 'INSUFFICIENT_STOCK',
              error: `Estoque insuficiente para "${prod.name} (${variant.name})". Disponível: ${variant.stock_quantity}, solicitado: ${item.quantity}.`,
            },
            409,
          );
        }
        unitPrice = Number(variant.price);
      } else {
        if (productsWithActiveVariants.has(item.product_id)) {
          return jsonResponse(
            {
              code: 'VARIANT_REQUIRED',
              error: `O produto "${prod.name}" possui variações obrigatórias. Selecione uma variação válida antes de finalizar a compra.`,
            },
            422,
          );
        }
        if (prod.stock_quantity < item.quantity) {
          return jsonResponse(
            {
              code: 'INSUFFICIENT_STOCK',
              error: `Estoque insuficiente para "${prod.name}". Disponível: ${prod.stock_quantity}, solicitado: ${item.quantity}.`,
            },
            409,
          );
        }
      }

      subtotalCents += toCents(unitPrice) * item.quantity;
    }

    const totalCents = subtotalCents + toCents(verifiedShippingCost);
    const verifiedTotal = Number((totalCents / 100).toFixed(2));

    if (
      (clientPaymentMethod === 'card' ||
        clientPaymentMethod === 'apple_pay' ||
        clientPaymentMethod === 'google_pay' ||
        clientPaymentMethod === 'abacate_pix') &&
      totalCents < 50
    ) {
      return jsonResponse(
        {
          code: 'MIN_AMOUNT_ERROR',
          error:
            'O valor total do pedido deve ser de pelo menos R$ 0,50 para pagamento online.',
        },
        400,
      );
    }

    if (clientPaymentMethod === 'boleto' && totalCents < 500) {
      return jsonResponse(
        {
          code: 'MIN_AMOUNT_ERROR',
          error:
            'O valor total do pedido deve ser de pelo menos R$ 5,00 para pagamento com boleto.',
        },
        400,
      );
    }

    // 6. Fetch customer profile and invoke atomic RPC
    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('name, phone')
      .eq('id', user.id)
      .maybeSingle();

    const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
      'create_ecommerce_order_atomic',
      {
        p_user_id: user.id,
        p_delivery_type: deliveryType,
        p_shipping_address_id: deliveryType === 'delivery' ? shippingAddressId : null,
        p_pickup_address: deliveryType === 'pickup' ? resolved.pickupAddressText : null,
        p_payment_method: dbPaymentMethod,
        p_customer_email: user.email?.trim() || null,
        p_customer_name:
          typeof profile?.name === 'string' && profile.name.trim()
            ? profile.name.trim()
            : null,
        p_customer_phone:
          typeof profile?.phone === 'string' && profile.phone.trim()
            ? profile.phone.trim()
            : null,
        p_customer_note: normalizedNote,
        p_items: consolidatedItems,
        p_shipping_quote_id: deliveryType === 'delivery' ? validQuote!.id : null,
        p_expected_address_fingerprint:
          deliveryType === 'delivery' ? expectedAddressFingerprint : null,
        p_expected_origin_fingerprint:
          deliveryType === 'delivery' ? expectedOriginFingerprint : null,
        p_expected_price_per_km:
          deliveryType === 'delivery' ? resolved.pricePerKm : null,
        p_idempotency_key: idempotencyKey,
        p_payload_hash: payloadHash,
      },
    );

    if (rpcError) {
      const classified = classifyRpcError(rpcError.message || '');
      if (
        classified.code === 'SHIPPING_CHANGED' &&
        deliveryType === 'delivery' &&
        verifiedAddress &&
        expectedAddressFingerprint &&
        expectedOriginFingerprint
      ) {
        try {
          const freshQuote = await recalculateAndInsertQuote(supabaseAdmin, {
            userId: user.id,
            addressId: verifiedAddress.id,
            address: verifiedAddress,
            origin: resolved.origin,
            addressFingerprint: expectedAddressFingerprint,
            originFingerprint: expectedOriginFingerprint,
            pricePerKm: resolved.pricePerKm,
          });
          return jsonResponse(
            {
              code: 'SHIPPING_CHANGED',
              reason: 'quote_consumed',
              error:
                'A cotação de frete foi atualizada ou já utilizada. Confira o novo valor antes de confirmar o pedido.',
              quote: freshQuote,
            },
            409,
          );
        } catch (recalcErr) {
          if (recalcErr instanceof ShippingError) {
            return jsonResponse(
              { code: recalcErr.code, error: recalcErr.message },
              recalcErr.status,
            );
          }
        }
      }

      return jsonResponse(
        { code: classified.code, error: rpcError.message },
        classified.status,
      );
    }

    const resultObj = rpcResult as {
      success?: boolean;
      idempotent_replay?: boolean;
      order?: { id?: string; total?: number | string; [key: string]: unknown };
      items?: unknown[];
    } | null;

    if (!resultObj || !resultObj.order || typeof resultObj.order.id !== 'string') {
      console.error('[CREATE-ORDER] Resposta inesperada da RPC create_ecommerce_order_atomic');
      return jsonResponse(
        { code: 'ORDER_CREATION_FAILED', error: 'Resposta inválida ao criar o pedido.' },
        500,
      );
    }

    if (resultObj.idempotent_replay === true) {
      return jsonResponse(
        {
          success: true,
          idempotent_replay: true,
          order: resultObj.order,
          items: Array.isArray(resultObj.items) ? resultObj.items : [],
        },
        200,
      );
    }

    // 7. Enqueue order_created confirmation email cleanly (non-blocking error handling)
    try {
      const { error: enqueueError } = await supabaseAdmin.rpc(
        'internal_enqueue_order_created',
        {
          p_order_id: resultObj.order.id,
          p_enqueued_by: 'customer_checkout',
        },
      );
      if (enqueueError) {
        console.warn(
          '[CREATE-ORDER] Aviso ao enfileirar e-mail order_created:',
          enqueueError.message,
        );
      }
    } catch (enqueueCatchErr) {
      console.warn(
        '[CREATE-ORDER] Erro inesperado ao enfileirar e-mail order_created:',
        enqueueCatchErr instanceof Error ? enqueueCatchErr.message : String(enqueueCatchErr),
      );
    }

    // Keep verifiedTotal referenced to ensure consistency check never diverges silently
    if (resultObj.order.total !== undefined && toCents(Number(resultObj.order.total)) !== totalCents) {
      console.warn(
        `[CREATE-ORDER] Divergência de total entre pré-cálculo (${verifiedTotal}) e RPC (${resultObj.order.total}) para pedido ${resultObj.order.id}.`,
      );
    }

    return jsonResponse(
      {
        success: true,
        idempotent_replay: false,
        order: resultObj.order,
        items: Array.isArray(resultObj.items) ? resultObj.items : [],
      },
      201,
    );
  } catch (err: unknown) {
    if (err instanceof ShippingError) {
      console.warn(`[CREATE-ORDER] ShippingError (${err.code}): ${err.message}`);
      return jsonResponse({ code: err.code, error: err.message }, err.status);
    }

    const msg = err instanceof Error ? err.message : 'Erro interno ao criar pedido.';
    console.error('[CREATE-ORDER-ERROR]', msg);
    return jsonResponse(
      { code: 'INTERNAL_ERROR', error: 'Erro interno ao processar pedido.' },
      500,
    );
  }
});
