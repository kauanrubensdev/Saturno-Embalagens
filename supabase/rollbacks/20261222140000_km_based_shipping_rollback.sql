-- ==============================================================================
-- ROLLBACK: Reverte a migration 20261222140000_km_based_shipping.sql
-- Restaura o estado exato anterior observado nas migrations pré-existentes e no
-- snapshot de produção:
--   - orders: "Clientes criam pedidos" WITH CHECK (public.is_owner(user_id))
--   - order_items: APENAS "Admin insere itens" WITH CHECK (public.is_admin())
--   - stock_movements: APENAS "Admin gerencia stock_movements"
--   - Funções e grants pré-existentes (20260924130000, 20260925230000, 20261006130000)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Remover novas RPCs adicionadas na migration 20261222140000
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_ecommerce_order_atomic(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, UUID, TEXT, TEXT, DECIMAL, TEXT, TEXT
);

DROP FUNCTION IF EXISTS public.cleanup_expired_shipping_quotes(INTEGER);


-- ------------------------------------------------------------------------------
-- 2. Restaurar admin_update_order_status (20260924130000_order_cancellation_and_restock_rpc.sql)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_order_status(
  p_order_id UUID,
  p_new_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current_status TEXT;
  v_item RECORD;
  v_already_restocked BOOLEAN;
  v_admin_id UUID;
  v_items_count INTEGER := 0;
  v_total_units INTEGER := 0;
BEGIN
  -- 1. Validar que o usuário é administrador
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acesso negado: apenas administradores podem alterar o status de pedidos.';
  END IF;

  v_admin_id := auth.uid();

  -- 2. Validar que o status é um dos permitidos
  IF p_new_status NOT IN ('pending', 'confirmed', 'preparing', 'shipped', 'delivered', 'cancelled') THEN
    RAISE EXCEPTION 'Status de pedido inválido: %', p_new_status;
  END IF;

  -- 3. Obter status atual com bloqueio exclusivo de linha (FOR UPDATE)
  SELECT status INTO v_current_status
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido com ID % não foi encontrado.', p_order_id;
  END IF;

  -- Se o pedido já estiver cancelado e a solicitação for para cancelar novamente,
  -- não reprocessa e não devolve estoque em duplicidade.
  IF v_current_status = 'cancelled' AND p_new_status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'success', true,
      'message', 'Pedido já estava cancelado. Nenhuma alteração de estoque foi duplicada.',
      'status', 'cancelled',
      'restocked', false,
      'items_count', 0
    );
  END IF;

  -- 4. Processamento de cancelamento com devolução de estoque
  IF p_new_status = 'cancelled' THEN
    -- Verificar se já existe registro de devolução para este pedido específico
    SELECT EXISTS (
      SELECT 1 FROM public.stock_movements
      WHERE reference = p_order_id::TEXT
        AND movement_type = 'in'
        AND reason = 'Devolução de estoque - pedido cancelado'
    ) INTO v_already_restocked;

    IF NOT v_already_restocked THEN
      -- Iterar sobre os itens do pedido para restaurar o estoque
      FOR v_item IN
        SELECT product_id, quantity
        FROM public.order_items
        WHERE order_id = p_order_id
      LOOP
        -- Incrementar o estoque do produto
        UPDATE public.products
        SET stock_quantity = stock_quantity + v_item.quantity,
            updated_at = NOW()
        WHERE id = v_item.product_id;

        -- Registrar a movimentação de entrada no estoque
        INSERT INTO public.stock_movements (
          product_id,
          quantity,
          movement_type,
          reason,
          reference,
          performed_by
        ) VALUES (
          v_item.product_id,
          v_item.quantity,
          'in',
          'Devolução de estoque - pedido cancelado',
          p_order_id::TEXT,
          v_admin_id
        );

        v_items_count := v_items_count + 1;
        v_total_units := v_total_units + v_item.quantity;
      END LOOP;
    END IF;
  END IF;

  -- 5. Atualizar o pedido para o novo status
  UPDATE public.orders
  SET status = p_new_status,
      updated_at = NOW()
  WHERE id = p_order_id;

  RETURN jsonb_build_object(
    'success', true,
    'message', CASE
      WHEN p_new_status = 'cancelled' AND NOT v_already_restocked THEN
        format('Pedido cancelado com sucesso e %s unidades devolvidas ao estoque.', v_total_units)
      WHEN p_new_status = 'cancelled' AND v_already_restocked THEN
        'Pedido cancelado com sucesso (estoque já havia sido devolvido).'
      ELSE
        'Status do pedido atualizado com sucesso.'
    END,
    'status', p_new_status,
    'restocked', (p_new_status = 'cancelled' AND NOT v_already_restocked),
    'items_count', v_items_count,
    'total_units', v_total_units
  );
END;
$$;


-- ------------------------------------------------------------------------------
-- 3. Restaurar admin_create_pos_order (20261006130000_update_pos_order_rpc_with_variants.sql)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_create_pos_order(
  p_items JSONB,
  p_payment_method TEXT,
  p_customer_name TEXT DEFAULT NULL,
  p_customer_phone TEXT DEFAULT NULL,
  p_customer_id UUID DEFAULT NULL,
  p_customer_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id UUID;
  v_raw_item JSONB;
  v_consolidated RECORD;
  v_current_stock INTEGER;
  v_prod_name TEXT;
  v_prod_price DECIMAL(10,2);
  v_prod_is_active BOOLEAN;
  v_var_name TEXT;
  v_var_price DECIMAL(10,2);
  v_var_stock INTEGER;
  v_var_is_active BOOLEAN;
  v_effective_name TEXT;
  v_effective_price DECIMAL(10,2);
  v_subtotal DECIMAL(10,2) := 0;
  v_item_total DECIMAL(10,2);
  v_order_id UUID;
  v_created_at TIMESTAMPTZ;
  v_items_count INTEGER := 0;
  v_profile_name TEXT;
  v_profile_phone TEXT;
BEGIN
  -- 1. Validar que o executor é administrador
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acesso negado: apenas administradores podem criar vendas no PDV.';
  END IF;

  v_admin_id := auth.uid();
  IF v_admin_id IS NULL THEN
    RAISE EXCEPTION 'Não autorizado: administrador não autenticado.';
  END IF;

  -- 2. Validar formato e integridade do array de itens recebido
  IF p_items IS NULL OR jsonb_typeof(p_items) != 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Carrinho vazio ou formato de itens inválido.';
  END IF;

  -- Validar individualmente cada item antes da agregação
  FOR v_raw_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    IF (v_raw_item->>'product_id') IS NULL OR TRIM(v_raw_item->>'product_id') = '' THEN
      RAISE EXCEPTION 'Item inválido: product_id é obrigatório em todos os itens.';
    END IF;

    IF (v_raw_item->>'quantity') IS NULL OR (v_raw_item->>'quantity')::INTEGER <= 0 THEN
      RAISE EXCEPTION 'Quantidade inválida para o item: deve ser maior que zero.';
    END IF;
  END LOOP;

  -- 3. Validar forma de pagamento suportada no PDV
  IF p_payment_method IS NULL OR p_payment_method NOT IN ('cash', 'pix_pos', 'debit_card', 'credit_card', 'pix', 'cash_on_delivery') THEN
    RAISE EXCEPTION 'Forma de pagamento inválida para venda presencial: %', p_payment_method;
  END IF;

  -- 4. Validar cliente cadastrado (se informado)
  IF p_customer_id IS NOT NULL THEN
    SELECT name, phone INTO v_profile_name, v_profile_phone
    FROM public.profiles
    WHERE id = p_customer_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Cliente com ID % não encontrado.', p_customer_id;
    END IF;
  END IF;

  -- 5. Primeira passagem: Consolidar por (product_id, variant_id), travar estoque (FOR UPDATE), validar status ativo/estoque e calcular subtotal confiável
  FOR v_consolidated IN 
    SELECT 
      (item->>'product_id')::UUID AS product_id,
      NULLIF(TRIM(item->>'variant_id'), '')::UUID AS variant_id,
      SUM((item->>'quantity')::INTEGER)::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY (item->>'product_id')::UUID, NULLIF(TRIM(item->>'variant_id'), '')::UUID
  LOOP
    IF v_consolidated.total_qty <= 0 THEN
      RAISE EXCEPTION 'Quantidade consolidada inválida: deve ser maior que zero.';
    END IF;

    -- Travar produto principal com FOR UPDATE para isolamento e concorrência
    SELECT name, price, stock_quantity, is_active
    INTO v_prod_name, v_prod_price, v_current_stock, v_prod_is_active
    FROM public.products
    WHERE id = v_consolidated.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Produto com ID % não foi encontrado.', v_consolidated.product_id;
    END IF;

    IF NOT v_prod_is_active THEN
      RAISE EXCEPTION 'O produto "%" está inativo e não pode ser vendido.', v_prod_name;
    END IF;

    -- Se item possui variação
    IF v_consolidated.variant_id IS NOT NULL THEN
      SELECT name, price, stock_quantity, is_active
      INTO v_var_name, v_var_price, v_var_stock, v_var_is_active
      FROM public.product_variants
      WHERE id = v_consolidated.variant_id AND product_id = v_consolidated.product_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Variação não encontrada para o produto "%".', v_prod_name;
      END IF;

      IF NOT v_var_is_active THEN
        RAISE EXCEPTION 'A variação "%" do produto "%" está inativa.', v_var_name, v_prod_name;
      END IF;

      IF v_var_stock < v_consolidated.total_qty THEN
        RAISE EXCEPTION 'Estoque insuficiente para a variação "%" de "%". Disponível: %, Solicitado: %.',
          v_var_name, v_prod_name, v_var_stock, v_consolidated.total_qty;
      END IF;

      v_item_total := ROUND(v_var_price * v_consolidated.total_qty, 2);
    ELSE
      -- Produto simples sem variação
      IF v_current_stock < v_consolidated.total_qty THEN
        RAISE EXCEPTION 'Estoque insuficiente para "%". Disponível: %, Solicitado: %.', 
          v_prod_name, v_current_stock, v_consolidated.total_qty;
      END IF;

      v_item_total := ROUND(v_prod_price * v_consolidated.total_qty, 2);
    END IF;

    v_subtotal := v_subtotal + v_item_total;
    v_items_count := v_items_count + 1;
  END LOOP;

  -- 6. Inserir pedido no banco com origin = 'pos', delivery_type = 'pickup', shipping_cost = 0, payment_status = 'paid', status = 'delivered'
  INSERT INTO public.orders (
    user_id,
    customer_name,
    customer_phone,
    origin,
    status,
    payment_status,
    payment_method,
    delivery_type,
    shipping_cost,
    subtotal,
    total,
    customer_note
  ) VALUES (
    p_customer_id,
    COALESCE(NULLIF(TRIM(p_customer_name), ''), v_profile_name),
    COALESCE(NULLIF(TRIM(p_customer_phone), ''), v_profile_phone),
    'pos',
    'delivered',
    'paid',
    p_payment_method,
    'pickup',
    0,
    v_subtotal,
    v_subtotal,
    NULLIF(TRIM(p_customer_note), '')
  )
  RETURNING id, created_at INTO v_order_id, v_created_at;

  -- 7. Segunda passagem: Inserir order_items, decrementar estoque e registrar stock_movements
  FOR v_consolidated IN 
    SELECT 
      (item->>'product_id')::UUID AS product_id,
      NULLIF(TRIM(item->>'variant_id'), '')::UUID AS variant_id,
      SUM((item->>'quantity')::INTEGER)::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY (item->>'product_id')::UUID, NULLIF(TRIM(item->>'variant_id'), '')::UUID
  LOOP
    SELECT name, price, stock_quantity
    INTO v_prod_name, v_prod_price, v_current_stock
    FROM public.products
    WHERE id = v_consolidated.product_id;

    IF v_consolidated.variant_id IS NOT NULL THEN
      SELECT name, price, stock_quantity
      INTO v_var_name, v_var_price, v_var_stock
      FROM public.product_variants
      WHERE id = v_consolidated.variant_id;

      v_effective_name := v_prod_name || ' (' || v_var_name || ')';
      v_effective_price := v_var_price;
      v_item_total := ROUND(v_var_price * v_consolidated.total_qty, 2);

      -- Decrementar estoque da variação
      UPDATE public.product_variants
      SET stock_quantity = stock_quantity - v_consolidated.total_qty,
          updated_at = NOW()
      WHERE id = v_consolidated.variant_id;
    ELSE
      v_effective_name := v_prod_name;
      v_effective_price := v_prod_price;
      v_item_total := ROUND(v_prod_price * v_consolidated.total_qty, 2);
    END IF;

    -- Inserir snapshot do item no pedido
    INSERT INTO public.order_items (
      order_id,
      product_id,
      product_name,
      product_price,
      quantity,
      total_price
    ) VALUES (
      v_order_id,
      v_consolidated.product_id,
      v_effective_name,
      v_effective_price,
      v_consolidated.total_qty,
      v_item_total
    );

    -- Decrementar estoque do produto principal
    UPDATE public.products
    SET stock_quantity = stock_quantity - v_consolidated.total_qty,
        updated_at = NOW()
    WHERE id = v_consolidated.product_id;

    -- Registrar movimentação em stock_movements
    INSERT INTO public.stock_movements (
      product_id,
      quantity,
      movement_type,
      reason,
      reference,
      performed_by
    ) VALUES (
      v_consolidated.product_id,
      v_consolidated.total_qty,
      'out',
      'Venda Presencial (PDV) #' || UPPER(SUBSTRING(v_order_id::TEXT FROM 1 FOR 8)) || COALESCE(' - ' || v_var_name, ''),
      v_order_id::TEXT,
      v_admin_id
    );
  END LOOP;

  -- 8. Retornar resultado estruturado
  RETURN jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'created_at', v_created_at,
    'origin', 'pos',
    'status', 'delivered',
    'payment_status', 'paid',
    'payment_method', p_payment_method,
    'subtotal', v_subtotal,
    'shipping_cost', 0,
    'total', v_subtotal,
    'customer_name', COALESCE(NULLIF(TRIM(p_customer_name), ''), v_profile_name),
    'customer_phone', COALESCE(NULLIF(TRIM(p_customer_phone), ''), v_profile_phone),
    'items_count', v_items_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_create_pos_order(JSONB, TEXT, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_create_pos_order(JSONB, TEXT, TEXT, TEXT, UUID, TEXT) TO authenticated;


-- ------------------------------------------------------------------------------
-- 4. Restaurar grants de decrement_checkout_stock (20260925230000_secure_stock_decrement_rpc.sql)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM anon;
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM service_role;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO authenticated;


-- ------------------------------------------------------------------------------
-- 5. Restaurar prevent_direct_stock_change (20260925230000_secure_stock_decrement_rpc.sql)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_direct_stock_change()
RETURNS TRIGGER AS $$
DECLARE
  v_user_role TEXT;
BEGIN
  SELECT role INTO v_user_role
  FROM public.profiles
  WHERE id = auth.uid();

  -- Apenas administradores podem modificar a tabela products diretamente
  IF v_user_role != 'admin' THEN
    RAISE EXCEPTION 'Acesso negado: apenas administradores podem modificar produtos e estoque diretamente.';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;


-- ------------------------------------------------------------------------------
-- 6. Restaurar políticas RLS (conforme snapshot observado em produção e migrations)
-- ------------------------------------------------------------------------------
-- IMPORTANTE PARA OPERAÇÃO: Antes de aplicar qualquer migration/rollback em produção,
-- capture as políticas atuais com:
--   SELECT policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('orders', 'order_items', 'stock_movements');
-- Caso o ambiente em produção esteja usando a variante mais restritiva da migration
-- 20260928150000_pos_sales_structure_and_rpc.sql (`public.is_owner(user_id) AND (origin = 'ecommerce' OR origin IS NULL)`),
-- utilize essa cláusula mais restritiva no WITH CHECK de "Clientes criam pedidos" para não ampliar permissões.
DROP POLICY IF EXISTS "Admin insere pedidos" ON public.orders;
DROP POLICY IF EXISTS "Clientes criam pedidos" ON public.orders;
CREATE POLICY "Clientes criam pedidos"
  ON public.orders FOR INSERT
  WITH CHECK (public.is_owner(user_id));

-- order_items: manter APENAS "Admin insere itens" (NÃO recriar "Clientes e admins inserem itens de pedidos")
DROP POLICY IF EXISTS "Clientes e admins inserem itens de pedidos" ON public.order_items;
DROP POLICY IF EXISTS "Admin insere itens" ON public.order_items;
CREATE POLICY "Admin insere itens"
  ON public.order_items FOR INSERT
  WITH CHECK (public.is_admin());

-- stock_movements: manter APENAS "Admin gerencia stock_movements"
DROP POLICY IF EXISTS "Clientes e admins registram stock_movements" ON public.stock_movements;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'stock_movements'
      AND policyname = 'Admin gerencia stock_movements'
  ) THEN
    CREATE POLICY "Admin gerencia stock_movements"
      ON public.stock_movements FOR ALL
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 7. Limpar chaves de modo por km em delivery_settings (preservando shipping_zones)
-- ------------------------------------------------------------------------------
UPDATE public.settings
SET value = value
  - 'pricing_mode'
  - 'price_per_km'
  - 'origin_lat'
  - 'origin_lng'
  - 'coords_source'
  - 'origin_address',
  updated_at = NOW()
WHERE key = 'delivery_settings'
  AND jsonb_typeof(value) = 'object';


-- ------------------------------------------------------------------------------
-- 8. Remover índices, constraints, colunas e tabela adicionados em 20261222140000
-- ------------------------------------------------------------------------------
DROP INDEX IF EXISTS public.stock_movements_variant_id_idx;
ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_variant_id_fkey;
ALTER TABLE public.stock_movements DROP COLUMN IF EXISTS variant_id;

DROP INDEX IF EXISTS public.order_items_variant_id_idx;
ALTER TABLE public.order_items DROP CONSTRAINT IF EXISTS order_items_variant_id_fkey;
ALTER TABLE public.order_items
  DROP COLUMN IF EXISTS variant_id,
  DROP COLUMN IF EXISTS variant_name;

DROP INDEX IF EXISTS public.orders_shipping_quote_id_uidx;
DROP INDEX IF EXISTS public.orders_user_idempotency_key_uidx;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_quote_id_fkey;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_provider_chk;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_price_per_km_chk;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_distance_km_chk;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_distance_meters_chk;

ALTER TABLE public.orders
  DROP COLUMN IF EXISTS shipping_distance_meters,
  DROP COLUMN IF EXISTS shipping_distance_km,
  DROP COLUMN IF EXISTS shipping_price_per_km,
  DROP COLUMN IF EXISTS shipping_provider,
  DROP COLUMN IF EXISTS shipping_quote_id,
  DROP COLUMN IF EXISTS idempotency_key,
  DROP COLUMN IF EXISTS idempotency_payload_hash;

-- Restaurar orders_payment_method_check conforme 20260928150000_pos_sales_structure_and_rpc.sql
-- (usa NOT VALID somente se já existirem pedidos históricos com 'stripe_online')
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders WHERE payment_method = 'stripe_online') THEN
    ALTER TABLE public.orders ADD CONSTRAINT orders_payment_method_check
      CHECK (
        payment_method IS NULL OR
        payment_method IN (
          'pix',
          'abacate_pix',
          'credit_card',
          'cash_on_delivery',
          'cash',
          'pix_pos',
          'debit_card'
        )
      ) NOT VALID;
  ELSE
    ALTER TABLE public.orders ADD CONSTRAINT orders_payment_method_check
      CHECK (
        payment_method IS NULL OR
        payment_method IN (
          'pix',
          'abacate_pix',
          'credit_card',
          'cash_on_delivery',
          'cash',
          'pix_pos',
          'debit_card'
        )
      );
  END IF;
END $$;

DROP TABLE IF EXISTS public.shipping_quotes;

-- Recarregar schema cache do PostgREST
NOTIFY pgrst, 'reload schema';
