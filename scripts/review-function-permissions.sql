-- Manual hardening proposal for the audited production schema.
-- Test in staging with admin, customer, signup, cart and Stripe webhook flows first.
-- Keep this outside automatic migrations until those checks pass.
BEGIN;
SET LOCAL lock_timeout = '3s';

-- Only the server-side webhook confirms a Stripe payment.
GRANT EXECUTE ON FUNCTION public.confirm_stripe_payment(uuid,text,text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.confirm_stripe_payment(uuid,text,text)
  FROM PUBLIC, anon, authenticated;

-- Preserve the checks for admin rights and ownership inside the functions.
GRANT EXECUTE ON FUNCTION public.admin_update_order_status(uuid,text),
  public.admin_update_payment_status(uuid,text),
  public.customer_change_pending_payment_method(uuid,text) TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.admin_update_order_status(uuid,text),
  public.admin_update_payment_status(uuid,text),
  public.customer_change_pending_payment_method(uuid,text) FROM PUBLIC, anon;

-- Trigger functions do not need direct client calls.
REVOKE EXECUTE ON FUNCTION public.handle_new_user(), public.handle_new_user_v2(),
  public.prevent_admin_self_promotion() FROM PUBLIC, anon, authenticated;

-- Requires trusted owners of the public schema. Keep pg_temp last.
DO $$
BEGIN
  IF has_schema_privilege('anon','public','CREATE')
     OR has_schema_privilege('authenticated','public','CREATE') THEN
    RAISE EXCEPTION 'Client roles can create objects in public';
  END IF;
END;
$$;
ALTER FUNCTION public.set_updated_at() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.handle_new_user() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.prevent_admin_self_promotion() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.prevent_order_item_modification() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.cart_touch_on_item_change() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.is_owner(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.get_order_user(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.get_cart_user(uuid) SET search_path = pg_catalog, public, pg_temp;
COMMIT;
