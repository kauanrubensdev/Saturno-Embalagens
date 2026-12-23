-- ==============================================================================
-- ROLLBACK DA FASE 2: Reverte 20261223120000_km_based_shipping_rls_cutover.sql
--
-- OBJETIVO:
--   Reverter o cutover de RLS em `public.orders` e a restrição de
--   `decrement_checkout_stock` para o estado exato auditado em produção antes
--   da Fase 2, preservando 100% dos dados pós-publicação (`orders`, `order_items`,
--   `stock_movements`, `shipping_quotes`, `cart_items`, `product_variants` e
--   `settings_migration_snapshots` — zero DROP TABLE, DROP COLUMN, DELETE ou
--   TRUNCATE).
--
-- ESTADO REAL AUDITADO EM PRODUÇÃO (NÃO PRESUME CHECKOUT LEGADO COMPLETO):
--   - `orders` (INSERT): `public.is_owner(user_id)` via `"Clientes criam pedidos"`.
--   - `order_items` (INSERT): exclusivamente `public.is_admin()` (`"Admin insere itens"`).
--   - `stock_movements`: exclusivamente administrador (`"Admin gerencia stock_movements"`).
--   Como `order_items` e `stock_movements` permanecem exclusivos de administrador,
--   este rollback NÃO presume nem reabilita checkout cliente-direto completo sem
--   admin em `order_items`; ele apenas restaura o baseline pré-cutover de
--   políticas e grants (para correção de Edge Functions ou rollback subsequente
--   da Fase 1).
--
-- IMPORTANTE PARA OPERAÇÃO:
--   Confirme no resultado de `scripts/verify-pre-publish.sql` (pg_policies)
--   capturado antes da Fase 2 se a policy `"Clientes criam pedidos"` utilizava
--   exatamente `public.is_owner(user_id)`.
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


-- 1. orders: restaurar policy de INSERT observada em produção (is_owner(user_id))
DROP POLICY IF EXISTS "Admin insere pedidos" ON public.orders;
DROP POLICY IF EXISTS "Clientes criam pedidos" ON public.orders;
CREATE POLICY "Clientes criam pedidos"
  ON public.orders FOR INSERT
  WITH CHECK (public.is_owner(user_id));

-- 2. order_items e stock_movements: manter estado real auditado (exclusivos de admin)
--    NÃO adicionar permissões para clientes em order_items ou stock_movements.
DROP POLICY IF EXISTS "Clientes e admins inserem itens de pedidos" ON public.order_items;
DROP POLICY IF EXISTS "Admin insere itens" ON public.order_items;
CREATE POLICY "Admin insere itens"
  ON public.order_items FOR INSERT
  WITH CHECK (public.is_admin());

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

-- 3. decrement_checkout_stock: restaurar GRANT pré-cutover para authenticated
--    (sem presumir checkout legado completo enquanto order_items exigir is_admin())
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO authenticated;

-- 4. Recarregar schema cache do PostgREST
NOTIFY pgrst, 'reload schema';

COMMIT;
