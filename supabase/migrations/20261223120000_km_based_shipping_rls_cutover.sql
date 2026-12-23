-- ==============================================================================
-- MIGRATION (FASE 2 — CUTOVER RESTRITIVO DE RLS E PERMISSÕES LEGADAS)
-- Data: 2026-12-23
--
-- PRÉ-REQUISITOS OBRIGATÓRIOS ANTES DE EXECUTAR EM PRODUÇÃO:
--   1. Fase 1 (20261222140000_km_based_shipping.sql) aplicada e validada.
--   2. Edge Functions (calculate-shipping e create-order) publicadas e validadas.
--   3. Novo Frontend publicado, validado e ativo para todos os usuários.
--   4. Janela de tolerância para clientes com páginas antigas abertas expirada
--      (tráfego zerado nas chamadas legadas calculate_order_shipping,
--       decrement_checkout_stock e INSERT direto de clientes em orders).
--   5. Snapshot de pg_policies capturado antes do cutover:
--      SELECT policyname, cmd, qual, with_check
--      FROM pg_policies
--      WHERE schemaname = 'public'
--        AND tablename IN ('orders', 'order_items', 'stock_movements', 'products');
-- ==============================================================================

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
