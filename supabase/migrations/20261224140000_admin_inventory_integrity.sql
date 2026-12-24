-- Preserve existing orders and counts. No backfill or historical adjustments.
SET LOCAL lock_timeout = '4s';

-- Parent rows are already filtered by the owner/admin read policies.
ALTER FUNCTION public.get_cart_user(uuid) SECURITY INVOKER;
ALTER FUNCTION public.get_order_user(uuid) SECURITY INVOKER;
ALTER FUNCTION public.is_owner(uuid) SECURITY INVOKER;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.orders, public.order_items, public.stock_movements, public.profiles,
  public.cart, public.cart_items, public.products, public.product_variants,
  public.product_images, public.categories, public.addresses, public.settings,
  public.shipping_zones FROM PUBLIC, anon, authenticated;

CREATE INDEX IF NOT EXISTS stock_movements_reference_product_idx
  ON public.stock_movements(reference, product_id, variant_id);
CREATE INDEX IF NOT EXISTS order_email_dispatches_test_order_idx
  ON public.order_email_dispatches(test_order_id);

-- Preserve variant identity for returns. Deactivate sold variants instead of deleting.
ALTER TABLE public.order_items
  DROP CONSTRAINT order_items_variant_id_fkey,
  ADD CONSTRAINT order_items_variant_id_fkey FOREIGN KEY (variant_id)
    REFERENCES public.product_variants(id) ON DELETE RESTRICT;

-- The existing cancellation RPC writes movements before updating status.
-- A mismatch aborts the entire transaction, including stock and mail queue changes.
CREATE OR REPLACE FUNCTION public.guard_order_cancellation()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
  IF OLD.status = 'cancelled' THEN
    RAISE EXCEPTION 'Pedido cancelado não pode ser reaberto. Crie um novo pedido.';
  END IF;
  IF NEW.status = 'cancelled' THEN
    IF NOT EXISTS (SELECT FROM public.order_items WHERE order_id = OLD.id)
      OR EXISTS (
        SELECT FROM public.order_items i
        WHERE i.order_id = OLD.id AND (
          (i.variant_id IS NULL AND i.variant_name IS NOT NULL)
          OR (i.variant_id IS NOT NULL AND NOT EXISTS (
            SELECT FROM public.product_variants v WHERE v.id=i.variant_id AND v.product_id=i.product_id
          ))
        )
      ) THEN
      RAISE EXCEPTION 'Confira os itens e as variações antes de cancelar.';
    END IF;
    IF EXISTS (
      WITH items AS (
        SELECT product_id, variant_id, sum(quantity) AS qty
        FROM public.order_items WHERE order_id=OLD.id GROUP BY 1,2
      ), moves AS (
        SELECT product_id, variant_id,
          sum(quantity) FILTER (WHERE movement_type='out') AS sold,
          sum(quantity) FILTER (WHERE movement_type='in') AS returned
        FROM public.stock_movements WHERE reference=OLD.id::text GROUP BY 1,2
      )
      SELECT FROM items i FULL JOIN moves m
        ON i.product_id=m.product_id AND i.variant_id IS NOT DISTINCT FROM m.variant_id
      WHERE i.qty IS NULL OR i.qty IS DISTINCT FROM m.sold OR i.qty IS DISTINCT FROM m.returned
    ) THEN
      RAISE EXCEPTION 'Movimentações divergentes. Cancelamento interrompido para conferência.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_order_cancellation() FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE TRIGGER orders_guard_cancellation BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_order_cancellation();

CREATE OR REPLACE FUNCTION public.admin_adjust_inventory(
  p_product uuid, p_variant uuid, p_expected integer, p_kind text,
  p_quantity integer, p_reason text, p_reference text
) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  current_qty integer;
  next_qty integer;
BEGIN
  IF public.is_admin() IS NOT TRUE THEN RAISE EXCEPTION 'Acesso restrito.'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('in','out','adjustment') OR p_quantity IS NULL
     OR p_quantity < 0 OR (p_kind <> 'adjustment' AND p_quantity = 0) THEN
    RAISE EXCEPTION 'Quantidade ou operação inválida.';
  END IF;
  SELECT stock_quantity INTO current_qty FROM public.products WHERE id=p_product FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Produto não encontrado.'; END IF;
  IF p_variant IS NOT NULL THEN
    SELECT stock_quantity INTO current_qty FROM public.product_variants
      WHERE id=p_variant AND product_id=p_product AND is_active FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Variação indisponível.'; END IF;
  ELSIF EXISTS (SELECT FROM public.product_variants WHERE product_id=p_product AND is_active) THEN
    RAISE EXCEPTION 'Escolha a variação.';
  END IF;
  IF current_qty IS NULL OR current_qty IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'O estoque mudou. Atualize e confira o saldo.';
  END IF;
  next_qty := CASE p_kind WHEN 'in' THEN current_qty+p_quantity
    WHEN 'out' THEN current_qty-p_quantity ELSE p_quantity END;
  IF next_qty < 0 OR next_qty=current_qty THEN RAISE EXCEPTION 'Saldo insuficiente ou sem alteração.'; END IF;
  IF p_variant IS NULL THEN
    UPDATE public.products SET stock_quantity=next_qty WHERE id=p_product;
  ELSE
    UPDATE public.product_variants SET stock_quantity=next_qty, updated_at=now() WHERE id=p_variant AND product_id=p_product;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Saldo não atualizado.'; END IF;
  INSERT INTO public.stock_movements(product_id,variant_id,movement_type,quantity,reason,reference,performed_by)
  VALUES(p_product,p_variant,p_kind,p_quantity,nullif(trim(p_reason),''),
    CASE WHEN nullif(trim(p_reference),'') IS NOT NULL THEN 'manual: ' || trim(p_reference) END,auth.uid());
  RETURN next_qty;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_adjust_inventory(uuid,uuid,integer,text,integer,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_adjust_inventory(uuid,uuid,integer,text,integer,text,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
