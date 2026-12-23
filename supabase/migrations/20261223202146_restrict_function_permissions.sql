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

-- Abort the migration if inherited privileges leave the intended restrictions ineffective.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.confirm_stripe_payment(uuid,text,text)'::regprocedure,
    'public.handle_new_user()'::regprocedure,
    'public.handle_new_user_v2()'::regprocedure,
    'public.prevent_admin_self_promotion()'::regprocedure
  ] LOOP
    IF has_function_privilege('anon',fn,'EXECUTE') OR has_function_privilege('authenticated',fn,'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected client execution right on %', fn;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role','public.confirm_stripe_payment(uuid,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Missing webhook permission';
  END IF;
  FOREACH fn IN ARRAY ARRAY[
    'public.admin_update_order_status(uuid,text)'::regprocedure,
    'public.admin_update_payment_status(uuid,text)'::regprocedure,
    'public.customer_change_pending_payment_method(uuid,text)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon',fn,'EXECUTE')
       OR NOT has_function_privilege('authenticated',fn,'EXECUTE')
       OR NOT has_function_privilege('service_role',fn,'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected permissions on %', fn;
    END IF;
  END LOOP;
  PERFORM public.get_cart_user(NULL::uuid), public.get_order_user(NULL::uuid), public.is_owner(NULL::uuid);
END;
$$;
