-- ==============================================================================
-- Saturno Embalagens — Verificação Somente Leitura PRÉ-PUBLICAÇÃO (Produção PG 17)
--
-- Objetivo:
--   Auditar o estado real de produção ANTES de aplicar a Fase 1
--   (supabase/migrations/20261222140000_km_based_shipping.sql).
--
-- Garantias de segurança:
--   - Envolvido em BEGIN TRANSACTION READ ONLY; ... COMMIT;
--   - Contém exclusivamente consultas SELECT (nenhum comando de escrita/DDL/DCL).
--   - Referencia tabelas opcionais ou futuras de forma segura via pg_catalog /
--     information_schema / to_regclass sem abortar a transação.
-- ==============================================================================

BEGIN TRANSACTION READ ONLY;

-- ------------------------------------------------------------------------------
-- 1. Versão do PostgreSQL e contexto de execução
-- ------------------------------------------------------------------------------
SELECT
  '01_environment' AS check_section,
  version() AS postgres_version,
  current_database() AS database_name,
  current_user AS executed_as,
  NOW() AS inspected_at;

-- ------------------------------------------------------------------------------
-- 2. Existência e contagem segura de supabase_migrations.schema_migrations
-- ------------------------------------------------------------------------------
SELECT
  '02a_supabase_migrations_status' AS check_section,
  (to_regnamespace('supabase_migrations') IS NOT NULL) AS schema_exists,
  (to_regclass('supabase_migrations.schema_migrations') IS NOT NULL) AS table_exists,
  CASE
    WHEN to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
      (xpath(
        '/row/cnt/text()',
        query_to_xml(
          'SELECT COUNT(*)::bigint AS cnt FROM supabase_migrations.schema_migrations',
          false, true, ''
        )
      ))[1]::text::bigint
    ELSE NULL
  END AS applied_migrations_count,
  (
    SELECT string_agg(c.column_name || ':' || c.data_type, ', ' ORDER BY c.ordinal_position)
    FROM information_schema.columns c
    WHERE c.table_schema = 'supabase_migrations'
      AND c.table_name = 'schema_migrations'
  ) AS table_columns;

WITH mig_xml AS (
  SELECT
    CASE
      WHEN to_regclass('supabase_migrations.schema_migrations') IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = 'supabase_migrations'
           AND table_name = 'schema_migrations'
           AND column_name = 'version'
       )
      THEN query_to_xml(
        'SELECT version::text AS version FROM supabase_migrations.schema_migrations ORDER BY version ASC',
        false, false, ''
      )
      ELSE NULL::xml
    END AS doc
)
SELECT
  '02b_supabase_migrations_versions' AS check_section,
  x.version
FROM mig_xml mx
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING mx.doc
  COLUMNS
    version TEXT PATH 'version'
) AS x;

-- ------------------------------------------------------------------------------
-- 3. Snapshot RESTRITO de public.settings: exporta EXCLUSIVAMENTE pickup_address
--    e delivery_settings (jsonb_typeof(value) e value::text). Nenhuma outra chave
--    é exportada, evitando exposição de configurações sensíveis.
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
  '03_settings_dump' AS check_section,
  COALESCE(ek.setting_key, sr.key) AS setting_key,
  (ek.setting_key IS NOT NULL) AS is_critical_key,
  (sr.key IS NOT NULL) AS key_exists,
  sr.jsonb_type,
  sr.value_text,
  sr.updated_at
FROM expected_keys ek
LEFT JOIN settings_rows sr ON sr.key = ek.setting_key
ORDER BY (ek.setting_key IS NOT NULL) DESC, setting_key ASC;

-- ------------------------------------------------------------------------------
-- 4. Status de RLS (relrowsecurity) e contagem de policies nas tabelas-alvo
-- ------------------------------------------------------------------------------
WITH target_tables(table_name) AS (
  VALUES
    ('orders'),
    ('order_items'),
    ('stock_movements'),
    ('products'),
    ('product_variants'),
    ('cart'),
    ('cart_items'),
    ('shipping_zones'),
    ('settings'),
    ('shipping_quotes'),
    ('settings_migration_snapshots')
)
SELECT
  '04_tables_rls_status' AS check_section,
  t.table_name,
  (c.oid IS NOT NULL) AS table_exists,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced,
  (
    SELECT COUNT(*)::integer
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = t.table_name
  ) AS policy_count,
  c.relacl::text AS raw_acl
FROM target_tables t
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name AND c.relkind IN ('r', 'p')
ORDER BY
  (t.table_name IN ('shipping_quotes', 'settings_migration_snapshots')) ASC,
  t.table_name ASC;

-- ------------------------------------------------------------------------------
-- 5. Políticas RLS atuais (pg_policies)
-- ------------------------------------------------------------------------------
SELECT
  '05_pg_policies' AS check_section,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'orders',
    'order_items',
    'stock_movements',
    'products',
    'product_variants',
    'cart',
    'cart_items',
    'shipping_zones',
    'settings'
  )
ORDER BY tablename ASC, cmd ASC, policyname ASC;

-- ------------------------------------------------------------------------------
-- 6. Definição de orders_payment_method_check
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
  '06_orders_payment_method_check' AS check_section,
  (tc.conname IS NOT NULL) AS constraint_exists,
  tc.conname,
  tc.convalidated,
  tc.constraint_def,
  (tc.constraint_def LIKE '%''pix''%') AS has_pix,
  (tc.constraint_def LIKE '%''abacate_pix''%') AS has_abacate_pix,
  (tc.constraint_def LIKE '%''credit_card''%') AS has_credit_card,
  (tc.constraint_def LIKE '%''cash_on_delivery''%') AS has_cash_on_delivery,
  (tc.constraint_def LIKE '%''stripe_online''%') AS has_stripe_online,
  (tc.constraint_def LIKE '%''cash''%') AS has_cash,
  (tc.constraint_def LIKE '%''pix_pos''%') AS has_pix_pos,
  (tc.constraint_def LIKE '%''debit_card''%') AS has_debit_card
FROM (SELECT 1) dummy
LEFT JOIN target_con tc ON true;

-- ------------------------------------------------------------------------------
-- 7. Colunas, constraints e índices de public.cart_items
-- ------------------------------------------------------------------------------
SELECT
  '07a_cart_items_columns' AS check_section,
  column_name,
  data_type,
  udt_name,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'cart_items'
ORDER BY ordinal_position ASC;

SELECT
  '07b_cart_items_constraints' AS check_section,
  con.conname AS constraint_name,
  con.contype AS constraint_type,
  con.convalidated AS is_validated,
  (
    SELECT array_agg(att.attname::text ORDER BY u.ord)
    FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = u.attnum
  ) AS constrained_columns,
  pg_get_constraintdef(con.oid) AS constraint_def
FROM pg_constraint con
JOIN pg_class rel ON rel.oid = con.conrelid
JOIN pg_namespace n ON n.oid = rel.relnamespace
WHERE n.nspname = 'public'
  AND rel.relname = 'cart_items'
ORDER BY con.contype ASC, con.conname ASC;

SELECT
  '07c_cart_items_indexes' AS check_section,
  idx_cls.relname AS index_name,
  idx.indisprimary AS is_primary,
  idx.indisunique AS is_unique,
  idx.indisvalid AS is_valid,
  (idx.indpred IS NOT NULL) AS is_partial,
  pg_get_expr(idx.indpred, idx.indrelid) AS partial_predicate,
  (
    SELECT array_agg(att.attname::text ORDER BY k.ord)
    FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
    LEFT JOIN pg_attribute att ON att.attrelid = idx.indrelid AND att.attnum = k.attnum
  ) AS indexed_columns,
  pg_get_indexdef(idx.indexrelid) AS index_def
FROM pg_index idx
JOIN pg_class tbl ON tbl.oid = idx.indrelid
JOIN pg_namespace n ON n.oid = tbl.relnamespace
JOIN pg_class idx_cls ON idx_cls.oid = idx.indexrelid
WHERE n.nspname = 'public'
  AND tbl.relname = 'cart_items'
ORDER BY idx.indisprimary DESC, idx.indisunique DESC, idx_cls.relname ASC;

-- ------------------------------------------------------------------------------
-- 8. Triggers em products, cart_items, orders e order_items
-- ------------------------------------------------------------------------------
SELECT
  '08_triggers' AS check_section,
  c.relname AS table_name,
  t.tgname AS trigger_name,
  t.tgenabled AS trigger_enabled_mode,
  pg_get_triggerdef(t.oid) AS trigger_def,
  p.proname AS function_name,
  p.prosecdef AS function_security_definer,
  p.proconfig AS function_config
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE n.nspname = 'public'
  AND c.relname IN ('products', 'cart_items', 'orders', 'order_items')
  AND NOT t.tgisinternal
ORDER BY c.relname ASC, t.tgname ASC;

-- ------------------------------------------------------------------------------
-- 9. Funções críticas e privilégios
-- ------------------------------------------------------------------------------
WITH target_functions(fn_name) AS (
  VALUES
    ('decrement_checkout_stock'),
    ('admin_update_order_status'),
    ('admin_create_pos_order'),
    ('prevent_direct_stock_change')
)
SELECT
  '09_functions_and_privileges' AS check_section,
  tf.fn_name,
  (p.oid IS NOT NULL) AS fn_exists,
  CASE WHEN p.oid IS NOT NULL THEN pg_get_function_identity_arguments(p.oid) ELSE NULL END AS identity_args,
  p.prosecdef AS security_definer,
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
-- 10. Contagens baseline
-- ------------------------------------------------------------------------------
WITH baseline_tables(schema_name, table_name) AS (
  VALUES
    ('public', 'orders'),
    ('public', 'order_items'),
    ('public', 'stock_movements'),
    ('public', 'shipping_zones'),
    ('public', 'cart_items'),
    ('public', 'products'),
    ('public', 'product_variants')
)
SELECT
  '10_baseline_counts' AS check_section,
  bt.schema_name || '.' || bt.table_name AS qualified_table,
  (to_regclass(format('%I.%I', bt.schema_name, bt.table_name)) IS NOT NULL) AS table_exists,
  CASE
    WHEN to_regclass(format('%I.%I', bt.schema_name, bt.table_name)) IS NOT NULL THEN
      (xpath(
        '/row/cnt/text()',
        query_to_xml(
          format('SELECT COUNT(*)::bigint AS cnt FROM %I.%I', bt.schema_name, bt.table_name),
          false, true, ''
        )
      ))[1]::text::bigint
    ELSE NULL
  END AS row_count,
  CASE
    WHEN bt.table_name IN ('shipping_zones', 'products', 'product_variants')
     AND to_regclass(format('%I.%I', bt.schema_name, bt.table_name)) IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns c
       WHERE c.table_schema = bt.schema_name
         AND c.table_name = bt.table_name
         AND c.column_name = 'is_active'
     )
    THEN
      (xpath(
        '/row/cnt/text()',
        query_to_xml(
          format('SELECT COUNT(*)::bigint AS cnt FROM %I.%I WHERE is_active = true', bt.schema_name, bt.table_name),
          false, true, ''
        )
      ))[1]::text::bigint
    ELSE NULL
  END AS active_row_count
FROM baseline_tables bt
ORDER BY bt.table_name ASC;

-- ------------------------------------------------------------------------------
-- 11. Resumo consolidado pré-publicação
-- ------------------------------------------------------------------------------
SELECT
  '11_pre_publish_summary' AS check_section,
  item.check_item,
  item.status,
  item.detail
FROM (
  SELECT
    1 AS sort_ord,
    'postgres_major_version' AS check_item,
    CASE WHEN current_setting('server_version_num')::integer >= 170000 THEN 'OK' ELSE 'WARN' END AS status,
    current_setting('server_version') AS detail
  UNION ALL
  SELECT
    2,
    'fase1_tables_not_created_yet',
    CASE
      WHEN to_regclass('public.shipping_quotes') IS NULL
       AND to_regclass('public.settings_migration_snapshots') IS NULL
      THEN 'OK'
      ELSE 'INFO_ALREADY_PRESENT'
    END,
    format(
      'shipping_quotes=%s; settings_migration_snapshots=%s',
      (to_regclass('public.shipping_quotes') IS NOT NULL),
      (to_regclass('public.settings_migration_snapshots') IS NOT NULL)
    )
  UNION ALL
  SELECT
    3,
    'orders_payment_method_check_compatible',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public'
          AND rel.relname = 'orders'
          AND con.conname = 'orders_payment_method_check'
          AND pg_get_constraintdef(con.oid) LIKE '%''pix''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''abacate_pix''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''credit_card''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''cash_on_delivery''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''stripe_online''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''cash''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''pix_pos''%'
          AND pg_get_constraintdef(con.oid) LIKE '%''debit_card''%'
      ) THEN 'OK'
      ELSE 'NEEDS_RECREATION_IN_FASE1'
    END,
    COALESCE(
      (
        SELECT pg_get_constraintdef(con.oid)
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public' AND rel.relname = 'orders' AND con.conname = 'orders_payment_method_check'
        LIMIT 1
      ),
      'missing'
    )
  UNION ALL
  SELECT
    4,
    'schema_migrations_state',
    CASE
      WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL THEN 'MISSING_TABLE'
      ELSE 'OK'
    END,
    COALESCE(
      CASE
        WHEN to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
          'rows=' || (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM supabase_migrations.schema_migrations', false, true, '')))[1]::text
        ELSE NULL
      END,
      'table not found'
    )
) item
ORDER BY item.sort_ord ASC;

COMMIT;
