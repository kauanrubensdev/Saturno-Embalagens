import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { corsHeaders } from '../_shared/cors.ts';
import {
  QUOTE_TTL_MINUTES,
  ShippingError,
  assertWithinDeliveryArea,
  calculateShippingQuote,
  computeAddressFingerprint,
  computeOriginFingerprint,
  resolveOfficialOriginAndTariff,
} from '../_shared/shipping.ts';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
      console.error('[CALCULATE-SHIPPING] Variáveis SUPABASE_URL/SERVICE_ROLE_KEY ausentes.');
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
    const rawAddressId = body.address_id;

    if (typeof rawAddressId !== 'string' || !UUID_REGEX.test(rawAddressId.trim())) {
      return jsonResponse(
        { code: 'INVALID_ADDRESS_ID', error: 'ID do endereço (address_id) inválido.' },
        400,
      );
    }

    const addressId = rawAddressId.trim();

    // Fetch address without filtering user_id first so we can distinguish 404 vs 403
    const { data: address, error: addressError } = await supabaseAdmin
      .from('addresses')
      .select('id, user_id, street, number, complement, neighborhood, city, state, zip_code')
      .eq('id', addressId)
      .maybeSingle();

    if (addressError) {
      console.error('[CALCULATE-SHIPPING] Erro ao consultar endereço:', addressError.message);
      return jsonResponse(
        { code: 'DATABASE_ERROR', error: 'Erro ao consultar o endereço de entrega.' },
        500,
      );
    }

    if (!address) {
      return jsonResponse(
        { code: 'ADDRESS_NOT_FOUND_DB', error: 'Endereço de entrega não encontrado.' },
        404,
      );
    }

    if (address.user_id !== user.id) {
      return jsonResponse(
        {
          code: 'ADDRESS_FORBIDDEN',
          error: 'Acesso negado: este endereço não pertence ao usuário autenticado.',
        },
        403,
      );
    }

    const { data: settingsRows, error: settingsError } = await supabaseAdmin
      .from('settings')
      .select('key, value')
      .in('key', ['delivery_settings', 'pickup_address']);

    if (settingsError) {
      console.error('[CALCULATE-SHIPPING] Erro ao consultar configurações:', settingsError.message);
      return jsonResponse(
        { code: 'DATABASE_ERROR', error: 'Erro ao carregar configurações de entrega.' },
        500,
      );
    }

    const resolved = resolveOfficialOriginAndTariff(settingsRows || []);
    if (!resolved.deliveryEnabled) {
      return jsonResponse(
        {
          code: 'DELIVERY_DISABLED',
          error: 'A entrega está desativada no momento. Utilize a retirada na loja.',
        },
        422,
      );
    }

    const [addressFingerprint, originFingerprint] = await Promise.all([
      computeAddressFingerprint(address),
      computeOriginFingerprint(resolved.origin),
    ]);

    const pricePerKm = resolved.pricePerKm;
    const minReuseExpiresAtIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();

    // Reuse an unconsumed valid quote (with > 2 minutes remaining) to avoid redundant API calls
    const { data: existingQuote, error: existingQuoteError } = await supabaseAdmin
      .from('shipping_quotes')
      .select(
        'id, expires_at, distance_meters, distance_km, price_per_km, shipping_cost, provider',
      )
      .eq('user_id', user.id)
      .eq('address_id', address.id)
      .eq('address_fingerprint', addressFingerprint)
      .eq('origin_fingerprint', originFingerprint)
      .eq('price_per_km', pricePerKm)
      .is('consumed_at', null)
      .is('order_id', null)
      .gt('expires_at', minReuseExpiresAtIso)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingQuoteError) {
      console.warn(
        '[CALCULATE-SHIPPING] Aviso ao verificar cotação reutilizável:',
        existingQuoteError.message,
      );
    }

    if (existingQuote) {
      assertWithinDeliveryArea(Number(existingQuote.distance_meters));
      return jsonResponse(
        {
          success: true,
          available: true,
          quote_id: existingQuote.id,
          quote_expires_at: existingQuote.expires_at,
          distance_meters: Number(existingQuote.distance_meters),
          distance_km: Number(existingQuote.distance_km),
          price_per_km: Number(existingQuote.price_per_km),
          shipping_cost: Number(existingQuote.shipping_cost),
          provider: existingQuote.provider,
          reused: true,
        },
        200,
      );
    }

    const tomtomApiKey = cleanEnvKey(Deno.env.get('TOMTOM_API_KEY'));
    const geoapifyApiKey = cleanEnvKey(Deno.env.get('GEOAPIFY_API_KEY'));

    const quoteResult = await calculateShippingQuote({
      address,
      origin: resolved.origin,
      pricePerKm,
      tomtomApiKey,
      geoapifyApiKey,
    });

    const quoteExpiresAt = new Date(
      Date.now() + QUOTE_TTL_MINUTES * 60 * 1000,
    ).toISOString();

    const { data: insertedQuote, error: insertError } = await supabaseAdmin
      .from('shipping_quotes')
      .insert({
        user_id: user.id,
        address_id: address.id,
        address_fingerprint: addressFingerprint,
        origin_fingerprint: originFingerprint,
        price_per_km: quoteResult.pricePerKm,
        distance_meters: quoteResult.distanceMeters,
        distance_km: quoteResult.distanceKm,
        shipping_cost: quoteResult.shippingCost,
        provider: quoteResult.provider,
        expires_at: quoteExpiresAt,
      })
      .select(
        'id, expires_at, distance_meters, distance_km, price_per_km, shipping_cost, provider',
      )
      .single();

    if (insertError || !insertedQuote) {
      console.error('[CALCULATE-SHIPPING] Erro ao salvar cotação:', insertError?.message);
      return jsonResponse(
        { code: 'DATABASE_ERROR', error: 'Erro ao registrar cotação de frete.' },
        500,
      );
    }

    // Trigger non-blocking cleanup of expired unconsumed quotes safely
    void (async () => {
      try {
        const { error: cleanupError } = await supabaseAdmin.rpc(
          'cleanup_expired_shipping_quotes',
          { p_batch_limit: 500 },
        );
        if (cleanupError) {
          console.warn(
            '[CALCULATE-SHIPPING] Aviso na limpeza de cotações expiradas:',
            cleanupError.message,
          );
        }
      } catch (cleanupErr) {
        console.warn(
          '[CALCULATE-SHIPPING] Erro inesperado na limpeza de cotações expiradas:',
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        );
      }
    })();

    return jsonResponse(
      {
        success: true,
        available: true,
        quote_id: insertedQuote.id,
        quote_expires_at: insertedQuote.expires_at,
        distance_meters: Number(insertedQuote.distance_meters),
        distance_km: Number(insertedQuote.distance_km),
        price_per_km: Number(insertedQuote.price_per_km),
        shipping_cost: Number(insertedQuote.shipping_cost),
        provider: insertedQuote.provider,
        reused: false,
      },
      200,
    );
  } catch (err: unknown) {
    if (err instanceof ShippingError) {
      console.warn(`[CALCULATE-SHIPPING] ShippingError (${err.code}): ${err.message}`);
      return jsonResponse({ code: err.code, error: err.message }, err.status);
    }

    const msg = err instanceof Error ? err.message : 'Erro interno ao calcular o frete.';
    console.error('[CALCULATE-SHIPPING-ERROR]', msg);
    return jsonResponse(
      { code: 'INTERNAL_ERROR', error: 'Erro interno ao calcular o frete.' },
      500,
    );
  }
});
