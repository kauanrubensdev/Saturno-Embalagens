-- ==============================================================================
-- ROLLBACK DA FASE 2: Reverte 20261223120000_km_based_shipping_rls_cutover.sql
--
-- OBJETIVO:
--   Reabilitar o fluxo legado de checkout sem perder nenhum dado de pedido,
--   cotação, movimentação de estoque ou carrinho criado após a publicação.
--   Restaura as permissões mínimas observadas antes do cutover.
--
-- IMPORTANTE PARA OPERAÇÃO:
--   Confirme no snapshot de pg_policies capturado antes da Fase 2 se a policy
--   "Clientes criam pedidos" utilizava `public.is_owner(user_id)` ou a variante
--   `public.is_owner(user_id) AND (origin = 'ecommerce' OR origin IS NULL)` e ajuste
--   abaixo para reproduzir exatamente o estado anterior sem ampliar permissões.
-- ==============================================================================

-- 1. orders: restaurar policy de INSERT observada no snapshot anterior
DROP POLICY IF EXISTS "Admin insere pedidos" ON public.orders;
DROP POLICY IF EXISTS "Clientes criam pedidos" ON public.orders;
CREATE POLICY "Clientes criam pedidos"
  ON public.orders FOR INSERT
  WITH CHECK (public.is_owner(user_id));

-- 2. order_items e stock_movements: manter estado observado (apenas admin)
--    Não adicionar permissões inexistentes; caso o snapshot pré-cutover
--    possuísse policy adicional em produção, aplique-a somente após validar o snapshot.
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

-- 3. decrement_checkout_stock: restaurar execução para authenticated (checkout legado)
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO authenticated;

-- 4. Recarregar schema cache do PostgREST
NOTIFY pgrst, 'reload schema';
