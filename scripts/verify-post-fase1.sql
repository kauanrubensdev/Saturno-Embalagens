-- ==============================================================================
-- Saturno Embalagens — Verificação Somente Leitura PÓS-FASE 1
--
-- Objetivo:
--   Validar a aplicação da Fase 1 (20261222140000_km_based_shipping.sql) antes
--   do deploy das Edge Functions/Frontend e antes do cutover da Fase 2.
--
-- Garantias de segurança:
--   - Envolvido em BEGIN TRANSACTION READ ONLY; ... COMMIT;
--   - Contém exclusivamente consultas SELECT (nenhum comando de escrita/DDL/DCL).
--   - Referencia tabelas/colunas novas de forma segura via pg_catalog /
--     information_schema / to_regclass sem abortar a transação.
-- ==============================================================================

BEGIN TRANSACTION READ ONLY;

-- ------------------------------------------------------------------------------
-- 1. Ambiente PostgreSQL
-- ------------------------------------------------------------------------------
SELECT
  '01_environment' AS check_section,
  version() AS postgres_version,
  current_database() AS database_name,
  current_user AS executed_as,
  NOW() AS inspected_at;

-- ------------------------------------------------------------------------------
-- 2. Presença, RLS e privilégios server-only de shipping_quotes e
--    settings_migration_snapshots
-- ------------------------------------------------------------------------------
WITH server_tables(table_name) AS (
  VALUES
    ('shipping_quotes'),
    ('settings_migration_snapshots')
)
SELECT
  '02a_server_only_tables' AS check_section,
  st.table_name,
  (c.oid IS NOT NULL) AS table_exists,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced,
  (
    SELECT COUNT(*)::integer
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = st.table_name
  ) AS policy_count,
  c.relacl::text AS raw_acl,
  CASE
    WHEN c.oid IS NOT NULL THEN (
      has_table_privilege('public', c.oid, 'SELECT')
      OR has_table_privilege('public', c.oid, 'INSERT')
      OR has_table_privilege('public', c.oid, 'UPDATE')
      OR has_table_privilege('public', c.oid, 'DELETE')
    )
    ELSE NULL
  END AS public_has_any_priv,
  CASE
    WHEN c.oid IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN (
      has_table_privilege('anon', c.oid, 'SELECT')
      OR has_table_privilege('anon', c.oid, 'INSERT')
      OR has_table_privilege('anon', c.oid, 'UPDATE')
      OR has_table_privilege('anon', c.oid, 'DELETE')
    )
    ELSE NULL
  END AS anon_has_any_priv,
  CASE
    WHEN c.oid IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN (
      has_table_privilege('authenticated', c.oid, 'SELECT')
      OR has_table_privilege('authenticated', c.oid, 'INSERT')
      OR has_table_privilege('authenticated', c.oid, 'UPDATE')
      OR has_table_privilege('authenticated', c.oid, 'DELETE')
    )
    ELSE NULL
  END AS authenticated_has_any_priv,
  CASE
    WHEN c.oid IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN (
      has_table_privilege('service_role', c.oid, 'SELECT')
      AND has_table_privilege('service_role', c.oid, 'INSERT')
      AND has_table_privilege('service_role', c.oid, 'UPDATE')
      AND has_table_privilege('service_role', c.oid, 'DELETE')
    )
    ELSE NULL
  END AS service_role_has_all_priv
FROM server_tables st
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = st.table_name AND c.relkind IN ('r', 'p')
ORDER BY st.table_name ASC;

SELECT
  '02b_shipping_quotes_tos_and_schema' AS check_section,
  (to_regclass('public.shipping_quotes') IS NOT NULL) AS shipping_quotes_exists,
  COALESCE(
    (
      SELECT COUNT(*)::integer
      FROM information_schema.columns col
      WHERE col.table_schema = 'public'
        AND col.table_name = 'shipping_quotes'
        AND col.column_name IN (
          'dest_lat', 'dest_lng', 'destination_lat', 'destination_lng',
          'raw_payload', 'raw_response', 'provider_payload'
        )
    ),
    0
  ) AS forbidden_tos_columns_count,
  EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE n.nspname = 'public'
      AND rel.relname = 'shipping_quotes'
      AND con.conname = 'shipping_quotes_consumed_order_chk'
  ) AS has_consumed_order_chk,
  (
    SELECT array_agg(idx_cls.relname::text ORDER BY idx_cls.relname)
    FROM pg_index idx
    JOIN pg_class tbl ON tbl.oid = idx.indrelid
    JOIN pg_namespace n ON n.oid = tbl.relnamespace
    JOIN pg_class idx_cls ON idx_cls.oid = idx.indexrelid
    WHERE n.nspname = 'public'
      AND tbl.relname = 'shipping_quotes'
  ) AS shipping_quotes_indexes;

-- ------------------------------------------------------------------------------
-- 3. Linhas capturadas em settings_migration_snapshots para
--    '20261222140000_km_based_shipping'
-- ------------------------------------------------------------------------------
WITH expected_snapshot_keys(setting_key) AS (
  VALUES
    ('pickup_address'),
    ('delivery_settings')
),
snap_xml AS (
  SELECT
    CASE
      WHEN to_regclass('public.settings_migration_snapshots') IS NOT NULL THEN
        query_to_xml(
          'SELECT migration_version, setting_key, existed, previous_jsonb_type, previous_value::text AS previous_value_text, previous_updated_at, captured_at FROM public.settings_migration_snapshots WHERE migration_version = ''20261222140000_km_based_shipping'' ORDER BY setting_key',
          false, false, ''
        )
      ELSE NULL::xml
    END AS doc
),
snap_rows AS (
  SELECT
    x.migration_version,
    x.setting_key,
    x.existed,
    x.previous_jsonb_type,
    x.previous_value_text,
    x.previous_updated_at,
    x.captured_at
  FROM snap_xml sx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING sx.doc
    COLUMNS
      migration_version   TEXT        PATH 'migration_version',
      setting_key         TEXT        PATH 'setting_key',
      existed             BOOLEAN     PATH 'existed',
      previous_jsonb_type TEXT        PATH 'previous_jsonb_type',
      previous_value_text TEXT        PATH 'previous_value_text',
      previous_updated_at TIMESTAMPTZ PATH 'previous_updated_at',
      captured_at         TIMESTAMPTZ PATH 'captured_at'
  ) AS x
)
SELECT
  '03_settings_migration_snapshots' AS check_section,
  esk.setting_key,
  (sr.setting_key IS NOT NULL) AS snapshot_captured,
  sr.migration_version,
  sr.existed,
  sr.previous_jsonb_type,
  sr.previous_value_text,
  sr.previous_updated_at,
  sr.captured_at
FROM expected_snapshot_keys esk
LEFT JOIN snap_rows sr ON sr.setting_key = esk.setting_key
ORDER BY esk.setting_key ASC;

-- ------------------------------------------------------------------------------
-- 4. Novos valores de public.settings — exporta EXCLUSIVAMENTE pickup_address
--    e delivery_settings (nenhuma outra chave, evitando exposição de
--    configurações sensíveis).
-- ------------------------------------------------------------------------------
WITH expected_keys(setting_key) AS (
  VALUES
    ('pickup_address'),
    ('delivery_settings')
),
settings_xml AS (
  SELECT
    CASE
      WHEN to_regclass('public.settings') IS NOT NULL THEN
        query_to_xml(
          'SELECT key, jsonb_typeof(value) AS jsonb_type, value::text AS value_text, updated_at FROM public.settings WHERE key IN (''pickup_address'', ''delivery_settings'') ORDER BY key',
          false, false, ''
        )
      ELSE NULL::xml
    END AS doc
),
settings_rows AS (
  SELECT x.key, x.jsonb_type, x.value_text, x.updated_at
  FROM settings_xml sx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING sx.doc
    COLUMNS
      key        TEXT        PATH 'key',
      jsonb_type TEXT        PATH 'jsonb_type',
      value_text TEXT        PATH 'value_text',
      updated_at TIMESTAMPTZ PATH 'updated_at'
  ) AS x
)
SELECT
  '04a_settings_dump' AS check_section,
  ek.setting_key,
  (sr.key IS NOT NULL) AS key_exists,
  sr.jsonb_type,
  sr.value_text,
  sr.updated_at
FROM expected_keys ek
LEFT JOIN settings_rows sr ON sr.key = ek.setting_key
ORDER BY ek.setting_key ASC;

WITH parsed_settings AS (
  SELECT
    (
      SELECT (value::text)::jsonb
      FROM (
        SELECT x.value_text AS value
        FROM (
          SELECT CASE WHEN to_regclass('public.settings') IS NOT NULL
            THEN query_to_xml('SELECT value::text AS value_text FROM public.settings WHERE key = ''delivery_settings''', false, false, '')
            ELSE NULL::xml END AS doc
        ) s
        CROSS JOIN LATERAL xmltable('/table/row' PASSING s.doc COLUMNS value_text TEXT PATH 'value_text') x
      ) q
      LIMIT 1
    ) AS delivery_val,
    (
      SELECT (value::text)::jsonb
      FROM (
        SELECT x.value_text AS value
        FROM (
          SELECT CASE WHEN to_regclass('public.settings') IS NOT NULL
            THEN query_to_xml('SELECT value::text AS value_text FROM public.settings WHERE key = ''pickup_address''', false, false, '')
            ELSE NULL::xml END AS doc
        ) s
        CROSS JOIN LATERAL xmltable('/table/row' PASSING s.doc COLUMNS value_text TEXT PATH 'value_text') x
      ) q
      LIMIT 1
    ) AS pickup_val
)
SELECT
  '04b_settings_km_fields' AS check_section,
  delivery_val->>'pricing_mode' AS pricing_mode,
  delivery_val->>'price_per_km' AS price_per_km,
  delivery_val->>'origin_lat' AS origin_lat,
  delivery_val->>'origin_lng' AS origin_lng,
  delivery_val->>'coords_source' AS delivery_coords_source,
  delivery_val->>'delivery_enabled' AS delivery_enabled,
  delivery_val->>'pickup_enabled' AS pickup_enabled,
  delivery_val->>'origin_address' AS origin_address,
  jsonb_typeof(pickup_val) AS pickup_jsonb_type,
  pickup_val->>'lat' AS pickup_lat,
  pickup_val->>'lng' AS pickup_lng,
  pickup_val->>'coords_source' AS pickup_coords_source,
  (
    (delivery_val->>'origin_lat' = '-19.7595' AND delivery_val->>'origin_lng' = '-43.8514')
    OR (jsonb_typeof(pickup_val) = 'object' AND pickup_val->>'lat' = '-19.7595' AND pickup_val->>'lng' = '-43.8514')
  ) AS legacy_wrong_coords_active
FROM parsed_settings;

-- ------------------------------------------------------------------------------
-- 5. cart_items.variant_id, índices parciais e trigger cart_items_validate_variant_trg
-- ------------------------------------------------------------------------------
SELECT
  '05a_cart_items_variant_column_and_fk' AS check_section,
  (
    SELECT data_type || ' (nullable=' || is_nullable || ')'
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'cart_items'
      AND column_name = 'variant_id'
  ) AS variant_id_column,
  EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE n.nspname = 'public'
      AND rel.relname = 'cart_items'
      AND con.conname = 'cart_items_variant_id_fkey'
      AND con.contype = 'f'
  ) AS has_variant_fk,
  (
    SELECT COUNT(*)::integer
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'cart_items'
      AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::text ORDER BY u.ord)
        FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
      ) = ARRAY['cart_id', 'product_id']::text[]
  ) AS legacy_unique_constraints_count,
  (
    SELECT COUNT(*)::integer
    FROM pg_index x
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'cart_items'
      AND x.indisunique = true
      AND NOT x.indisprimary
      AND x.indpred IS NULL
      AND (
        SELECT array_agg(a.attname::text ORDER BY u.ord)
        FROM unnest(x.indkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
      ) = ARRAY['cart_id', 'product_id']::text[]
  ) AS legacy_non_partial_unique_indexes_count;

WITH expected_cart_indexes(index_name) AS (
  VALUES
    ('cart_items_cart_product_null_variant_uidx'),
    ('cart_items_cart_product_variant_uidx'),
    ('cart_items_variant_id_idx')
)
SELECT
  '05b_cart_items_indexes' AS check_section,
  eci.index_name,
  (idx_cls.oid IS NOT NULL) AS index_exists,
  idx.indisunique AS is_unique,
  idx.indisvalid AS is_valid,
  (idx.indpred IS NOT NULL) AS is_partial,
  pg_get_expr(idx.indpred, idx.indrelid) AS partial_predicate,
  pg_get_indexdef(idx.indexrelid) AS index_def
FROM expected_cart_indexes eci
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class idx_cls ON idx_cls.relnamespace = n.oid AND idx_cls.relname = eci.index_name AND idx_cls.relkind = 'i'
LEFT JOIN pg_index idx ON idx.indexrelid = idx_cls.oid
ORDER BY eci.index_name ASC;

SELECT
  '05c_cart_items_trigger' AS check_section,
  (t.oid IS NOT NULL) AS trigger_exists,
  t.tgname AS trigger_name,
  t.tgenabled AS trigger_enabled_mode,
  pg_get_triggerdef(t.oid) AS trigger_def,
  p.proname AS function_name,
  p.proconfig AS function_config
FROM (SELECT 1) dummy
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = 'cart_items'
LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = 'cart_items_validate_variant_trg' AND NOT t.tgisinternal
LEFT JOIN pg_proc p ON p.oid = t.tgfoid;

-- ------------------------------------------------------------------------------
-- 6. Novas colunas e índices em orders, order_items e stock_movements
-- ------------------------------------------------------------------------------
WITH expected_cols(table_name, column_name) AS (
  VALUES
    ('orders', 'shipping_distance_meters'),
    ('orders', 'shipping_distance_km'),
    ('orders', 'shipping_price_per_km'),
    ('orders', 'shipping_provider'),
    ('orders', 'shipping_quote_id'),
    ('orders', 'idempotency_key'),
    ('orders', 'idempotency_payload_hash'),
    ('order_items', 'variant_id'),
    ('order_items', 'variant_name'),
    ('stock_movements', 'variant_id')
)
SELECT
  '06a_new_columns' AS check_section,
  ec.table_name,
  ec.column_name,
  (c.column_name IS NOT NULL) AS column_exists,
  c.data_type,
  c.is_nullable
FROM expected_cols ec
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = ec.table_name
 AND c.column_name = ec.column_name
ORDER BY ec.table_name ASC, ec.column_name ASC;

WITH expected_indexes(table_name, index_name) AS (
  VALUES
    ('orders', 'orders_user_idempotency_key_uidx'),
    ('orders', 'orders_shipping_quote_id_uidx'),
    ('order_items', 'order_items_variant_id_idx'),
    ('stock_movements', 'stock_movements_variant_id_idx')
)
SELECT
  '06b_new_indexes' AS check_section,
  ei.table_name,
  ei.index_name,
  (idx_cls.oid IS NOT NULL) AS index_exists,
  idx.indisunique AS is_unique,
  idx.indisvalid AS is_valid,
  pg_get_indexdef(idx.indexrelid) AS index_def
FROM expected_indexes ei
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class tbl ON tbl.relnamespace = n.oid AND tbl.relname = ei.table_name
LEFT JOIN pg_class idx_cls ON idx_cls.relnamespace = n.oid AND idx_cls.relname = ei.index_name AND idx_cls.relkind = 'i'
LEFT JOIN pg_index idx ON idx.indexrelid = idx_cls.oid AND idx.indrelid = tbl.oid
ORDER BY ei.table_name ASC, ei.index_name ASC;

-- ------------------------------------------------------------------------------
-- 7. Preservação de orders_payment_method_check
-- ------------------------------------------------------------------------------
WITH target_con AS (
  SELECT
    con.conname,
    con.convalidated,
    pg_get_constraintdef(con.oid) AS constraint_def
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = rel.relnamespace
  WHERE n.nspname = 'public'
    AND rel.relname = 'orders'
    AND con.conname = 'orders_payment_method_check'
)
SELECT
  '07_orders_payment_method_check' AS check_section,
  (tc.conname IS NOT NULL) AS constraint_exists,
  tc.convalidated,
  tc.constraint_def,
  (
    tc.constraint_def LIKE '%''pix''%'
    AND tc.constraint_def LIKE '%''abacate_pix''%'
    AND tc.constraint_def LIKE '%''credit_card''%'
    AND tc.constraint_def LIKE '%''cash_on_delivery''%'
    AND tc.constraint_def LIKE '%''stripe_online''%'
    AND tc.constraint_def LIKE '%''cash''%'
    AND tc.constraint_def LIKE '%''pix_pos''%'
    AND tc.constraint_def LIKE '%''debit_card''%'
  ) AS all_payment_methods_preserved
FROM (SELECT 1) dummy
LEFT JOIN target_con tc ON true;

-- ------------------------------------------------------------------------------
-- 8. Funções, SECURITY DEFINER, search_path e privilégios
-- ------------------------------------------------------------------------------
WITH target_functions(fn_name, expect_secdef) AS (
  VALUES
    ('create_ecommerce_order_atomic', true),
    ('cleanup_expired_shipping_quotes', true),
    ('admin_update_order_status', true),
    ('admin_create_pos_order', true),
    ('prevent_direct_stock_change', false),
    ('decrement_checkout_stock', true),
    ('validate_cart_item_variant', false)
)
SELECT
  '08_functions_security_and_privileges' AS check_section,
  tf.fn_name,
  tf.expect_secdef,
  (p.oid IS NOT NULL) AS fn_exists,
  CASE WHEN p.oid IS NOT NULL THEN pg_get_function_identity_arguments(p.oid) ELSE NULL END AS identity_args,
  p.prosecdef AS security_definer,
  EXISTS (
    SELECT 1
    FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
    WHERE cfg ~* '^search_path\s*=\s*"?public"?\s*,\s*"?pg_temp"?$'
  ) AS search_path_locked,
  p.proconfig AS pro_config,
  p.proacl::text AS raw_acl,
  CASE WHEN p.oid IS NOT NULL THEN has_function_privilege('public', p.oid, 'EXECUTE') ELSE NULL END AS exec_public,
  CASE
    WHEN p.oid IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
    THEN has_function_privilege('anon', p.oid, 'EXECUTE')
    ELSE NULL
  END AS exec_anon,
  CASE
    WHEN p.oid IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
    THEN has_function_privilege('authenticated', p.oid, 'EXECUTE')
    ELSE NULL
  END AS exec_authenticated,
  CASE
    WHEN p.oid IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
    THEN has_function_privilege('service_role', p.oid, 'EXECUTE')
    ELSE NULL
  END AS exec_service_role
FROM target_functions tf
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = tf.fn_name
ORDER BY tf.fn_name ASC, identity_args ASC;

-- ------------------------------------------------------------------------------
-- 9. Políticas RLS transitórias (Fase 1 mantém política aditiva antes da Fase 2)
-- ------------------------------------------------------------------------------
SELECT
  '09_pg_policies_post_fase1' AS check_section,
  tablename,
  policyname,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('orders', 'order_items', 'stock_movements', 'products')
ORDER BY tablename ASC, cmd ASC, policyname ASC;

-- ------------------------------------------------------------------------------
-- 10. Integridade de shipping_zones e contagens históricas
-- ------------------------------------------------------------------------------
WITH count_targets(schema_name, table_name) AS (
  VALUES
    ('public', 'shipping_zones'),
    ('public', 'orders'),
    ('public', 'order_items'),
    ('public', 'stock_movements'),
    ('public', 'cart_items'),
    ('public', 'products'),
    ('public', 'product_variants'),
    ('public', 'shipping_quotes'),
    ('public', 'settings_migration_snapshots')
)
SELECT
  '10a_historical_counts' AS check_section,
  ct.schema_name || '.' || ct.table_name AS qualified_table,
  (to_regclass(format('%I.%I', ct.schema_name, ct.table_name)) IS NOT NULL) AS table_exists,
  CASE
    WHEN to_regclass(format('%I.%I', ct.schema_name, ct.table_name)) IS NOT NULL THEN
      (xpath(
        '/row/cnt/text()',
        query_to_xml(
          format('SELECT COUNT(*)::bigint AS cnt FROM %I.%I', ct.schema_name, ct.table_name),
          false, true, ''
        )
      ))[1]::text::bigint
    ELSE NULL
  END AS row_count
FROM count_targets ct
ORDER BY ct.table_name ASC;

SELECT
  '10b_shipping_zones_and_cart_integrity' AS check_section,
  CASE
    WHEN to_regclass('public.shipping_zones') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.shipping_zones WHERE is_active = true', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS active_shipping_zones,
  CASE
    WHEN to_regclass('public.shipping_zones') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.shipping_zones WHERE price < 0', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS negative_price_shipping_zones,
  CASE
    WHEN to_regclass('public.cart_items') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cart_items' AND column_name = 'variant_id')
    THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.cart_items WHERE variant_id IS NULL', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS cart_items_null_variant,
  CASE
    WHEN to_regclass('public.cart_items') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cart_items' AND column_name = 'variant_id')
    THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.cart_items WHERE variant_id IS NOT NULL', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS cart_items_with_variant,
  CASE
    WHEN to_regclass('public.cart_items') IS NOT NULL
     AND to_regclass('public.product_variants') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cart_items' AND column_name = 'variant_id')
    THEN
      (xpath(
        '/row/cnt/text()',
        query_to_xml(
          'SELECT COUNT(*)::bigint AS cnt FROM public.cart_items ci LEFT JOIN public.product_variants pv ON pv.id = ci.variant_id WHERE ci.variant_id IS NOT NULL AND (pv.id IS NULL OR pv.product_id <> ci.product_id)',
          false, true, ''
        )
      ))[1]::text::bigint
    ELSE NULL
  END AS cart_items_invalid_variant_links;

-- ------------------------------------------------------------------------------
-- 11. Resumo consolidado pós-Fase 1
-- ------------------------------------------------------------------------------
SELECT
  '11_post_fase1_summary' AS check_section,
  s.check_item,
  s.passed,
  s.detail
FROM (
  SELECT
    1 AS sort_ord,
    'shipping_quotes_server_only' AS check_item,
    COALESCE(
      (
        SELECT
          c.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'shipping_quotes')
          AND NOT has_table_privilege('public', c.oid, 'SELECT')
          AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') OR NOT has_table_privilege('anon', c.oid, 'SELECT'))
          AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') OR NOT has_table_privilege('authenticated', c.oid, 'SELECT'))
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'shipping_quotes' AND c.relkind IN ('r', 'p')
      ),
      false
    ) AS passed,
    'RLS enabled, 0 policies, server-only grants' AS detail
  UNION ALL
  SELECT
    2,
    'settings_migration_snapshots_captured',
    COALESCE(
      (
        SELECT
          c.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'settings_migration_snapshots')
          AND (xpath(
            '/row/cnt/text()',
            query_to_xml(
              'SELECT COUNT(*)::bigint AS cnt FROM public.settings_migration_snapshots WHERE migration_version = ''20261222140000_km_based_shipping'' AND setting_key IN (''pickup_address'', ''delivery_settings'')',
              false, true, ''
            )
          ))[1]::text::bigint = 2
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'settings_migration_snapshots' AND c.relkind IN ('r', 'p')
      ),
      false
    ),
    'Expect 2 snapshot rows (pickup_address & delivery_settings)'
  UNION ALL
  SELECT
    3,
    'cart_items_partial_unique_indexes_and_trigger',
    (
      to_regclass('public.cart_items_cart_product_null_variant_uidx') IS NOT NULL
      AND to_regclass('public.cart_items_cart_product_variant_uidx') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'cart_items'
          AND t.tgname = 'cart_items_validate_variant_trg'
          AND NOT t.tgisinternal
      )
    ),
    'Partial unique indexes + cart_items_validate_variant_trg'
  UNION ALL
  SELECT
    4,
    'orders_payment_method_check_valid',
    EXISTS (
      SELECT 1
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = rel.relnamespace
      WHERE n.nspname = 'public'
        AND rel.relname = 'orders'
        AND con.conname = 'orders_payment_method_check'
        AND con.convalidated
        AND pg_get_constraintdef(con.oid) LIKE '%''stripe_online''%'
        AND pg_get_constraintdef(con.oid) LIKE '%''abacate_pix''%'
    ),
    'Constraint present, validated, and compatible'
  UNION ALL
  SELECT
    5,
    'atomic_checkout_rpcs_hardened',
    (
      EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'create_ecommerce_order_atomic'
          AND p.prosecdef = true
          AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
          AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
          AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
      )
      AND EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'cleanup_expired_shipping_quotes'
          AND p.prosecdef = true
          AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
          AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
      )
    ),
    'SECURITY DEFINER + service_role-only execution'
  UNION ALL
  SELECT 6, 'legacy_stock_rpc_restricted',
    COALESCE((
      SELECT NOT has_function_privilege('public', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
      FROM pg_proc p
      WHERE p.oid = to_regprocedure('public.decrement_checkout_stock(uuid,integer,uuid)')
    ), false),
    'Legacy stock RPC restricted before cutover'
) s
ORDER BY s.sort_ord ASC;

COMMIT;
