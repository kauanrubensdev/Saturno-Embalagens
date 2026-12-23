-- ==============================================================================
-- Saturno Embalagens — Verificação Somente Leitura PÓS-FASE 2 (Cutover RLS)
--
-- Objetivo:
--   Validar a aplicação da Fase 2 (20261223120000_km_based_shipping_rls_cutover.sql)
--   e a integridade operacional pós-publicação.
--
-- Garantias de segurança:
--   - Envolvido em BEGIN TRANSACTION READ ONLY; ... COMMIT;
--   - Contém exclusivamente consultas SELECT (nenhum comando de escrita/DDL/DCL).
--   - Referencia tabelas/colunas opcionais ou novas de forma segura via pg_catalog /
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
-- 2. Auditoria de pg_policies e RLS pós-cutover
-- ------------------------------------------------------------------------------
SELECT
  '02a_cutover_policy_assertions' AS check_section,
  (
    COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'orders'), false)
    AND EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'orders' AND p.cmd = 'INSERT'
        AND p.policyname = 'Admin insere pedidos'
        AND COALESCE(p.with_check, '') ~* 'is_admin'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'orders' AND p.policyname = 'Clientes criam pedidos'
    )
  ) AS orders_cutover_ok,
  (
    COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'order_items'), false)
    AND (
      SELECT COUNT(*)::integer FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'order_items' AND p.cmd = 'INSERT'
    ) = 1
    AND EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'order_items' AND p.cmd = 'INSERT'
        AND p.policyname = 'Admin insere itens'
        AND COALESCE(p.with_check, '') ~* 'is_admin'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'order_items' AND p.policyname = 'Clientes e admins inserem itens de pedidos'
    )
  ) AS order_items_admin_insert_only_ok,
  (
    COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'stock_movements'), false)
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'stock_movements' AND p.policyname = 'Clientes e admins registram stock_movements'
    )
    AND EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'stock_movements' AND p.policyname = 'Admin gerencia stock_movements'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'stock_movements'
        AND (
          (p.cmd IN ('ALL', 'SELECT', 'UPDATE', 'DELETE') AND COALESCE(p.qual, '') !~* 'is_admin')
          OR (p.cmd IN ('ALL', 'INSERT', 'UPDATE') AND COALESCE(p.with_check, '') !~* 'is_admin')
        )
    )
  ) AS stock_movements_admin_only_ok,
  (
    COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'products'), false)
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'products' AND p.policyname = 'Clientes reduzem estoque na compra'
    )
    AND EXISTS (
      SELECT 1 FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'products'
        AND t.tgname = 'products_stock_protected' AND NOT t.tgisinternal
        AND t.tgenabled IN ('O', 'A')
    )
  ) AS products_protected_ok;

SELECT
  '02b_pg_policies_post_fase2' AS check_section,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('orders', 'order_items', 'stock_movements', 'products')
ORDER BY tablename ASC, cmd ASC, policyname ASC;

-- ------------------------------------------------------------------------------
-- 3. Privilégios de decrement_checkout_stock e demais RPCs críticas
-- ------------------------------------------------------------------------------
WITH target_functions(fn_name) AS (
  VALUES
    ('decrement_checkout_stock'),
    ('create_ecommerce_order_atomic'),
    ('cleanup_expired_shipping_quotes'),
    ('admin_update_order_status'),
    ('admin_create_pos_order'),
    ('prevent_direct_stock_change')
)
SELECT
  '03_rpc_privileges_post_fase2' AS check_section,
  tf.fn_name,
  (p.oid IS NOT NULL) AS fn_exists,
  CASE WHEN p.oid IS NOT NULL THEN pg_get_function_identity_arguments(p.oid) ELSE NULL END AS identity_args,
  p.prosecdef AS security_definer,
  EXISTS (
    SELECT 1
    FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
    WHERE cfg ~* '^search_path\s*=\s*"?public"?\s*,\s*"?pg_temp"?$'
  ) AS search_path_locked,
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
-- 4. Proteção server-only de shipping_quotes e settings_migration_snapshots
-- ------------------------------------------------------------------------------
WITH server_tables(table_name) AS (
  VALUES
    ('shipping_quotes'),
    ('settings_migration_snapshots')
)
SELECT
  '04_server_only_tables' AS check_section,
  st.table_name,
  (c.oid IS NOT NULL) AS table_exists,
  c.relrowsecurity AS rls_enabled,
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

-- ------------------------------------------------------------------------------
-- 5. Contagens e integridade de pedidos pós-publicação
-- ------------------------------------------------------------------------------
WITH count_targets(schema_name, table_name) AS (
  VALUES
    ('public', 'orders'),
    ('public', 'order_items'),
    ('public', 'stock_movements'),
    ('public', 'shipping_quotes'),
    ('public', 'settings_migration_snapshots'),
    ('public', 'cart_items'),
    ('public', 'products'),
    ('public', 'product_variants'),
    ('public', 'shipping_zones')
)
SELECT
  '05a_post_publish_counts' AS check_section,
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
  '05b_post_publish_integrity' AS check_section,
  CASE
    WHEN to_regclass('public.orders') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'shipping_quote_id')
    THEN (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.orders WHERE shipping_quote_id IS NOT NULL', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS orders_with_shipping_quote,
  CASE
    WHEN to_regclass('public.orders') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'idempotency_key')
    THEN (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.orders WHERE idempotency_key IS NOT NULL', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS orders_with_idempotency_key,
  CASE
    WHEN to_regclass('public.shipping_quotes') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.shipping_quotes WHERE consumed_at IS NOT NULL', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS consumed_shipping_quotes,
  CASE
    WHEN to_regclass('public.shipping_quotes') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.shipping_quotes WHERE consumed_at IS NULL AND expires_at > NOW()', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS active_unconsumed_quotes,
  CASE
    WHEN to_regclass('public.orders') IS NOT NULL
     AND to_regclass('public.shipping_quotes') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'shipping_quote_id')
    THEN (xpath(
      '/row/cnt/text()',
      query_to_xml(
        'SELECT COUNT(*)::bigint AS cnt FROM public.orders o LEFT JOIN public.shipping_quotes sq ON sq.id = o.shipping_quote_id WHERE o.shipping_quote_id IS NOT NULL AND (sq.id IS NULL OR sq.consumed_at IS NULL OR sq.order_id IS DISTINCT FROM o.id)',
        false, true, ''
      )
    ))[1]::text::bigint
    ELSE NULL
  END AS broken_order_quote_links,
  CASE
    WHEN to_regclass('public.shipping_quotes') IS NOT NULL
     AND to_regclass('public.orders') IS NOT NULL
    THEN (xpath(
      '/row/cnt/text()',
      query_to_xml(
        'SELECT COUNT(*)::bigint AS cnt FROM public.shipping_quotes sq LEFT JOIN public.orders o ON o.id = sq.order_id WHERE sq.order_id IS NOT NULL AND (o.id IS NULL OR sq.consumed_at IS NULL)',
        false, true, ''
      )
    ))[1]::text::bigint
    ELSE NULL
  END AS broken_quote_order_links,
  CASE
    WHEN to_regclass('public.orders') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.orders WHERE subtotal < 0 OR shipping_cost < 0 OR total < 0', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS negative_amount_orders,
  CASE
    WHEN to_regclass('public.products') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.products WHERE stock_quantity < 0', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS negative_stock_products,
  CASE
    WHEN to_regclass('public.product_variants') IS NOT NULL THEN
      (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.product_variants WHERE stock_quantity < 0', false, true, '')))[1]::text::bigint
    ELSE NULL
  END AS negative_stock_variants,
  CASE
    WHEN to_regclass('public.cart_items') IS NOT NULL
     AND to_regclass('public.product_variants') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cart_items' AND column_name = 'variant_id')
    THEN (xpath(
      '/row/cnt/text()',
      query_to_xml(
        'SELECT COUNT(*)::bigint AS cnt FROM public.cart_items ci LEFT JOIN public.product_variants pv ON pv.id = ci.variant_id WHERE ci.variant_id IS NOT NULL AND (pv.id IS NULL OR pv.product_id <> ci.product_id)',
        false, true, ''
      )
    ))[1]::text::bigint
    ELSE NULL
  END AS invalid_cart_variant_links;

-- ------------------------------------------------------------------------------
-- 6. Resumo consolidado pós-Fase 2
-- ------------------------------------------------------------------------------
SELECT
  '06_post_fase2_summary' AS check_section,
  s.check_item,
  s.passed,
  s.detail
FROM (
  SELECT
    1 AS sort_ord,
    'orders_and_order_items_rls_cutover' AS check_item,
    (
      EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = 'orders' AND p.cmd = 'INSERT'
          AND p.policyname = 'Admin insere pedidos'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = 'orders' AND p.policyname = 'Clientes criam pedidos'
      )
      AND (
        SELECT COUNT(*)::integer FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = 'order_items' AND p.cmd = 'INSERT'
      ) = 1
      AND EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = 'order_items' AND p.cmd = 'INSERT'
          AND p.policyname = 'Admin insere itens'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = 'stock_movements' AND p.policyname = 'Clientes e admins registram stock_movements'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = 'products' AND p.policyname = 'Clientes reduzem estoque na compra'
      )
    ) AS passed,
    'Admin-only INSERT on orders/order_items; legacy permissive policies absent' AS detail
  UNION ALL
  SELECT
    2,
    'decrement_checkout_stock_service_role_only',
    EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = 'decrement_checkout_stock'
        AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
        AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') OR NOT has_function_privilege('anon', p.oid, 'EXECUTE'))
        AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
        AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
    ),
    'Revoked from PUBLIC/anon/authenticated; active for service_role'
  UNION ALL
  SELECT
    3,
    'server_only_tables_protected',
    (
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
      )
      AND COALESCE(
        (
          SELECT
            c.relrowsecurity
            AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'settings_migration_snapshots')
            AND NOT has_table_privilege('public', c.oid, 'SELECT')
            AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') OR NOT has_table_privilege('anon', c.oid, 'SELECT'))
            AND (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') OR NOT has_table_privilege('authenticated', c.oid, 'SELECT'))
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'settings_migration_snapshots' AND c.relkind IN ('r', 'p')
        ),
        false
      )
    ),
    'shipping_quotes + settings_migration_snapshots remain server-only'
  UNION ALL
  SELECT
    4,
    'zero_integrity_anomalies',
    (
      COALESCE(
        CASE
          WHEN to_regclass('public.orders') IS NOT NULL
           AND to_regclass('public.shipping_quotes') IS NOT NULL
           AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'shipping_quote_id')
          THEN (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.orders o LEFT JOIN public.shipping_quotes sq ON sq.id = o.shipping_quote_id WHERE o.shipping_quote_id IS NOT NULL AND (sq.id IS NULL OR sq.consumed_at IS NULL OR sq.order_id IS DISTINCT FROM o.id)', false, true, '')))[1]::text::bigint
          ELSE 1
        END, 1
      ) = 0
      AND COALESCE(
        CASE
          WHEN to_regclass('public.products') IS NOT NULL
          THEN (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.products WHERE stock_quantity < 0', false, true, '')))[1]::text::bigint
          ELSE 1
        END, 1
      ) = 0
      AND COALESCE(
        CASE
          WHEN to_regclass('public.product_variants') IS NOT NULL
          THEN (xpath('/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.product_variants WHERE stock_quantity < 0', false, true, '')))[1]::text::bigint
          ELSE 1
        END, 1
      ) = 0
    ),
    'Quote links consistent and zero negative stocks'
) s
ORDER BY s.sort_ord ASC;

COMMIT;
