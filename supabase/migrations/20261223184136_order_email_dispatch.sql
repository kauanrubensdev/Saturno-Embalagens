BEGIN;
CREATE TABLE public.order_email_dispatches (
  test_order_id uuid REFERENCES public.orders(id) ON DELETE CASCADE,
  ticket uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '90 seconds')
);
ALTER TABLE public.order_email_dispatches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_email_dispatches FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.consume_order_email_dispatch(p_ticket uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $consume$
DECLARE v_order uuid;
BEGIN
  DELETE FROM public.order_email_dispatches
   WHERE ticket = p_ticket AND expires_at > clock_timestamp() RETURNING test_order_id INTO v_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_order IS NULL THEN RETURN 'queue'; END IF;
  -- Only an explicitly issued diagnostic ticket may target a verified administrator.
  RETURN (SELECT u.email FROM public.orders o JOIN auth.users u ON u.id=o.user_id
    JOIN public.profiles p ON p.id=o.user_id JOIN public.order_email_queue q ON q.order_id=o.id
    WHERE o.id=v_order AND p.role='admin' AND u.email_confirmed_at IS NOT NULL
      AND q.email_type='order_created' AND lower(q.recipient_email)=lower(u.email));
END;
$consume$;
REVOKE ALL ON FUNCTION public.consume_order_email_dispatch(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_order_email_dispatch(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.trigger_send_order_email_worker()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_pending_count INTEGER;
  v_url TEXT;
  v_ticket uuid;
  v_request_id BIGINT;
  v_last_dispatched_at TIMESTAMPTZ;
  v_now CONSTANT TIMESTAMPTZ := clock_timestamp();
  -- Cooldown de 180 segundos (3 minutos) entre disparos bem-sucedidos
  v_cooldown_seconds CONSTANT INTEGER := 180;
BEGIN
  -- 1. Prevenção de concorrência instantânea entre sessões simultâneas
  IF NOT pg_try_advisory_xact_lock(847291048572910) THEN
    RETURN jsonb_build_object(
      'triggered', false,
      'skipped', true,
      'reason', 'Concorrência transacional detectada.'
    );
  END IF;

  -- Não disparar confirmações após cancelamento ou fora da janela de 24h.
  UPDATE public.order_email_queue AS q
     SET status = 'skipped', error_message = CASE WHEN o.status = 'cancelled'
       THEN 'Confirmação suprimida: pedido cancelado.'
       ELSE 'Confirmação suprimida: pedido com mais de 24 horas.' END
    FROM public.orders AS o
   WHERE q.order_id = o.id AND q.email_type = 'order_created'
     AND q.status = 'pending'
     AND (o.status = 'cancelled' OR o.created_at <= v_now - interval '24 hours');

  -- 2. Prevenção de sobreposição assíncrona (Cooldown persistente em public.settings)
  SELECT (value->>'dispatched_at')::TIMESTAMPTZ
    INTO v_last_dispatched_at
    FROM public.settings
   WHERE key = 'order_email_worker_lock'
   FOR UPDATE;

  IF v_last_dispatched_at IS NOT NULL AND v_last_dispatched_at > (v_now - (v_cooldown_seconds || ' seconds')::INTERVAL) THEN
    RETURN jsonb_build_object(
      'triggered', false,
      'skipped', true,
      'reason', 'Disparo recente em andamento (cooldown ativo).'
    );
  END IF;

  -- 3. Guarda de eficiência:
  -- Só consulta secrets ou aciona HTTP se houver itens pendentes ou em processing abandonados (5 minutos)
  SELECT COUNT(*)
    INTO v_pending_count
    FROM public.order_email_queue
   WHERE status = 'pending'
      OR (status = 'processing' AND updated_at <= (v_now - interval '5 minutes'));

  IF v_pending_count = 0 THEN
    RETURN jsonb_build_object(
      'triggered', false,
      'skipped', true,
      'reason', 'Fila vazia ou sem itens expirados para processar.'
    );
  END IF;

  -- A única autoridade enviada por HTTP é um ticket descartável desta fila.
  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets
    WHERE name = 'send_order_email_url';
  IF v_url IS DISTINCT FROM 'https://hlgcnxbtfrififuwtykx.supabase.co/functions/v1/send-order-email' THEN
    RAISE EXCEPTION 'URL do worker de e-mail inválida';
  END IF;
  DELETE FROM public.order_email_dispatches WHERE expires_at <= clock_timestamp();
  INSERT INTO public.order_email_dispatches DEFAULT VALUES RETURNING ticket INTO v_ticket;

  -- 5. Disparo assíncrono via net.http_post com timeout de 15 segundos
  SELECT net.http_post(
    url := v_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer email-dispatch:' || v_ticket::text
    ),
    body := jsonb_build_object(
      'batch_size', 10,
      'stale_timeout_minutes', 5,
      'dry_run', false,
      'preview_only', false
    ),
    timeout_milliseconds := 15000
  ) INTO v_request_id;

  -- 6. Validação estrita do retorno de net.http_post:
  -- Se for NULL ou inválido, aborta a transação e NÃO registra o cooldown
  IF v_request_id IS NULL THEN
    RAISE EXCEPTION 'Falha ao enfileirar requisição HTTP no pg_net: request_id retornou nulo.';
  END IF;

  -- 7. Registra o cooldown somente após a confirmação do request_id válido
  INSERT INTO public.settings (key, value, updated_at)
  VALUES (
    'order_email_worker_lock',
    jsonb_build_object('dispatched_at', v_now),
    v_now
  )
  ON CONFLICT (key) DO UPDATE
    SET value = jsonb_build_object('dispatched_at', v_now),
        updated_at = v_now;

  RETURN jsonb_build_object(
    'triggered', true,
    'pending_candidates', v_pending_count,
    'net_request_id', v_request_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.trigger_send_order_email_worker() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_send_order_email_worker() TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
