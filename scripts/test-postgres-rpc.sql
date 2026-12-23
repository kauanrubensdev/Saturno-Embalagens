-- ==============================================================================
-- Saturno Embalagens — PostgreSQL Atomic RPC, RLS & Stock Integrity Test Suite
--
-- Usage against an isolated/local Supabase PostgreSQL database with all
-- migrations applied (both Fase 1: 20261222140000_km_based_shipping.sql AND
-- Fase 2: 20261223120000_km_based_shipping_rls_cutover.sql):
--   psql -v ON_ERROR_STOP=1 -f scripts/test-postgres-rpc.sql
--
-- Runs inside a single rolled-back transaction (BEGIN ... ROLLBACK) so no
-- test fixtures persist in the target database.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

-- ==============================================================================
-- 1. Schema, Settings, Constraints & Column Audit
-- ==============================================================================
DO $$
DECLARE
  v_delivery_settings JSONB;
  v_has_dest_coords   BOOLEAN;
BEGIN
  -- Verify shipping_quotes exists and complies with TomTom ToS (no dest coords / raw payloads)
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'shipping_quotes'
      AND column_name IN ('dest_lat', 'dest_lng', 'destination_lat', 'destination_lng', 'raw_payload', 'raw_response', 'provider_payload')
  ) INTO v_has_dest_coords;

  IF v_has_dest_coords THEN
    RAISE EXCEPTION 'TEST_FAILED: shipping_quotes must NOT store destination coordinates or raw payloads.';
  END IF;

  -- Verify delivery_settings is configured for per_km
  SELECT value INTO v_delivery_settings
  FROM public.settings
  WHERE key = 'delivery_settings';

  IF v_delivery_settings IS NULL OR v_delivery_settings->>'pricing_mode' IS DISTINCT FROM 'per_km' THEN
    RAISE EXCEPTION 'TEST_FAILED: settings.delivery_settings pricing_mode must be per_km (got: %).', v_delivery_settings;
  END IF;

  IF (v_delivery_settings->>'price_per_km')::NUMERIC < 0 THEN
    RAISE EXCEPTION 'TEST_FAILED: price_per_km must be >= 0.';
  END IF;

  -- Verify shipping_zones table still exists (preserved for historical orders)
  IF to_regclass('public.shipping_zones') IS NULL THEN
    RAISE EXCEPTION 'TEST_FAILED: public.shipping_zones must remain intact.';
  END IF;

  -- Verify orders_payment_method_check includes stripe_online alongside existing methods
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'orders_payment_method_check'
      AND conrelid = 'public.orders'::regclass
      AND pg_get_constraintdef(oid) LIKE '%stripe_online%'
      AND pg_get_constraintdef(oid) LIKE '%abacate_pix%'
      AND pg_get_constraintdef(oid) LIKE '%cash_on_delivery%'
  ) THEN
    RAISE EXCEPTION 'TEST_FAILED: orders_payment_method_check missing required payment methods.';
  END IF;

  RAISE NOTICE '[PASS] 1. Schema, settings, and constraints audit passed.';
END $$;


-- ==============================================================================
-- 2. End-to-End Functional, RLS, Idempotency, Rollback, Variant & Cleanup Tests
-- ==============================================================================
DO $$
DECLARE
  v_user_a   UUID := gen_random_uuid();
  v_user_b   UUID := gen_random_uuid();
  v_admin_id UUID := gen_random_uuid();

  v_cat_id   UUID := gen_random_uuid();
  v_prod_1   UUID := gen_random_uuid();
  v_prod_2   UUID := gen_random_uuid();
  v_prod_par UUID := gen_random_uuid();
  v_var_id   UUID := gen_random_uuid();
  v_var_2_id UUID := gen_random_uuid();
  v_cart_a   UUID := gen_random_uuid();

  v_addr_a   UUID := gen_random_uuid();
  v_addr_b   UUID := gen_random_uuid();

  v_addr_fp  TEXT := repeat('a', 64);
  v_orig_fp  TEXT := repeat('b', 64);

  v_quote_geo_id       UUID := gen_random_uuid();
  v_quote_expired_id   UUID := gen_random_uuid();
  v_quote_rollback_id  UUID := gen_random_uuid();
  v_quote_idem_id      UUID := gen_random_uuid();
  v_quote_old_exp_id   UUID := gen_random_uuid();
  v_quote_recent_exp_id UUID := gen_random_uuid();
  v_quote_consumed_old_id UUID := gen_random_uuid();

  v_res            JSONB;
  v_order_geo_id   UUID;
  v_order_idem_id  UUID;
  v_order_pickup_id UUID;
  v_order_multi_var_id UUID;
  v_order_pos_id   UUID;
  v_deleted_quotes INTEGER;

  v_err_msg  TEXT;
  v_cnt      INTEGER;
  v_stock    INTEGER;
BEGIN
  -- --------------------------------------------------------------------------
  -- Fixture Setup (runs as postgres inside rolled-back test transaction)
  -- --------------------------------------------------------------------------
  INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at)
  VALUES
    (v_user_a,   'authenticated', 'authenticated', 'pg_test_user_a@saturno.local', '{"name":"Cliente A","phone":"31999990001"}'::jsonb, NOW(), NOW()),
    (v_user_b,   'authenticated', 'authenticated', 'pg_test_user_b@saturno.local', '{"name":"Cliente B","phone":"31999990002"}'::jsonb, NOW(), NOW()),
    (v_admin_id, 'authenticated', 'authenticated', 'pg_test_admin@saturno.local',  '{"name":"Admin Teste","phone":"31999990003"}'::jsonb, NOW(), NOW());

  -- Replace auto-created customer profile for v_admin_id cleanly (without tripping prevent_profile_admin_change UPDATE trigger)
  DELETE FROM public.profiles WHERE id = v_admin_id;
  INSERT INTO public.profiles (id, name, phone, role)
  VALUES (v_admin_id, 'Admin Teste', '31999990003', 'admin');

  INSERT INTO public.categories (id, name, slug, is_active)
  VALUES (v_cat_id, 'Categoria Teste PG', 'cat-teste-pg-' || substr(v_cat_id::text, 1, 8), true);

  INSERT INTO public.products (id, category_id, name, slug, price, stock_quantity, is_active)
  VALUES
    (v_prod_1,   v_cat_id, 'Caixa Teste Simples', 'caixa-teste-1-' || substr(v_prod_1::text, 1, 8),   25.00, 5,   true),
    (v_prod_2,   v_cat_id, 'Caixa Teste Idem',    'caixa-teste-2-' || substr(v_prod_2::text, 1, 8),   15.00, 2,   true),
    (v_prod_par, v_cat_id, 'Caixa Com Variacao',  'caixa-teste-var-' || substr(v_prod_par::text, 1, 8), 10.00, 100, true);

  INSERT INTO public.product_variants (id, product_id, name, price, stock_quantity, is_active, sort_order)
  VALUES
    (v_var_id,   v_prod_par, 'Tamanho P', 12.50, 10, true, 1),
    (v_var_2_id, v_prod_par, 'Tamanho G', 27.80, 6,  true, 2);

  INSERT INTO public.addresses (id, user_id, street, number, neighborhood, city, state, zip_code)
  VALUES
    (v_addr_a, v_user_a, 'Avenida Brasília', '1500', 'São Benedito', 'Santa Luzia', 'MG', '33105-516'),
    (v_addr_b, v_user_b, 'Rua Direita',      '219',  'Centro',       'Santa Luzia', 'MG', '33010-000');

  -- --------------------------------------------------------------------------
  -- Test A: RLS & Privilege Hardening (anon and authenticated blocked)
  -- --------------------------------------------------------------------------
  -- A0. anon cannot SELECT shipping_quotes or execute cleanup/create_ecommerce_order_atomic
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    PERFORM set_config('request.jwt.claims', '{"role":"anon"}'::TEXT, true);
    SET LOCAL ROLE anon;

    PERFORM 1 FROM public.shipping_quotes LIMIT 1;
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: anon must NOT have SELECT on shipping_quotes.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  -- A1. authenticated cannot SELECT shipping_quotes
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    PERFORM 1 FROM public.shipping_quotes LIMIT 1;
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: authenticated must NOT have SELECT on shipping_quotes.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  -- A2. authenticated cannot INSERT directly into public.orders
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    INSERT INTO public.orders (user_id, subtotal, shipping_cost, total, delivery_type, payment_method)
    VALUES (v_user_a, 25.00, 0, 25.00, 'pickup', 'cash_on_delivery');
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: authenticated must NOT INSERT directly into public.orders.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  -- A2b. authenticated cannot INSERT directly into public.order_items or public.stock_movements
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    INSERT INTO public.order_items (order_id, product_id, product_name, product_price, quantity, total_price)
    VALUES (gen_random_uuid(), v_prod_1, 'Fake', 1.00, 1, 1.00);
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: authenticated must NOT INSERT directly into public.order_items.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    INSERT INTO public.stock_movements (product_id, quantity, movement_type, reason)
    VALUES (v_prod_1, 1, 'out', 'Fake');
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: authenticated must NOT INSERT directly into public.stock_movements.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  -- A3. authenticated cannot UPDATE products.stock_quantity directly
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    UPDATE public.products SET stock_quantity = 999 WHERE id = v_prod_1;
    RESET ROLE;
  EXCEPTION
    WHEN insufficient_privilege OR raise_exception THEN
      NULL;
  END;
  RESET ROLE;

  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_1;
  IF v_stock <> 5 THEN
    RAISE EXCEPTION 'TEST_FAILED: authenticated modified products.stock_quantity directly!';
  END IF;

  -- A4. authenticated cannot call create_ecommerce_order_atomic or cleanup_expired_shipping_quotes or decrement_checkout_stock
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    PERFORM public.cleanup_expired_shipping_quotes(10);
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: authenticated must NOT execute cleanup_expired_shipping_quotes.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    PERFORM public.decrement_checkout_stock(v_prod_1, 1, NULL);
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: authenticated must NOT execute decrement_checkout_stock.';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  RESET ROLE;

  -- A5. non-admin cannot execute admin_create_pos_order
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', v_user_a::TEXT, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_a::TEXT, 'role', 'authenticated')::TEXT, true);
    SET LOCAL ROLE authenticated;

    PERFORM public.admin_create_pos_order(
      jsonb_build_array(jsonb_build_object('product_id', v_prod_1, 'quantity', 1)),
      'cash'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: customer must NOT execute admin_create_pos_order.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%Acesso negado%' THEN
        RAISE EXCEPTION 'Unexpected error in A5: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  RAISE NOTICE '[PASS] 2A. RLS & privilege hardening verified.';

  -- --------------------------------------------------------------------------
  -- Test B: R$ 18.70 Preservation (Geoapify 11 km) & Quote Validation
  -- --------------------------------------------------------------------------
  INSERT INTO public.shipping_quotes (
    id, user_id, address_id, address_fingerprint, origin_fingerprint,
    price_per_km, distance_meters, distance_km, shipping_cost, provider, expires_at
  ) VALUES (
    v_quote_geo_id, v_user_a, v_addr_a, v_addr_fp, v_orig_fp,
    1.70, 11000, 11.000, 18.70, 'geoapify', NOW() + INTERVAL '15 minutes'
  );

  -- Quote belonging to user_a cannot be used by user_b
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', '{"role":"service_role"}'::TEXT, true);
    SET LOCAL ROLE service_role;

    PERFORM public.create_ecommerce_order_atomic(
      v_user_b, 'delivery', v_addr_b, NULL, 'abacate_pix',
      'b@saturno.local', 'Cliente B', NULL, NULL,
      jsonb_build_array(jsonb_build_object('product_id', v_prod_1, 'quantity', 1)),
      v_quote_geo_id, v_addr_fp, v_orig_fp, 1.70,
      'pg-key-wrong-user', 'hash-wrong-user'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: foreign quote must fail with QUOTE_FORBIDDEN.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'QUOTE_FORBIDDEN:%' THEN
        RAISE EXCEPTION 'Expected QUOTE_FORBIDDEN, got: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  -- Valid Geoapify R$ 18.70 quote succeeds and preserves exact 18.70 / 11000m / geoapify
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}'::TEXT, true);
  SET LOCAL ROLE service_role;

  v_res := public.create_ecommerce_order_atomic(
    v_user_a, 'delivery', v_addr_a, NULL, 'stripe_online',
    'a@saturno.local', 'Cliente A', '31999990001', 'Entregar no portão',
    jsonb_build_array(jsonb_build_object('product_id', v_prod_1, 'quantity', 2)),
    v_quote_geo_id, v_addr_fp, v_orig_fp, 1.70,
    'pg-key-geo-1870', 'hash-geo-1870'
  );
  RESET ROLE;

  IF (v_res->>'success')::BOOLEAN IS NOT TRUE OR (v_res->>'idempotent_replay')::BOOLEAN IS NOT FALSE THEN
    RAISE EXCEPTION 'TEST_FAILED: expected fresh order creation for R$18.70 quote, got: %', v_res;
  END IF;

  v_order_geo_id := (v_res->'order'->>'id')::UUID;
  IF (v_res->'order'->>'shipping_cost')::NUMERIC <> 18.70
     OR (v_res->'order'->>'shipping_distance_meters')::INTEGER <> 11000
     OR (v_res->'order'->>'shipping_provider') IS DISTINCT FROM 'geoapify'
     OR (v_res->'order'->>'subtotal')::NUMERIC <> 50.00
     OR (v_res->'order'->>'total')::NUMERIC <> 68.70
     OR (v_res->'order'->>'payment_method') IS DISTINCT FROM 'stripe_online'
  THEN
    RAISE EXCEPTION 'TEST_FAILED: order did not preserve R$ 18.70 Geoapify quote: %', v_res->'order';
  END IF;

  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_1;
  IF v_stock <> 3 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected v_prod_1 stock=3 after buying 2, got %', v_stock;
  END IF;

  -- Consumed quote cannot be reused with a new idempotency key
  BEGIN
    SET LOCAL ROLE service_role;
    PERFORM public.create_ecommerce_order_atomic(
      v_user_a, 'delivery', v_addr_a, NULL, 'abacate_pix',
      'a@saturno.local', 'Cliente A', NULL, NULL,
      jsonb_build_array(jsonb_build_object('product_id', v_prod_1, 'quantity', 1)),
      v_quote_geo_id, v_addr_fp, v_orig_fp, 1.70,
      'pg-key-reused-consumed-quote', 'hash-reused-consumed-quote'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: consumed quote must be rejected.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'SHIPPING_CHANGED:%' THEN
        RAISE EXCEPTION 'Expected SHIPPING_CHANGED for consumed quote, got: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  -- Expired quote rejection
  INSERT INTO public.shipping_quotes (
    id, user_id, address_id, address_fingerprint, origin_fingerprint,
    price_per_km, distance_meters, distance_km, shipping_cost, provider, expires_at
  ) VALUES (
    v_quote_expired_id, v_user_a, v_addr_a, v_addr_fp, v_orig_fp,
    1.70, 10000, 10.000, 17.00, 'tomtom', NOW() - INTERVAL '1 minute'
  );

  BEGIN
    SET LOCAL ROLE service_role;
    PERFORM public.create_ecommerce_order_atomic(
      v_user_a, 'delivery', v_addr_a, NULL, 'abacate_pix',
      'a@saturno.local', 'Cliente A', NULL, NULL,
      jsonb_build_array(jsonb_build_object('product_id', v_prod_1, 'quantity', 1)),
      v_quote_expired_id, v_addr_fp, v_orig_fp, 1.70,
      'pg-key-expired-quote', 'hash-expired-quote'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: expired quote must be rejected.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'SHIPPING_CHANGED:%' THEN
        RAISE EXCEPTION 'Expected SHIPPING_CHANGED for expired quote, got: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  RAISE NOTICE '[PASS] 2B. Geoapify R$ 18.70 preservation & quote validations verified.';

  -- --------------------------------------------------------------------------
  -- Test C: Idempotency Replay (stock=0 & quote consumed) + Conflict
  -- --------------------------------------------------------------------------
  INSERT INTO public.shipping_quotes (
    id, user_id, address_id, address_fingerprint, origin_fingerprint,
    price_per_km, distance_meters, distance_km, shipping_cost, provider, expires_at
  ) VALUES (
    v_quote_idem_id, v_user_a, v_addr_a, v_addr_fp, v_orig_fp,
    1.70, 10000, 10.000, 17.00, 'tomtom', NOW() + INTERVAL '15 minutes'
  );

  SET LOCAL ROLE service_role;
  v_res := public.create_ecommerce_order_atomic(
    v_user_a, 'delivery', v_addr_a, NULL, 'abacate_pix',
    'a@saturno.local', 'Cliente A', NULL, NULL,
    jsonb_build_array(jsonb_build_object('product_id', v_prod_2, 'quantity', 2)),
    v_quote_idem_id, v_addr_fp, v_orig_fp, 1.70,
    'pg-key-idem-replay', 'hash-idem-replay'
  );
  RESET ROLE;

  v_order_idem_id := (v_res->'order'->>'id')::UUID;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_2;
  IF v_stock <> 0 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected v_prod_2 stock=0, got %', v_stock;
  END IF;

  -- Replay same idempotency_key + payload_hash even though stock=0 and quote is consumed!
  SET LOCAL ROLE service_role;
  v_res := public.create_ecommerce_order_atomic(
    v_user_a, 'delivery', v_addr_a, NULL, 'abacate_pix',
    'a@saturno.local', 'Cliente A', NULL, NULL,
    jsonb_build_array(jsonb_build_object('product_id', v_prod_2, 'quantity', 2)),
    v_quote_idem_id, v_addr_fp, v_orig_fp, 1.70,
    'pg-key-idem-replay', 'hash-idem-replay'
  );
  RESET ROLE;

  IF (v_res->>'idempotent_replay')::BOOLEAN IS NOT TRUE
     OR (v_res->'order'->>'id')::UUID <> v_order_idem_id
  THEN
    RAISE EXCEPTION 'TEST_FAILED: idempotent replay did not return existing order: %', v_res;
  END IF;

  -- Same key + different hash -> IDEMPOTENCY_CONFLICT
  BEGIN
    SET LOCAL ROLE service_role;
    PERFORM public.create_ecommerce_order_atomic(
      v_user_a, 'delivery', v_addr_a, NULL, 'abacate_pix',
      'a@saturno.local', 'Cliente A', NULL, NULL,
      jsonb_build_array(jsonb_build_object('product_id', v_prod_2, 'quantity', 1)),
      v_quote_idem_id, v_addr_fp, v_orig_fp, 1.70,
      'pg-key-idem-replay', 'hash-DIFFERENT'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: idempotency conflict must raise exception.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'IDEMPOTENCY_CONFLICT:%' THEN
        RAISE EXCEPTION 'Expected IDEMPOTENCY_CONFLICT, got: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  RAISE NOTICE '[PASS] 2C. Idempotency replay (stock=0, quote consumed) & conflict verified.';

  -- --------------------------------------------------------------------------
  -- Test D: 2nd Item Failure -> Full Rollback (order, item1, stock, quote)
  -- --------------------------------------------------------------------------
  INSERT INTO public.shipping_quotes (
    id, user_id, address_id, address_fingerprint, origin_fingerprint,
    price_per_km, distance_meters, distance_km, shipping_cost, provider, expires_at
  ) VALUES (
    v_quote_rollback_id, v_user_a, v_addr_a, v_addr_fp, v_orig_fp,
    1.70, 5000, 5.000, 8.50, 'tomtom', NOW() + INTERVAL '15 minutes'
  );

  BEGIN
    SET LOCAL ROLE service_role;
    PERFORM public.create_ecommerce_order_atomic(
      v_user_a, 'delivery', v_addr_a, NULL, 'abacate_pix',
      'a@saturno.local', 'Cliente A', NULL, NULL,
      jsonb_build_array(
        jsonb_build_object('product_id', v_prod_1, 'quantity', 2), -- stock=3 (OK)
        jsonb_build_object('product_id', v_prod_par, 'variant_id', v_var_id, 'quantity', 99) -- stock=10 (FAILS)
      ),
      v_quote_rollback_id, v_addr_fp, v_orig_fp, 1.70,
      'pg-key-2nd-fail', 'hash-2nd-fail'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: 2nd item insufficient stock must fail.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'INSUFFICIENT_STOCK:%' THEN
        RAISE EXCEPTION 'Expected INSUFFICIENT_STOCK, got: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  -- Verify complete rollback: no order, v_prod_1 stock still 3, v_var_id stock still 10, quote still unconsumed
  SELECT COUNT(*) INTO v_cnt FROM public.orders WHERE user_id = v_user_a AND idempotency_key = 'pg-key-2nd-fail';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_FAILED: partial order persisted after 2nd item failure!';
  END IF;

  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_1;
  IF v_stock <> 3 THEN
    RAISE EXCEPTION 'TEST_FAILED: item 1 stock not rolled back (expected 3, got %)', v_stock;
  END IF;

  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 10 THEN
    RAISE EXCEPTION 'TEST_FAILED: variant stock changed after rollback (expected 10, got %)', v_stock;
  END IF;

  SELECT COUNT(*) INTO v_cnt
  FROM public.shipping_quotes
  WHERE id = v_quote_rollback_id AND consumed_at IS NULL AND order_id IS NULL;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_FAILED: quote was not rolled back cleanly!';
  END IF;

  RAISE NOTICE '[PASS] 2D. 2nd item failure full rollback verified.';

  -- --------------------------------------------------------------------------
  -- Test E: Pickup + Variant Order + Cancellation Restock (No Double Decrement/Restock)
  -- --------------------------------------------------------------------------
  SET LOCAL ROLE service_role;
  v_res := public.create_ecommerce_order_atomic(
    v_user_a, 'pickup', NULL, 'Rua Urupema, 150, Santa Luzia - MG', 'cash_on_delivery',
    'a@saturno.local', 'Cliente A', NULL, NULL,
    jsonb_build_array(jsonb_build_object('product_id', v_prod_par, 'variant_id', v_var_id, 'quantity', 3)),
    NULL, NULL, NULL, NULL,
    'pg-key-pickup-variant', 'hash-pickup-variant'
  );
  RESET ROLE;

  v_order_pickup_id := (v_res->'order'->>'id')::UUID;
  IF (v_res->'order'->>'shipping_cost')::NUMERIC <> 0
     OR (v_res->'order'->>'shipping_provider') IS DISTINCT FROM 'pickup'
     OR (v_res->'order'->>'subtotal')::NUMERIC <> 37.50
     OR (v_res->'order'->>'total')::NUMERIC <> 37.50
  THEN
    RAISE EXCEPTION 'TEST_FAILED: pickup variant order totals incorrect: %', v_res->'order';
  END IF;

  -- Variant decremented (10 -> 7), parent product untouched (still 100!)
  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 7 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected variant stock=7, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_par;
  IF v_stock <> 100 THEN
    RAISE EXCEPTION 'TEST_FAILED: parent product stock double-decremented! Expected 100, got %', v_stock;
  END IF;

  -- Admin cancels order -> restocks variant once (7 -> 10), parent product stays 100
  PERFORM set_config('request.jwt.claim.sub', v_admin_id::TEXT, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin_id::TEXT, 'role', 'authenticated')::TEXT, true);
  SET LOCAL ROLE authenticated;

  v_res := public.admin_update_order_status(v_order_pickup_id, 'cancelled');
  IF (v_res->>'restocked')::BOOLEAN IS NOT TRUE OR (v_res->>'total_units')::INTEGER <> 3 THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: expected restocked=true, total_units=3, got: %', v_res;
  END IF;

  -- Repeat cancellation -> idempotent, zero extra restock
  v_res := public.admin_update_order_status(v_order_pickup_id, 'cancelled');
  IF (v_res->>'restocked')::BOOLEAN IS NOT FALSE THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: repeat cancel must not restock again: %', v_res;
  END IF;
  RESET ROLE;

  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 10 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected variant stock=10 after cancel, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_par;
  IF v_stock <> 100 THEN
    RAISE EXCEPTION 'TEST_FAILED: parent product stock changed on variant cancel! Expected 100, got %', v_stock;
  END IF;

  SELECT COUNT(*) INTO v_cnt
  FROM public.stock_movements
  WHERE reference = v_order_pickup_id::TEXT AND movement_type = 'in' AND variant_id = v_var_id;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected exactly 1 restock movement for variant, got %', v_cnt;
  END IF;

  RAISE NOTICE '[PASS] 2E. Free pickup, variant no-double-decrement, and idempotent variant cancellation verified.';

  -- --------------------------------------------------------------------------
  -- Test F: admin_create_pos_order with Variant Consolidation & Cancellation
  -- --------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claim.sub', v_admin_id::TEXT, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin_id::TEXT, 'role', 'authenticated')::TEXT, true);
  SET LOCAL ROLE authenticated;

  v_res := public.admin_create_pos_order(
    jsonb_build_array(
      jsonb_build_object('product_id', v_prod_par, 'variant_id', v_var_id, 'quantity', 1),
      jsonb_build_object('product_id', v_prod_par, 'variant_id', v_var_id, 'quantity', 2),
      jsonb_build_object('product_id', v_prod_1,   'quantity', 1)
    ),
    'pix_pos',
    'Cliente Balcão',
    '31988887777',
    NULL,
    'Venda presencial teste'
  );
  RESET ROLE;

  v_order_pos_id := (v_res->>'order_id')::UUID;
  IF (v_res->>'origin') IS DISTINCT FROM 'pos'
     OR (v_res->>'subtotal')::NUMERIC <> 62.50 -- (3 * 12.50) + (1 * 25.00)
     OR (v_res->>'items_count')::INTEGER <> 2
  THEN
    RAISE EXCEPTION 'TEST_FAILED: POS order response unexpected: %', v_res;
  END IF;

  -- Variant 10 -> 7, parent product still 100, simple product 3 -> 2
  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 7 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS variant stock expected 7, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_par;
  IF v_stock <> 100 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS parent product stock double-decremented! Expected 100, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_1;
  IF v_stock <> 2 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS simple product stock expected 2, got %', v_stock;
  END IF;

  -- Cancel POS order and verify restock
  PERFORM set_config('request.jwt.claim.sub', v_admin_id::TEXT, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin_id::TEXT, 'role', 'authenticated')::TEXT, true);
  SET LOCAL ROLE authenticated;

  v_res := public.admin_update_order_status(v_order_pos_id, 'cancelled');
  RESET ROLE;

  IF (v_res->>'restocked')::BOOLEAN IS NOT TRUE OR (v_res->>'total_units')::INTEGER <> 4 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS cancel restock mismatch: %', v_res;
  END IF;

  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 10 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS cancel variant stock expected 10, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_par;
  IF v_stock <> 100 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS cancel parent product stock expected 100, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_1;
  IF v_stock <> 3 THEN
    RAISE EXCEPTION 'TEST_FAILED: POS cancel simple product stock expected 3, got %', v_stock;
  END IF;

  RAISE NOTICE '[PASS] 2F. admin_create_pos_order with variants & cancellation verified.';

  -- --------------------------------------------------------------------------
  -- Test G: cleanup_expired_shipping_quotes (deletes only unconsumed > 1h)
  -- --------------------------------------------------------------------------
  INSERT INTO public.shipping_quotes (
    id, user_id, address_id, address_fingerprint, origin_fingerprint,
    price_per_km, distance_meters, distance_km, shipping_cost, provider, expires_at
  ) VALUES
    (v_quote_old_exp_id,    v_user_a, v_addr_a, v_addr_fp, v_orig_fp, 1.70, 5000, 5.000, 8.50, 'tomtom', NOW() - INTERVAL '2 hours'),
    (v_quote_recent_exp_id, v_user_a, v_addr_a, v_addr_fp, v_orig_fp, 1.70, 5000, 5.000, 8.50, 'tomtom', NOW() - INTERVAL '10 minutes');

  INSERT INTO public.shipping_quotes (
    id, user_id, address_id, address_fingerprint, origin_fingerprint,
    price_per_km, distance_meters, distance_km, shipping_cost, provider,
    expires_at, consumed_at, order_id
  ) VALUES (
    v_quote_consumed_old_id, v_user_a, v_addr_a, v_addr_fp, v_orig_fp,
    1.70, 5000, 5.000, 8.50, 'tomtom',
    NOW() - INTERVAL '3 hours', NOW() - INTERVAL '3 hours 10 minutes', v_order_pickup_id
  );

  SET LOCAL ROLE service_role;
  v_deleted_quotes := public.cleanup_expired_shipping_quotes(500);
  RESET ROLE;

  IF v_deleted_quotes < 1 THEN
    RAISE EXCEPTION 'TEST_FAILED: cleanup_expired_shipping_quotes should have deleted at least 1 quote.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.shipping_quotes WHERE id = v_quote_old_exp_id) THEN
    RAISE EXCEPTION 'TEST_FAILED: unconsumed quote expired > 1h should have been deleted.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.shipping_quotes WHERE id = v_quote_recent_exp_id) THEN
    RAISE EXCEPTION 'TEST_FAILED: unconsumed quote expired only 10m ago should NOT be deleted yet.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.shipping_quotes WHERE id = v_quote_consumed_old_id) THEN
    RAISE EXCEPTION 'TEST_FAILED: consumed quote linked to an order must NEVER be deleted.';
  END IF;

  RAISE NOTICE '[PASS] 2G. cleanup_expired_shipping_quotes verified.';

  -- --------------------------------------------------------------------------
  -- Test H: Two Distinct Variants of Same Product, Independent Stock/Price,
  --         Single Restock on Cancel, & VARIANT_REQUIRED Base-Price Guard
  -- --------------------------------------------------------------------------
  -- H1: Base product with active variants MUST reject variant_id = NULL (VARIANT_REQUIRED)
  BEGIN
    SET LOCAL ROLE service_role;
    PERFORM public.create_ecommerce_order_atomic(
      v_user_a, 'pickup', NULL, 'Rua Urupema, 150, Santa Luzia - MG', 'abacate_pix',
      'a@saturno.local', 'Cliente A', NULL, NULL,
      jsonb_build_array(jsonb_build_object('product_id', v_prod_par, 'variant_id', NULL, 'quantity', 1)),
      NULL, NULL, NULL, NULL,
      'pg-key-variant-required-block', 'hash-variant-required-block'
    );
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: product with active variants must reject NULL variant_id.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'VARIANT_REQUIRED:%' THEN
        RAISE EXCEPTION 'Expected VARIANT_REQUIRED, got: %', v_err_msg;
      END IF;
  END;
  RESET ROLE;

  -- H2: Two distinct variants of v_prod_par with independent prices/quantities/stocks
  SET LOCAL ROLE service_role;
  v_res := public.create_ecommerce_order_atomic(
    v_user_a, 'pickup', NULL, 'Rua Urupema, 150, Santa Luzia - MG', 'abacate_pix',
    'a@saturno.local', 'Cliente A', NULL, NULL,
    jsonb_build_array(
      jsonb_build_object('product_id', v_prod_par, 'variant_id', v_var_id,   'quantity', 3),
      jsonb_build_object('product_id', v_prod_par, 'variant_id', v_var_2_id, 'quantity', 2)
    ),
    NULL, NULL, NULL, NULL,
    'pg-key-multi-variant', 'hash-multi-variant'
  );
  RESET ROLE;

  v_order_multi_var_id := (v_res->'order'->>'id')::UUID;
  -- 3 * 12.50 + 2 * 27.80 = 37.50 + 55.60 = 93.10
  IF (v_res->'order'->>'subtotal')::NUMERIC <> 93.10 OR (v_res->'order'->>'total')::NUMERIC <> 93.10 THEN
    RAISE EXCEPTION 'TEST_FAILED: multi-variant subtotal/total mismatch: %', v_res->'order';
  END IF;

  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 7 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected v_var_id stock=7, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_2_id;
  IF v_stock <> 4 THEN
    RAISE EXCEPTION 'TEST_FAILED: expected v_var_2_id stock=4, got %', v_stock;
  END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_par;
  IF v_stock <> 100 THEN
    RAISE EXCEPTION 'TEST_FAILED: parent product stock must remain 100, got %', v_stock;
  END IF;

  -- Cancel multi-variant order -> restocks both variants once, parent remains 100
  PERFORM set_config('request.jwt.claim.sub', v_admin_id::TEXT, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin_id::TEXT, 'role', 'authenticated')::TEXT, true);
  SET LOCAL ROLE authenticated;

  v_res := public.admin_update_order_status(v_order_multi_var_id, 'cancelled');
  IF (v_res->>'restocked')::BOOLEAN IS NOT TRUE OR (v_res->>'total_units')::INTEGER <> 5 THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: expected multi-variant restock total_units=5, got: %', v_res;
  END IF;
  v_res := public.admin_update_order_status(v_order_multi_var_id, 'cancelled');
  IF (v_res->>'restocked')::BOOLEAN IS NOT FALSE THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST_FAILED: repeat cancel of multi-variant order must not restock twice.';
  END IF;
  RESET ROLE;

  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_id;
  IF v_stock <> 10 THEN RAISE EXCEPTION 'TEST_FAILED: v_var_id expected 10, got %', v_stock; END IF;
  SELECT stock_quantity INTO v_stock FROM public.product_variants WHERE id = v_var_2_id;
  IF v_stock <> 6 THEN RAISE EXCEPTION 'TEST_FAILED: v_var_2_id expected 6, got %', v_stock; END IF;
  SELECT stock_quantity INTO v_stock FROM public.products WHERE id = v_prod_par;
  IF v_stock <> 100 THEN RAISE EXCEPTION 'TEST_FAILED: v_prod_par expected 100, got %', v_stock; END IF;

  RAISE NOTICE '[PASS] 2H. Multi-variant pricing, stock, single restock & VARIANT_REQUIRED verified.';

  -- --------------------------------------------------------------------------
  -- Test I: cart_items Multi-Variant Coexistence, NULL Uniqueness & Trigger Guard
  -- --------------------------------------------------------------------------
  INSERT INTO public.cart (id, user_id) VALUES (v_cart_a, v_user_a)
  ON CONFLICT (user_id) DO UPDATE SET updated_at = NOW() RETURNING id INTO v_cart_a;

  -- Legacy NULL row for simple product succeeds; second NULL row for same (cart_id, product_id) fails
  INSERT INTO public.cart_items (cart_id, product_id, variant_id, quantity)
  VALUES (v_cart_a, v_prod_1, NULL, 1);

  BEGIN
    INSERT INTO public.cart_items (cart_id, product_id, variant_id, quantity)
    VALUES (v_cart_a, v_prod_1, NULL, 2);
    RAISE EXCEPTION 'TEST_FAILED: duplicate (cart_id, product_id) with NULL variant_id must be rejected.';
  EXCEPTION
    WHEN unique_violation THEN
      NULL;
  END;

  -- Two distinct variants of the SAME product coexist cleanly in cart_items
  INSERT INTO public.cart_items (cart_id, product_id, variant_id, quantity)
  VALUES
    (v_cart_a, v_prod_par, v_var_id, 2),
    (v_cart_a, v_prod_par, v_var_2_id, 4);

  -- Duplicate of same (cart_id, product_id, variant_id) rejected
  BEGIN
    INSERT INTO public.cart_items (cart_id, product_id, variant_id, quantity)
    VALUES (v_cart_a, v_prod_par, v_var_id, 1);
    RAISE EXCEPTION 'TEST_FAILED: duplicate (cart_id, product_id, variant_id) must be rejected.';
  EXCEPTION
    WHEN unique_violation THEN
      NULL;
  END;

  -- Cross-product variant mismatch rejected by trigger validate_cart_item_variant
  BEGIN
    INSERT INTO public.cart_items (cart_id, product_id, variant_id, quantity)
    VALUES (v_cart_a, v_prod_1, v_var_id, 1);
    RAISE EXCEPTION 'TEST_FAILED: mismatched (product_id, variant_id) must be rejected.';
  EXCEPTION
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT LIKE 'INVALID_CART_VARIANT:%' THEN
        RAISE EXCEPTION 'Expected INVALID_CART_VARIANT, got: %', v_err_msg;
      END IF;
  END;

  RAISE NOTICE '[PASS] 2I. cart_items multi-variant, partial NULL unique indexes & trigger verified.';
  RAISE NOTICE '[PASS] ALL POSTGRESQL RPC & RLS TESTS PASSED SUCCESSFULLY.';
END $$;

ROLLBACK;
