import { cashLabel } from '@/lib/paymentLabel';
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router';
import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Header } from '@/components/customer/Header';
import { Footer } from '@/components/customer/Footer';
import { useAuth } from '@/hooks/useAuth';
import { useCart, type CartItemType } from '@/hooks/useCart';
import { supabase } from '@/integrations/supabase/client';
import { formatDistanceKmBRL } from '@/lib/printReceipt';
import type { RootRouteContext } from '@/routes/__root';
import { toast } from 'sonner';
import {
  Truck,
  Building2,
  Banknote,
  MapPin,
  Plus,
  Check,
  CheckCircle2,
  ShoppingBag,
  Loader2,
  Clock,
  ShieldCheck,
  FileText,
  CreditCard,
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  ArrowLeft,
  QrCode,
  Copy,
  RefreshCw,
  Navigation,
} from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { Profile } from '@/types/auth';
import {
  loadStripe,
  type ConfirmPaymentData,
  type StripeElementsOptions,
  type StripeExpressCheckoutElementReadyEvent,
  type StripeExpressCheckoutElementConfirmEvent,
  type StripePaymentElementOptions,
} from '@stripe/stripe-js';
import { Elements, PaymentElement, ExpressCheckoutElement, useStripe, useElements } from '@stripe/react-stripe-js';

// ── Stripe public key — safe to expose in the frontend ──────────────────────
const rawStripePublishableKey =
  (import.meta.env['VITE_STRIPE_PUBLISHABLE_KEY'] as string) || '';
const STRIPE_PUBLISHABLE_KEY = rawStripePublishableKey.trim().replace(/^["']|["']$/g, '');

// Lazy-initialize Stripe to avoid loading the SDK on every page
let stripePromise: ReturnType<typeof loadStripe> | null = null;
const getStripe = () => {
  if (!stripePromise && STRIPE_PUBLISHABLE_KEY) {
    stripePromise = loadStripe(STRIPE_PUBLISHABLE_KEY);
  }
  return stripePromise;
};

function getAuthFromRouteContext(context: unknown): RootRouteContext['auth'] | undefined {
  if (typeof context === 'object' && context !== null && 'auth' in context) {
    return (context as { auth?: RootRouteContext['auth'] }).auth;
  }
  return undefined;
}

export const Route = createFileRoute('/checkout')({
  head: () => ({ meta: [{ name: 'robots', content: 'noindex, nofollow' }] }),
  beforeLoad: async ({ context }) => {
    const auth = getAuthFromRouteContext(context);
    if (!auth?.authReady) {
      return;
    }
    if (!auth.user) {
      throw redirect({ to: '/login' });
    }
  },
  component: CheckoutPage,
});

// ── Types ────────────────────────────────────────────────────────────────────

export type PaymentMethodOption =
  | 'abacate_pix'
  | 'card'
  | 'apple_pay'
  | 'google_pay'
  | 'boleto'
  | 'cash_on_delivery';

interface CustomerAddress {
  id: string;
  user_id: string;
  street: string;
  number: string;
  complement: string | null;
  neighborhood: string;
  city: string;
  state: string;
  zip_code: string;
  is_default: boolean;
}

interface CompletedOrderData {
  id: string;
  created_at: string;
  total: number;
  subtotal: number;
  shipping_cost: number;
  shipping_distance_meters?: number | null;
  shipping_distance_km?: number | null;
  shipping_price_per_km?: number | null;
  shipping_provider?: string | null;
  delivery_type: 'delivery' | 'pickup';
  payment_method: string;
  payment_status: string;
  customer_note: string | null;
  shipping_address?: CustomerAddress | null;
  pickup_address?: string | null;
  items: {
    product_name: string;
    product_price: number;
    quantity: number;
    total_price: number;
  }[];
}

/** State for orders paying via AbacatePay PIX */
export interface AbacatePixPaymentState {
  orderId: string;
  total: number;
  pixId: string;
  brCode: string;
  qrCodeBase64: string | null;
  expiresAt: string | null;
  orderData: CompletedOrderData;
  /** Whether payment was confirmed via webhook (realtime or polling) */
  isPaid: boolean;
}

/** State for orders that require online payment via Stripe */
interface StripePaymentState {
  orderId: string;
  total: number;
  clientSecret: string;
  selectedMethod: 'card' | 'apple_pay' | 'google_pay' | 'boleto';
  orderData: CompletedOrderData;
  /** Whether confirmed payment by Stripe (via realtime or polling) */
  isPaid: boolean;
  /** Whether the boleto PDF URL is available after payment submission */
  boletoPdfUrl: string | null;
  boletoHostedUrl: string | null;
}

interface DeliverySettingsConfig {
  delivery_enabled: boolean;
  pickup_enabled: boolean;
  shipping_cost: number;
  pickup_address: string;
}

export interface PaymentSettingsConfig {
  pix_enabled: boolean;
  card_enabled: boolean;
  apple_pay_enabled: boolean;
  google_pay_enabled: boolean;
  boleto_enabled: boolean;
  cash_on_delivery_enabled: boolean;
}

export const DEFAULT_PAYMENT_SETTINGS: PaymentSettingsConfig = {
  pix_enabled: true,
  card_enabled: true,
  apple_pay_enabled: true,
  google_pay_enabled: true,
  boleto_enabled: true,
  cash_on_delivery_enabled: true,
};

const PAYMENT_PRIORITY_ORDER: PaymentMethodOption[] = [
  'abacate_pix',
  'card',
  'apple_pay',
  'google_pay',
  'boleto',
  'cash_on_delivery',
];

function isPaymentMethodEnabled(
  method: PaymentMethodOption | null | undefined,
  cfg: PaymentSettingsConfig
): boolean {
  if (!method) return false;
  switch (method) {
    case 'abacate_pix':
      return cfg.pix_enabled;
    case 'card':
      return cfg.card_enabled;
    case 'apple_pay':
      return cfg.apple_pay_enabled;
    case 'google_pay':
      return cfg.google_pay_enabled;
    case 'boleto':
      return cfg.boleto_enabled;
    case 'cash_on_delivery':
      return cfg.cash_on_delivery_enabled;
    default:
      return false;
  }
}

function getFirstAvailablePaymentMethod(cfg: PaymentSettingsConfig): PaymentMethodOption | null {
  for (const method of PAYMENT_PRIORITY_ORDER) {
    if (isPaymentMethodEnabled(method, cfg)) {
      return method;
    }
  }
  return null;
}

interface ShippingQuotePayload {
  quote_id: string;
  quote_expires_at: string;
  distance_meters: number;
  distance_km: number;
  price_per_km: number;
  shipping_cost: number;
  provider: string;
  reused?: boolean;
}

interface CalculatedShippingState {
  loading: boolean;
  available: boolean | null;
  shipping_cost: number | null;
  distance_meters: number | null;
  distance_km: number | null;
  price_per_km: number | null;
  provider: string | null;
  quote_id: string | null;
  quote_expires_at: string | null;
  reused: boolean;
  error: string | null;
  error_code: string | null;
}

const INITIAL_CALCULATED_SHIPPING: CalculatedShippingState = {
  loading: false,
  available: null,
  shipping_cost: null,
  distance_meters: null,
  distance_km: null,
  price_per_km: null,
  provider: null,
  quote_id: null,
  quote_expires_at: null,
  reused: false,
  error: null,
  error_code: null,
};

const DEFAULT_PICKUP_ADDRESS =
  'Rua Urupema, 150 - São Cosme de Baixo, Santa Luzia - MG, CEP 33130-140';

const DEFAULT_DELIVERY_SETTINGS: DeliverySettingsConfig = {
  delivery_enabled: true,
  pickup_enabled: true,
  shipping_cost: 0,
  pickup_address: DEFAULT_PICKUP_ADDRESS,
};

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idemp-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { name?: unknown; context?: unknown; message?: unknown };
  if (errObj.name === 'AbortError') return true;
  if (errObj.context && typeof errObj.context === 'object') {
    const ctx = errObj.context as { name?: unknown };
    if (ctx.name === 'AbortError') return true;
  }
  if (typeof errObj.message === 'string' && errObj.message.toLowerCase().includes('abort')) {
    return true;
  }
  return false;
}

interface ParsedEdgeError {
  status: number | null;
  code: string | null;
  message: string | null;
  reason: string | null;
  quote: ShippingQuotePayload | null;
}

async function parseEdgeFunctionError(
  error: unknown,
  response?: Response
): Promise<ParsedEdgeError> {
  const errContext =
    error && typeof error === 'object' && 'context' in error
      ? (error as { context?: unknown }).context
      : undefined;
  const targetResponse =
    response ?? (errContext instanceof Response ? errContext : undefined);

  const status = targetResponse ? targetResponse.status : null;
  let body: Record<string, unknown> | null = null;

  if (targetResponse) {
    try {
      const parsed: unknown = await targetResponse.clone().json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
  }

  const code = typeof body?.['code'] === 'string' ? body['code'] : null;
  const reason = typeof body?.['reason'] === 'string' ? body['reason'] : null;
  const bodyError = typeof body?.['error'] === 'string' ? body['error'] : null;
  const bodyDetails = typeof body?.['details'] === 'string' ? body['details'] : null;
  const fallbackMsg = error instanceof Error ? error.message : null;

  let quote: ShippingQuotePayload | null = null;
  const rawQuote = body?.['quote'];
  if (rawQuote && typeof rawQuote === 'object' && !Array.isArray(rawQuote)) {
    const q = rawQuote as Record<string, unknown>;
    if (
      typeof q['quote_id'] === 'string' &&
      typeof q['quote_expires_at'] === 'string' &&
      q['shipping_cost'] !== undefined &&
      q['distance_meters'] !== undefined &&
      q['distance_km'] !== undefined
    ) {
      quote = {
        quote_id: q['quote_id'],
        quote_expires_at: q['quote_expires_at'],
        distance_meters: Number(q['distance_meters']),
        distance_km: Number(q['distance_km']),
        price_per_km: Number(q['price_per_km'] ?? 1.7),
        shipping_cost: Number(q['shipping_cost']),
        provider: typeof q['provider'] === 'string' ? q['provider'] : 'tomtom',
        ...(typeof q['reused'] === 'boolean' ? { reused: q['reused'] } : {}),
      };
    }
  }

  return {
    status,
    code,
    message: bodyError || bodyDetails || fallbackMsg,
    reason,
    quote,
  };
}

function formatQuoteExpiryClock(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function formatCountdownMMSS(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// ── Brand Icons ─────────────────────────────────────────────────────────────

function ApplePayIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.37c.61-.75 1.04-1.8 0.92-2.87-.9.04-2.03.62-2.67 1.37-.56.65-.99 1.7-0.85 2.72 1.01.08 2.01-.52 2.6-1.22z" />
    </svg>
  );
}

function GooglePayIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M12.24 10.285V14.4h6.872c-.297 1.636-1.75 4.8-6.872 4.8-4.14 0-7.518-3.39-7.518-7.56 0-4.17 3.378-7.56 7.518-7.56 2.355 0 3.93.996 4.827 1.848l3.297-3.174C18.291 1.014 15.534 0 12.24 0 5.478 0 0 5.484 0 12.24s5.478 12.24 12.24 12.24c7.065 0 11.754-4.962 11.754-11.958 0-.804-.087-1.416-.192-2.238H12.24z" />
    </svg>
  );
}

// ── StripePaymentForm Component ──────────────────────────────────────────────
// Rendered inside the <Elements> provider; has access to useStripe/useElements

interface StripePaymentFormProps {
  stripePaymentState: StripePaymentState;
  customerProfile: Profile | null;
  customerUser: { email?: string } | null;
  onPaymentConfirmed: () => void;
  onBoletoIssued: (pdfUrl: string | null, hostedUrl: string | null) => void;
  onChangeMethod: () => void;
  formatBRL: (val: number) => string;
}

/**
 * Maps technical Stripe.js errors and decline codes into secure, user-friendly messages
 * and logs non-sensitive diagnostics without logging full card numbers, CVC or secrets.
 */
function formatStripeError(error: unknown): string {
  const errObj =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};

  // Safe diagnostic log without sensitive data
  console.error('[STRIPE-CONFIRM-ERROR]', {
    type: errObj['type'],
    code: errObj['code'],
    decline_code: errObj['decline_code'],
    param: errObj['param'],
    message: errObj['message'],
  });

  const rawMessage = typeof errObj['message'] === 'string' ? errObj['message'] : '';
  const lowerMsg = rawMessage.toLowerCase();
  const declineCode = typeof errObj['decline_code'] === 'string' ? errObj['decline_code'] : '';
  const code = typeof errObj['code'] === 'string' ? errObj['code'] : '';

  // 1. Boleto specific CNPJ validation
  if (
    lowerMsg.includes('the boleto tax id cannot match your legal entity tax id') ||
    lowerMsg.includes('tax id cannot match')
  ) {
    return 'O CPF/CNPJ informado pertence à loja emissora. Informe seu próprio CPF ou CNPJ de comprador.';
  }

  // 2. Test card used in live production environment
  if (
    declineCode === 'testmode_charges_only' ||
    lowerMsg.includes('testmode_charges_only') ||
    lowerMsg.includes('test card')
  ) {
    return 'O ambiente atual está configurado em modo de produção (chaves ativas). Cartões de teste não são aceitos; utilize um cartão de crédito real.';
  }

  // 3. Card decline codes
  switch (declineCode) {
    case 'insufficient_funds':
      return 'Saldo ou limite insuficiente no cartão.';
    case 'lost_card':
    case 'stolen_card':
    case 'pickup_card':
      return 'Cartão bloqueado pelo banco emissor. Entre em contato com seu banco.';
    case 'expired_card':
      return 'Cartão vencido. Por favor, confira a data de validade.';
    case 'incorrect_cvc':
      return 'Código de segurança (CVC) incorreto. Confira os dígitos no verso do cartão.';
    case 'processing_error':
      return 'Erro temporário de comunicação com a operadora do cartão. Tente novamente em instantes.';
    case 'do_not_honor':
    case 'generic_decline':
      return 'O banco emissor não autorizou a transação. Verifique se o cartão está liberado para compras online ou tente outro cartão.';
    case 'fraudulent':
      return 'Transação não autorizada pelas regras de segurança do banco emissor.';
    case 'transaction_not_allowed':
      return 'Operação não permitida pelo emissor para este cartão. Verifique com seu banco se a função crédito está ativa.';
  }

  // 4. Stripe error codes
  switch (code) {
    case 'expired_card':
      return 'Cartão vencido. Por favor, confira a data de validade.';
    case 'incorrect_cvc':
      return 'Código de segurança (CVC) incorreto.';
    case 'incorrect_number':
      return 'Número de cartão inválido. Confira os dados digitados.';
    case 'card_not_supported':
      return 'Bandeira ou tipo de cartão não suportado. Tente outro cartão.';
    case 'card_declined':
      return 'Seu cartão foi recusado pelo banco emissor. Verifique com seu banco ou tente outro cartão.';
  }

  return rawMessage || 'Erro ao processar o pagamento. Verifique os dados do cartão ou tente outro cartão.';
}

function StripePaymentForm({
  stripePaymentState,
  customerProfile,
  customerUser,
  onPaymentConfirmed,
  onBoletoIssued,
  onChangeMethod,
  formatBRL,
}: StripePaymentFormProps) {
  const stripe = useStripe();
  const elements = useElements();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [paymentReady, setPaymentReady] = useState(false);
  const [walletAvailable, setWalletAvailable] = useState<boolean | null>(null);

  const selectedMethod = stripePaymentState.selectedMethod;
  const isExpressWallet = selectedMethod === 'apple_pay' || selectedMethod === 'google_pay';

  const buildBillingDetails = useCallback(() => {
    const shippingAddress = stripePaymentState.orderData?.shipping_address;
    const details: {
      name?: string;
      email?: string;
      phone?: string;
      address?: {
        country: string;
        line1?: string;
        line2?: string;
        city?: string;
        state?: string;
        postal_code?: string;
      };
    } = {};

    if (customerProfile?.name) {
      details.name = customerProfile.name;
    }
    if (customerUser?.email) {
      details.email = customerUser.email;
    }
    if (customerProfile?.phone) {
      details.phone = customerProfile.phone;
    }
    if (shippingAddress) {
      const addressObj: {
        country: string;
        line1?: string;
        line2?: string;
        city?: string;
        state?: string;
        postal_code?: string;
      } = {
        country: 'BR',
      };
      if (shippingAddress.street) {
        addressObj.line1 = `${shippingAddress.street}${shippingAddress.number ? `, ${shippingAddress.number}` : ''}`;
      }
      const line2 = [shippingAddress.complement, shippingAddress.neighborhood]
        .filter(Boolean)
        .join(' - ');
      if (line2) {
        addressObj.line2 = line2;
      }
      if (shippingAddress.city) {
        addressObj.city = shippingAddress.city;
      }
      if (shippingAddress.state) {
        addressObj.state = shippingAddress.state;
      }
      if (shippingAddress.zip_code) {
        addressObj.postal_code = shippingAddress.zip_code;
      }
      details.address = addressObj;
    }
    return details;
  }, [
    customerProfile?.name,
    customerProfile?.phone,
    customerUser?.email,
    stripePaymentState.orderData?.shipping_address,
  ]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!stripe || !elements) return;

    setIsSubmitting(true);
    setPaymentError(null);

    try {
      const billingDetails = buildBillingDetails();
      const confirmParams: Partial<ConfirmPaymentData> = {
        return_url: window.location.href,
      };

      if (Object.keys(billingDetails).length > 0) {
        confirmParams.payment_method_data = {
          billing_details: billingDetails,
        };
      }

      const { error, paymentIntent } = await stripe.confirmPayment({
        elements,
        confirmParams,
        redirect: 'if_required',
      });

      if (error) {
        const errorMsg = formatStripeError(error);
        setPaymentError(errorMsg);
        toast.error(errorMsg);
        return;
      }

      if (paymentIntent) {
        // Check if this is a boleto payment (status = requires_action, next_action = display_boleto_details)
        if (paymentIntent.status === 'requires_action') {
          const piRecord = paymentIntent as unknown as {
            next_action?: {
              type?: string;
              display_boleto_details?: {
                boleto_pdf?: string | null;
                pdf?: string | null;
                hosted_voucher_url?: string | null;
              };
            };
          };
          const nextAction = piRecord.next_action;
          if (nextAction?.type === 'display_boleto_details') {
            const boleto = nextAction.display_boleto_details;
            const pdfUrl = boleto?.boleto_pdf || boleto?.pdf || null;
            const hostedUrl = boleto?.hosted_voucher_url || null;
            onBoletoIssued(pdfUrl, hostedUrl);
            toast.success(
              'Boleto gerado com sucesso! Realize o pagamento dentro do prazo para confirmar seu pedido.'
            );
            return;
          }
        }

        if (paymentIntent.status === 'succeeded') {
          onPaymentConfirmed();
          toast.success('Pagamento confirmado com sucesso!');
        } else if (paymentIntent.status === 'processing') {
          toast.info(
            'Seu pagamento está sendo processado. Você será notificado assim que for confirmado.'
          );
        }
      }
    } catch (err: unknown) {
      const errorMsg = formatStripeError(err);
      setPaymentError(errorMsg);
      toast.error(errorMsg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Express Checkout handler for Apple Pay & Google Pay
  const handleExpressConfirm = async (_event: StripeExpressCheckoutElementConfirmEvent) => {
    if (!stripe || !elements) return;
    setIsSubmitting(true);
    setPaymentError(null);

    try {
      const billingDetails = buildBillingDetails();
      const confirmParams: Partial<ConfirmPaymentData> = {
        return_url: window.location.href,
      };

      if (Object.keys(billingDetails).length > 0) {
        confirmParams.payment_method_data = {
          billing_details: billingDetails,
        };
      }

      const { error, paymentIntent } = await stripe.confirmPayment({
        elements,
        clientSecret: stripePaymentState.clientSecret,
        confirmParams,
        redirect: 'if_required',
      });

      if (error) {
        const errorMsg = formatStripeError(error);
        setPaymentError(errorMsg);
        toast.error(errorMsg);
        return;
      }

      if (paymentIntent) {
        if (paymentIntent.status === 'succeeded') {
          onPaymentConfirmed();
          toast.success('Pagamento confirmado com sucesso!');
        } else if (paymentIntent.status === 'processing') {
          toast.info('Seu pagamento está sendo processado.');
        }
      }
    } catch (err: unknown) {
      const errorMsg = formatStripeError(err);
      setPaymentError(errorMsg);
      toast.error(errorMsg);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleExpressReady = (event: StripeExpressCheckoutElementReadyEvent) => {
    setPaymentReady(true);
    const methods = event?.availablePaymentMethods;
    if (selectedMethod === 'apple_pay') {
      setWalletAvailable(Boolean(methods?.applePay));
    } else if (selectedMethod === 'google_pay') {
      setWalletAvailable(Boolean(methods?.googlePay));
    } else {
      setWalletAvailable(true);
    }
  };

  const expressCheckoutOptions = useMemo(() => {
    const isApplePay = selectedMethod === 'apple_pay';
    const isGooglePay = selectedMethod === 'google_pay';
    return {
      buttonTheme: {
        applePay: 'black' as const,
        googlePay: 'black' as const,
      },
      buttonHeight: 48,
      paymentMethods: {
        applePay: isApplePay ? ('always' as const) : ('never' as const),
        googlePay: isGooglePay ? ('always' as const) : ('never' as const),
        link: 'never' as const,
        paypal: 'never' as const,
        amazonPay: 'never' as const,
        klarna: 'never' as const,
      },
    };
  }, [selectedMethod]);

  // Tailored PaymentElement options based on the chosen individual method (Card or Boleto)
  const paymentElementOptions = useMemo((): StripePaymentElementOptions => {
    const billingDetails = buildBillingDetails();

    if (selectedMethod === 'card') {
      const options: StripePaymentElementOptions = {
        layout: 'tabs',
        paymentMethodOrder: ['card'],
        wallets: {
          applePay: 'never',
          googlePay: 'never',
        },
      };

      if (Object.keys(billingDetails).length > 0) {
        options.defaultValues = { billingDetails };
      }

      return options;
    }

    if (selectedMethod === 'boleto') {
      const options: StripePaymentElementOptions = {
        layout: 'tabs',
        paymentMethodOrder: ['boleto'],
        wallets: {
          applePay: 'never',
          googlePay: 'never',
        },
      };

      if (Object.keys(billingDetails).length > 0) {
        options.defaultValues = { billingDetails };
      }

      return options;
    }

    return {
      layout: 'tabs' as const,
    };
  }, [selectedMethod, buildBillingDetails]);

  const buttonLabel = useMemo(() => {
    if (selectedMethod === 'boleto') {
      return `Gerar Boleto (${formatBRL(stripePaymentState.total)})`;
    }
    return `Confirmar Pagamento com Cartão (${formatBRL(stripePaymentState.total)})`;
  }, [selectedMethod, stripePaymentState.total, formatBRL]);

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {/* Stripe Loading Placeholder */}
      {!paymentReady && (
        <div
          className="p-6 rounded-xl border border-dashed flex flex-col items-center justify-center gap-3 text-center my-2"
          style={{ backgroundColor: 'var(--muted)', borderColor: 'var(--border)' }}
        >
          <Loader2 className="w-6 h-6 animate-spin text-primary" />
          <div className="space-y-1">
            <p className="text-sm font-semibold" style={{ color: 'var(--foreground)' }}>
              Carregando opções de pagamento...
            </p>
            <p className="text-xs text-muted-foreground">
              Inicializando ambiente seguro com a Stripe
            </p>
          </div>
        </div>
      )}

      {/* Express Checkout Element (Apple Pay & Google Pay) or Payment Element (Card & Boleto) */}
      {isExpressWallet ? (
        <div className="space-y-4">
          <div className={!paymentReady ? 'hidden' : 'block'}>
            <ExpressCheckoutElement
              options={expressCheckoutOptions}
              onConfirm={handleExpressConfirm}
              onReady={handleExpressReady}
            />
          </div>

          {/* Fallback guidance if wallet is not available on this specific device/browser */}
          {paymentReady && walletAvailable === false && (
            <div
              className="p-4 rounded-xl border text-xs space-y-2 text-left"
              style={{
                backgroundColor: 'rgba(234, 179, 8, 0.08)',
                borderColor: 'rgba(234, 179, 8, 0.3)',
                color: '#854d0e',
              }}
            >
              <div className="flex items-center gap-1.5 font-bold">
                <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                <span>
                  {selectedMethod === 'apple_pay'
                    ? 'Apple Pay indisponível neste navegador ou dispositivo'
                    : 'Google Pay indisponível neste navegador ou dispositivo'}
                </span>
              </div>
              <p className="leading-relaxed">
                {selectedMethod === 'apple_pay'
                  ? 'Para pagar com Apple Pay, utilize o navegador Safari em um dispositivo Apple (iPhone, iPad ou Mac) com um cartão configurado na sua Carteira (Apple Wallet).'
                  : 'Para pagar com Google Pay, utilize o Google Chrome ou um dispositivo Android com sua conta Google e um cartão cadastrado no Google Pay.'}
              </p>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onChangeMethod}
                  className="w-full py-2.5 px-4 rounded-xl text-xs font-bold text-white transition-all hover:opacity-90 flex items-center justify-center gap-1.5 cursor-pointer"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  <CreditCard className="w-3.5 h-3.5" />
                  <span>Trocar para Cartão de Crédito / Boleto</span>
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className={!paymentReady ? 'hidden' : 'block'}>
          <PaymentElement onReady={() => setPaymentReady(true)} options={paymentElementOptions} />
        </div>
      )}

      {paymentError && (
        <div
          className="p-3.5 rounded-xl text-xs border flex items-start gap-2"
          style={{
            backgroundColor: 'rgba(239, 68, 68, 0.08)',
            borderColor: 'rgba(239, 68, 68, 0.25)',
            color: '#dc2626',
          }}
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <span>{paymentError}</span>
        </div>
      )}

      <div className="space-y-2.5 pt-2">
        {!isExpressWallet && (
          <button
            type="submit"
            disabled={!stripe || !elements || !paymentReady || isSubmitting}
            className="w-full py-3.5 px-6 rounded-xl font-bold text-white text-sm transition-all hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
            style={{ backgroundColor: 'var(--primary)' }}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>
                  {selectedMethod === 'boleto'
                    ? 'Gerando boleto...'
                    : 'Processando pagamento...'}
                </span>
              </>
            ) : (
              <>
                <ShieldCheck className="w-5 h-5" />
                <span>{buttonLabel}</span>
              </>
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onChangeMethod}
          disabled={isSubmitting}
          className="w-full py-2.5 px-4 rounded-xl text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Trocar forma de pagamento</span>
        </button>
      </div>

      <p className="text-xs text-muted-foreground text-center flex items-center justify-center gap-1">
        <ShieldCheck className="w-3.5 h-3.5 text-success" />
        Pagamento seguro processado via Stripe. Seus dados estão protegidos.
      </p>
    </form>
  );
}

// ── AbacatePixPaymentScreen Component ────────────────────────────────────────

interface AbacatePixPaymentScreenProps {
  pixState: AbacatePixPaymentState;
  onChangeMethod: () => void;
  onRegeneratePix: () => Promise<void>;
  formatBRL: (val: number) => string;
}

function AbacatePixPaymentScreen({
  pixState,
  onChangeMethod,
  onRegeneratePix,
  formatBRL,
}: AbacatePixPaymentScreenProps) {
  const [copied, setCopied] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [timeLeftSeconds, setTimeLeftSeconds] = useState<number | null>(() => {
    if (!pixState.expiresAt) return null;
    const diff = Math.floor((new Date(pixState.expiresAt).getTime() - Date.now()) / 1000);
    return Math.max(0, diff);
  });

  // Countdown timer
  useEffect(() => {
    if (!pixState.expiresAt) return;

    const updateTimer = () => {
      const diff = Math.floor((new Date(pixState.expiresAt!).getTime() - Date.now()) / 1000);
      setTimeLeftSeconds(Math.max(0, diff));
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);

    return () => clearInterval(interval);
  }, [pixState.expiresAt]);

  const isExpired = timeLeftSeconds !== null && timeLeftSeconds <= 0;

  const formattedTimeLeft = useMemo(() => {
    if (timeLeftSeconds === null) return null;
    const minutes = Math.floor(timeLeftSeconds / 60);
    const seconds = timeLeftSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }, [timeLeftSeconds]);

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(pixState.brCode);
      setCopied(true);
      toast.success('Código PIX copiado!');
      setTimeout(() => setCopied(false), 3000);
    } catch {
      toast.error('Erro ao copiar código. Selecione o texto e copie manualmente.');
    }
  };

  const handleRegenerate = async () => {
    setIsRegenerating(true);
    try {
      await onRegeneratePix();
    } finally {
      setIsRegenerating(false);
    }
  };

  const qrImageSrc = useMemo(() => {
    if (!pixState.qrCodeBase64) return null;
    if (pixState.qrCodeBase64.startsWith('data:') || pixState.qrCodeBase64.startsWith('http')) {
      return pixState.qrCodeBase64;
    }
    return `data:image/png;base64,${pixState.qrCodeBase64}`;
  }, [pixState.qrCodeBase64]);

  // ── Paid confirmation screen ─────────────────────────────────────────────
  if (pixState.isPaid) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 max-w-2xl mx-auto px-4 py-6 sm:py-10 w-full">
          <div
            className="rounded-2xl p-8 text-center border"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            <div
              className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-4"
              style={{ backgroundColor: 'rgba(34, 197, 94, 0.15)' }}
            >
              <Check className="w-9 h-9 text-green-500" strokeWidth={3} />
            </div>
            <span
              className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full uppercase tracking-wider mb-3"
              style={{ backgroundColor: 'rgba(34, 197, 94, 0.12)', color: '#16a34a' }}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              Pagamento Confirmado
            </span>
            <h1 className="text-2xl font-bold mb-2" style={{ color: 'var(--foreground)' }}>
              PIX recebido com sucesso!
            </h1>
            <p className="text-sm text-muted-foreground max-w-sm mx-auto mb-6">
              Seu pagamento de <strong>{formatBRL(pixState.total)}</strong> foi confirmado. Seu pedido está sendo preparado.
            </p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <Link
                to="/account"
                className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-semibold text-white transition-all hover:opacity-90"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                <FileText className="w-4 h-4 mr-2" />
                Ver meus pedidos
              </Link>
              <Link
                to="/"
                className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-medium transition-all hover:opacity-80 border"
                style={{
                  backgroundColor: 'var(--card)',
                  borderColor: 'var(--border)',
                  color: 'var(--foreground)',
                }}
              >
                Voltar para o início
              </Link>
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
      <Header showNav />

      <main className="flex-1 max-w-2xl mx-auto px-4 py-6 sm:py-10 w-full">
        {/* Status Card */}
        <div
          className="rounded-2xl p-6 sm:p-8 text-center mb-6 border"
          style={{
            backgroundColor: 'var(--card)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-sm)',
          }}
        >
          <div
            className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center mx-auto mb-4 text-primary"
            style={{ backgroundColor: 'rgba(59, 130, 246, 0.12)' }}
          >
            <QrCode className="w-8 h-8 sm:w-10 sm:h-10" />
          </div>

          <span
            className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full uppercase tracking-wider mb-2 text-primary"
            style={{ backgroundColor: 'rgba(59, 130, 246, 0.12)' }}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            Pagamento Instantâneo PIX
          </span>

          <h1
            className="text-xl sm:text-2xl font-bold mb-2"
            style={{ color: 'var(--foreground)' }}
          >
            Pagamento via PIX
          </h1>

          <p className="text-xs sm:text-sm text-muted-foreground max-w-md mx-auto">
            Escaneie o QR Code usando o aplicativo do seu banco ou utilize o PIX Copia e Cola.
          </p>

          {/* Order metadata badges */}
          <div
            className="flex flex-wrap items-center justify-center gap-2 sm:gap-4 mt-4 pt-4 border-t"
            style={{ borderColor: 'var(--border)' }}
          >
            <div
              className="px-3 py-1.5 rounded-xl text-xs font-semibold"
              style={{ backgroundColor: 'var(--muted)', color: 'var(--foreground)' }}
            >
              <span>Pedido: </span>
              <span className="text-primary font-mono font-bold">
                #{pixState.orderId.slice(0, 8).toUpperCase()}
              </span>
            </div>
            <div
              className="px-3 py-1.5 rounded-xl text-xs font-semibold"
              style={{ backgroundColor: 'var(--muted)', color: 'var(--foreground)' }}
            >
              <span>Valor: </span>
              <span className="text-primary font-bold">{formatBRL(pixState.total)}</span>
            </div>
          </div>
        </div>

        {/* PIX Details Card */}
        <div
          className="rounded-2xl p-5 sm:p-6 mb-6 border space-y-6"
          style={{
            backgroundColor: 'var(--card)',
            borderColor: 'var(--border)',
          }}
        >
          {/* Expiration warning / timer */}
          {isExpired ? (
            <div
              className="p-4 rounded-xl border text-xs sm:text-sm flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left"
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.08)',
                borderColor: 'rgba(239, 68, 68, 0.25)',
                color: '#dc2626',
              }}
            >
              <div className="flex items-center gap-2 font-semibold">
                <AlertCircle className="w-5 h-5 flex-shrink-0 text-red-500" />
                <span>Este código PIX expirou.</span>
              </div>
              <button
                type="button"
                onClick={handleRegenerate}
                disabled={isRegenerating}
                className="py-2 px-4 rounded-xl text-xs font-bold text-white transition-all hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer flex-shrink-0"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                {isRegenerating ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Gerando...</span>
                  </>
                ) : (
                  <span>Gerar novo PIX</span>
                )}
              </button>
            </div>
          ) : formattedTimeLeft ? (
            <div
              className="p-3 rounded-xl border text-xs flex items-center justify-center gap-2 font-medium"
              style={{
                backgroundColor: 'rgba(59, 130, 246, 0.06)',
                borderColor: 'rgba(59, 130, 246, 0.2)',
                color: 'var(--primary)',
              }}
            >
              <Clock className="w-4 h-4" />
              <span>Este PIX expira em: </span>
              <strong className="font-mono text-sm">{formattedTimeLeft}</strong>
            </div>
          ) : null}

          {/* QR Code Section */}
          <div className="text-center space-y-3">
            <h2 className="text-sm font-bold" style={{ color: 'var(--foreground)' }}>
              1. Escaneie o QR Code
            </h2>
            <p className="text-xs text-muted-foreground max-w-sm mx-auto">
              Abra o app do seu banco, escolha <strong>Pagar com PIX</strong> e aponte a câmera para o QR Code:
            </p>

            <div className="flex justify-center pt-2">
              <div
                className={`p-4 rounded-2xl border bg-white inline-block shadow-sm transition-opacity ${isExpired ? 'opacity-30 grayscale' : 'opacity-100'
                  }`}
              >
                {qrImageSrc ? (
                  <img
                    src={qrImageSrc}
                    alt="QR Code PIX AbacatePay"
                    className="w-48 h-48 sm:w-56 sm:h-56 object-contain block mx-auto"
                  />
                ) : (
                  <div className="w-48 h-48 sm:w-56 sm:h-56 flex flex-col items-center justify-center text-muted-foreground gap-2">
                    <QrCode className="w-12 h-12" />
                    <span className="text-xs">QR Code indisponível</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* PIX Copia e Cola Section */}
          <div className="space-y-3 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <h2 className="text-sm font-bold" style={{ color: 'var(--foreground)' }}>
              2. PIX Copia e Cola
            </h2>
            <p className="text-xs text-muted-foreground">
              Se preferir pagar pelo celular ou computador, copie o código abaixo:
            </p>

            <div className="space-y-2">
              <div
                className="p-3 rounded-xl border text-xs font-mono break-all max-h-24 overflow-y-auto select-all"
                style={{
                  backgroundColor: 'var(--muted)',
                  borderColor: 'var(--border)',
                  color: 'var(--foreground)',
                }}
              >
                {pixState.brCode}
              </div>

              <button
                type="button"
                onClick={handleCopyCode}
                disabled={isExpired}
                className={`w-full py-3 px-4 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer ${copied
                    ? 'bg-green-600 text-white hover:bg-green-700'
                    : 'text-white hover:opacity-90'
                  }`}
                style={{
                  backgroundColor: copied ? '#16a34a' : 'var(--primary)',
                }}
              >
                {copied ? (
                  <>
                    <Check className="w-4 h-4 stroke-[3]" />
                    <span>Código PIX copiado!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-4 h-4" />
                    <span>Copiar Código PIX</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Status feedback box */}
          <div
            className="p-4 rounded-xl border text-xs flex items-center gap-3"
            style={{
              backgroundColor: 'rgba(59, 130, 246, 0.06)',
              borderColor: 'rgba(59, 130, 246, 0.2)',
            }}
          >
            <Loader2 className="w-4 h-4 text-primary animate-spin flex-shrink-0" />
            <div className="space-y-0.5">
              <p className="font-semibold text-primary">
                Aguardando confirmação do pagamento...
              </p>
              <p className="text-muted-foreground">
                O status do seu pedido será atualizado após a liquidação da transferência.
              </p>
            </div>
          </div>

          {/* Change payment method button */}
          <div className="pt-2">
            <button
              type="button"
              onClick={onChangeMethod}
              className="w-full py-2.5 px-4 rounded-xl text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Trocar forma de pagamento</span>
            </button>
          </div>
        </div>

        {/* Order Summary */}
        <div
          className="rounded-2xl p-5 sm:p-6 mb-6 border space-y-4 text-xs sm:text-sm"
          style={{
            backgroundColor: 'var(--card)',
            borderColor: 'var(--border)',
          }}
        >
          <h2 className="font-bold text-base" style={{ color: 'var(--foreground)' }}>
            Detalhes do Pedido
          </h2>

          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {pixState.orderData.items.map((item, idx) => (
              <div key={idx} className="py-2.5 flex items-center justify-between gap-4">
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate" style={{ color: 'var(--foreground)' }}>
                    {item.product_name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {item.quantity} un. × {formatBRL(item.product_price)}
                  </p>
                </div>
                <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                  {formatBRL(item.total_price)}
                </span>
              </div>
            ))}
          </div>

          <div
            className="pt-3 border-t space-y-2 text-xs sm:text-sm"
            style={{ borderColor: 'var(--border)' }}
          >
            <div className="flex justify-between text-muted-foreground">
              <span>Subtotal</span>
              <span>{formatBRL(pixState.orderData.subtotal)}</span>
            </div>
            {pixState.orderData.delivery_type === 'delivery' &&
              (() => {
                const distLabel = formatDistanceKmBRL(
                  pixState.orderData.shipping_distance_km,
                  pixState.orderData.shipping_distance_meters
                );
                return distLabel ? (
                  <div className="flex justify-between text-muted-foreground">
                    <span>Distância (rota)</span>
                    <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                      {distLabel}
                    </span>
                  </div>
                ) : null;
              })()}
            <div className="flex justify-between text-muted-foreground">
              <span>{pixState.orderData.delivery_type === 'pickup' ? 'Retirada' : 'Entrega'}</span>
              {pixState.orderData.shipping_cost === 0 ? (
                <span className="text-success font-medium">Grátis</span>
              ) : (
                <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                  {formatBRL(pixState.orderData.shipping_cost)}
                </span>
              )}
            </div>
            <div
              className="pt-2 border-t flex justify-between font-bold text-sm"
              style={{ borderColor: 'var(--border)' }}
            >
              <span style={{ color: 'var(--foreground)' }}>Total</span>
              <span className="text-primary text-base font-black">{formatBRL(pixState.total)}</span>
            </div>
          </div>
        </div>

        {/* Navigation */}
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <Link
            to="/account"
            className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-semibold text-white transition-all hover:opacity-90"
            style={{ backgroundColor: 'var(--primary)' }}
          >
            <FileText className="w-4 h-4 mr-2" />
            Ver meus pedidos
          </Link>
          <Link
            to="/"
            className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-medium transition-all hover:opacity-80 border"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
              color: 'var(--foreground)',
            }}
          >
            Voltar para o início
          </Link>
        </div>
      </main>

      <Footer />
    </div>
  );
}

// ── Main CheckoutPage ────────────────────────────────────────────────────────

export function CheckoutPage() {
  const { authReady, user, profile } = useAuth();
  const { cart, loading: cartLoading, clearCart, buyNowItem, clearBuyNow } = useCart();
  const navigate = useNavigate();

  const isDirectPurchase = Boolean(buyNowItem?.productId && buyNowItem?.product);

  const checkoutItems: CartItemType[] = useMemo(() => {
    if (isDirectPurchase && buyNowItem) {
      return [
        {
          id: `buy-now-${buyNowItem.productId}-${buyNowItem.variantId ?? 'simple'}`,
          product_id: buyNowItem.productId,
          ...(buyNowItem.variantId !== undefined ? { variantId: buyNowItem.variantId } : {}),
          quantity: buyNowItem.quantity,
          product: buyNowItem.product,
          selected_size: buyNowItem.selectedSize,
          selected_price: buyNowItem.selectedPrice,
        },
      ];
    }
    return cart?.items || [];
  }, [isDirectPurchase, buyNowItem, cart?.items]);

  // Form states
  const [deliveryType, setDeliveryType] = useState<'delivery' | 'pickup'>('delivery');
  const [paymentConfig, setPaymentConfig] = useState<PaymentSettingsConfig>(DEFAULT_PAYMENT_SETTINGS);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethodOption>(
    () => getFirstAvailablePaymentMethod(DEFAULT_PAYMENT_SETTINGS) || 'abacate_pix'
  );
  const [customerNote, setCustomerNote] = useState('');
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [selectedAddressId, setSelectedAddressId] = useState<string>('');
  const [loadingAddresses, setLoadingAddresses] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Store delivery settings
  const [deliveryConfig, setDeliveryConfig] = useState<DeliverySettingsConfig>(DEFAULT_DELIVERY_SETTINGS);
  const [loadingSettings, setLoadingSettings] = useState(true);

  // Auto-select first available payment method whenever paymentConfig changes or current method is disabled
  useEffect(() => {
    setPaymentMethod((current) => {
      if (isPaymentMethodEnabled(current, paymentConfig)) {
        return current;
      }
      return getFirstAvailablePaymentMethod(paymentConfig) || 'abacate_pix';
    });
  }, [paymentConfig]);

  // Dynamic Shipping Edge Function State & Race-Condition Refs
  const [calculatedShipping, setCalculatedShipping] = useState<CalculatedShippingState>(INITIAL_CALCULATED_SHIPPING);
  const [shippingChangedNotice, setShippingChangedNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const shippingRequestSeqRef = useRef<number>(0);
  const shippingAbortControllerRef = useRef<AbortController | null>(null);
  const inFlightAddressIdRef = useRef<string | null>(null);
  const selectedAddressIdRef = useRef<string>(selectedAddressId);
  const deliveryTypeRef = useRef<'delivery' | 'pickup'>(deliveryType);
  selectedAddressIdRef.current = selectedAddressId;
  deliveryTypeRef.current = deliveryType;

  // New address modal
  const [isAddressModalOpen, setIsAddressModalOpen] = useState(false);
  const [savingAddress, setSavingAddress] = useState(false);
  const [searchingCep, setSearchingCep] = useState(false);
  const [addressForm, setAddressForm] = useState({
    zip_code: '',
    street: '',
    number: '',
    complement: '',
    neighborhood: '',
    city: '',
    state: '',
    is_default: false,
  });

  // Flow states & synchronous double-click lock
  const isSubmittingRef = useRef<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [completedOrder, setCompletedOrder] = useState<CompletedOrderData | null>(null);
  const [stripePaymentState, setStripePaymentState] = useState<StripePaymentState | null>(null);
  const [abacatePixState, setAbacatePixState] = useState<AbacatePixPaymentState | null>(null);
  const [pendingOrderId, setPendingOrderId] = useState<string | null>(null);
  const [pendingOrderData, setPendingOrderData] = useState<CompletedOrderData | null>(null);
  const pendingOrderNonPaymentSigRef = useRef<string>('');

  // Stripe confirmation state
  const pollingRef = useRef<number | null>(null);

  // Deterministic purchase intent signatures for idempotency key lifecycle
  const itemsSignature = useMemo(() => {
    return checkoutItems
      .map((item) => `${item.product_id}:${item.variantId ?? ''}:${item.quantity}`)
      .sort()
      .join('|');
  }, [checkoutItems]);

  const nonPaymentIntentSignature = useMemo(() => {
    return JSON.stringify({
      items: itemsSignature,
      deliveryType,
      addressId: deliveryType === 'delivery' ? selectedAddressId : '',
      note: customerNote.trim(),
      quoteId: deliveryType === 'delivery' ? (calculatedShipping.quote_id ?? '') : '',
    });
  }, [itemsSignature, deliveryType, selectedAddressId, customerNote, calculatedShipping.quote_id]);

  const fullIntentSignature = useMemo(() => {
    return JSON.stringify({
      nonPayment: nonPaymentIntentSignature,
      paymentMethod,
    });
  }, [nonPaymentIntentSignature, paymentMethod]);

  const idempotencyStateRef = useRef<{ signature: string; key: string }>({
    signature: '',
    key: generateIdempotencyKey(),
  });

  const rotateIdempotencyKey = useCallback((nextSignature = '') => {
    const newKey = generateIdempotencyKey();
    idempotencyStateRef.current = { signature: nextSignature, key: newKey };
    return newKey;
  }, []);

  useEffect(() => {
    if (idempotencyStateRef.current.signature !== fullIntentSignature) {
      idempotencyStateRef.current = {
        signature: fullIntentSignature,
        key: generateIdempotencyKey(),
      };
    }
  }, [fullIntentSignature]);

  useEffect(() => {
    if (
      pendingOrderId &&
      pendingOrderNonPaymentSigRef.current &&
      pendingOrderNonPaymentSigRef.current !== nonPaymentIntentSignature
    ) {
      setPendingOrderId(null);
      setPendingOrderData(null);
      pendingOrderNonPaymentSigRef.current = '';
    }
  }, [pendingOrderId, nonPaymentIntentSignature]);

  // Quote expiration countdown ticker
  useEffect(() => {
    if (
      deliveryType !== 'delivery' ||
      calculatedShipping.available !== true ||
      !calculatedShipping.quote_expires_at
    ) {
      return;
    }

    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, [deliveryType, calculatedShipping.available, calculatedShipping.quote_expires_at]);

  const quoteExpiresAtMs = useMemo(() => {
    if (!calculatedShipping.quote_expires_at) return NaN;
    return new Date(calculatedShipping.quote_expires_at).getTime();
  }, [calculatedShipping.quote_expires_at]);

  const quoteRemainingSeconds = useMemo(() => {
    if (!Number.isFinite(quoteExpiresAtMs)) return 0;
    return Math.max(0, Math.floor((quoteExpiresAtMs - nowMs) / 1000));
  }, [quoteExpiresAtMs, nowMs]);

  const isQuoteExpired = useMemo(() => {
    if (deliveryType !== 'delivery') return false;
    if (calculatedShipping.loading) return false;
    if (calculatedShipping.available !== true) return false;
    if (!calculatedShipping.quote_id || !Number.isFinite(quoteExpiresAtMs)) return true;
    return quoteRemainingSeconds <= 0;
  }, [
    deliveryType,
    calculatedShipping.loading,
    calculatedShipping.available,
    calculatedShipping.quote_id,
    quoteExpiresAtMs,
    quoteRemainingSeconds,
  ]);

  // ── Fetch store delivery & payment settings ──────────────────────────────
  const fetchStoreSettings = useCallback(async () => {
    try {
      setLoadingSettings(true);
      const settingsRes = await supabase.from('settings').select('*');

      if (settingsRes.error) {
        throw settingsRes.error;
      }

      if (settingsRes.data && settingsRes.data.length > 0) {
        const settingsMap = new Map<string, Record<string, unknown> | string>();
        settingsRes.data.forEach((row) => {
          if (typeof row.value === 'string') {
            settingsMap.set(row.key, row.value);
          } else if (row.value && typeof row.value === 'object' && !Array.isArray(row.value)) {
            settingsMap.set(row.key, row.value as Record<string, unknown>);
          }
        });

        // 1. Delivery settings
        const savedDeliveryRaw = settingsMap.get('delivery_settings');
        const savedDelivery =
          savedDeliveryRaw && typeof savedDeliveryRaw === 'object' ? savedDeliveryRaw : null;
        const legacyPickup = settingsMap.get('pickup_address');

        let deliveryEnabled = true;
        let pickupEnabled = true;
        let pickupAddress = DEFAULT_PICKUP_ADDRESS;

        if (savedDelivery) {
          deliveryEnabled =
            typeof savedDelivery['delivery_enabled'] === 'boolean'
              ? savedDelivery['delivery_enabled']
              : true;
          pickupEnabled =
            typeof savedDelivery['pickup_enabled'] === 'boolean'
              ? savedDelivery['pickup_enabled']
              : true;
          if (
            typeof savedDelivery['pickup_address'] === 'string' &&
            savedDelivery['pickup_address'].trim()
          ) {
            pickupAddress = savedDelivery['pickup_address'].trim();
          }
        }

        if (legacyPickup) {
          if (typeof legacyPickup === 'string' && legacyPickup.trim()) {
            pickupAddress = legacyPickup.trim();
          } else if (typeof legacyPickup === 'object') {
            if (
              typeof legacyPickup['formatted'] === 'string' &&
              legacyPickup['formatted'].trim()
            ) {
              pickupAddress = legacyPickup['formatted'].trim();
            } else if (typeof legacyPickup['street'] === 'string' && legacyPickup['street'].trim()) {
              pickupAddress = `${legacyPickup['street']}, nº ${typeof legacyPickup['number'] === 'string' ? legacyPickup['number'] : ''} - ${typeof legacyPickup['neighborhood'] === 'string' ? legacyPickup['neighborhood'] : ''}, ${typeof legacyPickup['city'] === 'string' ? legacyPickup['city'] : ''} - ${typeof legacyPickup['state'] === 'string' ? legacyPickup['state'] : ''}, ${typeof legacyPickup['zip_code'] === 'string' ? legacyPickup['zip_code'] : ''}`;
            }
          }
        }

        setDeliveryConfig({
          delivery_enabled: deliveryEnabled,
          pickup_enabled: pickupEnabled,
          shipping_cost: 0,
          pickup_address: pickupAddress,
        });

        // 2. Payment methods settings
        const savedPaymentsRaw = settingsMap.get('payment_methods');
        const savedPayments =
          savedPaymentsRaw && typeof savedPaymentsRaw === 'object' ? savedPaymentsRaw : null;
        const paymentCfg: PaymentSettingsConfig = {
          pix_enabled:
            typeof savedPayments?.['pix_enabled'] === 'boolean'
              ? savedPayments['pix_enabled']
              : true,
          card_enabled:
            typeof savedPayments?.['card_enabled'] === 'boolean'
              ? savedPayments['card_enabled']
              : true,
          apple_pay_enabled:
            typeof savedPayments?.['apple_pay_enabled'] === 'boolean'
              ? savedPayments['apple_pay_enabled']
              : true,
          google_pay_enabled:
            typeof savedPayments?.['google_pay_enabled'] === 'boolean'
              ? savedPayments['google_pay_enabled']
              : true,
          boleto_enabled:
            typeof savedPayments?.['boleto_enabled'] === 'boolean'
              ? savedPayments['boleto_enabled']
              : true,
          cash_on_delivery_enabled:
            typeof savedPayments?.['cash_on_delivery_enabled'] === 'boolean'
              ? savedPayments['cash_on_delivery_enabled']
              : true,
        };
        setPaymentConfig(paymentCfg);

        // Auto-select receipt method if only one is enabled
        if (!deliveryEnabled && pickupEnabled) {
          setDeliveryType('pickup');
        } else if (deliveryEnabled && !pickupEnabled) {
          setDeliveryType('delivery');
        }
      }
    } catch (err) {
      console.error('[CHECKOUT] Erro ao carregar configurações de entrega e pagamentos:', err);
      setLoadError('Não foi possível carregar as informações do checkout.');
    } finally {
      setLoadingSettings(false);
    }
  }, []);

  useEffect(() => {
    fetchStoreSettings();
  }, [fetchStoreSettings]);

  // ── Fetch addresses ────────────────────────────────────────────────────────
  const fetchAddresses = useCallback(async () => {
    if (!user) {
      setLoadingAddresses(false);
      return;
    }

    try {
      setLoadingAddresses(true);
      const { data, error } = await supabase
        .from('addresses')
        .select('*')
        .eq('user_id', user.id)
        .order('is_default', { ascending: false })
        .order('created_at', { ascending: false });

      if (error) throw error;

      const addrList = (data as CustomerAddress[]) || [];
      setAddresses(addrList);

      if (addrList.length > 0) {
        const defaultAddr = addrList.find((a) => a.is_default) || addrList[0];
        if (defaultAddr?.id) {
          setSelectedAddressId(defaultAddr.id);
        }
      }
    } catch (err) {
      console.error('[CHECKOUT] Erro ao carregar endereços:', err);
    } finally {
      setLoadingAddresses(false);
    }
  }, [user]);

  useEffect(() => {
    fetchAddresses();
  }, [fetchAddresses]);

  // ── Calculate shipping via Edge Function 'calculate-shipping' ──────────────
  const fetchShippingForAddress = useCallback(
    async (addressId: string, options?: { force?: boolean }) => {
      if (!addressId || deliveryTypeRef.current === 'pickup') {
        shippingAbortControllerRef.current?.abort();
        shippingAbortControllerRef.current = null;
        inFlightAddressIdRef.current = null;
        setCalculatedShipping({
          loading: false,
          available: deliveryTypeRef.current === 'pickup' ? true : null,
          shipping_cost: 0,
          distance_meters: null,
          distance_km: null,
          price_per_km: null,
          provider: deliveryTypeRef.current === 'pickup' ? 'pickup' : null,
          quote_id: null,
          quote_expires_at: null,
          reused: false,
          error: null,
          error_code: null,
        });
        return;
      }

      if (!options?.force && inFlightAddressIdRef.current === addressId) {
        return;
      }

      shippingAbortControllerRef.current?.abort();
      const controller = new AbortController();
      shippingAbortControllerRef.current = controller;
      const requestSeq = ++shippingRequestSeqRef.current;
      inFlightAddressIdRef.current = addressId;

      setShippingChangedNotice(null);
      setCalculatedShipping({
        loading: true,
        available: null,
        shipping_cost: null,
        distance_meters: null,
        distance_km: null,
        price_per_km: null,
        provider: null,
        quote_id: null,
        quote_expires_at: null,
        reused: false,
        error: null,
        error_code: null,
      });

      const isCurrentRequest = (): boolean =>
        !controller.signal.aborted &&
        requestSeq === shippingRequestSeqRef.current &&
        selectedAddressIdRef.current === addressId &&
        deliveryTypeRef.current === 'delivery';

      try {
        const { data: sessionData } = await supabase.auth.getSession();
        const accessToken = sessionData?.session?.access_token;

        if (!isCurrentRequest()) return;

        if (!accessToken) {
          setCalculatedShipping({
            loading: false,
            available: false,
            shipping_cost: null,
            distance_meters: null,
            distance_km: null,
            price_per_km: null,
            provider: null,
            quote_id: null,
            quote_expires_at: null,
            reused: false,
            error: 'Sua sessão expirou. Faça login novamente para calcular o frete.',
            error_code: 'UNAUTHORIZED',
          });
          return;
        }

        const { data, error, response } = await supabase.functions.invoke<Record<string, unknown>>(
          'calculate-shipping',
          {
            body: { address_id: addressId },
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: controller.signal,
          }
        );

        if (!isCurrentRequest()) return;

        if (error) {
          if (isAbortError(error)) return;
          const parsedErr = await parseEdgeFunctionError(error, response);
          if (!isCurrentRequest()) return;

          const errCode = parsedErr.code;
          let friendlyError =
            parsedErr.message ||
            'Não foi possível calcular o frete para este endereço. Tente novamente.';

          if (parsedErr.status === 422 && errCode === 'ADDRESS_NOT_FOUND') {
            friendlyError =
              parsedErr.message ||
              'Não foi possível localizar o endereço com precisão. Confira a rua, o número, o bairro e o CEP e tente novamente.';
          }

          setCalculatedShipping({
            loading: false,
            available: false,
            shipping_cost: null,
            distance_meters: null,
            distance_km: null,
            price_per_km: null,
            provider: null,
            quote_id: null,
            quote_expires_at: null,
            reused: false,
            error: friendlyError,
            error_code: errCode ?? (parsedErr.status === 422 ? 'ADDRESS_NOT_FOUND' : 'SHIPPING_ERROR'),
          });
          return;
        }

        if (
          !data ||
          data['available'] !== true ||
          typeof data['quote_id'] !== 'string' ||
          typeof data['quote_expires_at'] !== 'string'
        ) {
          setCalculatedShipping({
            loading: false,
            available: false,
            shipping_cost: null,
            distance_meters: null,
            distance_km: null,
            price_per_km: null,
            provider: null,
            quote_id: null,
            quote_expires_at: null,
            reused: false,
            error: 'Não foi possível validar a cotação de frete retornada pelo servidor.',
            error_code: 'INVALID_QUOTE_RESPONSE',
          });
          return;
        }

        setCalculatedShipping({
          loading: false,
          available: true,
          shipping_cost: Number(data['shipping_cost'] ?? 0),
          distance_meters: Number(data['distance_meters'] ?? 0),
          distance_km: Number(data['distance_km'] ?? 0),
          price_per_km: Number(data['price_per_km'] ?? 1.7),
          provider: typeof data['provider'] === 'string' ? data['provider'] : null,
          quote_id: data['quote_id'],
          quote_expires_at: data['quote_expires_at'],
          reused: Boolean(data['reused']),
          error: null,
          error_code: null,
        });
      } catch (err: unknown) {
        if (isAbortError(err) || !isCurrentRequest()) return;
        console.error('[CHECKOUT] Erro ao calcular frete por km:', err);
        setCalculatedShipping({
          loading: false,
          available: false,
          shipping_cost: null,
          distance_meters: null,
          distance_km: null,
          price_per_km: null,
          provider: null,
          quote_id: null,
          quote_expires_at: null,
          reused: false,
          error: 'Não foi possível calcular o frete para este endereço. Tente novamente.',
          error_code: 'SHIPPING_NETWORK_ERROR',
        });
      } finally {
        if (requestSeq === shippingRequestSeqRef.current) {
          if (inFlightAddressIdRef.current === addressId) {
            inFlightAddressIdRef.current = null;
          }
          if (shippingAbortControllerRef.current === controller) {
            shippingAbortControllerRef.current = null;
          }
        }
      }
    },
    []
  );

  useEffect(() => {
    if (deliveryType === 'pickup') {
      shippingRequestSeqRef.current += 1;
      shippingAbortControllerRef.current?.abort();
      shippingAbortControllerRef.current = null;
      inFlightAddressIdRef.current = null;
      setShippingChangedNotice(null);
      setCalculatedShipping({
        loading: false,
        available: true,
        shipping_cost: 0,
        distance_meters: null,
        distance_km: null,
        price_per_km: null,
        provider: 'pickup',
        quote_id: null,
        quote_expires_at: null,
        reused: false,
        error: null,
        error_code: null,
      });
      return;
    }

    if (deliveryType === 'delivery' && deliveryConfig.delivery_enabled && selectedAddressId) {
      void fetchShippingForAddress(selectedAddressId);
    } else if (deliveryType === 'delivery' && !selectedAddressId) {
      shippingRequestSeqRef.current += 1;
      shippingAbortControllerRef.current?.abort();
      shippingAbortControllerRef.current = null;
      inFlightAddressIdRef.current = null;
      setCalculatedShipping(INITIAL_CALCULATED_SHIPPING);
    }
  }, [deliveryType, deliveryConfig.delivery_enabled, selectedAddressId, fetchShippingForAddress]);

  useEffect(() => {
    return () => {
      shippingAbortControllerRef.current?.abort();
    };
  }, []);

  // In-page retry handler without reloading the browser
  const handleRetryAll = useCallback(() => {
    setLoadError(null);
    fetchStoreSettings();
    if (user) {
      fetchAddresses();
      if (selectedAddressId && deliveryType === 'delivery') {
        void fetchShippingForAddress(selectedAddressId, { force: true });
      }
    }
  }, [fetchStoreSettings, fetchAddresses, user, selectedAddressId, deliveryType, fetchShippingForAddress]);

  // ── Realtime subscription for online payment confirmation ─────────────────
  useEffect(() => {
    if (!stripePaymentState || stripePaymentState.isPaid) return;
    if (stripePaymentState.boletoPdfUrl !== null) return; // boleto issued — don't poll

    const orderId = stripePaymentState.orderId;

    const channel = supabase
      .channel(`order-payment-${orderId}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'orders',
          filter: `id=eq.${orderId}`,
        },
        (payload) => {
          const updated = payload.new as Record<string, unknown>;
          if (updated && updated['payment_status'] === 'paid') {
            toast.success('Pagamento confirmado com sucesso!');
            setStripePaymentState((prev) => (prev ? { ...prev, isPaid: true } : null));
          }
        }
      )
      .subscribe();

    // Polling fallback (every 8s)
    const checkStatus = async () => {
      try {
        const { data, error } = await supabase
          .from('orders')
          .select('payment_status')
          .eq('id', orderId)
          .single();

        if (!error && data && data.payment_status === 'paid') {
          toast.success('Pagamento confirmado!');
          setStripePaymentState((prev) => (prev ? { ...prev, isPaid: true } : null));
        }
      } catch (err) {
        console.warn('[CHECKOUT-STRIPE-POLLING] Erro ao checar status:', err);
      }
    };

    const interval = setInterval(checkStatus, 8000);
    pollingRef.current = interval as unknown as number;

    return () => {
      supabase.removeChannel(channel);
      clearInterval(interval);
    };
  }, [stripePaymentState?.orderId, stripePaymentState?.isPaid, stripePaymentState?.boletoPdfUrl]);

  // ── Realtime + polling for AbacatePay PIX payment confirmation ────────────
  useEffect(() => {
    if (!abacatePixState || abacatePixState.isPaid) return;

    const orderId = abacatePixState.orderId;

    const markPixPaid = () => {
      toast.success('Pagamento PIX confirmado com sucesso!');
      if (isDirectPurchase) {
        clearBuyNow();
      } else {
        void clearCart();
      }
      setPendingOrderId(null);
      setPendingOrderData(null);
      pendingOrderNonPaymentSigRef.current = '';
      rotateIdempotencyKey();
      setAbacatePixState((prev) => (prev ? { ...prev, isPaid: true } : null));
    };

    // Realtime subscription: fires as soon as the webhook updates the order
    const channel = supabase
      .channel(`abacate-pix-payment-${orderId}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'orders',
          filter: `id=eq.${orderId}`,
        },
        (payload) => {
          const updated = payload.new as Record<string, unknown>;
          if (updated && updated['payment_status'] === 'paid') {
            markPixPaid();
          }
        }
      )
      .subscribe();

    // Polling fallback every 8s — catches cases where realtime is unavailable
    const checkPixStatus = async () => {
      try {
        const { data, error } = await supabase
          .from('orders')
          .select('payment_status')
          .eq('id', orderId)
          .single();

        if (!error && data && data.payment_status === 'paid') {
          markPixPaid();
        }
      } catch (err) {
        console.warn('[CHECKOUT-PIX-POLLING] Erro ao checar status do pedido:', err);
      }
    };

    // Run immediately once, then every 8s
    void checkPixStatus();
    const interval = setInterval(checkPixStatus, 8000);

    return () => {
      supabase.removeChannel(channel);
      clearInterval(interval);
    };
  }, [
    abacatePixState?.orderId,
    abacatePixState?.isPaid,
    isDirectPurchase,
    clearBuyNow,
    clearCart,
    rotateIdempotencyKey,
  ]);

  // ── CEP auto-fill ──────────────────────────────────────────────────────────
  const handleCepBlur = async () => {
    const rawCep = addressForm.zip_code.replace(/\D/g, '');
    if (rawCep.length !== 8) return;

    try {
      setSearchingCep(true);
      const res = await fetch(`https://viacep.com.br/ws/${rawCep}/json/`);
      const data = await res.json();
      if (!data.erro) {
        setAddressForm((prev) => ({
          ...prev,
          street: data.logradouro || prev.street,
          neighborhood: data.bairro || prev.neighborhood,
          city: data.localidade || prev.city,
          state: data.uf || prev.state,
        }));
      }
    } catch (err) {
      console.warn('[CHECKOUT] Erro ao consultar CEP:', err);
    } finally {
      setSearchingCep(false);
    }
  };

  const handleSaveAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;

    if (
      !addressForm.zip_code ||
      !addressForm.street ||
      !addressForm.number ||
      !addressForm.neighborhood ||
      !addressForm.city ||
      !addressForm.state
    ) {
      toast.error('Preencha todos os campos obrigatórios do endereço.');
      return;
    }

    try {
      setSavingAddress(true);
      const isFirst = addresses.length === 0;

      const { data, error } = await supabase
        .from('addresses')
        .insert({
          user_id: user.id,
          zip_code: addressForm.zip_code.trim(),
          street: addressForm.street.trim(),
          number: addressForm.number.trim(),
          complement: addressForm.complement.trim() || null,
          neighborhood: addressForm.neighborhood.trim(),
          city: addressForm.city.trim(),
          state: addressForm.state.trim().toUpperCase(),
          is_default: isFirst ? true : addressForm.is_default,
        })
        .select()
        .single();

      if (error) throw error;

      toast.success('Endereço adicionado com sucesso!');
      const newAddr = data as CustomerAddress;
      setAddresses((prev) => [newAddr, ...prev]);
      setSelectedAddressId(newAddr.id);
      setIsAddressModalOpen(false);

      setAddressForm({
        zip_code: '',
        street: '',
        number: '',
        complement: '',
        neighborhood: '',
        city: '',
        state: '',
        is_default: false,
      });
    } catch (err: unknown) {
      console.error('[CHECKOUT] Erro ao salvar endereço:', err);
      toast.error(err instanceof Error ? err.message : 'Erro ao cadastrar endereço');
    } finally {
      setSavingAddress(false);
    }
  };

  // ── Calculations ──────────────────────────────────────────────────────────
  const shippingCost = useMemo(() => {
    if (deliveryType === 'pickup') {
      return 0;
    }
    if (calculatedShipping.available && typeof calculatedShipping.shipping_cost === 'number') {
      return calculatedShipping.shipping_cost;
    }
    return 0;
  }, [deliveryType, calculatedShipping.available, calculatedShipping.shipping_cost]);

  const hasUnavailableCheckoutItems = useMemo(() => {
    return checkoutItems.some(
      (item) =>
        Boolean(item.requiresVariantSelection) ||
        !item.product.is_active ||
        item.product.stock_quantity <= 0 ||
        item.quantity > item.product.stock_quantity
    );
  }, [checkoutItems]);

  const subtotal = useMemo(() => {
    return checkoutItems.reduce((sum, item) => {
      if (
        item.requiresVariantSelection ||
        !item.product.is_active ||
        item.product.stock_quantity <= 0
      ) {
        return sum;
      }
      return sum + (item.product.price || 0) * item.quantity;
    }, 0);
  }, [checkoutItems]);
  const total = subtotal + shippingCost;

  const selectedAddress = useMemo(() => {
    return addresses.find((a) => a.id === selectedAddressId) || null;
  }, [addresses, selectedAddressId]);

  const formatBRL = (val: number) =>
    new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val);

  // ── Payment confirmed callback ─────────────────────────────────────────────
  const handlePaymentConfirmed = useCallback(() => {
    if (isDirectPurchase) {
      clearBuyNow();
    } else {
      void clearCart();
    }
    setPendingOrderId(null);
    setPendingOrderData(null);
    pendingOrderNonPaymentSigRef.current = '';
    rotateIdempotencyKey();
    setStripePaymentState((prev) => (prev ? { ...prev, isPaid: true } : null));
  }, [isDirectPurchase, clearBuyNow, clearCart, rotateIdempotencyKey]);

  // ── Boleto issued callback ─────────────────────────────────────────────────
  const handleBoletoIssued = useCallback(
    (pdfUrl: string | null, hostedUrl: string | null) => {
      if (isDirectPurchase) {
        clearBuyNow();
      } else {
        void clearCart();
      }
      setPendingOrderId(null);
      setPendingOrderData(null);
      pendingOrderNonPaymentSigRef.current = '';
      rotateIdempotencyKey();
      setStripePaymentState((prev) =>
        prev ? { ...prev, boletoPdfUrl: pdfUrl, boletoHostedUrl: hostedUrl } : null
      );
    },
    [isDirectPurchase, clearBuyNow, clearCart, rotateIdempotencyKey]
  );

  // ── Handle Change Method from Stripe screen ───────────────────────────────
  const handleChangeMethod = useCallback(() => {
    setStripePaymentState(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  // ── Handle Change Method from PIX screen ──────────────────────────────────
  const handlePixChangeMethod = useCallback(() => {
    setAbacatePixState(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  // ── Handle Regenerate PIX ─────────────────────────────────────────────────
  const handleRegeneratePix = useCallback(async () => {
    if (!abacatePixState) return;
    const targetOrderId = abacatePixState.orderId;
    const session = await supabase.auth.getSession();
    const accessToken = session.data?.session?.access_token;

    const { data: pixRes, error: pixErr, response: pixResponse } =
      await supabase.functions.invoke<{
        success?: boolean;
        error?: string;
        data?: {
          id?: string;
          brCode?: string;
          brCodeBase64?: string | null;
          expiresAt?: string | null;
        };
      }>('create-abacate-pix', {
        body: {
          order_id: targetOrderId,
        },
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });

    const regeneratedBrCode = pixRes?.data?.brCode;
    if (pixErr || !pixRes?.success || typeof regeneratedBrCode !== 'string' || !regeneratedBrCode) {
      console.error('[CHECKOUT] Erro ao regenerar PIX:', pixErr || pixRes?.error);
      const parsedPixErr = pixErr
        ? await parseEdgeFunctionError(pixErr, pixResponse)
        : null;
      const errMsg =
        parsedPixErr?.message ||
        pixRes?.error ||
        'Não foi possível gerar novo PIX. Tente novamente.';
      toast.error(errMsg);
      return;
    }

    const pixData = pixRes.data;
    setAbacatePixState((prev) =>
      prev
        ? {
          ...prev,
          pixId: typeof pixData?.id === 'string' ? pixData.id : prev.pixId,
          brCode: regeneratedBrCode,
          qrCodeBase64: pixData?.brCodeBase64 || null,
          expiresAt: pixData?.expiresAt || null,
        }
        : null
    );

    toast.success('Novo código PIX gerado com sucesso!');
  }, [abacatePixState]);

  // ── Label helper ──────────────────────────────────────────────────────────
  const getPaymentMethodDisplayLabel = (method: PaymentMethodOption) => {
    switch (method) {
      case 'abacate_pix':
        return 'PIX';
      case 'card':
        return 'Cartão de Crédito / Débito';
      case 'apple_pay':
        return 'Apple Pay';
      case 'google_pay':
        return 'Google Pay';
      case 'boleto':
        return 'Boleto Bancário';
      case 'cash_on_delivery':
        return cashLabel(deliveryType);
      default:
        return 'Pagamento Online';
    }
  };

  // ── Finalize order handler ─────────────────────────────────────────────────
  const handleFinalizeOrder = async () => {
    // 1. Synchronous double-click lock
    if (isSubmittingRef.current || isSubmitting) return;

    if (!user) {
      toast.error('Faça login para finalizar o pedido');
      navigate({ to: '/login' });
      return;
    }

    if (checkoutItems.length === 0) {
      toast.error('Nenhum item selecionado para compra');
      return;
    }

    if (hasUnavailableCheckoutItems) {
      toast.error('Existem itens indisponíveis ou que exigem seleção de variação. Revise seu carrinho para continuar.');
      return;
    }

    if (!deliveryConfig.delivery_enabled && !deliveryConfig.pickup_enabled) {
      toast.error('Nenhuma opção de recebimento está disponível no momento.');
      return;
    }

    if (deliveryType === 'delivery' && !deliveryConfig.delivery_enabled) {
      toast.error('A opção de entrega está desativada no momento.');
      return;
    }

    if (deliveryType === 'pickup' && !deliveryConfig.pickup_enabled) {
      toast.error('A opção de retirada está desativada no momento.');
      return;
    }

    if (deliveryType === 'delivery') {
      if (!selectedAddressId) {
        toast.error('Por favor, selecione ou cadastre um endereço de entrega.');
        return;
      }
      if (calculatedShipping.loading) {
        toast.info('Aguarde o cálculo do frete finalizar.');
        return;
      }
      if (calculatedShipping.error || calculatedShipping.available !== true || !calculatedShipping.quote_id) {
        toast.error('Calcule um frete válido para continuar.');
        return;
      }
      const expiresAtMs = calculatedShipping.quote_expires_at
        ? new Date(calculatedShipping.quote_expires_at).getTime()
        : NaN;
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
        toast.warning('A cotação de frete expirou. Recalcule o frete para continuar.');
        setNowMs(Date.now());
        return;
      }
    }

    // Acquire synchronous lock and loading state BEFORE any async work
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setShippingChangedNotice(null);

    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) {
        throw new Error('Sua sessão expirou. Faça login novamente para finalizar o pedido.');
      }

      const dbPaymentMethod =
        paymentMethod === 'cash_on_delivery'
          ? 'cash_on_delivery'
          : paymentMethod === 'abacate_pix'
            ? 'abacate_pix'
            : 'stripe_online';
      const paymentMethodLabel = getPaymentMethodDisplayLabel(paymentMethod);

      let resolvedOrderId: string;
      let resolvedOrderData: CompletedOrderData;
      let resolvedTotal: number;

      // Branch A: New order creation exclusively via Edge Function 'create-order'
      if (!pendingOrderId || !pendingOrderData) {
        if (idempotencyStateRef.current.signature !== fullIntentSignature) {
          idempotencyStateRef.current = {
            signature: fullIntentSignature,
            key: generateIdempotencyKey(),
          };
        }
        const currentIdempotencyKey = idempotencyStateRef.current.key;

        const { data: createOrderRes, error: createOrderErr, response: createOrderResponse } =
          await supabase.functions.invoke<{
            success?: boolean;
            idempotent_replay?: boolean;
            order?: {
              id?: unknown;
              created_at?: string;
              subtotal?: number | string;
              shipping_cost?: number | string;
              total?: number | string;
              delivery_type?: string;
              payment_method?: string;
              payment_status?: string;
              pickup_address?: string | null;
              customer_note?: string | null;
              shipping_distance_meters?: number | null;
              shipping_distance_km?: number | string | null;
              shipping_price_per_km?: number | string | null;
              shipping_provider?: string | null;
            };
            items?: Array<{
              product_name?: string;
              product_price?: number | string;
              quantity?: number;
              total_price?: number | string;
            }>;
          }>('create-order', {
            body: {
              delivery_type: deliveryType,
              shipping_address_id: deliveryType === 'delivery' ? selectedAddressId : null,
              payment_method: paymentMethod,
              items: checkoutItems.map((item) => ({
                product_id: item.product_id,
                variant_id: item.variantId ?? null,
                quantity: item.quantity,
              })),
              shipping_quote_id:
                deliveryType === 'delivery' ? calculatedShipping.quote_id : null,
              idempotency_key: currentIdempotencyKey,
              customer_note: customerNote.trim() || null,
            },
            headers: { Authorization: `Bearer ${accessToken}` },
          });

        if (createOrderErr) {
          const parsedErr = await parseEdgeFunctionError(
            createOrderErr,
            createOrderResponse
          );

          if (parsedErr.code === 'OUTSIDE_DELIVERY_AREA') {
            const message = parsedErr.message || 'Endereço fora da área de entrega de 80 km. Escolha a retirada na loja ou outro endereço.';
            setCalculatedShipping({
              ...INITIAL_CALCULATED_SHIPPING,
              available: false,
              error: message,
              error_code: 'OUTSIDE_DELIVERY_AREA',
            });
            toast.error(message);
            return;
          }

          // Handle HTTP 409 SHIPPING_CHANGED cleanly
          if (parsedErr.status === 409 && parsedErr.code === 'SHIPPING_CHANGED') {
            if (parsedErr.quote) {
              const returnedQuote = parsedErr.quote;
              setCalculatedShipping({
                loading: false,
                available: true,
                shipping_cost: returnedQuote.shipping_cost,
                distance_meters: returnedQuote.distance_meters,
                distance_km: returnedQuote.distance_km,
                price_per_km: returnedQuote.price_per_km,
                provider: returnedQuote.provider,
                quote_id: returnedQuote.quote_id,
                quote_expires_at: returnedQuote.quote_expires_at,
                reused: Boolean(returnedQuote.reused),
                error: null,
                error_code: null,
              });
              const updatedNotice = `O frete foi atualizado para ${formatBRL(returnedQuote.shipping_cost)} (${formatDistanceKmBRL(returnedQuote.distance_km, returnedQuote.distance_meters) ?? ''}). Confira o novo total e confirme o pedido novamente.`;
              setShippingChangedNotice(updatedNotice);
              toast.warning(updatedNotice);
            } else if (deliveryType === 'delivery' && selectedAddressId) {
              void fetchShippingForAddress(selectedAddressId, { force: true });
              const fallbackNotice =
                parsedErr.message ||
                'A cotação de frete expirou ou foi atualizada. Confira o novo valor antes de confirmar.';
              setShippingChangedNotice(fallbackNotice);
              toast.warning(fallbackNotice);
            }
            rotateIdempotencyKey();
            return;
          }

          if (parsedErr.status === 409 && parsedErr.code === 'IDEMPOTENCY_CONFLICT') {
            rotateIdempotencyKey();
          }

          throw new Error(
            parsedErr.message || 'Não foi possível criar o pedido. Tente novamente.'
          );
        }

        // PREVENTIVE TS2322 FIX: Explicit runtime validation & narrowing BEFORE state/function calls
        const serverOrder = createOrderRes?.order;
        if (
          !serverOrder ||
          typeof serverOrder.id !== 'string' ||
          serverOrder.id.trim().length === 0
        ) {
          throw new Error('Resposta inválida do servidor ao criar pedido.');
        }

        const narrowedOrderId: string = serverOrder.id.trim();
        const authoritativeTotal = Number(serverOrder.total);
        const authoritativeSubtotal = Number(serverOrder.subtotal);
        const authoritativeShippingCost = Number(serverOrder.shipping_cost);

        if (!Number.isFinite(authoritativeTotal) || authoritativeTotal < 0) {
          throw new Error('Valor total do pedido inválido na resposta do servidor.');
        }

        const serverItems = Array.isArray(createOrderRes?.items)
          ? createOrderRes.items.map((it) => ({
            product_name:
              typeof it.product_name === 'string' && it.product_name
                ? it.product_name
                : 'Produto',
            product_price: Number(it.product_price ?? 0),
            quantity: Number(it.quantity ?? 1),
            total_price: Number(it.total_price ?? 0),
          }))
          : checkoutItems.map((it) => {
            const unitPrice =
              typeof it.selected_price === 'number' && it.selected_price > 0
                ? it.selected_price
                : Number(it.product?.price ?? 0);
            return {
              product_name: it.product?.name || 'Produto',
              product_price: unitPrice,
              quantity: it.quantity,
              total_price: unitPrice * it.quantity,
            };
          });

        const narrowedOrderData: CompletedOrderData = {
          id: narrowedOrderId,
          created_at:
            typeof serverOrder.created_at === 'string' && serverOrder.created_at
              ? serverOrder.created_at
              : new Date().toISOString(),
          total: authoritativeTotal,
          subtotal: Number.isFinite(authoritativeSubtotal) ? authoritativeSubtotal : subtotal,
          shipping_cost: Number.isFinite(authoritativeShippingCost)
            ? authoritativeShippingCost
            : shippingCost,
          shipping_distance_meters:
            serverOrder.shipping_distance_meters != null
              ? Number(serverOrder.shipping_distance_meters)
              : calculatedShipping.distance_meters,
          shipping_distance_km:
            serverOrder.shipping_distance_km != null
              ? Number(serverOrder.shipping_distance_km)
              : calculatedShipping.distance_km,
          shipping_price_per_km:
            serverOrder.shipping_price_per_km != null
              ? Number(serverOrder.shipping_price_per_km)
              : calculatedShipping.price_per_km,
          shipping_provider:
            typeof serverOrder.shipping_provider === 'string'
              ? serverOrder.shipping_provider
              : calculatedShipping.provider,
          delivery_type: serverOrder.delivery_type === 'pickup' ? 'pickup' : 'delivery',
          payment_method: paymentMethodLabel,
          payment_status:
            typeof serverOrder.payment_status === 'string'
              ? serverOrder.payment_status
              : 'pending',
          customer_note:
            typeof serverOrder.customer_note === 'string'
              ? serverOrder.customer_note
              : customerNote.trim() || null,
          shipping_address: deliveryType === 'delivery' ? selectedAddress : null,
          pickup_address:
            deliveryType === 'pickup'
              ? serverOrder.pickup_address || deliveryConfig.pickup_address || DEFAULT_PICKUP_ADDRESS
              : null,
          items: serverItems,
        };

        resolvedOrderId = narrowedOrderId;
        resolvedOrderData = narrowedOrderData;
        resolvedTotal = authoritativeTotal;

        setPendingOrderId(resolvedOrderId);
        setPendingOrderData(resolvedOrderData);
        pendingOrderNonPaymentSigRef.current = nonPaymentIntentSignature;
      } else {
        // Branch B: Existing pending order — validate & switch payment method safely
        if (typeof pendingOrderId !== 'string' || pendingOrderId.trim().length === 0) {
          throw new Error('ID do pedido pendente inválido.');
        }
        const narrowedPendingId: string = pendingOrderId.trim();
        const narrowedPendingData: CompletedOrderData = {
          ...pendingOrderData,
          payment_method: paymentMethodLabel,
        };
        const authoritativePendingTotal = Number(narrowedPendingData.total);

        if (
          (paymentMethod === 'card' ||
            paymentMethod === 'apple_pay' ||
            paymentMethod === 'google_pay' ||
            paymentMethod === 'abacate_pix') &&
          authoritativePendingTotal < 0.50
        ) {
          throw new Error(
            'O valor total do pedido deve ser de pelo menos R$ 0,50 para pagamento online.'
          );
        }

        if (paymentMethod === 'boleto' && authoritativePendingTotal < 5.00) {
          throw new Error(
            'O valor total do pedido deve ser de pelo menos R$ 5,00 para pagamento com boleto.'
          );
        }

        const { error: changeMethodErr } = await supabase.rpc(
          'customer_change_pending_payment_method',
          {
            p_order_id: narrowedPendingId,
            p_payment_method: dbPaymentMethod,
          }
        );

        if (changeMethodErr) {
          throw new Error(
            'Não foi possível atualizar a forma de pagamento do pedido. ' +
            changeMethodErr.message
          );
        }

        resolvedOrderId = narrowedPendingId;
        resolvedOrderData = narrowedPendingData;
        resolvedTotal = authoritativePendingTotal;
        setPendingOrderData(resolvedOrderData);
      }

      // 6. BRANCH: AbacatePay PIX vs Stripe vs cash_on_delivery
      if (paymentMethod === 'abacate_pix') {
        const { data: pixRes, error: pixErr, response: pixResponse } =
          await supabase.functions.invoke<{
            success?: boolean;
            error?: string;
            data?: {
              id?: string;
              brCode?: string;
              brCodeBase64?: string | null;
              expiresAt?: string | null;
            };
          }>('create-abacate-pix', {
            body: {
              order_id: resolvedOrderId,
            },
            headers: { Authorization: `Bearer ${accessToken}` },
          });

        const narrowedBrCode = pixRes?.data?.brCode;
        if (pixErr || !pixRes?.success || typeof narrowedBrCode !== 'string' || !narrowedBrCode) {
          console.error('[CHECKOUT] Erro na Edge Function create-abacate-pix:', pixErr || pixRes?.error);
          const parsedPixErr = pixErr
            ? await parseEdgeFunctionError(pixErr, pixResponse)
            : null;
          const pixErrorMsg =
            parsedPixErr?.message ||
            pixRes?.error ||
            'Não foi possível gerar a cobrança PIX. Tente novamente ou escolha outra forma de pagamento.';
          throw new Error(pixErrorMsg);
        }

        const pixData = pixRes.data;
        setAbacatePixState({
          orderId: resolvedOrderId,
          total: resolvedTotal,
          pixId: typeof pixData?.id === 'string' ? pixData.id : '',
          brCode: narrowedBrCode,
          qrCodeBase64: pixData?.brCodeBase64 || null,
          expiresAt: pixData?.expiresAt || null,
          orderData: resolvedOrderData,
          isPaid: false,
        });

        toast.success('Cobrança PIX gerada com sucesso!');
      } else if (paymentMethod !== 'cash_on_delivery') {
        const { data: paymentRes, error: paymentErr, response: paymentResponse } =
          await supabase.functions.invoke<{
            client_secret?: string;
            error?: string;
          }>('create-stripe-payment', {
            body: {
              order_id: resolvedOrderId,
              payment_method: paymentMethod,
            },
            headers: { Authorization: `Bearer ${accessToken}` },
          });

        if (paymentErr || !paymentRes?.client_secret) {
          console.error('[CHECKOUT] Erro na Edge Function create-stripe-payment:', paymentErr);
          const parsedStripeErr = paymentErr
            ? await parseEdgeFunctionError(paymentErr, paymentResponse)
            : null;
          const stripeErrorMessage =
            parsedStripeErr?.message ||
            paymentRes?.error ||
            'Não foi possível inicializar o ambiente de pagamento. Tente novamente em instantes.';
          throw new Error(stripeErrorMessage);
        }

        setStripePaymentState({
          orderId: resolvedOrderId,
          total: resolvedTotal,
          clientSecret: paymentRes.client_secret,
          selectedMethod: paymentMethod,
          orderData: resolvedOrderData,
          isPaid: false,
          boletoPdfUrl: null,
          boletoHostedUrl: null,
        });

        toast.success('Ambiente de pagamento carregado.');
      } else {
        // Cash on delivery — clear cart or buyNow and confirm order immediately
        if (isDirectPurchase) {
          clearBuyNow();
        } else {
          await clearCart();
        }
        setCompletedOrder(resolvedOrderData);
        setPendingOrderId(null);
        setPendingOrderData(null);
        pendingOrderNonPaymentSigRef.current = '';
        rotateIdempotencyKey();
        toast.success('Pedido finalizado com sucesso!');
      }

      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err: unknown) {
      console.error('[CHECKOUT] Erro ao finalizar pedido:', err);
      toast.error(err instanceof Error ? err.message : 'Erro ao processar pedido. Tente novamente.');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  // ── SKELETON LOADING STATE (Preserves 2-column desktop / 1-column mobile layout, eliminates CLS) ──
  if (!authReady || cartLoading || (loadingSettings && loadingAddresses)) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 max-w-6xl mx-auto px-4 py-6 sm:py-8 w-full animate-pulse">
          {/* Breadcrumb & Title Skeleton */}
          <div className="mb-6 space-y-2">
            <div className="h-4 w-44 rounded bg-muted/70" />
            <div className="h-8 w-56 rounded-lg bg-muted" />
          </div>

          {/* 2-Column Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">
            {/* Left Column (7 cols): Checkout Info Skeleton */}
            <div className="lg:col-span-7 space-y-6">
              {/* Step 1: Receiving Type Skeleton */}
              <div
                className="rounded-2xl p-5 sm:p-6 border space-y-4"
                style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-muted flex-shrink-0" />
                  <div className="h-5 w-44 rounded bg-muted" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="h-20 rounded-xl border border-border bg-muted/40" />
                  <div className="h-20 rounded-xl border border-border bg-muted/40" />
                </div>
                <div className="space-y-2 pt-2">
                  <div className="h-4 w-36 rounded bg-muted/60" />
                  <div className="h-20 rounded-xl border border-border bg-muted/30" />
                </div>
              </div>

              {/* Step 2: Payment Method Skeleton */}
              <div
                className="rounded-2xl p-5 sm:p-6 border space-y-4"
                style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-muted flex-shrink-0" />
                  <div className="h-5 w-48 rounded bg-muted" />
                </div>
                <div className="space-y-3">
                  <div className="h-16 rounded-xl border border-border bg-muted/40" />
                  <div className="h-16 rounded-xl border border-border bg-muted/40" />
                  <div className="h-16 rounded-xl border border-border bg-muted/40" />
                </div>
              </div>

              {/* Step 3: Customer Note Skeleton */}
              <div
                className="rounded-2xl p-5 sm:p-6 border space-y-4"
                style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-muted flex-shrink-0" />
                  <div className="h-5 w-48 rounded bg-muted" />
                </div>
                <div className="h-20 rounded-xl border border-border bg-muted/30" />
              </div>
            </div>

            {/* Right Column (5 cols): Order Summary Skeleton */}
            <div className="lg:col-span-5">
              <div
                className="rounded-2xl p-5 sm:p-6 border space-y-5"
                style={{
                  backgroundColor: 'var(--card)',
                  borderColor: 'var(--border)',
                  boxShadow: 'var(--shadow-sm)',
                }}
              >
                <div
                  className="flex items-center justify-between border-b pb-4"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <div className="h-5 w-36 rounded bg-muted" />
                  <div className="h-4 w-20 rounded bg-muted/60" />
                </div>

                {/* Items Skeleton */}
                <div className="space-y-3.5">
                  <div className="flex gap-3">
                    <div className="w-12 h-12 rounded-lg bg-muted flex-shrink-0" />
                    <div className="flex-1 space-y-2">
                      <div className="h-4 w-3/4 rounded bg-muted" />
                      <div className="h-3 w-1/2 rounded bg-muted/60" />
                    </div>
                  </div>
                  <div className="flex gap-3">
                    <div className="w-12 h-12 rounded-lg bg-muted flex-shrink-0" />
                    <div className="flex-1 space-y-2">
                      <div className="h-4 w-2/3 rounded bg-muted" />
                      <div className="h-3 w-1/3 rounded bg-muted/60" />
                    </div>
                  </div>
                </div>

                {/* Values Breakdown Skeleton */}
                <div
                  className="space-y-2.5 pt-4 border-t"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <div className="flex justify-between">
                    <div className="h-4 w-24 rounded bg-muted/70" />
                    <div className="h-4 w-16 rounded bg-muted/70" />
                  </div>
                  <div className="flex justify-between">
                    <div className="h-4 w-20 rounded bg-muted/70" />
                    <div className="h-4 w-12 rounded bg-muted/70" />
                  </div>
                  <div
                    className="flex justify-between pt-3 border-t"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="h-5 w-16 rounded bg-muted" />
                    <div className="h-6 w-24 rounded bg-muted" />
                  </div>
                </div>

                {/* Button Skeleton */}
                <div className="h-12 w-full rounded-xl bg-primary/20" />
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ── FRIENDLY LOAD ERROR STATE ──────────────────────────────────────────────
  if (loadError) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 max-w-md mx-auto px-4 py-16 sm:py-20 w-full flex items-center justify-center">
          <div
            className="w-full rounded-2xl p-6 sm:p-8 text-center border space-y-5 shadow-sm"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
            }}
          >
            <div
              className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto"
              style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)', color: '#dc2626' }}
            >
              <AlertCircle className="w-7 h-7" />
            </div>

            <div className="space-y-2">
              <h1 className="text-xl sm:text-2xl font-bold" style={{ color: 'var(--foreground)' }}>
                Não foi possível carregar o checkout
              </h1>
              <p className="text-sm text-muted-foreground leading-relaxed">
                Verifique sua conexão e tente novamente.
              </p>
            </div>

            <div className="flex flex-col gap-2.5 pt-2">
              <button
                type="button"
                onClick={handleRetryAll}
                className="w-full py-3 px-5 rounded-xl font-bold text-white text-sm transition-all hover:opacity-90 flex items-center justify-center gap-2 cursor-pointer"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                <RefreshCw className="w-4 h-4" />
                <span>Tentar novamente</span>
              </button>
              <Link
                to="/cart"
                className="w-full py-2.5 px-4 rounded-xl text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors text-center no-underline"
              >
                Voltar ao carrinho
              </Link>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ── NOT AUTHENTICATED FALLBACK ─────────────────────────────────────────────
  if (!user) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <div className="flex-1 max-w-md mx-auto px-4 py-20 w-full flex items-center justify-center">
          <div className="text-center space-y-4 w-full">
            <div
              className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto"
              style={{ backgroundColor: 'var(--muted)' }}
            >
              <ShoppingBag className="w-8 h-8 text-primary" />
            </div>
            <h1 className="text-2xl font-bold" style={{ color: 'var(--foreground)' }}>
              Acesso ao Checkout
            </h1>
            <p className="text-sm text-muted-foreground">
              Você precisa estar conectado à sua conta para finalizar o pedido.
            </p>
            <Link
              to="/login"
              className="inline-flex items-center justify-center w-full py-3 px-6 rounded-xl font-semibold text-white transition-all hover:opacity-90"
              style={{ backgroundColor: 'var(--primary)' }}
            >
              Fazer login para continuar
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // ── ORDER FINALIZATION TRANSITION LOADING STATE ───────────────────────────
  // Covers the whole duration from clicking "Prosseguir para pagamento"
  // until the Stripe Payment screen (or COD confirmation) is ready.
  // Prevents the "Seu carrinho está vazio" flash when cart is cleared.
  if (isSubmitting) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 max-w-md mx-auto px-4 py-20 w-full flex items-center justify-center">
          <div
            className="w-full rounded-2xl p-8 sm:p-10 text-center border space-y-6 shadow-sm"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
            }}
          >
            {/* Animated Brand Pulse / Spinner */}
            <div className="relative w-16 h-16 sm:w-20 sm:h-20 mx-auto flex items-center justify-center">
              <div
                className="absolute inset-0 rounded-2xl animate-ping opacity-15"
                style={{ backgroundColor: 'var(--primary)' }}
              />
              <div
                className="relative w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center shadow-md"
                style={{ backgroundColor: 'rgba(59, 130, 246, 0.1)', color: 'var(--primary)' }}
              >
                <Loader2 className="w-8 h-8 sm:w-9 sm:h-9 animate-spin text-primary" />
              </div>
            </div>

            <div className="space-y-2">
              <h1 className="text-xl sm:text-2xl font-bold" style={{ color: 'var(--foreground)' }}>
                {paymentMethod === 'abacate_pix' ? 'Gerando seu PIX...' : 'Preparando seu pagamento...'}
              </h1>
              <p className="text-sm text-muted-foreground leading-relaxed max-w-sm mx-auto">
                {paymentMethod === 'abacate_pix'
                  ? 'Estamos preparando sua cobrança. Aguarde alguns instantes.'
                  : 'Estamos preparando seu pedido. Aguarde alguns instantes.'}
              </p>
            </div>

            {/* Subtle Progress Bar */}
            <div className="w-full bg-muted rounded-full h-1.5 overflow-hidden">
              <div
                className="h-full rounded-full animate-pulse"
                style={{
                  backgroundColor: 'var(--primary)',
                  width: '75%',
                }}
              />
            </div>

            <div className="pt-2 flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
              <ShieldCheck className="w-4 h-4 text-success" />
              <span>Ambiente seguro e criptografado</span>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ── ABACATEPAY PIX PAYMENT SCREEN ─────────────────────────────────────────
  if (abacatePixState) {
    return (
      <AbacatePixPaymentScreen
        pixState={abacatePixState}
        onChangeMethod={handlePixChangeMethod}
        onRegeneratePix={handleRegeneratePix}
        formatBRL={formatBRL}
      />
    );
  }

  // ── STRIPE PAYMENT SCREEN ─────────────────────────────────────────────────
  if (stripePaymentState) {
    const {
      isPaid,
      boletoPdfUrl,
      boletoHostedUrl,
      orderData,
      total: orderTotal,
      clientSecret,
      selectedMethod,
    } = stripePaymentState;

    const stripeAppearance = {
      theme: 'stripe' as const,
      variables: {
        colorPrimary: 'var(--primary, #3b82f6)',
        fontFamily: 'Inter, system-ui, sans-serif',
        borderRadius: '12px',
      },
    };

    const elementsOptions: StripeElementsOptions = {
      clientSecret,
      appearance: stripeAppearance,
      locale: 'pt-BR',
    };

    const methodHeaderInfo = {
      card: {
        icon: <CreditCard className="w-8 h-8 sm:w-10 sm:h-10" />,
        title: 'Pagamento com Cartão',
        subtitle: 'Preencha os dados do seu cartão para concluir a compra.',
      },
      apple_pay: {
        icon: <ApplePayIcon className="w-8 h-8 sm:w-10 sm:h-10" />,
        title: 'Pagamento com Apple Pay',
        subtitle: 'Conclua sua compra com segurança usando Apple Pay.',
      },
      google_pay: {
        icon: <GooglePayIcon className="w-8 h-8 sm:w-10 sm:h-10" />,
        title: 'Pagamento com Google Pay',
        subtitle: 'Conclua sua compra com segurança usando Google Pay.',
      },
      boleto: {
        icon: <FileText className="w-8 h-8 sm:w-10 sm:h-10" />,
        title: 'Emissão de Boleto Bancário',
        subtitle: 'Preencha seus dados para emitir o boleto bancário.',
      },
    }[selectedMethod];

    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />

        <main className="flex-1 max-w-2xl mx-auto px-4 py-6 sm:py-10 w-full">
          {/* Status Card */}
          <div
            className="rounded-2xl p-6 sm:p-8 text-center mb-6 border"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            {isPaid ? (
              <>
                <div
                  className="w-16 h-16 sm:w-20 sm:h-20 rounded-full flex items-center justify-center mx-auto mb-4"
                  style={{ backgroundColor: 'rgba(22, 163, 74, 0.12)', color: 'var(--success)' }}
                >
                  <CheckCircle2 className="w-10 h-10 sm:w-12 sm:h-12" />
                </div>
                <span
                  className="inline-block text-xs font-semibold px-3 py-1 rounded-full uppercase tracking-wider mb-2"
                  style={{ backgroundColor: 'rgba(22, 163, 74, 0.12)', color: 'var(--success)' }}
                >
                  Pagamento Confirmado
                </span>
                <h1
                  className="text-2xl sm:text-3xl font-bold mb-2"
                  style={{ color: 'var(--foreground)' }}
                >
                  Pagamento Realizado com Sucesso!
                </h1>
                <p className="text-sm text-muted-foreground max-w-md mx-auto mb-4">
                  Seu pagamento foi confirmado pelo Stripe. Seu pedido já está sendo preparado pela
                  nossa equipe.
                </p>
              </>
            ) : boletoPdfUrl !== null || boletoHostedUrl !== null ? (
              <>
                <div
                  className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center mx-auto mb-4"
                  style={{ backgroundColor: 'rgba(251, 191, 36, 0.12)', color: '#d97706' }}
                >
                  <FileText className="w-8 h-8 sm:w-10 sm:h-10" />
                </div>
                <span
                  className="inline-block text-xs font-semibold px-3 py-1 rounded-full uppercase tracking-wider mb-2"
                  style={{ backgroundColor: 'rgba(251, 191, 36, 0.12)', color: '#d97706' }}
                >
                  Boleto Gerado — Pagamento Pendente
                </span>
                <h1
                  className="text-xl sm:text-2xl font-bold mb-2"
                  style={{ color: 'var(--foreground)' }}
                >
                  Seu boleto está pronto para pagamento
                </h1>
                <p className="text-xs sm:text-sm text-muted-foreground max-w-md mx-auto mb-4">
                  Realize o pagamento do boleto dentro do prazo de vencimento. A compensação pode
                  levar <strong>até 3 dias úteis</strong>.
                </p>

                <div
                  className="p-4 rounded-xl border text-xs mb-4 space-y-1 text-left"
                  style={{
                    backgroundColor: 'rgba(251, 191, 36, 0.06)',
                    borderColor: 'rgba(251, 191, 36, 0.25)',
                    color: '#92400e',
                  }}
                >
                  <p className="font-semibold flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5" />
                    Atenção à compensação bancária
                  </p>
                  <p>
                    O boleto bancário não é compensado instantaneamente. O pedido começará a ser
                    preparado assim que o banco nos confirmar a liquidação do título.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-2.5 justify-center">
                  {boletoHostedUrl && (
                    <a
                      href={boletoHostedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center py-2.5 px-5 rounded-xl text-sm font-semibold text-white transition-all hover:opacity-90 gap-2"
                      style={{ backgroundColor: 'var(--primary)' }}
                    >
                      <ExternalLink className="w-4 h-4" />
                      Visualizar Boleto
                    </a>
                  )}
                  {boletoPdfUrl && (
                    <a
                      href={boletoPdfUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center py-2.5 px-5 rounded-xl text-sm font-semibold border transition-all hover:opacity-80 gap-2"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--foreground)',
                      }}
                    >
                      <FileText className="w-4 h-4" />
                      Baixar PDF
                    </a>
                  )}
                </div>
              </>
            ) : (
              <>
                <div
                  className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center mx-auto mb-4 text-primary"
                  style={{ backgroundColor: 'rgba(59, 130, 246, 0.12)' }}
                >
                  {methodHeaderInfo.icon}
                </div>
                <span
                  className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full uppercase tracking-wider mb-2 text-primary"
                  style={{ backgroundColor: 'rgba(59, 130, 246, 0.12)' }}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  {getPaymentMethodDisplayLabel(selectedMethod)}
                </span>
                <h1
                  className="text-xl sm:text-2xl font-bold mb-2"
                  style={{ color: 'var(--foreground)' }}
                >
                  {methodHeaderInfo.title}
                </h1>
                <p className="text-xs sm:text-sm text-muted-foreground max-w-md mx-auto">
                  {methodHeaderInfo.subtitle}
                </p>
              </>
            )}

            {/* Order metadata badges */}
            <div
              className="flex flex-wrap items-center justify-center gap-2 sm:gap-4 mt-4 pt-4 border-t"
              style={{ borderColor: 'var(--border)' }}
            >
              <div
                className="px-3 py-1.5 rounded-xl text-xs font-semibold"
                style={{ backgroundColor: 'var(--muted)', color: 'var(--foreground)' }}
              >
                <span>Pedido: </span>
                <span className="text-primary font-mono font-bold">
                  #{stripePaymentState.orderId.slice(0, 8).toUpperCase()}
                </span>
              </div>
              <div
                className="px-3 py-1.5 rounded-xl text-xs font-semibold"
                style={{ backgroundColor: 'var(--muted)', color: 'var(--foreground)' }}
              >
                <span>Valor: </span>
                <span className="text-primary font-bold">{formatBRL(orderTotal)}</span>
              </div>
            </div>
          </div>

          {/* Stripe Payment Element — only shown while awaiting payment */}
          {!isPaid && boletoPdfUrl === null && boletoHostedUrl === null && (
            <div
              className="rounded-2xl p-5 sm:p-6 mb-6 border"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
              }}
            >
              <h2 className="font-bold text-sm mb-4" style={{ color: 'var(--foreground)' }}>
                {selectedMethod === 'boleto' ? 'Dados para Emissão do Boleto' : 'Dados do Pagamento'}
              </h2>

              {(() => {
                const stripeInstance = getStripe();
                return stripeInstance ? (
                  <Elements options={elementsOptions} stripe={stripeInstance}>
                    <StripePaymentForm
                      stripePaymentState={stripePaymentState}
                      customerProfile={profile}
                      customerUser={user}
                      onPaymentConfirmed={handlePaymentConfirmed}
                      onBoletoIssued={handleBoletoIssued}
                      onChangeMethod={handleChangeMethod}
                      formatBRL={formatBRL}
                    />
                  </Elements>
                ) : (
                  <div className="text-center py-8">
                    <AlertCircle className="w-8 h-8 text-muted-foreground mx-auto mb-2" />
                    <p className="text-sm text-muted-foreground">
                      Stripe não está configurado. Verifique a variável{' '}
                      <code className="font-mono text-xs bg-muted px-1 rounded">
                        VITE_STRIPE_PUBLISHABLE_KEY
                      </code>
                      .
                    </p>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Order Summary */}
          <div
            className="rounded-2xl p-5 sm:p-6 mb-6 border space-y-4 text-xs sm:text-sm"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
            }}
          >
            <h2 className="font-bold text-base" style={{ color: 'var(--foreground)' }}>
              Detalhes do Pedido
            </h2>

            <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
              {orderData.items.map((item, idx) => (
                <div key={idx} className="py-2.5 flex items-center justify-between gap-4">
                  <div className="flex-1 min-w-0">
                    <p className="font-medium truncate" style={{ color: 'var(--foreground)' }}>
                      {item.product_name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {item.quantity} un. × {formatBRL(item.product_price)}
                    </p>
                  </div>
                  <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                    {formatBRL(item.total_price)}
                  </span>
                </div>
              ))}
            </div>

            <div
              className="pt-3 border-t space-y-2 text-xs sm:text-sm"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex justify-between text-muted-foreground">
                <span>Subtotal</span>
                <span>{formatBRL(orderData.subtotal)}</span>
              </div>
              {orderData.delivery_type === 'delivery' &&
                (() => {
                  const distLabel = formatDistanceKmBRL(
                    orderData.shipping_distance_km,
                    orderData.shipping_distance_meters
                  );
                  return distLabel ? (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Distância (rota)</span>
                      <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                        {distLabel}
                      </span>
                    </div>
                  ) : null;
                })()}
              <div className="flex justify-between text-muted-foreground">
                <span>{orderData.delivery_type === 'pickup' ? 'Retirada' : 'Entrega'}</span>
                {orderData.shipping_cost === 0 ? (
                  <span className="text-success font-medium">Grátis</span>
                ) : (
                  <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                    {formatBRL(orderData.shipping_cost)}
                  </span>
                )}
              </div>
              <div
                className="pt-2 border-t flex justify-between font-bold text-sm"
                style={{ borderColor: 'var(--border)' }}
              >
                <span style={{ color: 'var(--foreground)' }}>Total</span>
                <span className="text-primary text-base font-black">{formatBRL(orderTotal)}</span>
              </div>
            </div>
          </div>

          {/* Navigation */}
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Link
              to="/account"
              className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-semibold text-white transition-all hover:opacity-90"
              style={{ backgroundColor: 'var(--primary)' }}
            >
              <FileText className="w-4 h-4 mr-2" />
              Ver meus pedidos
            </Link>
            <Link
              to="/"
              className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-medium transition-all hover:opacity-80 border"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
                color: 'var(--foreground)',
              }}
            >
              Voltar para o início
            </Link>
          </div>
        </main>

        <Footer />
      </div>
    );
  }

  // ── CASH ON DELIVERY SUCCESS CONFIRMATION ──────────────────────────────────
  if (completedOrder) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />

        <main className="flex-1 max-w-3xl mx-auto px-4 py-8 sm:py-12 w-full">
          {/* Success Banner */}
          <div
            className="rounded-2xl p-6 sm:p-8 text-center mb-8 border"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            <div
              className="w-16 h-16 sm:w-20 sm:h-20 rounded-full flex items-center justify-center mx-auto mb-4"
              style={{ backgroundColor: 'rgba(22, 163, 74, 0.12)', color: 'var(--success)' }}
            >
              <CheckCircle2 className="w-10 h-10 sm:w-12 sm:h-12" />
            </div>

            <span
              className="inline-block text-xs font-semibold px-3 py-1 rounded-full uppercase tracking-wider mb-2"
              style={{ backgroundColor: 'rgba(22, 163, 74, 0.12)', color: 'var(--success)' }}
            >
              Pedido recebido
            </span>

            <h1
              className="text-2xl sm:text-3xl font-bold mb-2"
              style={{ color: 'var(--foreground)' }}
            >
              Pedido realizado com sucesso!
            </h1>

            <p className="text-sm sm:text-base text-muted-foreground max-w-md mx-auto mb-4">
              {completedOrder.delivery_type === 'pickup'
                ? 'Aguarde o aviso por e-mail de que seu pedido está pronto antes de ir à loja.'
                : 'Você pode acompanhar o andamento da entrega em Meus pedidos.'}
            </p>

            <div
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold"
              style={{ backgroundColor: 'var(--muted)', color: 'var(--foreground)' }}
            >
              <span>Número do Pedido:</span>
              <span className="text-primary font-mono">
                #{completedOrder.id.slice(0, 8).toUpperCase()}
              </span>
            </div>
          </div>

          {/* Order Details Card */}
          <div
            className="rounded-2xl p-6 sm:p-8 mb-8 border space-y-6"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
            }}
          >
            <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
              Resumo do Pedido
            </h2>

            <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
              {completedOrder.items.map((item, idx) => (
                <div key={idx} className="py-3 flex items-center justify-between gap-4 text-sm">
                  <div className="flex-1 min-w-0">
                    <p className="font-medium truncate" style={{ color: 'var(--foreground)' }}>
                      {item.product_name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {item.quantity} un. × {formatBRL(item.product_price)}
                    </p>
                  </div>
                  <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                    {formatBRL(item.total_price)}
                  </span>
                </div>
              ))}
            </div>

            <div
              className="pt-4 border-t space-y-2 text-sm"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex justify-between text-muted-foreground">
                <span>Subtotal</span>
                <span>{formatBRL(completedOrder.subtotal)}</span>
              </div>
              {completedOrder.delivery_type === 'delivery' &&
                (() => {
                  const distLabel = formatDistanceKmBRL(
                    completedOrder.shipping_distance_km,
                    completedOrder.shipping_distance_meters
                  );
                  return distLabel ? (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Distância (rota)</span>
                      <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                        {distLabel}
                      </span>
                    </div>
                  ) : null;
                })()}
              <div className="flex justify-between text-muted-foreground">
                <span>{completedOrder.delivery_type === 'pickup' ? 'Retirada' : 'Entrega'}</span>
                {completedOrder.shipping_cost === 0 ? (
                  <span className="text-success font-medium">Grátis</span>
                ) : (
                  <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                    {formatBRL(completedOrder.shipping_cost)}
                  </span>
                )}
              </div>
              <div
                className="flex justify-between text-base font-bold pt-2 border-t"
                style={{ borderColor: 'var(--border)', color: 'var(--foreground)' }}
              >
                <span>Total a pagar</span>
                <span className="text-primary text-lg">{formatBRL(completedOrder.total)}</span>
              </div>
            </div>

            <div
              className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="p-4 rounded-xl" style={{ backgroundColor: 'var(--muted)' }}>
                <div
                  className="flex items-center gap-2 mb-2 font-semibold text-sm"
                  style={{ color: 'var(--foreground)' }}
                >
                  {completedOrder.delivery_type === 'delivery' ? (
                    <>
                      <Truck className="w-4 h-4 text-primary" />
                      <span>Entrega no Endereço</span>
                    </>
                  ) : (
                    <>
                      <Building2 className="w-4 h-4 text-primary" />
                      <span>Retirada no Local</span>
                    </>
                  )}
                </div>
                {completedOrder.delivery_type === 'delivery' && completedOrder.shipping_address ? (
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {completedOrder.shipping_address.street}, {completedOrder.shipping_address.number}
                    {completedOrder.shipping_address.complement &&
                      ` (${completedOrder.shipping_address.complement})`}
                    <br />
                    {completedOrder.shipping_address.neighborhood} —{' '}
                    {completedOrder.shipping_address.city}/{completedOrder.shipping_address.state}
                    <br />
                    CEP: {completedOrder.shipping_address.zip_code}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground leading-relaxed whitespace-pre-line">
                    {completedOrder.pickup_address || DEFAULT_PICKUP_ADDRESS}
                  </p>
                )}
              </div>

              <div className="p-4 rounded-xl" style={{ backgroundColor: 'var(--muted)' }}>
                <div
                  className="flex items-center gap-2 mb-2 font-semibold text-sm"
                  style={{ color: 'var(--foreground)' }}
                >
                  <Banknote className="w-4 h-4 text-primary" />
                  <span>Forma de Pagamento</span>
                </div>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {completedOrder.payment_method}
                  <br />
                  <span className="text-[11px] text-muted-foreground opacity-80">
                    {completedOrder.delivery_type === 'pickup' ? 'Pague na loja quando retirar o pedido.' : 'Pague ao receber o pedido.'}
                  </span>
                </p>
              </div>
            </div>

            {completedOrder.customer_note && (
              <div
                className="p-4 rounded-xl text-xs space-y-1"
                style={{ backgroundColor: 'var(--muted)' }}
              >
                <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                  Observações:
                </span>
                <p className="text-muted-foreground">{completedOrder.customer_note}</p>
              </div>
            )}
          </div>

          {/* Action Buttons */}
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Link
              to="/account"
              className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-semibold text-white transition-all hover:opacity-90"
              style={{ backgroundColor: 'var(--primary)' }}
            >
              <FileText className="w-4 h-4 mr-2" />
              Ver meus pedidos
            </Link>
            <Link
              to="/"
              className="inline-flex items-center justify-center py-3 px-6 rounded-xl font-medium transition-all hover:opacity-80 border"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
                color: 'var(--foreground)',
              }}
            >
              Voltar para o início
            </Link>
          </div>
        </main>

        <Footer />
      </div>
    );
  }

  // ── EMPTY CART / ITEMS STATE ─────────────────────────────────────────────
  if (checkoutItems.length === 0) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />

        <main className="flex-1 max-w-2xl mx-auto px-4 py-16 w-full flex items-center justify-center">
          <div className="text-center">
            <div
              className="w-20 h-20 rounded-full flex items-center justify-center mx-auto mb-6"
              style={{ backgroundColor: 'var(--muted)' }}
            >
              <ShoppingBag className="w-10 h-10 text-primary" />
            </div>

            <h1
              className="text-2xl md:text-3xl font-bold mb-3"
              style={{ color: 'var(--foreground)' }}
            >
              Seu carrinho está vazio
            </h1>

            <p className="text-base mb-8 text-muted-foreground max-w-md mx-auto">
              Adicione produtos ao carrinho antes de prosseguir para a finalização da compra.
            </p>

            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <Link
                to="/catalog"
                className="inline-flex items-center justify-center py-2.5 px-6 rounded-xl font-semibold text-white transition-all hover:opacity-90"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                Ver Catálogo de Produtos
              </Link>
            </div>
          </div>
        </main>

        <Footer />
      </div>
    );
  }

  // ── Payment Methods Definitions ───────────────────────────────────────────
  const paymentOptions: {
    id: PaymentMethodOption;
    title: string;
    description: string;
    icon: React.ReactNode;
    isAvailable: boolean;
    unavailableBadge?: string | undefined;
    badge?: string | undefined;
  }[] = [
      {
        id: 'abacate_pix',
        title: 'PIX',
        description: 'Pagamento instantâneo via PIX com QR Code e Copia e Cola.',
        icon: <QrCode className="w-4 h-4 text-primary" />,
        isAvailable: paymentConfig.pix_enabled,
        badge: 'Instantâneo',
      },
      {
        id: 'card',
        title: 'Cartão',
        description: 'Pague com cartão de crédito ou débito.',
        icon: <CreditCard className="w-4 h-4 text-primary" />,
        isAvailable: paymentConfig.card_enabled,
      },
      {
        id: 'apple_pay',
        title: 'Apple Pay',
        description: 'Pague rapidamente usando Apple Pay.',
        icon: <ApplePayIcon className="w-4 h-4 text-primary" />,
        isAvailable: paymentConfig.apple_pay_enabled,
        badge: 'Carteira Digital',
      },
      {
        id: 'google_pay',
        title: 'Google Pay',
        description: 'Pague rapidamente usando Google Pay.',
        icon: <GooglePayIcon className="w-4 h-4 text-primary" />,
        isAvailable: paymentConfig.google_pay_enabled,
        badge: 'Carteira Digital',
      },
      {
        id: 'boleto',
        title: 'Boleto',
        description: 'Gere seu boleto e realize o pagamento.',
        icon: <FileText className="w-4 h-4 text-primary" />,
        isAvailable: paymentConfig.boleto_enabled,
      },
      {
        id: 'cash_on_delivery',
        title: cashLabel(deliveryType),
        description: deliveryType === 'pickup' ? 'Pague em dinheiro na loja ao retirar o pedido.' : 'Pague em dinheiro ao receber o pedido.',
        icon: <Banknote className="w-4 h-4 text-primary" />,
        isAvailable: paymentConfig.cash_on_delivery_enabled,
        badge: deliveryType === 'pickup' ? 'Na loja' : 'Na entrega',
      },
    ];

  const availablePaymentOptions = paymentOptions.filter((opt) => opt.isAvailable);

  // ── MAIN CHECKOUT FORM ─────────────────────────────────────────────────────
  return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
      <Header showNav />

      <main className="flex-1 max-w-6xl mx-auto px-4 py-6 sm:py-8 w-full">
        {/* Breadcrumb & Title */}
        <div className="mb-6">
          <nav className="flex items-center gap-2 text-xs sm:text-sm mb-2 text-muted-foreground">
            <Link to="/" className="no-underline hover:text-foreground">
              Início
            </Link>
            <span>/</span>
            <Link to="/cart" className="no-underline hover:text-foreground">
              Carrinho
            </Link>
            <span>/</span>
            <span style={{ color: 'var(--foreground)' }}>Checkout</span>
          </nav>
          <h1
            className="text-2xl sm:text-3xl font-bold tracking-tight"
            style={{ color: 'var(--foreground)' }}
          >
            Finalizar Compra
          </h1>
        </div>

        {/* 2-Column Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">
          {/* Left Column: Form Steps (7 cols) */}
          <div className="lg:col-span-7 space-y-6">
            {/* 1. TIPO DE RECEBIMENTO */}
            <section
              className="rounded-2xl p-5 sm:p-6 border"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-3 mb-4">
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center font-bold text-sm text-white"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  1
                </div>
                <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                  Tipo de Recebimento
                </h2>
              </div>

              {loadingSettings ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-primary" />
                  Carregando opções de entrega...
                </div>
              ) : !deliveryConfig.delivery_enabled && !deliveryConfig.pickup_enabled ? (
                <div
                  className="p-4 rounded-xl border flex items-start gap-3"
                  style={{
                    backgroundColor: 'rgba(239, 68, 68, 0.08)',
                    borderColor: 'rgba(239, 68, 68, 0.25)',
                    color: '#dc2626',
                  }}
                >
                  <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                  <div className="space-y-1 text-xs sm:text-sm">
                    <p className="font-bold">Nenhuma opção de recebimento disponível</p>
                    <p className="text-muted-foreground leading-relaxed">
                      No momento, tanto a entrega quanto a retirada no local estão desativadas nas configurações da loja. Entre em contato com o atendimento para concluir sua compra.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Delivery / Pickup radio buttons */}
                  <div
                    className={`grid gap-3 mb-6 ${deliveryConfig.delivery_enabled && deliveryConfig.pickup_enabled
                        ? 'grid-cols-1 sm:grid-cols-2'
                        : 'grid-cols-1'
                      }`}
                  >
                    {deliveryConfig.delivery_enabled && (
                      <button
                        type="button"
                        onClick={() => setDeliveryType('delivery')}
                        className={`p-4 rounded-xl border text-left flex items-start gap-3 transition-all cursor-pointer ${deliveryType === 'delivery'
                            ? 'border-primary ring-2 ring-primary/20'
                            : 'border-border hover:border-border/80'
                          }`}
                        style={{ backgroundColor: 'var(--card)' }}
                      >
                        <div
                          className={`w-5 h-5 rounded-full border flex items-center justify-center mt-0.5 flex-shrink-0 ${deliveryType === 'delivery'
                              ? 'border-primary bg-primary text-white'
                              : 'border-muted-foreground/40'
                            }`}
                        >
                          {deliveryType === 'delivery' && <Check className="w-3 h-3 stroke-[3]" />}
                        </div>
                        <div>
                          <div
                            className="flex items-center gap-1.5 font-semibold text-sm"
                            style={{ color: 'var(--foreground)' }}
                          >
                            <Truck className="w-4 h-4 text-primary" />
                            <span>Entrega</span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-1">
                            Receba no seu endereço cadastrado
                          </p>
                        </div>
                      </button>
                    )}

                    {deliveryConfig.pickup_enabled && (
                      <button
                        type="button"
                        onClick={() => setDeliveryType('pickup')}
                        className={`p-4 rounded-xl border text-left flex items-start gap-3 transition-all cursor-pointer ${deliveryType === 'pickup'
                            ? 'border-primary ring-2 ring-primary/20'
                            : 'border-border hover:border-border/80'
                          }`}
                        style={{ backgroundColor: 'var(--card)' }}
                      >
                        <div
                          className={`w-5 h-5 rounded-full border flex items-center justify-center mt-0.5 flex-shrink-0 ${deliveryType === 'pickup'
                              ? 'border-primary bg-primary text-white'
                              : 'border-muted-foreground/40'
                            }`}
                        >
                          {deliveryType === 'pickup' && <Check className="w-3 h-3 stroke-[3]" />}
                        </div>
                        <div>
                          <div
                            className="flex items-center gap-1.5 font-semibold text-sm"
                            style={{ color: 'var(--foreground)' }}
                          >
                            <Building2 className="w-4 h-4 text-primary" />
                            <span>Retirada no Local</span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-1">
                            Retire direto em nossa fábrica (Grátis)
                          </p>
                        </div>
                      </button>
                    )}
                  </div>

                  {/* Conditional content based on deliveryType */}
                  {deliveryType === 'delivery' && deliveryConfig.delivery_enabled ? (
                    <div className="space-y-4 pt-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Selecione o endereço de entrega:
                        </span>
                        <div className="flex items-center gap-3">
                          <Link
                            to="/account"
                            className="text-xs font-medium text-muted-foreground hover:text-primary transition-colors no-underline hidden sm:inline"
                          >
                            Gerenciar em Minha Conta
                          </Link>
                          <button
                            type="button"
                            onClick={() => setIsAddressModalOpen(true)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            Novo endereço
                          </button>
                        </div>
                      </div>

                      {loadingAddresses ? (
                        <div className="p-6 text-center text-xs text-muted-foreground">
                          <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-primary" />
                          Carregando endereços...
                        </div>
                      ) : addresses.length === 0 ? (
                        <div
                          className="p-5 rounded-xl border border-dashed text-center space-y-3"
                          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--muted)' }}
                        >
                          <MapPin className="w-8 h-8 mx-auto text-muted-foreground" />
                          <div>
                            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>
                              Nenhum endereço cadastrado
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Cadastre um endereço para receber seu pedido ou adicione em Minha Conta.
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => setIsAddressModalOpen(true)}
                              className="inline-flex items-center justify-center py-2 px-4 rounded-xl text-xs font-semibold text-white transition-all hover:opacity-90 cursor-pointer"
                              style={{ backgroundColor: 'var(--primary)' }}
                            >
                              <Plus className="w-3.5 h-3.5 mr-1" />
                              Cadastrar Endereço
                            </button>
                            <Link
                              to="/account"
                              className="inline-flex items-center justify-center py-2 px-4 rounded-xl text-xs font-semibold border transition-all hover:opacity-90 no-underline"
                              style={{
                                backgroundColor: 'var(--card)',
                                borderColor: 'var(--border)',
                                color: 'var(--foreground)',
                              }}
                            >
                              Ir para Minha Conta
                            </Link>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {addresses.map((addr) => (
                            <label
                              key={addr.id}
                              className={`p-3.5 rounded-xl border flex items-start gap-3 cursor-pointer transition-all ${selectedAddressId === addr.id
                                  ? 'border-primary bg-primary/5'
                                  : 'border-border hover:border-border/80'
                                }`}
                            >
                              <input
                                type="radio"
                                name="address_selection"
                                checked={selectedAddressId === addr.id}
                                onChange={() => setSelectedAddressId(addr.id)}
                                className="mt-1 accent-primary"
                              />
                              <div className="flex-1 min-w-0 text-xs sm:text-sm">
                                <div className="flex items-center gap-2">
                                  <p className="font-semibold" style={{ color: 'var(--foreground)' }}>
                                    {addr.street}, nº {addr.number}
                                  </p>
                                  {addr.is_default && (
                                    <span
                                      className="text-[10px] px-2 py-0.5 rounded-full font-medium"
                                      style={{
                                        backgroundColor: 'var(--muted)',
                                        color: 'var(--muted-foreground)',
                                      }}
                                    >
                                      Padrão
                                    </span>
                                  )}
                                </div>
                                {addr.complement && (
                                  <p className="text-muted-foreground text-xs mt-0.5">
                                    Complemento: {addr.complement}
                                  </p>
                                )}
                                <p className="text-muted-foreground text-xs mt-0.5">
                                  {addr.neighborhood} — {addr.city}/{addr.state} • CEP: {addr.zip_code}
                                </p>
                              </div>
                            </label>
                          ))}
                        </div>
                      )}

                      {/* Dynamic Km-based Shipping Calculation Preview */}
                      {selectedAddressId && (
                        <div className="pt-2 space-y-2.5">
                          {shippingChangedNotice && (
                            <div className="p-3.5 rounded-xl border border-amber-500/40 bg-amber-500/10 flex items-start gap-2.5 text-xs">
                              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
                              <div className="space-y-1">
                                <p className="font-bold text-amber-900 dark:text-amber-200">
                                  Frete atualizado — confirme antes de prosseguir
                                </p>
                                <p className="text-muted-foreground leading-relaxed">
                                  {shippingChangedNotice}
                                </p>
                              </div>
                            </div>
                          )}

                          {calculatedShipping.loading ? (
                            <div
                              className="p-4 rounded-xl border flex items-center gap-3 animate-pulse"
                              style={{
                                backgroundColor: 'var(--muted)',
                                borderColor: 'var(--border)',
                              }}
                            >
                              <Loader2 className="w-5 h-5 text-primary animate-spin flex-shrink-0" />
                              <div className="text-xs sm:text-sm">
                                <p className="font-semibold" style={{ color: 'var(--foreground)' }}>
                                  Calculando frete por distância rodoviária...
                                </p>
                                <p className="text-muted-foreground text-xs">
                                  Localizando o endereço e calculando a rota de entrega.
                                </p>
                              </div>
                            </div>
                          ) : calculatedShipping.error ? (
                            calculatedShipping.error_code === 'OUTSIDE_DELIVERY_AREA' ? (
                              <div className="p-4 rounded-xl border border-amber-500/35 bg-amber-500/10">
                                <p className="font-bold text-sm">Endereço fora da área de entrega</p>
                                <p className="text-xs text-muted-foreground mt-1">{calculatedShipping.error}</p>
                                {deliveryConfig.pickup_enabled && (
                                  <button type="button" onClick={() => setDeliveryType('pickup')}
                                    className="mt-3 text-sm font-semibold text-primary hover:underline">
                                    Escolher retirada na loja
                                  </button>
                                )}
                              </div>
                            ) : calculatedShipping.error_code === 'ADDRESS_NOT_FOUND' ? (
                              <div className="p-4 rounded-xl border border-amber-500/35 bg-amber-500/10 space-y-2.5">
                                <div className="flex items-start gap-2.5">
                                  <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
                                  <div className="text-xs sm:text-sm space-y-1">
                                    <p className="font-bold text-amber-900 dark:text-amber-200">
                                      Não foi possível localizar o endereço com precisão
                                    </p>
                                    <p className="text-muted-foreground text-xs leading-relaxed">
                                      Por favor, confirme se a <strong>rua</strong>, o <strong>número</strong>, o <strong>bairro</strong> e o <strong>CEP</strong> estão corretos, ou selecione outro endereço / retirada na loja.
                                    </p>
                                  </div>
                                </div>
                                <div className="flex flex-wrap items-center gap-2 pl-7">
                                  <Link
                                    to="/account"
                                    className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border bg-card hover:opacity-80 no-underline"
                                    style={{ borderColor: 'var(--border)', color: 'var(--foreground)' }}
                                  >
                                    Editar endereço em Minha Conta
                                  </Link>
                                  <button
                                    type="button"
                                    onClick={() => void fetchShippingForAddress(selectedAddressId, { force: true })}
                                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline px-2.5 py-1.5 rounded-lg border border-primary/20 bg-primary/5 cursor-pointer"
                                  >
                                    <RefreshCw className="w-3.5 h-3.5" />
                                    <span>Tentar novamente</span>
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/5 space-y-2">
                                <div className="flex items-start justify-between gap-3">
                                  <div className="flex items-start gap-2.5">
                                    <AlertCircle className="w-5 h-5 text-destructive flex-shrink-0 mt-0.5" />
                                    <div>
                                      <p className="text-xs sm:text-sm font-bold text-destructive">
                                        Não foi possível calcular o frete
                                      </p>
                                      <p className="text-xs text-muted-foreground mt-0.5">
                                        {calculatedShipping.error}
                                      </p>
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => void fetchShippingForAddress(selectedAddressId, { force: true })}
                                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline px-2.5 py-1.5 rounded-lg border border-primary/20 bg-primary/5 cursor-pointer flex-shrink-0"
                                  >
                                    <RefreshCw className="w-3.5 h-3.5" />
                                    <span>Tentar novamente</span>
                                  </button>
                                </div>
                              </div>
                            )
                          ) : calculatedShipping.available === true && isQuoteExpired ? (
                            <div className="p-4 rounded-xl border border-amber-500/35 bg-amber-500/10 space-y-2.5">
                              <div className="flex items-start justify-between gap-3 flex-wrap">
                                <div className="flex items-start gap-2.5">
                                  <Clock className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
                                  <div className="text-xs sm:text-sm">
                                    <p className="font-bold text-amber-900 dark:text-amber-200">
                                      Cotação de frete expirada
                                    </p>
                                    <p className="text-muted-foreground text-xs mt-0.5">
                                      A validade de 15 minutos da cotação terminou. Recalcule o frete para continuar.
                                    </p>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => void fetchShippingForAddress(selectedAddressId, { force: true })}
                                  className="inline-flex items-center gap-1.5 text-xs font-bold text-white px-3 py-2 rounded-xl transition-all hover:opacity-90 cursor-pointer flex-shrink-0"
                                  style={{ backgroundColor: 'var(--primary)' }}
                                >
                                  <RefreshCw className="w-3.5 h-3.5" />
                                  <span>Recalcular frete</span>
                                </button>
                              </div>
                            </div>
                          ) : calculatedShipping.available === true ? (
                            <div
                              className="p-4 rounded-xl border space-y-2.5"
                              style={{
                                backgroundColor: 'var(--muted)',
                                borderColor: 'var(--border)',
                              }}
                            >
                              <div className="flex items-center justify-between gap-3 flex-wrap">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <Truck className="w-5 h-5 text-primary flex-shrink-0" />
                                  <span
                                    className="font-bold text-xs sm:text-sm"
                                    style={{ color: 'var(--foreground)' }}
                                  >
                                    Entrega por km rodado · até 80 km
                                  </span>
                                  {(() => {
                                    const distLabel = formatDistanceKmBRL(
                                      calculatedShipping.distance_km,
                                      calculatedShipping.distance_meters
                                    );
                                    return distLabel ? (
                                      <span
                                        className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-semibold"
                                        style={{
                                          backgroundColor: 'rgba(59, 130, 246, 0.12)',
                                          color: 'var(--primary)',
                                        }}
                                      >
                                        <Navigation className="w-3 h-3" />
                                        {distLabel}
                                      </span>
                                    ) : null;
                                  })()}
                                </div>
                                <div className="text-right">
                                  <span className="text-xs sm:text-sm font-black text-primary">
                                    Frete:{' '}
                                    {calculatedShipping.shipping_cost === 0 ? (
                                      <span className="text-success">Grátis</span>
                                    ) : (
                                      formatBRL(calculatedShipping.shipping_cost ?? 0)
                                    )}
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center justify-between gap-2 flex-wrap text-xs text-muted-foreground pt-1.5 border-t border-border/50">
                                <div className="flex items-center gap-1.5">
                                  <Clock className="w-3.5 h-3.5 text-primary flex-shrink-0" />
                                  <span>
                                    Cotação válida por 15 min
                                    {calculatedShipping.quote_expires_at ? (
                                      <>
                                        {' · expira às '}
                                        <strong className="font-semibold text-foreground">
                                          {formatQuoteExpiryClock(calculatedShipping.quote_expires_at)}
                                        </strong>
                                        {' ('}
                                        <span className="font-mono font-semibold text-foreground">
                                          {formatCountdownMMSS(quoteRemainingSeconds)}
                                        </span>
                                        {')'}
                                      </>
                                    ) : null}
                                  </span>
                                </div>
                                {calculatedShipping.price_per_km != null && (
                                  <span className="text-[11px] text-muted-foreground">
                                    Tarifa: {formatBRL(calculatedShipping.price_per_km)}/km
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  ) : deliveryType === 'pickup' && deliveryConfig.pickup_enabled ? (
                    /* Pickup info box */
                    <div
                      className="p-4 rounded-xl border space-y-3"
                      style={{
                        backgroundColor: 'var(--muted)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <div className="flex items-start gap-3">
                        <Building2 className="w-5 h-5 text-primary mt-0.5 flex-shrink-0" />
                        <div className="text-xs sm:text-sm space-y-1">
                          <p className="font-bold" style={{ color: 'var(--foreground)' }}>
                            Endereço para retirada
                          </p>
                          <p className="text-muted-foreground leading-relaxed whitespace-pre-line">
                            {deliveryConfig.pickup_address || DEFAULT_PICKUP_ADDRESS}
                          </p>
                          <div className="flex items-center gap-1.5 text-xs text-muted-foreground pt-1">
                            <Clock className="w-3.5 h-3.5 text-primary" />
                            <span>Retirada: Segunda a Sexta, das 08h às 17h</span>
                          </div>
                        </div>
                      </div>
                      <div
                        className="text-[11px] p-2.5 rounded-lg font-medium"
                        style={{
                          backgroundColor: 'rgba(59, 130, 246, 0.08)',
                          color: 'var(--primary)',
                        }}
                      >
                        ℹ️ Você receberá uma notificação quando seu pedido estiver pronto para retirada.
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </section>

            {/* 2. FORMA DE PAGAMENTO */}
            <section
              className="rounded-2xl p-5 sm:p-6 border"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-3 mb-4">
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center font-bold text-sm text-white"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  2
                </div>
                <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                  Forma de Pagamento
                </h2>
              </div>

              {availablePaymentOptions.length === 0 ? (
                <div
                  className="p-4 rounded-xl border flex items-center gap-3"
                  style={{
                    backgroundColor: 'rgba(220, 38, 38, 0.08)',
                    borderColor: 'rgba(220, 38, 38, 0.25)',
                    color: 'var(--destructive)',
                  }}
                >
                  <AlertTriangle className="w-5 h-5 shrink-0" />
                  <p className="text-sm font-medium">
                    Nenhuma forma de pagamento está disponível no momento. Entre em contato com a loja.
                  </p>
                </div>
              ) : (
                <div className="space-y-3" role="radiogroup" aria-label="Forma de Pagamento">
                  {availablePaymentOptions.map((opt) => {
                    const isSelected = paymentMethod === opt.id;

                    return (
                      <label
                        key={opt.id}
                        htmlFor={`payment-option-${opt.id}`}
                        className={`w-full p-4 rounded-xl border text-left flex items-start gap-3.5 transition-all select-none cursor-pointer ${isSelected
                            ? 'border-primary ring-2 ring-primary/20 bg-primary/5'
                            : 'border-border hover:border-border/80 bg-card'
                          }`}
                      >
                        <input
                          type="radio"
                          id={`payment-option-${opt.id}`}
                          name="payment_method_option"
                          value={opt.id}
                          checked={isSelected}
                          onChange={() => setPaymentMethod(opt.id)}
                          className="sr-only"
                        />

                        {/* Custom Radio Indicator */}
                        <div
                          className={`w-5 h-5 rounded-full border flex items-center justify-center mt-0.5 flex-shrink-0 transition-colors ${isSelected
                              ? 'border-primary bg-primary text-white'
                              : 'border-muted-foreground/40 bg-card'
                            }`}
                        >
                          {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                        </div>

                        {/* Info & Text */}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div
                              className="flex items-center gap-2 font-semibold text-sm"
                              style={{ color: 'var(--foreground)' }}
                            >
                              {opt.icon}
                              <span>{opt.title}</span>
                            </div>

                            {opt.badge && (
                              <span
                                className="text-[11px] px-2 py-0.5 rounded-full font-semibold"
                                style={{
                                  backgroundColor: 'rgba(59, 130, 246, 0.12)',
                                  color: 'var(--primary)',
                                }}
                              >
                                {opt.badge}
                              </span>
                            )}
                          </div>

                          <p className="text-xs text-muted-foreground mt-1">{opt.description}</p>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3. OBSERVAÇÕES DO PEDIDO */}
            <section
              className="rounded-2xl p-5 sm:p-6 border"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-3 mb-4">
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center font-bold text-sm text-white"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  3
                </div>
                <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                  Observações do Pedido
                </h2>
              </div>

              <div>
                <textarea
                  value={customerNote}
                  onChange={(e) => setCustomerNote(e.target.value.slice(0, 500))}
                  maxLength={500}
                  rows={3}
                  placeholder="Alguma observação sobre seu pedido? (Ex: ponto de referência, instruções de entrega)"
                  className="w-full p-3.5 rounded-xl border text-sm resize-none focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
                <div className="flex justify-end mt-1 text-[11px] text-muted-foreground">
                  {customerNote.length}/500 caracteres
                </div>
              </div>
            </section>
          </div>

          {/* Right Column: Order Summary (5 cols) */}
          <div className="lg:col-span-5">
            <div
              className="rounded-2xl p-5 sm:p-6 border sticky top-24 space-y-6"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div
                className="flex items-center justify-between border-b pb-4"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                    Resumo da Compra
                  </h2>
                  {isDirectPurchase && (
                    <span
                      className="text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider"
                      style={{
                        backgroundColor: 'rgba(234, 88, 12, 0.15)',
                        color: 'var(--primary)',
                      }}
                    >
                      ⚡ Compra Direta
                    </span>
                  )}
                </div>
                {isDirectPurchase ? (
                  <button
                    type="button"
                    onClick={() => {
                      clearBuyNow();
                      if (!cart || cart.items.length === 0) {
                        navigate({ to: '/catalog' });
                      }
                    }}
                    className="text-xs font-semibold text-muted-foreground hover:text-destructive transition-colors cursor-pointer bg-transparent border-0 p-0"
                  >
                    Cancelar compra direta
                  </button>
                ) : (
                  <Link
                    to="/cart"
                    className="text-xs font-semibold text-primary hover:underline no-underline"
                  >
                    Editar carrinho
                  </Link>
                )}
              </div>

              {/* Items List */}
              <div className="space-y-3.5 max-h-64 overflow-y-auto pr-1">
                {checkoutItems.map((item) => (
                  <div key={item.id} className="flex gap-3 text-sm">
                    {/* Thumbnail */}
                    <div
                      className="w-12 h-12 rounded-lg border overflow-hidden flex-shrink-0 flex items-center justify-center"
                      style={{ backgroundColor: 'var(--muted)', borderColor: 'var(--border)' }}
                    >
                      {item.product?.image_url ? (
                        <img
                          src={item.product.image_url}
                          alt={item.product.name}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <ShoppingBag className="w-5 h-5 text-muted-foreground" />
                      )}
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <p
                        className="font-semibold text-xs sm:text-sm truncate"
                        style={{ color: 'var(--foreground)' }}
                      >
                        {item.selected_size && !item.product?.name?.includes(`(${item.selected_size})`)
                          ? `${item.product?.name || 'Produto'} (${item.selected_size})`
                          : (item.product?.name || 'Produto')}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Qtd: {item.quantity} × {formatBRL(typeof item.selected_price === 'number' && item.selected_price > 0 ? item.selected_price : (item.product?.price || 0))}
                      </p>
                      {item.requiresVariantSelection && (
                        <p className="text-[11px] font-semibold text-destructive mt-0.5">
                          Selecione uma variação na página do produto
                        </p>
                      )}
                    </div>

                    {/* Subtotal */}
                    <div
                      className="text-right font-semibold text-xs sm:text-sm"
                      style={{ color: 'var(--foreground)' }}
                    >
                      {formatBRL((typeof item.selected_price === 'number' && item.selected_price > 0 ? item.selected_price : (item.product?.price || 0)) * item.quantity)}
                    </div>
                  </div>
                ))}
              </div>

              {/* Values Breakdown */}
              <div
                className="space-y-2.5 pt-4 border-t text-sm"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="flex justify-between text-muted-foreground">
                  <span>Subtotal ({checkoutItems.reduce((s, i) => s + i.quantity, 0)} {checkoutItems.reduce((s, i) => s + i.quantity, 0) === 1 ? 'item' : 'itens'})</span>
                  <span>{formatBRL(subtotal)}</span>
                </div>

                <div className="flex justify-between text-muted-foreground items-center">
                  <span>
                    {deliveryType === 'pickup'
                      ? 'Retirada'
                      : (() => {
                        const distLabel = formatDistanceKmBRL(
                          calculatedShipping.distance_km,
                          calculatedShipping.distance_meters
                        );
                        return distLabel ? `Entrega (${distLabel})` : 'Entrega';
                      })()}
                  </span>
                  {deliveryType === 'pickup' ? (
                    <span className="text-success font-semibold">Grátis</span>
                  ) : !selectedAddressId ? (
                    <span className="text-xs text-muted-foreground italic">Selecione o endereço</span>
                  ) : calculatedShipping.loading ? (
                    <span className="text-xs flex items-center gap-1 text-muted-foreground">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                      Calculando...
                    </span>
                  ) : calculatedShipping.error ? (
                    <span className="text-xs text-destructive font-semibold">
                      {calculatedShipping.error_code === 'ADDRESS_NOT_FOUND'
                        ? 'Confirme o endereço'
                        : calculatedShipping.error_code === 'OUTSIDE_DELIVERY_AREA' ? 'Fora da área de entrega' : 'Erro ao calcular'}
                    </span>
                  ) : isQuoteExpired ? (
                    <span className="text-xs text-amber-600 dark:text-amber-400 font-semibold">
                      Cotação expirada
                    </span>
                  ) : calculatedShipping.available !== true ? (
                    <span className="text-xs text-destructive font-semibold">Indisponível</span>
                  ) : shippingCost === 0 ? (
                    <span className="text-success font-semibold">Grátis</span>
                  ) : (
                    <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                      {formatBRL(shippingCost)}
                    </span>
                  )}
                </div>

                <div
                  className="flex justify-between text-base font-bold pt-3 border-t"
                  style={{ borderColor: 'var(--border)', color: 'var(--foreground)' }}
                >
                  <span>Total</span>
                  <span className="text-primary text-xl font-black">{formatBRL(total)}</span>
                </div>
              </div>

              <p className="mb-3 text-sm leading-relaxed text-muted-foreground">
                Consulte os <a href="/politicas" target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">termos de compra, trocas e privacidade<span className="sr-only"> (abre em nova aba)</span></a>.
              </p>
              {/* Finalize Button */}
              <button
                type="button"
                onClick={handleFinalizeOrder}
                disabled={
                  isSubmitting ||
                  loadingSettings ||
                  hasUnavailableCheckoutItems ||
                  availablePaymentOptions.length === 0 ||
                  (!deliveryConfig.delivery_enabled && !deliveryConfig.pickup_enabled) ||
                  (deliveryType === 'delivery' && (
                    !selectedAddressId ||
                    calculatedShipping.loading ||
                    calculatedShipping.error !== null ||
                    calculatedShipping.available !== true ||
                    !calculatedShipping.quote_id ||
                    isQuoteExpired
                  ))
                }
                className="w-full py-3.5 px-6 rounded-xl font-bold text-white text-sm transition-all hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    <span>Processando pedido...</span>
                  </>
                ) : availablePaymentOptions.length === 0 ? (
                  <span>Pagamento Indisponível</span>
                ) : !deliveryConfig.delivery_enabled && !deliveryConfig.pickup_enabled ? (
                  <span>Recebimento Indisponível</span>
                ) : deliveryType === 'delivery' && calculatedShipping.loading ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    <span>Calculando Frete...</span>
                  </>
                ) : deliveryType === 'delivery' && isQuoteExpired && selectedAddressId ? (
                  <span>Cotação Expirada — Recalcule o Frete</span>
                ) : deliveryType === 'delivery' && calculatedShipping.available !== true && selectedAddressId ? (
                  <span>Entrega Indisponível</span>
                ) : paymentMethod !== 'cash_on_delivery' ? (
                  <>
                    <CreditCard className="w-5 h-5" />
                    <span>Continuar para Pagamento ({formatBRL(total)})</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-5 h-5" />
                    <span>Confirmar e Finalizar Pedido</span>
                  </>
                )}
              </button>

              {hasUnavailableCheckoutItems && (
                <p className="text-xs text-destructive text-center font-medium">
                  Existem itens indisponíveis ou sem variação selecionada no pedido. Volte ao carrinho para ajustá-los.
                </p>
              )}

              {availablePaymentOptions.length === 0 && (
                <p className="text-xs text-destructive text-center font-medium">
                  Nenhuma forma de pagamento está disponível no momento. Entre em contato com a loja.
                </p>
              )}

              {deliveryConfig.delivery_enabled && deliveryType === 'delivery' && !selectedAddressId && (
                <p className="text-xs text-destructive text-center">
                  Selecione ou cadastre um endereço de entrega para finalizar.
                </p>
              )}

              {deliveryConfig.delivery_enabled && deliveryType === 'delivery' && selectedAddressId && calculatedShipping.loading && (
                <p className="text-xs text-muted-foreground text-center flex items-center justify-center gap-1">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                  <span>Calculando o frete para o endereço selecionado...</span>
                </p>
              )}

              {deliveryConfig.delivery_enabled && deliveryType === 'delivery' && selectedAddressId && !calculatedShipping.loading && isQuoteExpired && (
                <p className="text-xs text-amber-600 dark:text-amber-400 text-center font-medium">
                  Sua cotação de frete expirou. Clique em &quot;Recalcular frete&quot; acima para continuar.
                </p>
              )}

              {deliveryConfig.delivery_enabled && deliveryType === 'delivery' && selectedAddressId && !calculatedShipping.loading && calculatedShipping.error && (
                <p className="text-xs text-destructive text-center font-medium">
                  {calculatedShipping.error_code === 'ADDRESS_NOT_FOUND'
                    ? 'Confirme a rua, número, bairro e CEP do endereço para calcular o frete.'
                    : calculatedShipping.error_code === 'OUTSIDE_DELIVERY_AREA' ? 'Escolha outro endereço ou retirada na loja.' : 'Não foi possível calcular o frete. Tente novamente para continuar.'}
                </p>
              )}

              {/* Security info */}
              <div className="pt-2 text-center">
                <p className="text-xs text-muted-foreground flex items-center justify-center gap-1">
                  <ShieldCheck className="w-4 h-4 text-success" />
                  <span>Ambiente seguro e protegido via Stripe</span>
                </p>
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* MODAL: NOVO ENDEREÇO */}
      <Dialog open={isAddressModalOpen} onOpenChange={setIsAddressModalOpen}>
        <DialogContent className="sm:max-w-md" style={{ backgroundColor: 'var(--card)' }}>
          <DialogHeader>
            <DialogTitle className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
              Cadastrar Endereço de Entrega
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleSaveAddress} className="space-y-3.5 mt-2">
            {/* CEP */}
            <div>
              <label
                className="block text-xs font-semibold mb-1"
                style={{ color: 'var(--foreground)' }}
              >
                CEP *
              </label>
              <div className="relative">
                <input
                  type="text"
                  required
                  placeholder="00000-000"
                  value={addressForm.zip_code}
                  onChange={(e) =>
                    setAddressForm((prev) => ({ ...prev, zip_code: e.target.value }))
                  }
                  onBlur={handleCepBlur}
                  className="w-full h-10 px-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
                {searchingCep && (
                  <div className="absolute right-3 top-2.5">
                    <Loader2 className="w-4 h-4 animate-spin text-primary" />
                  </div>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Digite o CEP para buscar o endereço automaticamente.
              </p>
            </div>

            {/* Logradouro e Número */}
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label
                  className="block text-xs font-semibold mb-1"
                  style={{ color: 'var(--foreground)' }}
                >
                  Rua / Logradouro *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Ex: Av. Principal"
                  value={addressForm.street}
                  onChange={(e) =>
                    setAddressForm((prev) => ({ ...prev, street: e.target.value }))
                  }
                  className="w-full h-10 px-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>
              <div>
                <label
                  className="block text-xs font-semibold mb-1"
                  style={{ color: 'var(--foreground)' }}
                >
                  Número *
                </label>
                <input
                  type="text"
                  required
                  placeholder="123"
                  value={addressForm.number}
                  onChange={(e) =>
                    setAddressForm((prev) => ({ ...prev, number: e.target.value }))
                  }
                  className="w-full h-10 px-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>
            </div>

            {/* Complemento e Bairro */}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label
                  className="block text-xs font-semibold mb-1"
                  style={{ color: 'var(--foreground)' }}
                >
                  Complemento
                </label>
                <input
                  type="text"
                  placeholder="Ex: Galpão B, Apto 101"
                  value={addressForm.complement}
                  onChange={(e) =>
                    setAddressForm((prev) => ({ ...prev, complement: e.target.value }))
                  }
                  className="w-full h-10 px-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>
              <div>
                <label
                  className="block text-xs font-semibold mb-1"
                  style={{ color: 'var(--foreground)' }}
                >
                  Bairro *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Bairro"
                  value={addressForm.neighborhood}
                  onChange={(e) =>
                    setAddressForm((prev) => ({ ...prev, neighborhood: e.target.value }))
                  }
                  className="w-full h-10 px-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>
            </div>

            {/* Cidade e UF */}
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label
                  className="block text-xs font-semibold mb-1"
                  style={{ color: 'var(--foreground)' }}
                >
                  Cidade *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Cidade"
                  value={addressForm.city}
                  onChange={(e) =>
                    setAddressForm((prev) => ({ ...prev, city: e.target.value }))
                  }
                  className="w-full h-10 px-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>
              <div>
                <label
                  className="block text-xs font-semibold mb-1"
                  style={{ color: 'var(--foreground)' }}
                >
                  UF *
                </label>
                <input
                  type="text"
                  required
                  maxLength={2}
                  placeholder="MG"
                  value={addressForm.state}
                  onChange={(e) =>
                    setAddressForm((prev) => ({
                      ...prev,
                      state: e.target.value.toUpperCase(),
                    }))
                  }
                  className="w-full h-10 px-3 rounded-xl border text-sm uppercase focus:outline-none focus:ring-2"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>
            </div>

            {/* Submit */}
            <div className="pt-3 flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => setIsAddressModalOpen(false)}
                className="py-2.5 px-4 rounded-xl text-xs font-semibold border transition-colors hover:bg-muted cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--foreground)' }}
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={savingAddress}
                className="py-2.5 px-5 rounded-xl text-xs font-semibold text-white transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                {savingAddress ? 'Salvando...' : 'Salvar Endereço'}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Footer */}
      <Footer />
    </div>
  );
}

