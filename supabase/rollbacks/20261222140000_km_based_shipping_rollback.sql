-- ==============================================================================
-- ROLLBACK SEGURO (SEM PERDA DE DADOS) DA FASE 1:
-- Reverte efeitos operacionais de 20261222140000_km_based_shipping.sql
-- SEM EXCLUIR dados, colunas ou tabelas necessários aos pedidos e carrinhos
-- criados após a publicação.
--
-- PRINCÍPIO DE PRESERVAÇÃO:
--   - NENHUM pedido (orders), item (order_items), cotação vinculada
--     (shipping_quotes), movimentação (stock_movements) ou carrinho (cart_items)
--     criado após a publicação é apagado.
--   - Mantém public.shipping_quotes, colunas extras de orders/order_items/
--     stock_movements/cart_items e 'stripe_online' em orders_payment_method_check
--     para preservar integridade referencial e histórico.
--   - Mantém admin_update_order_status com suporte a variant_id para que
--     cancelamentos futuros de pedidos pós-publicação continuem repondo o
--     estoque correto das variações e dos produtos simples.
--   - Reverte settings.delivery_settings para o modo legado (preservando
--     shipping_zones intacta) para que o checkout legado volte a operar.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Desativar criação de novos pedidos via RPC exclusiva da Fase 1
--    (mantendo dados já gravados intactos)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.create_ecommerce_order_atomic(
  UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, UUID, TEXT, TEXT, DECIMAL, TEXT, TEXT
) FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_shipping_quotes(INTEGER)
  FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------
-- 2. Reverter chaves de modo por km em delivery_settings
--    (preserva shipping_zones e suas políticas intactas)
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
-- 3. Restaurar execução de decrement_checkout_stock para authenticated
--    (com bypass transacional compatível com products_stock_protected)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO authenticated;

-- ------------------------------------------------------------------------------
-- 4. Manter políticas de INSERT anteriores observadas no snapshot
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Admin insere pedidos" ON public.orders;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'orders'
      AND policyname = 'Clientes criam pedidos'
  ) THEN
    CREATE POLICY "Clientes criam pedidos"
      ON public.orders FOR INSERT
      WITH CHECK (public.is_owner(user_id));
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 5. Recarregar schema cache do PostgREST
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- NOTA OPERACIONAL — LIMPEZA ESTRUTURAL OPCIONAL PÓS-QUARENTENA:
-- NÃO execute DROP TABLE / DROP COLUMN enquanto houver pedidos, cotações,
-- movimentações ou itens de carrinho gravados após a publicação.
-- Caso precise auditar antes de arquivar colunas no futuro (somente em janela
-- planejada após migração histórica completa), verifique primeiro:
--   SELECT COUNT(*) FROM public.orders WHERE shipping_quote_id IS NOT NULL;
--   SELECT COUNT(*) FROM public.order_items WHERE variant_id IS NOT NULL;
--   SELECT COUNT(*) FROM public.cart_items WHERE variant_id IS NOT NULL;
-- ==============================================================================
