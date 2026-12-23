-- ==============================================================================
-- MIGRATION (FASE 2 — CUTOVER RESTRITIVO DE RLS E PERMISSÕES LEGADAS — PG 17)
-- Data: 2026-12-23
--
-- AMBIENTE E MÉTODO DE APLICAÇÃO:
--   - Alvo: Supabase PostgreSQL 17 com histórico remoto de migrations VAZIO.
--   - Aplicar MANUALMENTE e INDIVIDUALMENTE via SQL Editor ou psql somente
--     após concluir os pré-requisitos abaixo (NUNCA usar `supabase db push` ou
--     `supabase migration repair`).
--
-- CENÁRIO REAL DE PRODUÇÃO:
--   - Em produção, `order_items` (INSERT) e `stock_movements` já são exclusivos
--     de administrador (`is_admin()`), não havendo fluxo legado cliente-direto
--     completo funcional.
--   - Este cutover remove `"Clientes criam pedidos"` em `public.orders` (que
--     ainda permitia `is_owner(user_id)`), substitui por `"Admin insere pedidos"`,
--     garante a inexistência de policies permissivas em `order_items`,
--     `stock_movements` e `products`, e revoga `decrement_checkout_stock` de
--     `PUBLIC, anon, authenticated` (restringindo a `service_role`).
--
-- PRÉ-REQUISITOS OBRIGATÓRIOS ANTES DE EXECUTAR EM PRODUÇÃO:
--   1. Baseline pré-publicação capturado (`scripts/verify-pre-publish.sql`),
--      incluindo snapshot de `pg_policies`:
--      SELECT policyname, cmd, qual, with_check
--      FROM pg_policies
--      WHERE schemaname = 'public'
--        AND tablename IN ('orders', 'order_items', 'stock_movements', 'products');
--   2. Fase 1 (`20261222140000_km_based_shipping.sql`) aplicada individualmente
--      e validada via `scripts/verify-post-fase1.sql` (confirmando inclusive o
--      snapshot em `public.settings_migration_snapshots`).
--   3. Edge Functions (`calculate-shipping` e `create-order`) publicadas e
--      validadas em produção.
--   4. Novo Frontend publicado, validado e ativo em produção.
--   5. Após executar esta Fase 2, validar com `scripts/verify-post-fase2.sql`.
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


-- 1. orders: impedir inserção direta de clientes (somente service_role via RPC ou admin)
DROP POLICY IF EXISTS "Clientes criam pedidos" ON public.orders;
DROP POLICY IF EXISTS "Admin insere pedidos" ON public.orders;
CREATE POLICY "Admin insere pedidos"
  ON public.orders FOR INSERT
  WITH CHECK (public.is_admin());

-- 2. order_items: impedir inserção direta de clientes
DROP POLICY IF EXISTS "Clientes e admins inserem itens de pedidos" ON public.order_items;
DROP POLICY IF EXISTS "Admin insere itens" ON public.order_items;
CREATE POLICY "Admin insere itens"
  ON public.order_items FOR INSERT
  WITH CHECK (public.is_admin());

-- 3. stock_movements: remover eventual policy permissiva legada (mantém "Admin gerencia stock_movements")
DROP POLICY IF EXISTS "Clientes e admins registram stock_movements" ON public.stock_movements;

-- 4. products: garantir remoção de eventual policy permissiva legada
DROP POLICY IF EXISTS "Clientes reduzem estoque na compra" ON public.products;

-- 5. decrement_checkout_stock: restringir execução exclusivamente a service_role
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO service_role;

-- 6. Recarregar schema cache do PostgREST
NOTIFY pgrst, 'reload schema';

COMMIT;
