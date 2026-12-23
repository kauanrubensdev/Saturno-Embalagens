-- Only future ecommerce transitions. The queue already enforces UNIQUE(order_id, email_type).
ALTER TABLE public.order_email_queue
  DROP CONSTRAINT order_email_queue_email_type_check,
  ADD CONSTRAINT order_email_queue_email_type_check CHECK (email_type IN (
    'order_created', 'order_confirmed', 'payment_approved', 'preparing',
    'ready_for_pickup', 'shipped', 'delivered', 'cancelled'
  ));

CREATE FUNCTION public.enqueue_order_status_email()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  event_type text;
  recipient text;
  valid_email CONSTANT text := '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,}$';
BEGIN
  IF NEW.origin IS DISTINCT FROM 'ecommerce' OR OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;
  event_type := CASE
    WHEN NEW.status = 'confirmed' THEN 'order_confirmed'
    WHEN NEW.status = 'shipped' AND NEW.delivery_type = 'pickup' THEN 'ready_for_pickup'
    WHEN NEW.status = 'shipped' AND NEW.delivery_type = 'delivery' THEN 'shipped'
    WHEN NEW.status IN ('preparing','delivered','cancelled') THEN NEW.status
  END;
  IF event_type IS NULL THEN RETURN NEW; END IF;

  IF btrim(NEW.customer_email) ~ valid_email THEN
    recipient := btrim(NEW.customer_email);
  ELSE
    SELECT btrim(u.email) INTO recipient FROM auth.users u
      WHERE u.id = NEW.user_id AND btrim(u.email) ~ valid_email;
  END IF;

  INSERT INTO public.order_email_queue
    (order_id,email_type,recipient_email,status,attempts,max_attempts,error_message,payload)
  VALUES (NEW.id,event_type,coalesce(recipient,''),
    CASE WHEN recipient IS NULL THEN 'skipped' ELSE 'pending' END,0,3,
    CASE WHEN recipient IS NULL THEN 'Destinatário ausente ou inválido.' END,
    jsonb_build_object('enqueued_by','internal_system','order_status',NEW.status))
  ON CONFLICT (order_id,email_type) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_order_status_email() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER orders_enqueue_status_email
AFTER UPDATE OF status ON public.orders FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.origin = 'ecommerce')
EXECUTE FUNCTION public.enqueue_order_status_email();
