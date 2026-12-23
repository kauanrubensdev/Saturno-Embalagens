-- ==============================================================================
-- MIGRATION (FASE 1 — ADITIVA E PREPARATÓRIA EM POSTGRESQL 17):
--            Frete por Km (TomTom + Geoapify), Cotações Efêmeras, Checkout Atômico,
--            Idempotência, Variações em cart_items, Snapshots de settings e
--            Correção de Estoque de Variações
-- Data: 2026-12-22
--
-- AMBIENTE E MÉTODO DE APLICAÇÃO (PRODUÇÃO):
--   - Alvo: Supabase PostgreSQL 17 com histórico remoto de migrations VAZIO
--     (supabase_migrations.schema_migrations sem registros prévios).
--   - Aplicar esta migration MANUALMENTE e INDIVIDUALMENTE via SQL Editor ou
--     psql ANTES do deploy imediato das Edge Functions e do novo Frontend.
--   - NUNCA executar `supabase db push` ou `supabase migration repair`.
--
-- ESTADO REAL AUDITADO EM PRODUÇÃO E ESCOPO DA FASE 1:
--   - Em produção, `public.order_items` (INSERT) e `public.stock_movements` já
--     exigem `is_admin()` (somente administrador), enquanto `public.orders`
--     (INSERT) usa `is_owner(user_id)`. Portanto, o checkout legado direto do
--     cliente NÃO funciona integralmente em produção durante a transição.
--   - Esta Fase 1 NÃO assume checkout legado funcional completo; ela apenas
--     prepara ADITIVAMENTE as novas tabelas (`shipping_quotes`,
--     `settings_migration_snapshots`), colunas, snapshots de `settings` e RPCs
--     atômicas antes do deploy imediato das Edge Functions + novo Frontend.
--   - O cutover restritivo de RLS em `orders` e a revogação final de
--     `decrement_checkout_stock` ficam isolados na FASE 2
--     (20261223120000_km_based_shipping_rls_cutover.sql), aplicada manualmente
--     após validar Fase 1 (`scripts/verify-post-fase1.sql`), Edge Functions e Frontend.
--
-- EXECUÇÃO TRANSACIONAL INTEGRAL (APLICAÇÃO MANUAL):
--   O script inteiro está envolto em BEGIN; ... COMMIT;. Todas as instruções
--   são compatíveis com bloco transacional (sem CREATE INDEX CONCURRENTLY,
--   VACUUM, ALTER TYPE ... ADD VALUE, ALTER SYSTEM ou COMMIT/ROLLBACK internos).
--   Qualquer erro aborta a transação inteira: nada é aplicado parcialmente.
--   NOTIFY pgrst só é entregue após o COMMIT.
--   - SQL Editor do Supabase: colar e executar o arquivo INTEIRO de uma vez.
--     Se a sessão permanecer em estado "current transaction is aborted",
--     executar ROLLBACK; antes de qualquer nova tentativa.
--   - psql: psql -v ON_ERROR_STOP=1 -f <arquivo> (não usar --single-transaction,
--     pois o próprio script controla a transação).
-- ==============================================================================

BEGIN;


-- ------------------------------------------------------------------------------
-- 1. Tabela server-only public.shipping_quotes
--    Preparação aditiva (PostgreSQL 17, aplicação manual individual sem db push)
--    para o novo checkout server-side antes do deploy imediato de Edge Functions
--    e Frontend (em produção order_items e stock_movements já exigem is_admin()).
--    Armazena cotações efêmeras (TTL 15 min) sem coordenadas de destino e sem
--    payloads brutos de provedores (conformidade TomTom ToS).
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shipping_quotes (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  address_id          UUID NOT NULL REFERENCES public.addresses(id) ON DELETE CASCADE,
  address_fingerprint TEXT NOT NULL,
  origin_fingerprint  TEXT NOT NULL,
  price_per_km        DECIMAL(10, 2) NOT NULL CHECK (price_per_km >= 0),
  distance_meters     INTEGER NOT NULL CHECK (distance_meters >= 0),
  distance_km         DECIMAL(10, 3) NOT NULL CHECK (distance_km >= 0),
  shipping_cost       DECIMAL(10, 2) NOT NULL CHECK (shipping_cost >= 0),
  provider            TEXT NOT NULL CHECK (provider IN ('tomtom', 'geoapify')),
  expires_at          TIMESTAMPTZ NOT NULL,
  consumed_at         TIMESTAMPTZ NULL,
  order_id            UUID NULL REFERENCES public.orders(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT shipping_quotes_consumed_order_chk CHECK (
    (consumed_at IS NULL AND order_id IS NULL) OR
    (consumed_at IS NOT NULL AND order_id IS NOT NULL)
  )
);

-- Garantir constraint caso a tabela já exista de tentativa parcial
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'shipping_quotes_consumed_order_chk'
      AND conrelid = 'public.shipping_quotes'::regclass
  ) THEN
    ALTER TABLE public.shipping_quotes
      ADD CONSTRAINT shipping_quotes_consumed_order_chk CHECK (
        (consumed_at IS NULL AND order_id IS NULL) OR
        (consumed_at IS NOT NULL AND order_id IS NOT NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS shipping_quotes_user_address_created_idx
  ON public.shipping_quotes (user_id, address_id, created_at DESC);

CREATE INDEX IF NOT EXISTS shipping_quotes_unconsumed_expires_idx
  ON public.shipping_quotes (expires_at)
  WHERE consumed_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS shipping_quotes_order_id_uidx
  ON public.shipping_quotes (order_id)
  WHERE order_id IS NOT NULL;

ALTER TABLE public.shipping_quotes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.shipping_quotes FROM PUBLIC;
REVOKE ALL ON TABLE public.shipping_quotes FROM anon;
REVOKE ALL ON TABLE public.shipping_quotes FROM authenticated;
GRANT ALL ON TABLE public.shipping_quotes TO service_role;


-- ------------------------------------------------------------------------------
-- 2. Alterar public.orders (colunas nullable para compatibilidade histórica)
-- ------------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS shipping_distance_meters INTEGER NULL,
  ADD COLUMN IF NOT EXISTS shipping_distance_km     DECIMAL(10, 3) NULL,
  ADD COLUMN IF NOT EXISTS shipping_price_per_km    DECIMAL(10, 2) NULL,
  ADD COLUMN IF NOT EXISTS shipping_provider        TEXT NULL,
  ADD COLUMN IF NOT EXISTS shipping_quote_id        UUID NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key          TEXT NULL,
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash TEXT NULL;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_distance_meters_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_shipping_distance_meters_chk
  CHECK (shipping_distance_meters IS NULL OR shipping_distance_meters >= 0);

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_distance_km_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_shipping_distance_km_chk
  CHECK (shipping_distance_km IS NULL OR shipping_distance_km >= 0);

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_price_per_km_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_shipping_price_per_km_chk
  CHECK (shipping_price_per_km IS NULL OR shipping_price_per_km >= 0);

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_shipping_provider_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_shipping_provider_chk
  CHECK (shipping_provider IS NULL OR shipping_provider IN ('tomtom', 'geoapify', 'pickup'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'orders_shipping_quote_id_fkey'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_shipping_quote_id_fkey
      FOREIGN KEY (shipping_quote_id) REFERENCES public.shipping_quotes(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS orders_user_idempotency_key_uidx
  ON public.orders (user_id, idempotency_key)
  WHERE user_id IS NOT NULL AND idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS orders_shipping_quote_id_uidx
  ON public.orders (shipping_quote_id)
  WHERE shipping_quote_id IS NOT NULL;

-- Verificar orders_payment_method_check via pg_get_constraintdef(oid) sem DROP+ADD incondicional
DO $$
DECLARE
  v_constraint_def TEXT;
BEGIN
  SELECT pg_get_constraintdef(c.oid)
  INTO v_constraint_def
  FROM pg_constraint c
  WHERE c.conname = 'orders_payment_method_check'
    AND c.conrelid = 'public.orders'::regclass
    AND c.contype = 'c'
  LIMIT 1;

  IF v_constraint_def IS NOT NULL
     AND position('''pix''' IN v_constraint_def) > 0
     AND position('''abacate_pix''' IN v_constraint_def) > 0
     AND position('''credit_card''' IN v_constraint_def) > 0
     AND position('''cash_on_delivery''' IN v_constraint_def) > 0
     AND position('''stripe_online''' IN v_constraint_def) > 0
     AND position('''cash''' IN v_constraint_def) > 0
     AND position('''pix_pos''' IN v_constraint_def) > 0
     AND position('''debit_card''' IN v_constraint_def) > 0
  THEN
    RAISE NOTICE 'Constraint orders_payment_method_check já existe em public.orders e é compatível; mantendo sem recriar (%).', v_constraint_def;
  ELSE
    IF v_constraint_def IS NOT NULL THEN
      RAISE NOTICE 'Constraint orders_payment_method_check incompatível em public.orders (%); recriando.', v_constraint_def;
    ELSE
      RAISE NOTICE 'Constraint orders_payment_method_check ausente em public.orders; criando.';
    END IF;

    ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
    ALTER TABLE public.orders ADD CONSTRAINT orders_payment_method_check
      CHECK (
        payment_method IS NULL OR
        payment_method IN (
          'pix',
          'abacate_pix',
          'credit_card',
          'cash_on_delivery',
          'stripe_online',
          'cash',
          'pix_pos',
          'debit_card'
        )
      );
  END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 3. Alterar public.order_items e public.stock_movements para rastrear variant_id
-- ------------------------------------------------------------------------------
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS variant_id   UUID NULL,
  ADD COLUMN IF NOT EXISTS variant_name TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'order_items_variant_id_fkey'
      AND conrelid = 'public.order_items'::regclass
  ) THEN
    ALTER TABLE public.order_items
      ADD CONSTRAINT order_items_variant_id_fkey
      FOREIGN KEY (variant_id) REFERENCES public.product_variants(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS order_items_variant_id_idx
  ON public.order_items (variant_id)
  WHERE variant_id IS NOT NULL;

ALTER TABLE public.stock_movements
  ADD COLUMN IF NOT EXISTS variant_id UUID NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'stock_movements_variant_id_fkey'
      AND conrelid = 'public.stock_movements'::regclass
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT stock_movements_variant_id_fkey
      FOREIGN KEY (variant_id) REFERENCES public.product_variants(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS stock_movements_variant_id_idx
  ON public.stock_movements (variant_id)
  WHERE variant_id IS NOT NULL;


-- ------------------------------------------------------------------------------
-- 3b. Alterar public.cart_items para suportar variações
--     Preserva integralmente itens legados existentes (variant_id IS NULL).
--     Permite múltiplas variações distintas do mesmo produto no mesmo carrinho.
-- ------------------------------------------------------------------------------
ALTER TABLE public.cart_items
  ADD COLUMN IF NOT EXISTS variant_id UUID NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cart_items_variant_id_fkey'
      AND conrelid = 'public.cart_items'::regclass
  ) THEN
    ALTER TABLE public.cart_items
      ADD CONSTRAINT cart_items_variant_id_fkey
      FOREIGN KEY (variant_id) REFERENCES public.product_variants(id) ON DELETE CASCADE;
  END IF;
END $$;

-- Remover constraint ou índice único legado que cubra apenas (cart_id, product_id)
DO $$
DECLARE
  v_con RECORD;
  v_idx RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'cart_items'
      AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY u.ord)
        FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
      ) = ARRAY['cart_id', 'product_id']::TEXT[]
  LOOP
    EXECUTE format('ALTER TABLE public.cart_items DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  FOR v_idx IN
    SELECT i.relname AS index_name
    FROM pg_index x
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_class i ON i.oid = x.indexrelid
    WHERE n.nspname = 'public'
      AND t.relname = 'cart_items'
      AND x.indisunique = true
      AND NOT x.indisprimary
      AND x.indpred IS NULL
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY u.ord)
        FROM unnest(x.indkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
      ) = ARRAY['cart_id', 'product_id']::TEXT[]
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS public.%I', v_idx.index_name);
  END LOOP;
END $$;

-- Índice único parcial para produto simples / itens legados (variant_id IS NULL)
CREATE UNIQUE INDEX IF NOT EXISTS cart_items_cart_product_null_variant_uidx
  ON public.cart_items (cart_id, product_id)
  WHERE variant_id IS NULL;

-- Índice único parcial para itens com variação (variant_id IS NOT NULL)
CREATE UNIQUE INDEX IF NOT EXISTS cart_items_cart_product_variant_uidx
  ON public.cart_items (cart_id, product_id, variant_id)
  WHERE variant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS cart_items_variant_id_idx
  ON public.cart_items (variant_id)
  WHERE variant_id IS NOT NULL;

-- Garantir integridade relacional (variant_id pertence a product_id) quando variant_id informado
CREATE OR REPLACE FUNCTION public.validate_cart_item_variant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.variant_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.product_variants pv
      WHERE pv.id = NEW.variant_id
        AND pv.product_id = NEW.product_id
    ) THEN
      RAISE EXCEPTION 'INVALID_CART_VARIANT: A variação % não pertence ao produto %.', NEW.variant_id, NEW.product_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cart_items_validate_variant_trg ON public.cart_items;
CREATE TRIGGER cart_items_validate_variant_trg
  BEFORE INSERT OR UPDATE OF product_id, variant_id ON public.cart_items
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_cart_item_variant();


-- ------------------------------------------------------------------------------
-- 3c. Tabela server-only public.settings_migration_snapshots
--     Preserva o valor JSONB original, jsonb_typeof(value) (ex.: 'string' em
--     pickup_address vs 'object' em delivery_settings) e updated_at antes da
--     atualização de public.settings, permitindo rollback fiel sem coerção.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.settings_migration_snapshots (
  migration_version   TEXT NOT NULL,
  setting_key         TEXT NOT NULL,
  existed             BOOLEAN NOT NULL,
  previous_value      JSONB NULL,
  previous_jsonb_type TEXT NULL,
  previous_updated_at TIMESTAMPTZ NULL,
  captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (migration_version, setting_key)
);

ALTER TABLE public.settings_migration_snapshots ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.settings_migration_snapshots FROM PUBLIC;
REVOKE ALL ON TABLE public.settings_migration_snapshots FROM anon;
REVOKE ALL ON TABLE public.settings_migration_snapshots FROM authenticated;
GRANT ALL ON TABLE public.settings_migration_snapshots TO service_role;


-- ------------------------------------------------------------------------------
-- 4. Atualizar public.settings com origem oficial e modo per_km (idempotente)
--    Captura snapshot exato em settings_migration_snapshots ANTES de alterar.
--    Preserva coordenadas manuais customizadas (coords_source = 'manual' distintas
--    das coordenadas legadas incorretas -19.7595, -43.8514).
--    Preserva shipping_zones e todos os seus dados intactos.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  c_official_lat CONSTANT NUMERIC := -19.780838;
  c_official_lng CONSTANT NUMERIC := -43.936634;
  c_legacy_lat   CONSTANT NUMERIC := -19.7595;
  c_legacy_lng   CONSTANT NUMERIC := -43.8514;
  c_default_price_per_km CONSTANT NUMERIC := 1.70;
  c_official_address CONSTANT TEXT := 'Rua Urupema, 150, São Cosme de Baixo, Santa Luzia - MG, CEP 33130-140';

  v_delivery_val JSONB;
  v_pickup_val   JSONB;

  v_ds_lat       NUMERIC;
  v_ds_lng       NUMERIC;
  v_ds_source    TEXT;
  v_pa_lat       NUMERIC;
  v_pa_lng       NUMERIC;
  v_pa_source    TEXT;

  v_final_lat    NUMERIC;
  v_final_lng    NUMERIC;
  v_final_source TEXT := 'manual';

  v_ds_price_per_km    NUMERIC;
  v_final_price_per_km NUMERIC;
  v_ds_shipping_cost   NUMERIC;
  v_delivery_enabled   BOOLEAN;
  v_pickup_enabled     BOOLEAN;
  v_origin_address     TEXT;
  v_pickup_address_str TEXT;
  v_new_delivery       JSONB;
  v_new_pickup         JSONB;
BEGIN
  -- Capturar snapshot exato de pickup_address e delivery_settings ANTES de atualizar public.settings
  INSERT INTO public.settings_migration_snapshots (
    migration_version,
    setting_key,
    existed,
    previous_value,
    previous_jsonb_type,
    previous_updated_at
  )
  SELECT
    '20261222140000_km_based_shipping',
    k.setting_key,
    (s.key IS NOT NULL),
    s.value,
    CASE WHEN s.key IS NOT NULL THEN jsonb_typeof(s.value) ELSE NULL END,
    s.updated_at
  FROM unnest(ARRAY['pickup_address', 'delivery_settings']) AS k(setting_key)
  LEFT JOIN public.settings s
    ON s.key = k.setting_key
  ON CONFLICT (migration_version, setting_key) DO NOTHING;

  SELECT value INTO v_delivery_val FROM public.settings WHERE key = 'delivery_settings';
  SELECT value INTO v_pickup_val   FROM public.settings WHERE key = 'pickup_address';

  -- Extrair coordenadas existentes em delivery_settings
  IF v_delivery_val IS NOT NULL AND jsonb_typeof(v_delivery_val) = 'object' THEN
    IF btrim(v_delivery_val->>'origin_lat') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
      v_ds_lat := btrim(v_delivery_val->>'origin_lat')::NUMERIC;
    END IF;
    IF btrim(v_delivery_val->>'origin_lng') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
      v_ds_lng := btrim(v_delivery_val->>'origin_lng')::NUMERIC;
    END IF;
    v_ds_source := NULLIF(btrim(COALESCE(v_delivery_val->>'coords_source', '')), '');
  END IF;

  -- Extrair coordenadas existentes em pickup_address (se objeto JSONB)
  IF v_pickup_val IS NOT NULL AND jsonb_typeof(v_pickup_val) = 'object' THEN
    IF btrim(v_pickup_val->>'lat') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
      v_pa_lat := btrim(v_pickup_val->>'lat')::NUMERIC;
    END IF;
    IF btrim(v_pickup_val->>'lng') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
      v_pa_lng := btrim(v_pickup_val->>'lng')::NUMERIC;
    END IF;
    v_pa_source := NULLIF(btrim(COALESCE(v_pickup_val->>'coords_source', '')), '');
  END IF;

  -- Resolver coordenadas oficiais vs manuais customizadas
  IF v_ds_source = 'manual'
     AND v_ds_lat IS NOT NULL AND v_ds_lng IS NOT NULL
     AND v_ds_lat BETWEEN -90 AND 90 AND v_ds_lng BETWEEN -180 AND 180
     AND NOT (v_ds_lat = 0 AND v_ds_lng = 0)
     AND NOT (ABS(v_ds_lat - c_legacy_lat) < 0.0005 AND ABS(v_ds_lng - c_legacy_lng) < 0.0005)
  THEN
    v_final_lat := v_ds_lat;
    v_final_lng := v_ds_lng;
  ELSIF v_pa_source = 'manual'
     AND v_pa_lat IS NOT NULL AND v_pa_lng IS NOT NULL
     AND v_pa_lat BETWEEN -90 AND 90 AND v_pa_lng BETWEEN -180 AND 180
     AND NOT (v_pa_lat = 0 AND v_pa_lng = 0)
     AND NOT (ABS(v_pa_lat - c_legacy_lat) < 0.0005 AND ABS(v_pa_lng - c_legacy_lng) < 0.0005)
  THEN
    v_final_lat := v_pa_lat;
    v_final_lng := v_pa_lng;
  ELSE
    v_final_lat := c_official_lat;
    v_final_lng := c_official_lng;
  END IF;

  -- Resolver tarifa por km (preservar existente se válida >= 0; fallback 1.70)
  IF v_delivery_val IS NOT NULL AND jsonb_typeof(v_delivery_val) = 'object' THEN
    IF btrim(v_delivery_val->>'price_per_km') ~ '^[0-9]+(\.[0-9]+)?$' THEN
      v_ds_price_per_km := ROUND(btrim(v_delivery_val->>'price_per_km')::NUMERIC, 2);
    END IF;
    IF btrim(v_delivery_val->>'shipping_cost') ~ '^[0-9]+(\.[0-9]+)?$' THEN
      v_ds_shipping_cost := ROUND(btrim(v_delivery_val->>'shipping_cost')::NUMERIC, 2);
    END IF;
  END IF;

  v_final_price_per_km := COALESCE(v_ds_price_per_km, c_default_price_per_km);

  v_delivery_enabled := CASE
    WHEN v_delivery_val IS NOT NULL
         AND jsonb_typeof(v_delivery_val) = 'object'
         AND jsonb_typeof(v_delivery_val->'delivery_enabled') = 'boolean'
      THEN (v_delivery_val->>'delivery_enabled')::BOOLEAN
    ELSE true
  END;

  v_pickup_enabled := CASE
    WHEN v_delivery_val IS NOT NULL
         AND jsonb_typeof(v_delivery_val) = 'object'
         AND jsonb_typeof(v_delivery_val->'pickup_enabled') = 'boolean'
      THEN (v_delivery_val->>'pickup_enabled')::BOOLEAN
    ELSE true
  END;

  -- Preservar pickup_address / origin_address existentes quando presentes
  IF v_delivery_val IS NOT NULL AND jsonb_typeof(v_delivery_val) = 'object' THEN
    v_pickup_address_str := NULLIF(btrim(COALESCE(v_delivery_val->>'pickup_address', '')), '');
    v_origin_address     := NULLIF(btrim(COALESCE(v_delivery_val->>'origin_address', '')), '');
  END IF;

  IF v_pickup_address_str IS NULL AND v_pickup_val IS NOT NULL AND jsonb_typeof(v_pickup_val) = 'string' THEN
    v_pickup_address_str := NULLIF(btrim(v_pickup_val #>> '{}'), '');
  END IF;

  v_pickup_address_str := COALESCE(v_pickup_address_str, c_official_address);
  v_origin_address     := COALESCE(v_origin_address, v_pickup_address_str, c_official_address);

  v_new_delivery := COALESCE(
      CASE WHEN v_delivery_val IS NOT NULL AND jsonb_typeof(v_delivery_val) = 'object' THEN v_delivery_val ELSE '{}'::jsonb END,
      '{}'::jsonb
    ) || jsonb_build_object(
      'delivery_enabled', v_delivery_enabled,
      'pickup_enabled',   v_pickup_enabled,
      'pricing_mode',     'per_km',
      'price_per_km',     v_final_price_per_km,
      'shipping_cost',    COALESCE(v_ds_shipping_cost, 0),
      'pickup_address',   v_pickup_address_str,
      'origin_address',   v_origin_address,
      'origin_lat',       v_final_lat,
      'origin_lng',       v_final_lng,
      'coords_source',    v_final_source
    );

  INSERT INTO public.settings (key, value, updated_at)
  VALUES ('delivery_settings', v_new_delivery, NOW())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = NOW();

  IF v_pickup_val IS NOT NULL AND jsonb_typeof(v_pickup_val) = 'object' THEN
    v_new_pickup := v_pickup_val || jsonb_build_object(
      'lat',           v_final_lat,
      'lng',           v_final_lng,
      'coords_source', v_final_source
    );
  ELSE
    v_new_pickup := jsonb_build_object(
      'street',       'Rua Urupema',
      'number',       '150',
      'neighborhood', 'São Cosme de Baixo',
      'city',         'Santa Luzia',
      'state',        'MG',
      'zip_code',     '33130-140',
      'lat',          v_final_lat,
      'lng',          v_final_lng,
      'coords_source', v_final_source
    );
  END IF;

  INSERT INTO public.settings (key, value, updated_at)
  VALUES ('pickup_address', v_new_pickup, NOW())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = NOW();
END $$;


-- ------------------------------------------------------------------------------
-- 5. Atualizar trigger prevent_direct_stock_change()
--    Permite bypass transacional local, service_role ou is_admin(),
--    bloqueando alterações diretas de estoque por clientes.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_direct_stock_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_jwt_role   TEXT;
  v_jwt_claims TEXT;
BEGIN
  -- 1. Bypass transacional local configurado por RPC confiável
  IF current_setting('saturno.bypass_stock_trigger', true) = 'true' THEN
    RETURN NEW;
  END IF;

  -- 2. Permitir service_role (role PostgreSQL direta ou JWT claim do Supabase)
  IF current_user = 'service_role' THEN
    RETURN NEW;
  END IF;

  v_jwt_role := NULLIF(current_setting('request.jwt.claim.role', true), '');
  IF v_jwt_role IS NULL THEN
    v_jwt_claims := NULLIF(current_setting('request.jwt.claims', true), '');
    IF v_jwt_claims IS NOT NULL AND left(btrim(v_jwt_claims), 1) = '{' THEN
      BEGIN
        v_jwt_role := NULLIF((v_jwt_claims::jsonb ->> 'role'), '');
      EXCEPTION WHEN OTHERS THEN
        v_jwt_role := NULL;
      END;
    END IF;
  END IF;

  IF v_jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- 3. Permitir administradores autenticados
  IF public.is_admin() THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Acesso negado: clientes não podem modificar estoque diretamente.';
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'products_stock_protected'
      AND tgrelid = 'public.products'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER products_stock_protected
      BEFORE UPDATE OF stock_quantity ON public.products
      FOR EACH ROW
      EXECUTE FUNCTION public.prevent_direct_stock_change();
  END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 6. Preparação aditiva antes do cutover de RLS (FASE 1)
--    Em produção, order_items e stock_movements já exigem is_admin(), logo o
--    checkout legado direto do cliente NÃO funciona integralmente durante a
--    transição. Esta Fase 1 apenas prepara as estruturas aditivas antes do
--    deploy imediato das Edge Functions + novo Frontend e NÃO altera a policy
--    de INSERT em orders ("Clientes criam pedidos") nem revoga o GRANT de
--    decrement_checkout_stock aqui; o cutover restritivo ocorre apenas na FASE 2
--    (20261223120000_km_based_shipping_rls_cutover.sql).
--    Atualiza decrement_checkout_stock apenas para definir bypass transacional
--    local compatível com prevent_direct_stock_change(), mantendo validações e
--    o GRANT existente até a aplicação da Fase 2.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.decrement_checkout_stock(
  p_product_id UUID,
  p_quantity INTEGER,
  p_order_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current_stock INTEGER;
  v_is_active BOOLEAN;
  v_caller_id UUID;
  v_new_stock INTEGER;
  v_reason TEXT;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Não autorizado: usuário não autenticado.';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Quantidade inválida: deve ser um número inteiro maior que zero.';
  END IF;

  SELECT stock_quantity, is_active
  INTO v_current_stock, v_is_active
  FROM public.products
  WHERE id = p_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Produto com ID % não foi encontrado.', p_product_id;
  END IF;

  IF NOT v_is_active THEN
    RAISE EXCEPTION 'O produto selecionado está inativo e não pode ser comprado.';
  END IF;

  IF p_order_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.stock_movements
      WHERE reference = p_order_id::TEXT
        AND product_id = p_product_id
        AND movement_type = 'out'
    ) THEN
      RETURN jsonb_build_object(
        'success', true,
        'already_decremented', true,
        'product_id', p_product_id,
        'current_stock', v_current_stock
      );
    END IF;
  END IF;

  IF v_current_stock < p_quantity THEN
    RAISE EXCEPTION 'Estoque insuficiente para o produto. Disponível: %, Solicitado: %.', v_current_stock, p_quantity;
  END IF;

  PERFORM set_config('saturno.bypass_stock_trigger', 'true', true);

  v_new_stock := v_current_stock - p_quantity;

  UPDATE public.products
  SET stock_quantity = v_new_stock,
      updated_at = NOW()
  WHERE id = p_product_id;

  IF p_order_id IS NOT NULL THEN
    v_reason := 'Pedido #' || UPPER(SUBSTRING(p_order_id::TEXT FROM 1 FOR 8));
  ELSE
    v_reason := 'Venda / Checkout';
  END IF;

  INSERT INTO public.stock_movements (
    product_id,
    quantity,
    movement_type,
    reason,
    reference,
    performed_by
  ) VALUES (
    p_product_id,
    p_quantity,
    'out',
    v_reason,
    CASE WHEN p_order_id IS NOT NULL THEN p_order_id::TEXT ELSE NULL END,
    v_caller_id
  );

  RETURN jsonb_build_object(
    'success', true,
    'already_decremented', false,
    'product_id', p_product_id,
    'previous_stock', v_current_stock,
    'quantity_decremented', p_quantity,
    'new_stock', v_new_stock
  );
END;
$$;

REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO authenticated;


-- ------------------------------------------------------------------------------
-- 7. RPC public.cleanup_expired_shipping_quotes(p_batch_limit INTEGER DEFAULT 500)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_expired_shipping_quotes(
  p_batch_limit INTEGER DEFAULT 500
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit         INTEGER;
  v_deleted_count INTEGER := 0;
BEGIN
  IF p_batch_limit IS NOT NULL AND p_batch_limit <= 0 THEN
    RETURN 0;
  END IF;

  v_limit := LEAST(COALESCE(p_batch_limit, 500), 10000);

  WITH expired_batch AS (
    SELECT id
    FROM public.shipping_quotes
    WHERE consumed_at IS NULL
      AND order_id IS NULL
      AND expires_at < NOW() - INTERVAL '1 hour'
    ORDER BY expires_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ),
  deleted_rows AS (
    DELETE FROM public.shipping_quotes sq
    USING expired_batch eb
    WHERE sq.id = eb.id
    RETURNING sq.id
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted_count FROM deleted_rows;

  RETURN COALESCE(v_deleted_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_shipping_quotes(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_shipping_quotes(INTEGER) TO service_role;


-- ------------------------------------------------------------------------------
-- 8. RPC Atômica public.create_ecommerce_order_atomic(...)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_ecommerce_order_atomic(
  p_user_id                    UUID,
  p_delivery_type              TEXT,
  p_shipping_address_id        UUID,
  p_pickup_address             TEXT,
  p_payment_method             TEXT,
  p_customer_email             TEXT,
  p_customer_name              TEXT,
  p_customer_phone             TEXT,
  p_customer_note              TEXT,
  p_items                      JSONB,
  p_shipping_quote_id          UUID,
  p_expected_address_fingerprint TEXT,
  p_expected_origin_fingerprint  TEXT,
  p_expected_price_per_km      DECIMAL,
  p_idempotency_key            TEXT,
  p_payload_hash               TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

  v_idempotency_key TEXT;
  v_payload_hash    TEXT;
  v_existing_order  public.orders%ROWTYPE;
  v_created_order   public.orders%ROWTYPE;
  v_order_items_json JSONB;

  v_profile         RECORD;
  v_raw_item        JSONB;
  v_raw_product_id  TEXT;
  v_raw_variant_id  TEXT;
  v_raw_qty_text    TEXT;

  v_address_user_id UUID;
  v_quote           public.shipping_quotes%ROWTYPE;

  v_shipping_cost            DECIMAL(10, 2) := 0;
  v_shipping_distance_meters INTEGER := NULL;
  v_shipping_distance_km     DECIMAL(10, 3) := NULL;
  v_shipping_price_per_km    DECIMAL(10, 2) := NULL;
  v_shipping_provider        TEXT := NULL;
  v_shipping_quote_id        UUID := NULL;
  v_shipping_address_id      UUID := NULL;
  v_pickup_address           TEXT := NULL;

  v_prod_lock       RECORD;
  v_var_lock        RECORD;
  v_consolidated    RECORD;
  v_prod_name       TEXT;
  v_prod_price      DECIMAL(10, 2);
  v_prod_stock      INTEGER;
  v_prod_active     BOOLEAN;
  v_var_product_id  UUID;
  v_var_name        TEXT;
  v_var_price       DECIMAL(10, 2);
  v_var_stock       INTEGER;
  v_var_active      BOOLEAN;

  v_effective_name  TEXT;
  v_effective_price DECIMAL(10, 2);
  v_item_total      DECIMAL(10, 2);
  v_subtotal        DECIMAL(10, 2) := 0;
  v_total           DECIMAL(10, 2) := 0;
BEGIN
  -- 1. Validar parâmetros obrigatórios de idempotência e usuário
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: p_user_id é obrigatório.';
  END IF;

  v_idempotency_key := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  IF v_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: p_idempotency_key é obrigatório.';
  END IF;

  v_payload_hash := NULLIF(btrim(COALESCE(p_payload_hash, '')), '');
  IF v_payload_hash IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: p_payload_hash é obrigatório.';
  END IF;

  -- 2. Advisory lock transacional por user_id:idempotency_key
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::TEXT || ':' || v_idempotency_key, 0));

  -- 3. Verificar idempotência PRIMEIRO (antes de estoque ou cotação!)
  SELECT *
  INTO v_existing_order
  FROM public.orders
  WHERE user_id = p_user_id
    AND idempotency_key = v_idempotency_key
  LIMIT 1;

  IF FOUND THEN
    IF v_existing_order.idempotency_payload_hash IS DISTINCT FROM v_payload_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Chave de idempotência já utilizada com payload diferente.';
    END IF;

    SELECT COALESCE(jsonb_agg(to_jsonb(oi) ORDER BY oi.product_name ASC, oi.id ASC), '[]'::jsonb)
    INTO v_order_items_json
    FROM public.order_items oi
    WHERE oi.order_id = v_existing_order.id;

    RETURN jsonb_build_object(
      'success', true,
      'idempotent_replay', true,
      'order', to_jsonb(v_existing_order),
      'items', v_order_items_json
    );
  END IF;

  -- 4. Validar usuário, tipo de entrega, forma de pagamento e itens
  SELECT id, name, phone
  INTO v_profile
  FROM public.profiles
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_INPUT: Perfil de usuário % não encontrado.', p_user_id;
  END IF;

  IF p_delivery_type IS NULL OR p_delivery_type NOT IN ('delivery', 'pickup') THEN
    RAISE EXCEPTION 'INVALID_INPUT: delivery_type inválido: %.', p_delivery_type;
  END IF;

  IF p_payment_method IS NULL OR p_payment_method NOT IN ('abacate_pix', 'stripe_online', 'cash_on_delivery', 'pix', 'credit_card') THEN
    RAISE EXCEPTION 'INVALID_INPUT: payment_method inválido para e-commerce: %.', p_payment_method;
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) != 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Carrinho vazio ou formato de itens inválido.';
  END IF;

  FOR v_raw_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    IF jsonb_typeof(v_raw_item) != 'object' THEN
      RAISE EXCEPTION 'INVALID_INPUT: Cada item deve ser um objeto JSON.';
    END IF;

    v_raw_product_id := NULLIF(btrim(COALESCE(v_raw_item->>'product_id', '')), '');
    IF v_raw_product_id IS NULL OR v_raw_product_id !~ c_uuid_regex THEN
      RAISE EXCEPTION 'INVALID_INPUT: product_id inválido ou ausente.';
    END IF;

    v_raw_variant_id := NULLIF(btrim(COALESCE(v_raw_item->>'variant_id', '')), '');
    IF v_raw_variant_id IS NOT NULL AND v_raw_variant_id !~ c_uuid_regex THEN
      RAISE EXCEPTION 'INVALID_INPUT: variant_id inválido: %.', v_raw_variant_id;
    END IF;

    v_raw_qty_text := NULLIF(btrim(COALESCE(v_raw_item->>'quantity', '')), '');
    IF v_raw_qty_text IS NULL OR v_raw_qty_text !~ '^[0-9]+$' OR length(v_raw_qty_text) > 9 OR v_raw_qty_text::INTEGER <= 0 THEN
      RAISE EXCEPTION 'INVALID_INPUT: quantity deve ser um inteiro maior que zero.';
    END IF;
  END LOOP;

  -- 5. Validar frete conforme modalidade ('pickup' vs 'delivery')
  IF p_delivery_type = 'pickup' THEN
    v_shipping_cost            := 0.00;
    v_shipping_distance_meters := NULL;
    v_shipping_distance_km     := NULL;
    v_shipping_price_per_km    := NULL;
    v_shipping_provider        := 'pickup';
    v_shipping_quote_id        := NULL;
    v_shipping_address_id      := NULL;
    v_pickup_address           := NULLIF(btrim(COALESCE(p_pickup_address, '')), '');
  ELSE
    IF p_shipping_address_id IS NULL THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Endereço de entrega é obrigatório.';
    END IF;

    SELECT user_id INTO v_address_user_id
    FROM public.addresses
    WHERE id = p_shipping_address_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ADDRESS_NOT_FOUND: Endereço de entrega não encontrado.';
    END IF;

    IF v_address_user_id IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'ADDRESS_FORBIDDEN: Endereço não pertence ao usuário.';
    END IF;

    IF p_shipping_quote_id IS NULL THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Cotação de frete é obrigatória.';
    END IF;

    SELECT *
    INTO v_quote
    FROM public.shipping_quotes
    WHERE id = p_shipping_quote_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Cotação de frete não encontrada.';
    END IF;

    IF v_quote.user_id IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN: Cotação de frete não pertence ao usuário.';
    END IF;

    IF v_quote.consumed_at IS NOT NULL OR v_quote.order_id IS NOT NULL THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Cotação de frete já foi consumida.';
    END IF;

    IF v_quote.expires_at <= NOW() THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Cotação de frete expirada.';
    END IF;

    IF v_quote.address_id IS DISTINCT FROM p_shipping_address_id THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Cotação de frete pertence a outro endereço.';
    END IF;

    IF p_expected_address_fingerprint IS NULL
       OR v_quote.address_fingerprint IS DISTINCT FROM p_expected_address_fingerprint THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Endereço de entrega modificado após a cotação.';
    END IF;

    IF p_expected_origin_fingerprint IS NULL
       OR v_quote.origin_fingerprint IS DISTINCT FROM p_expected_origin_fingerprint THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Origem ou configuração da loja modificada após a cotação.';
    END IF;

    IF p_expected_price_per_km IS NULL
       OR ROUND(v_quote.price_per_km, 2) IS DISTINCT FROM ROUND(p_expected_price_per_km, 2) THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Tarifa por km alterada após a cotação.';
    END IF;

    -- Preservar exatamente a cotação válida sem recalcular
    v_shipping_cost            := v_quote.shipping_cost;
    v_shipping_distance_meters := v_quote.distance_meters;
    v_shipping_distance_km     := v_quote.distance_km;
    v_shipping_price_per_km    := v_quote.price_per_km;
    v_shipping_provider        := v_quote.provider;
    v_shipping_quote_id        := v_quote.id;
    v_shipping_address_id      := p_shipping_address_id;
    v_pickup_address           := NULL;
  END IF;

  -- 6. Bloqueio determinístico para evitar deadlocks:
  --    Primeiro products em ORDER BY product_id ASC FOR UPDATE,
  --    depois product_variants em ORDER BY variant_id ASC FOR UPDATE.
  FOR v_prod_lock IN
    SELECT DISTINCT (item->>'product_id')::UUID AS product_id
    FROM jsonb_array_elements(p_items) AS item
    ORDER BY (item->>'product_id')::UUID ASC
  LOOP
    SELECT name, is_active
    INTO v_prod_name, v_prod_active
    FROM public.products
    WHERE id = v_prod_lock.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Produto com ID % não encontrado.', v_prod_lock.product_id;
    END IF;

    IF NOT v_prod_active THEN
      RAISE EXCEPTION 'INACTIVE_PRODUCT: O produto "%" está inativo e não pode ser comprado.', v_prod_name;
    END IF;
  END LOOP;

  FOR v_var_lock IN
    SELECT DISTINCT NULLIF(btrim(item->>'variant_id'), '')::UUID AS variant_id
    FROM jsonb_array_elements(p_items) AS item
    WHERE NULLIF(btrim(COALESCE(item->>'variant_id', '')), '') IS NOT NULL
    ORDER BY NULLIF(btrim(item->>'variant_id'), '')::UUID ASC
  LOOP
    SELECT product_id, name, is_active
    INTO v_var_product_id, v_var_name, v_var_active
    FROM public.product_variants
    WHERE id = v_var_lock.variant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'VARIANT_NOT_FOUND: Variação com ID % não encontrada.', v_var_lock.variant_id;
    END IF;

    IF NOT v_var_active THEN
      RAISE EXCEPTION 'INACTIVE_PRODUCT: A variação "%" está inativa e não pode ser comprada.', v_var_name;
    END IF;
  END LOOP;

  -- 7. Validar vínculo (product_id, variant_id), estoque suficiente e calcular subtotal pelo banco
  FOR v_consolidated IN
    SELECT
      (item->>'product_id')::UUID AS product_id,
      NULLIF(btrim(COALESCE(item->>'variant_id', '')), '')::UUID AS variant_id,
      SUM((item->>'quantity')::INTEGER)::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY
      (item->>'product_id')::UUID,
      NULLIF(btrim(COALESCE(item->>'variant_id', '')), '')::UUID
    ORDER BY
      (item->>'product_id')::UUID ASC,
      NULLIF(btrim(COALESCE(item->>'variant_id', '')), '')::UUID ASC NULLS FIRST
  LOOP
    SELECT name, price, stock_quantity
    INTO v_prod_name, v_prod_price, v_prod_stock
    FROM public.products
    WHERE id = v_consolidated.product_id;

    IF v_consolidated.variant_id IS NOT NULL THEN
      SELECT product_id, name, price, stock_quantity
      INTO v_var_product_id, v_var_name, v_var_price, v_var_stock
      FROM public.product_variants
      WHERE id = v_consolidated.variant_id;

      IF v_var_product_id IS DISTINCT FROM v_consolidated.product_id THEN
        RAISE EXCEPTION 'VARIANT_NOT_FOUND: Variação % não pertence ao produto %.', v_consolidated.variant_id, v_consolidated.product_id;
      END IF;

      IF v_var_stock < v_consolidated.total_qty THEN
        RAISE EXCEPTION 'INSUFFICIENT_STOCK: Estoque insuficiente para "%" (%). Disponível: %, Solicitado: %.',
          v_prod_name, v_var_name, v_var_stock, v_consolidated.total_qty;
      END IF;

      v_item_total := ROUND(v_var_price * v_consolidated.total_qty, 2);
    ELSE
      IF EXISTS (
        SELECT 1
        FROM public.product_variants pv
        WHERE pv.product_id = v_consolidated.product_id
          AND pv.is_active = true
      ) THEN
        RAISE EXCEPTION 'VARIANT_REQUIRED: O produto "%" exige seleção de uma variação válida.', v_prod_name;
      END IF;

      IF v_prod_stock < v_consolidated.total_qty THEN
        RAISE EXCEPTION 'INSUFFICIENT_STOCK: Estoque insuficiente para "%". Disponível: %, Solicitado: %.',
          v_prod_name, v_prod_stock, v_consolidated.total_qty;
      END IF;

      v_item_total := ROUND(v_prod_price * v_consolidated.total_qty, 2);
    END IF;

    v_subtotal := v_subtotal + v_item_total;
  END LOOP;

  v_total := ROUND(v_subtotal + v_shipping_cost, 2);

  -- 8. Ativar bypass transacional local do trigger de estoque
  PERFORM set_config('saturno.bypass_stock_trigger', 'true', true);

  -- 9. Inserir pedido (origin = 'ecommerce')
  INSERT INTO public.orders (
    user_id,
    origin,
    status,
    payment_status,
    payment_method,
    subtotal,
    shipping_cost,
    total,
    delivery_type,
    shipping_address_id,
    pickup_address,
    customer_email,
    customer_name,
    customer_phone,
    customer_note,
    shipping_distance_meters,
    shipping_distance_km,
    shipping_price_per_km,
    shipping_provider,
    shipping_quote_id,
    idempotency_key,
    idempotency_payload_hash
  ) VALUES (
    p_user_id,
    'ecommerce',
    'pending',
    'pending',
    p_payment_method,
    v_subtotal,
    v_shipping_cost,
    v_total,
    p_delivery_type,
    v_shipping_address_id,
    v_pickup_address,
    NULLIF(btrim(COALESCE(p_customer_email, '')), ''),
    COALESCE(NULLIF(btrim(COALESCE(p_customer_name, '')), ''), NULLIF(btrim(COALESCE(v_profile.name, '')), '')),
    COALESCE(NULLIF(btrim(COALESCE(p_customer_phone, '')), ''), NULLIF(btrim(COALESCE(v_profile.phone, '')), '')),
    NULLIF(btrim(COALESCE(p_customer_note, '')), ''),
    v_shipping_distance_meters,
    v_shipping_distance_km,
    v_shipping_price_per_km,
    v_shipping_provider,
    v_shipping_quote_id,
    v_idempotency_key,
    v_payload_hash
  )
  RETURNING * INTO v_created_order;

  -- 10. Consumir cotação atomicamente (apenas entrega)
  IF p_delivery_type = 'delivery' THEN
    UPDATE public.shipping_quotes
    SET consumed_at = NOW(),
        order_id = v_created_order.id
    WHERE id = v_shipping_quote_id
      AND consumed_at IS NULL
      AND order_id IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'SHIPPING_CHANGED: Falha ao consumir a cotação de frete.';
    END IF;
  END IF;

  -- 11. Inserir order_items, decrementar estoque SEM duplo decremento e registrar stock_movements
  FOR v_consolidated IN
    SELECT
      (item->>'product_id')::UUID AS product_id,
      NULLIF(btrim(COALESCE(item->>'variant_id', '')), '')::UUID AS variant_id,
      SUM((item->>'quantity')::INTEGER)::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY
      (item->>'product_id')::UUID,
      NULLIF(btrim(COALESCE(item->>'variant_id', '')), '')::UUID
    ORDER BY
      (item->>'product_id')::UUID ASC,
      NULLIF(btrim(COALESCE(item->>'variant_id', '')), '')::UUID ASC NULLS FIRST
  LOOP
    SELECT name, price
    INTO v_prod_name, v_prod_price
    FROM public.products
    WHERE id = v_consolidated.product_id;

    IF v_consolidated.variant_id IS NOT NULL THEN
      SELECT name, price
      INTO v_var_name, v_var_price
      FROM public.product_variants
      WHERE id = v_consolidated.variant_id;

      v_effective_name  := v_prod_name || ' (' || v_var_name || ')';
      v_effective_price := v_var_price;
      v_item_total      := ROUND(v_var_price * v_consolidated.total_qty, 2);

      -- Decrementar SOMENTE product_variants.stock_quantity
      UPDATE public.product_variants
      SET stock_quantity = stock_quantity - v_consolidated.total_qty,
          updated_at = NOW()
      WHERE id = v_consolidated.variant_id;
    ELSE
      v_var_name        := NULL;
      v_effective_name  := v_prod_name;
      v_effective_price := v_prod_price;
      v_item_total      := ROUND(v_prod_price * v_consolidated.total_qty, 2);

      -- Decrementar SOMENTE products.stock_quantity
      UPDATE public.products
      SET stock_quantity = stock_quantity - v_consolidated.total_qty,
          updated_at = NOW()
      WHERE id = v_consolidated.product_id;
    END IF;

    INSERT INTO public.order_items (
      order_id,
      product_id,
      variant_id,
      variant_name,
      product_name,
      product_price,
      quantity,
      total_price
    ) VALUES (
      v_created_order.id,
      v_consolidated.product_id,
      v_consolidated.variant_id,
      v_var_name,
      v_effective_name,
      v_effective_price,
      v_consolidated.total_qty,
      v_item_total
    );

    INSERT INTO public.stock_movements (
      product_id,
      variant_id,
      quantity,
      movement_type,
      reason,
      reference,
      performed_by
    ) VALUES (
      v_consolidated.product_id,
      v_consolidated.variant_id,
      v_consolidated.total_qty,
      'out',
      'Pedido #' || UPPER(SUBSTRING(v_created_order.id::TEXT FROM 1 FOR 8)) || COALESCE(' - ' || v_var_name, ''),
      v_created_order.id::TEXT,
      p_user_id
    );
  END LOOP;

  SELECT COALESCE(jsonb_agg(to_jsonb(oi) ORDER BY oi.product_name ASC, oi.id ASC), '[]'::jsonb)
  INTO v_order_items_json
  FROM public.order_items oi
  WHERE oi.order_id = v_created_order.id;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent_replay', false,
    'order', to_jsonb(v_created_order),
    'items', v_order_items_json
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_ecommerce_order_atomic(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, UUID, TEXT, TEXT, DECIMAL, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_ecommerce_order_atomic(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, UUID, TEXT, TEXT, DECIMAL, TEXT, TEXT
) TO service_role;


-- ------------------------------------------------------------------------------
-- 9. Corrigir admin_update_order_status e admin_create_pos_order
--    - set_config('saturno.bypass_stock_trigger', 'true', true)
--    - Bloqueio determinístico com ORDER BY
--    - Sem duplo decremento ou dupla devolução de variações
--    - Preserva contrato de API/retorno do PDV e admin
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_order_status(
  p_order_id   UUID,
  p_new_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current_status    TEXT;
  v_item              RECORD;
  v_lock_row          RECORD;
  v_already_restocked BOOLEAN := false;
  v_admin_id          UUID;
  v_items_count       INTEGER := 0;
  v_total_units       INTEGER := 0;
BEGIN
  -- 1. Validar que o usuário é administrador
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acesso negado: apenas administradores podem alterar o status de pedidos.';
  END IF;

  v_admin_id := auth.uid();

  -- 2. Validar que o status é um dos permitidos
  IF p_new_status IS NULL OR p_new_status NOT IN ('pending', 'confirmed', 'preparing', 'shipped', 'delivered', 'cancelled') THEN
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

  -- Idempotência: pedido já cancelado não reprocessa devolução
  IF v_current_status = 'cancelled' AND p_new_status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'success', true,
      'message', 'Pedido já estava cancelado. Nenhuma alteração de estoque foi duplicada.',
      'status', 'cancelled',
      'restocked', false,
      'items_count', 0,
      'total_units', 0
    );
  END IF;

  -- 4. Processamento de cancelamento com devolução de estoque
  IF p_new_status = 'cancelled' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.stock_movements
      WHERE reference = p_order_id::TEXT
        AND movement_type = 'in'
        AND reason = 'Devolução de estoque - pedido cancelado'
    ) INTO v_already_restocked;

    IF NOT v_already_restocked THEN
      PERFORM set_config('saturno.bypass_stock_trigger', 'true', true);

      -- Travar produtos simples em ordem determinística (ORDER BY product_id ASC)
      FOR v_lock_row IN
        SELECT DISTINCT product_id
        FROM public.order_items
        WHERE order_id = p_order_id
          AND variant_id IS NULL
        ORDER BY product_id ASC
      LOOP
        PERFORM 1 FROM public.products WHERE id = v_lock_row.product_id FOR UPDATE;
      END LOOP;

      -- Travar variações em ordem determinística (ORDER BY variant_id ASC)
      FOR v_lock_row IN
        SELECT DISTINCT variant_id
        FROM public.order_items
        WHERE order_id = p_order_id
          AND variant_id IS NOT NULL
        ORDER BY variant_id ASC
      LOOP
        PERFORM 1 FROM public.product_variants WHERE id = v_lock_row.variant_id FOR UPDATE;
      END LOOP;

      -- Devolver estoque de cada item em ordem determinística
      FOR v_item IN
        SELECT product_id, variant_id, quantity
        FROM public.order_items
        WHERE order_id = p_order_id
        ORDER BY product_id ASC, variant_id ASC NULLS FIRST, id ASC
      LOOP
        IF v_item.variant_id IS NOT NULL THEN
          -- Devolver SOMENTE para product_variants.stock_quantity
          UPDATE public.product_variants
          SET stock_quantity = stock_quantity + v_item.quantity,
              updated_at = NOW()
          WHERE id = v_item.variant_id;
        ELSE
          -- Devolver SOMENTE para products.stock_quantity
          UPDATE public.products
          SET stock_quantity = stock_quantity + v_item.quantity,
              updated_at = NOW()
          WHERE id = v_item.product_id;
        END IF;

        INSERT INTO public.stock_movements (
          product_id,
          variant_id,
          quantity,
          movement_type,
          reason,
          reference,
          performed_by
        ) VALUES (
          v_item.product_id,
          v_item.variant_id,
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


CREATE OR REPLACE FUNCTION public.admin_create_pos_order(
  p_items          JSONB,
  p_payment_method TEXT,
  p_customer_name  TEXT DEFAULT NULL,
  p_customer_phone TEXT DEFAULT NULL,
  p_customer_id    UUID DEFAULT NULL,
  p_customer_note  TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

  v_admin_id        UUID;
  v_raw_item        JSONB;
  v_raw_product_id  TEXT;
  v_raw_variant_id  TEXT;
  v_raw_qty_text    TEXT;
  v_prod_lock       RECORD;
  v_var_lock        RECORD;
  v_consolidated    RECORD;
  v_current_stock   INTEGER;
  v_prod_name       TEXT;
  v_prod_price      DECIMAL(10, 2);
  v_prod_is_active  BOOLEAN;
  v_var_product_id  UUID;
  v_var_name        TEXT;
  v_var_price       DECIMAL(10, 2);
  v_var_stock       INTEGER;
  v_var_is_active   BOOLEAN;
  v_effective_name  TEXT;
  v_effective_price DECIMAL(10, 2);
  v_subtotal        DECIMAL(10, 2) := 0;
  v_item_total      DECIMAL(10, 2);
  v_order_id        UUID;
  v_created_at      TIMESTAMPTZ;
  v_items_count     INTEGER := 0;
  v_profile_name    TEXT;
  v_profile_phone   TEXT;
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

  FOR v_raw_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_raw_product_id := NULLIF(TRIM(COALESCE(v_raw_item->>'product_id', '')), '');
    IF v_raw_product_id IS NULL OR v_raw_product_id !~ c_uuid_regex THEN
      RAISE EXCEPTION 'Item inválido: product_id é obrigatório em todos os itens.';
    END IF;

    v_raw_variant_id := NULLIF(TRIM(COALESCE(v_raw_item->>'variant_id', '')), '');
    IF v_raw_variant_id IS NOT NULL AND v_raw_variant_id !~ c_uuid_regex THEN
      RAISE EXCEPTION 'Item inválido: variant_id inválido.';
    END IF;

    v_raw_qty_text := NULLIF(TRIM(COALESCE(v_raw_item->>'quantity', '')), '');
    IF v_raw_qty_text IS NULL OR v_raw_qty_text !~ '^[0-9]+$' OR length(v_raw_qty_text) > 9 OR v_raw_qty_text::INTEGER <= 0 THEN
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

  -- 5. Travar products em ORDER BY product_id ASC FOR UPDATE, depois product_variants em ORDER BY variant_id ASC FOR UPDATE
  FOR v_prod_lock IN
    SELECT DISTINCT (item->>'product_id')::UUID AS product_id
    FROM jsonb_array_elements(p_items) AS item
    ORDER BY (item->>'product_id')::UUID ASC
  LOOP
    SELECT name, is_active
    INTO v_prod_name, v_prod_is_active
    FROM public.products
    WHERE id = v_prod_lock.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Produto com ID % não foi encontrado.', v_prod_lock.product_id;
    END IF;

    IF NOT v_prod_is_active THEN
      RAISE EXCEPTION 'O produto "%" está inativo e não pode ser vendido.', v_prod_name;
    END IF;
  END LOOP;

  FOR v_var_lock IN
    SELECT DISTINCT NULLIF(TRIM(item->>'variant_id'), '')::UUID AS variant_id
    FROM jsonb_array_elements(p_items) AS item
    WHERE NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '') IS NOT NULL
    ORDER BY NULLIF(TRIM(item->>'variant_id'), '')::UUID ASC
  LOOP
    SELECT product_id, name, is_active
    INTO v_var_product_id, v_var_name, v_var_is_active
    FROM public.product_variants
    WHERE id = v_var_lock.variant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variação com ID % não encontrada.', v_var_lock.variant_id;
    END IF;

    IF NOT v_var_is_active THEN
      RAISE EXCEPTION 'A variação "%" está inativa.', v_var_name;
    END IF;
  END LOOP;

  -- 6. Consolidar por (product_id, variant_id), validar estoque e calcular subtotal confiável
  FOR v_consolidated IN
    SELECT
      (item->>'product_id')::UUID AS product_id,
      NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '')::UUID AS variant_id,
      SUM((item->>'quantity')::INTEGER)::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY
      (item->>'product_id')::UUID,
      NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '')::UUID
    ORDER BY
      (item->>'product_id')::UUID ASC,
      NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '')::UUID ASC NULLS FIRST
  LOOP
    IF v_consolidated.total_qty <= 0 THEN
      RAISE EXCEPTION 'Quantidade consolidada inválida: deve ser maior que zero.';
    END IF;

    SELECT name, price, stock_quantity
    INTO v_prod_name, v_prod_price, v_current_stock
    FROM public.products
    WHERE id = v_consolidated.product_id;

    IF v_consolidated.variant_id IS NOT NULL THEN
      SELECT product_id, name, price, stock_quantity
      INTO v_var_product_id, v_var_name, v_var_price, v_var_stock
      FROM public.product_variants
      WHERE id = v_consolidated.variant_id;

      IF v_var_product_id IS DISTINCT FROM v_consolidated.product_id THEN
        RAISE EXCEPTION 'Variação não encontrada para o produto "%".', v_prod_name;
      END IF;

      IF v_var_stock < v_consolidated.total_qty THEN
        RAISE EXCEPTION 'Estoque insuficiente para a variação "%" de "%". Disponível: %, Solicitado: %.',
          v_var_name, v_prod_name, v_var_stock, v_consolidated.total_qty;
      END IF;

      v_item_total := ROUND(v_var_price * v_consolidated.total_qty, 2);
    ELSE
      IF v_current_stock < v_consolidated.total_qty THEN
        RAISE EXCEPTION 'Estoque insuficiente para "%". Disponível: %, Solicitado: %.',
          v_prod_name, v_current_stock, v_consolidated.total_qty;
      END IF;

      v_item_total := ROUND(v_prod_price * v_consolidated.total_qty, 2);
    END IF;

    v_subtotal    := v_subtotal + v_item_total;
    v_items_count := v_items_count + 1;
  END LOOP;

  -- 7. Ativar bypass transacional local do trigger de estoque
  PERFORM set_config('saturno.bypass_stock_trigger', 'true', true);

  -- 8. Inserir pedido no banco com origin = 'pos'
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

  -- 9. Inserir order_items (com variant_id e variant_name), decrementar estoque SEM duplo decremento e registrar stock_movements
  FOR v_consolidated IN
    SELECT
      (item->>'product_id')::UUID AS product_id,
      NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '')::UUID AS variant_id,
      SUM((item->>'quantity')::INTEGER)::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS item
    GROUP BY
      (item->>'product_id')::UUID,
      NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '')::UUID
    ORDER BY
      (item->>'product_id')::UUID ASC,
      NULLIF(TRIM(COALESCE(item->>'variant_id', '')), '')::UUID ASC NULLS FIRST
  LOOP
    SELECT name, price
    INTO v_prod_name, v_prod_price
    FROM public.products
    WHERE id = v_consolidated.product_id;

    IF v_consolidated.variant_id IS NOT NULL THEN
      SELECT name, price
      INTO v_var_name, v_var_price
      FROM public.product_variants
      WHERE id = v_consolidated.variant_id;

      v_effective_name  := v_prod_name || ' (' || v_var_name || ')';
      v_effective_price := v_var_price;
      v_item_total      := ROUND(v_var_price * v_consolidated.total_qty, 2);

      -- Decrementar SOMENTE product_variants.stock_quantity (sem duplo decremento em products)
      UPDATE public.product_variants
      SET stock_quantity = stock_quantity - v_consolidated.total_qty,
          updated_at = NOW()
      WHERE id = v_consolidated.variant_id;
    ELSE
      v_var_name        := NULL;
      v_effective_name  := v_prod_name;
      v_effective_price := v_prod_price;
      v_item_total      := ROUND(v_prod_price * v_consolidated.total_qty, 2);

      -- Decrementar SOMENTE products.stock_quantity
      UPDATE public.products
      SET stock_quantity = stock_quantity - v_consolidated.total_qty,
          updated_at = NOW()
      WHERE id = v_consolidated.product_id;
    END IF;

    INSERT INTO public.order_items (
      order_id,
      product_id,
      variant_id,
      variant_name,
      product_name,
      product_price,
      quantity,
      total_price
    ) VALUES (
      v_order_id,
      v_consolidated.product_id,
      v_consolidated.variant_id,
      v_var_name,
      v_effective_name,
      v_effective_price,
      v_consolidated.total_qty,
      v_item_total
    );

    INSERT INTO public.stock_movements (
      product_id,
      variant_id,
      quantity,
      movement_type,
      reason,
      reference,
      performed_by
    ) VALUES (
      v_consolidated.product_id,
      v_consolidated.variant_id,
      v_consolidated.total_qty,
      'out',
      'Venda Presencial (PDV) #' || UPPER(SUBSTRING(v_order_id::TEXT FROM 1 FOR 8)) || COALESCE(' - ' || v_var_name, ''),
      v_order_id::TEXT,
      v_admin_id
    );
  END LOOP;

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

REVOKE ALL ON FUNCTION public.admin_create_pos_order(JSONB, TEXT, TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_create_pos_order(JSONB, TEXT, TEXT, TEXT, UUID, TEXT) TO authenticated;

-- Recarregar schema cache do PostgREST
NOTIFY pgrst, 'reload schema';

COMMIT;
