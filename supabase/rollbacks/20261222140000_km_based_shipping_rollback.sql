-- ==============================================================================
-- ROLLBACK SEGURO (ZERO PERDA DE DADOS) DA FASE 1:
-- Reverte efeitos operacionais de 20261222140000_km_based_shipping.sql
-- SEM EXCLUIR dados, colunas ou tabelas necessários aos pedidos, movimentações,
-- cotações e carrinhos criados após a publicação.
--
-- PRINCÍPIO DE PRESERVAÇÃO (ZERO PERDA DE DADOS PÓS-PUBLICAÇÃO):
--   - NENHUM `DROP TABLE`, `DROP COLUMN`, `DELETE` ou `TRUNCATE` é executado em
--     `orders`, `order_items`, `stock_movements`, `shipping_quotes`, `cart_items`,
--     `product_variants` ou `settings_migration_snapshots`.
--   - Preserva `orders_payment_method_check` (com `stripe_online` e demais
--     métodos) e `admin_update_order_status` (com suporte a `variant_id`) para
--     que cancelamentos futuros de pedidos pós-publicação continuem repondo o
--     estoque correto de variações e produtos simples.
--   - Restaura EXATAMENTE os valores e tipos originais de `pickup_address`
--     (ex.: `jsonb_typeof = 'string'`) e `delivery_settings` (ex.: `'object'`)
--     consultando `public.settings_migration_snapshots`, preservando
--     `shipping_zones` intacta e sem coagir tipos.
--   - Restaura `"Clientes criam pedidos"` (`public.is_owner(user_id)`) em
--     `public.orders`, deixando explícito que `order_items` (`is_admin()`) e
--     `stock_movements` (somente admin) permanecem exclusivos de administrador
--     conforme auditado em produção.
-- ==============================================================================

-- LIMITAÇÃO CONHECIDA — TRIGGER set_settings_updated_at (PRODUÇÃO):
--   public.settings possui o trigger `set_settings_updated_at BEFORE UPDATE`,
--   que sobrescreve `updated_at` com NOW() em qualquer UPDATE (inclusive no
--   ramo ON CONFLICT DO UPDATE). O trigger é INTENCIONALMENTE mantido ativo
--   (não é desativado por este rollback). Consequência: `value` e o tipo JSON
--   (jsonb_typeof) são restaurados fielmente, mas `updated_at` refletirá o
--   horário do rollback, e não `previous_updated_at` do snapshot. O valor
--   original de updated_at permanece auditável em
--   public.settings_migration_snapshots.previous_updated_at.
--
-- EXECUÇÃO TRANSACIONAL INTEGRAL / SNAPSHOTS OBRIGATÓRIOS:
--   Todo o script roda em uma única transação (BEGIN ... COMMIT). A ausência
--   da tabela de snapshots, de qualquer snapshot obrigatório (pickup_address,
--   delivery_settings) ou um snapshot inválido (existed=false, previous_value
--   NULL, tipo JSON ausente ou diferente de 'string' / 'object', formatos
--   confirmados em produção) gera RAISE EXCEPTION
--   (ROLLBACK_ABORTED), revertendo TODA a transação — sem reversão parcial
--   silenciosa. SQL Editor: executar o arquivo INTEIRO de uma vez (se a sessão ficar em
--   "current transaction is aborted", executar ROLLBACK;). psql:
--   psql -v ON_ERROR_STOP=1 -f <arquivo> (sem --single-transaction).
-- ==============================================================================

BEGIN;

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
-- 2. Restaurar EXATAMENTE valores e tipos originais de pickup_address e
--    delivery_settings via public.settings_migration_snapshots
--    (preserva shipping_zones e seus dados intactos; sem DELETE nem coerção)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  c_migration_version CONSTANT TEXT := '20261222140000_km_based_shipping';
  v_snap              RECORD;
  v_found_pickup      BOOLEAN := false;
  v_found_delivery    BOOLEAN := false;
  v_expected_type     TEXT;
BEGIN
  IF to_regclass('public.settings_migration_snapshots') IS NULL THEN
    RAISE EXCEPTION 'ROLLBACK_ABORTED: tabela public.settings_migration_snapshots não encontrada; nenhuma alteração aplicada.';
  END IF;

  -- Pré-validação: snapshots obrigatórios precisam existir e ser válidos ANTES de qualquer escrita
  SELECT
    bool_or(setting_key = 'pickup_address'),
    bool_or(setting_key = 'delivery_settings')
  INTO v_found_pickup, v_found_delivery
  FROM public.settings_migration_snapshots
  WHERE migration_version = c_migration_version
    AND setting_key IN ('pickup_address', 'delivery_settings');

  IF NOT COALESCE(v_found_pickup, false) THEN
    RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot obrigatório ausente (migration_version=%, setting_key=pickup_address); nenhuma alteração aplicada.',
      c_migration_version;
  END IF;

  IF NOT COALESCE(v_found_delivery, false) THEN
    RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot obrigatório ausente (migration_version=%, setting_key=delivery_settings); nenhuma alteração aplicada.',
      c_migration_version;
  END IF;

  -- Validação estrita contra os formatos originais confirmados em produção:
  --   pickup_address    -> jsonb_typeof = 'string'
  --   delivery_settings -> jsonb_typeof = 'object'
  FOR v_snap IN
    SELECT setting_key, existed, previous_value, previous_jsonb_type
    FROM public.settings_migration_snapshots
    WHERE migration_version = '20261222140000_km_based_shipping'
      AND setting_key IN ('pickup_address', 'delivery_settings')
    ORDER BY setting_key ASC
  LOOP
    v_expected_type := CASE v_snap.setting_key
      WHEN 'pickup_address' THEN 'string'
      WHEN 'delivery_settings' THEN 'object'
    END;

    IF v_snap.existed IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot inválido para setting_key=% (existed=%; produção confirmou que a chave existia antes da migration).',
        v_snap.setting_key, v_snap.existed;
    END IF;

    IF v_snap.previous_value IS NULL THEN
      RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot inválido para setting_key=% (previous_value NULL).',
        v_snap.setting_key;
    END IF;

    IF v_snap.previous_jsonb_type IS NULL THEN
      RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot inválido para setting_key=% (tipo JSON ausente em previous_jsonb_type).',
        v_snap.setting_key;
    END IF;

    IF v_snap.previous_jsonb_type IS DISTINCT FROM v_expected_type THEN
      RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot inválido para setting_key=% (tipo registrado % incompatível com o formato confirmado em produção: %).',
        v_snap.setting_key, v_snap.previous_jsonb_type, v_expected_type;
    END IF;

    IF jsonb_typeof(v_snap.previous_value) IS DISTINCT FROM v_expected_type THEN
      RAISE EXCEPTION 'ROLLBACK_ABORTED: snapshot inválido para setting_key=% (previous_value com tipo % incompatível com o formato confirmado em produção: %).',
        v_snap.setting_key, jsonb_typeof(v_snap.previous_value), v_expected_type;
    END IF;
  END LOOP;

  -- Aplicação (somente após validação completa de AMBOS os snapshots)
  FOR v_snap IN
    SELECT setting_key, previous_value, previous_updated_at
    FROM public.settings_migration_snapshots
    WHERE migration_version = '20261222140000_km_based_shipping'
      AND setting_key IN ('pickup_address', 'delivery_settings')
    ORDER BY setting_key ASC
  LOOP
    -- Nota: set_settings_updated_at (BEFORE UPDATE) sobrescreve updated_at com NOW()
    -- no ramo DO UPDATE; trigger mantido ativo intencionalmente.
    INSERT INTO public.settings (key, value, updated_at)
    VALUES (
      v_snap.setting_key,
      v_snap.previous_value,
      COALESCE(v_snap.previous_updated_at, NOW())
    )
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value,
          updated_at = EXCLUDED.updated_at;

    RAISE NOTICE 'Setting % restaurado exatamente do snapshot (jsonb_typeof = %).',
      v_snap.setting_key, jsonb_typeof(v_snap.previous_value);
  END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- 3. Restaurar execução de decrement_checkout_stock para authenticated
--    (conforme baseline pré-Fase 1; sem presumir fluxo cliente completo em
--    order_items/stock_movements, que seguem exclusivos de administrador)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decrement_checkout_stock(UUID, INTEGER, UUID) TO authenticated;

-- ------------------------------------------------------------------------------
-- 4. Restaurar política de INSERT em orders e explicitar escopo admin-only
--    em order_items e stock_movements (conforme auditado em produção)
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

-- NOTA DE SEGURANÇA (ESTADO AUDITADO EM PRODUÇÃO):
--   - public.order_items (INSERT): permanece exclusivo de administrador (`is_admin()`).
--   - public.stock_movements: permanece exclusivo de administrador.
--   - orders_payment_method_check e admin_update_order_status (com variant_id)
--     são preservados integralmente para histórico e cancelamentos futuros.

-- ------------------------------------------------------------------------------
-- 5. Recarregar schema cache do PostgREST
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

COMMIT;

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
