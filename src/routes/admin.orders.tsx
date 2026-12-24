import { paymentLabel } from '@/lib/paymentLabel';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { AdminLayout } from '@/components/admin/AdminLayout';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  Clock,
  CheckCircle2,
  Package,
  Truck,
  Check,
  Ban,
  AlertTriangle,
  Loader2,
  ChevronDown,
  ShoppingBag,
  RotateCcw,
  Calendar,
  Eye,
  RefreshCw,
  Banknote,
  CreditCard,
  QrCode,
  DollarSign,
  Search,
  X,
  User,
  MapPin,
  FileText,
  Copy,
  Printer,
  Receipt,
} from 'lucide-react';
import { printReceipt, printOrderA4, formatDistanceKmBRL } from '@/lib/printReceipt';
import type { RootRouteContext } from '@/routes/__root';

function getAuthFromRouteContext(context: unknown): RootRouteContext['auth'] | undefined {
  if (typeof context === 'object' && context !== null && 'auth' in context) {
    return (context as { auth?: RootRouteContext['auth'] }).auth;
  }
  return undefined;
}

// ─── Domain types ────────────────────────────────────────────────────────────

type OrderStatus = 'pending' | 'confirmed' | 'preparing' | 'shipped' | 'delivered' | 'cancelled';
type PaymentStatus = 'pending' | 'paid' | 'failed' | 'cancelled' | 'refunded';
type PaymentMethod =
  | 'pix'
  | 'abacate_pix'
  | 'credit_card'
  | 'stripe_online'
  | 'cash_on_delivery'
  | 'cash'
  | 'pix_pos'
  | 'debit_card'
  | null;
type DeliveryType = 'delivery' | 'pickup';

interface OrderItem {
  id: string;
  product_id: string;
  product_name: string;
  product_price: number;
  quantity: number;
  total_price: number;
}

interface Address {
  id: string;
  street: string;
  number: string;
  complement: string | null;
  neighborhood: string;
  city: string;
  state: string;
  zip_code: string;
}

interface CustomerProfile {
  id: string;
  name: string;
  phone: string | null;
}

interface Order {
  id: string;
  user_id: string | null;
  origin?: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  payment_method: PaymentMethod;
  subtotal: number;
  shipping_cost: number;
  shipping_distance_meters: number | null;
  shipping_distance_km: number | null;
  shipping_price_per_km: number | null;
  shipping_provider: string | null;
  total: number;
  delivery_type: DeliveryType;
  shipping_address_id: string | null;
  pickup_address: string | null;
  customer_note: string | null;
  created_at: string;
  updated_at: string;
  abacate_pix_id?: string | null;
  // joined
  profile?: CustomerProfile | null;
  shipping_address?: Address | null;
  order_items?: OrderItem[] | undefined;
}

// ─── Status definitions ───────────────────────────────────────────────────────

interface StatusConfig {
  value: OrderStatus;
  label: string;
  icon: typeof Clock;
  bg: string;
  text: string;
  border: string;
}

const PENDING_STATUS_CONFIG: StatusConfig = {
  value: 'pending',
  label: 'Pendente',
  icon: Clock,
  bg: 'rgba(251,191,36,0.12)',
  text: '#d97706',
  border: 'rgba(251,191,36,0.3)',
};
const CONFIRMED_STATUS_CONFIG: StatusConfig = {
  value: 'confirmed',
  label: 'Confirmado',
  icon: CheckCircle2,
  bg: 'rgba(59,130,246,0.12)',
  text: '#2563eb',
  border: 'rgba(59,130,246,0.3)',
};
const PREPARING_STATUS_CONFIG: StatusConfig = {
  value: 'preparing',
  label: 'Em preparação',
  icon: Package,
  bg: 'rgba(139,92,246,0.12)',
  text: '#7c3aed',
  border: 'rgba(139,92,246,0.3)',
};
const SHIPPED_STATUS_CONFIG: StatusConfig = {
  value: 'shipped',
  label: 'Enviado',
  icon: Truck,
  bg: 'rgba(234,88,12,0.12)',
  text: '#ea580c',
  border: 'rgba(234,88,12,0.3)',
};
const DELIVERED_STATUS_CONFIG: StatusConfig = {
  value: 'delivered',
  label: 'Entregue',
  icon: Check,
  bg: 'rgba(22,163,74,0.12)',
  text: '#16a34a',
  border: 'rgba(22,163,74,0.3)',
};

const NORMAL_STATUS_FLOW: StatusConfig[] = [
  PENDING_STATUS_CONFIG,
  CONFIRMED_STATUS_CONFIG,
  PREPARING_STATUS_CONFIG,
  SHIPPED_STATUS_CONFIG,
  DELIVERED_STATUS_CONFIG,
];

const CANCELLED_STATUS_CONFIG: StatusConfig = {
  value: 'cancelled',
  label: 'Cancelado',
  icon: Ban,
  bg: 'rgba(220,38,38,0.12)',
  text: '#dc2626',
  border: 'rgba(220,38,38,0.3)',
};

const ALL_STATUS_CONFIGS: Record<OrderStatus, StatusConfig> = {
  pending: PENDING_STATUS_CONFIG,
  confirmed: CONFIRMED_STATUS_CONFIG,
  preparing: PREPARING_STATUS_CONFIG,
  shipped: SHIPPED_STATUS_CONFIG,
  delivered: DELIVERED_STATUS_CONFIG,
  cancelled: CANCELLED_STATUS_CONFIG,
};

function getOrderStatusLabel(status: OrderStatus, deliveryType?: DeliveryType): string {
  if (status === 'shipped' && deliveryType === 'pickup') {
    return 'Pronto para retirada';
  }
  switch (status) {
    case 'pending': return 'Pendente';
    case 'confirmed': return 'Confirmado';
    case 'preparing': return 'Em preparação';
    case 'shipped': return 'Enviado';
    case 'delivered': return 'Entregue';
    case 'cancelled': return 'Cancelado';
    default: return status;
  }
}

// ─── Payment definitions ──────────────────────────────────────────────────────

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  pix: 'PIX',
  abacate_pix: 'PIX (AbacatePay)',
  credit_card: 'Cartão de Crédito',
  stripe_online: 'Pagamento Online (Stripe)',
  cash: 'Dinheiro (PDV)',
  pix_pos: 'PIX (Balcão)',
  debit_card: 'Cartão de Débito (PDV)',
};

function getShippingProviderLabel(provider: string | null | undefined): string | null {
  if (!provider) return null;
  switch (provider) {
    case 'tomtom':
      return 'TomTom';
    case 'geoapify':
      return 'Geoapify';
    case 'pickup':
      return 'Retirada';
    default:
      return provider;
  }
}

const PAYMENT_STATUS_CONFIGS: Record<PaymentStatus, { label: string; bg: string; text: string; border: string }> = {
  pending:   { label: 'Pendente',    bg: 'rgba(251,191,36,0.12)', text: '#d97706', border: 'rgba(251,191,36,0.3)' },
  paid:      { label: 'Pago',        bg: 'rgba(22,163,74,0.12)',  text: '#16a34a', border: 'rgba(22,163,74,0.3)'  },
  failed:    { label: 'Falhou',      bg: 'rgba(220,38,38,0.12)',  text: '#dc2626', border: 'rgba(220,38,38,0.3)'  },
  cancelled: { label: 'Cancelado',   bg: 'rgba(107,114,128,0.12)', text: '#6b7280', border: 'rgba(107,114,128,0.3)' },
  refunded:  { label: 'Reembolsado', bg: 'rgba(139,92,246,0.12)', text: '#7c3aed', border: 'rgba(139,92,246,0.3)' },
};

const DELIVERY_TYPE_LABELS: Record<string, string> = {
  delivery: 'Entrega',
  pickup: 'Retirada',
};

function formatCurrency(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
}

function formatDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return '—';
  }
}

function shortId(id: string): string {
  return `#${id.slice(0, 8).toUpperCase()}`;
}

function getPaymentIcon(method: PaymentMethod) {
  switch (method) {
    case 'pix':
    case 'abacate_pix':
      return QrCode;
    case 'credit_card':
      return CreditCard;
    case 'cash_on_delivery':
    default:
      return Banknote;
  }
}

// ─── Route ───────────────────────────────────────────────────────────────────

export const Route = createFileRoute('/admin/orders')({
  beforeLoad: async ({ context }) => {
    const auth = getAuthFromRouteContext(context);
    if (!auth?.authReady) return;
    if (!auth.user) throw redirect({ to: '/login' });
    if (!auth.profile || auth.profile.role !== 'admin') {
      throw redirect({ to: '/' });
    }
  },
  component: AdminOrdersPage,
});

// ─── Component ───────────────────────────────────────────────────────────────

function AdminOrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [periodFilter, setPeriodFilter] = useState<string>('all');

  // detail modal
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // cancellation confirmation modal
  const [orderToCancel, setOrderToCancel] = useState<Order | null>(null);
  const [isCancelModalOpen, setIsCancelModalOpen] = useState(false);
  const [cancelItems, setCancelItems] = useState<OrderItem[]>([]);
  const [loadingCancelItems, setLoadingCancelItems] = useState(false);

  // receipt printing (80mm)
  const [receiptOrder, setReceiptOrder] = useState<Order | null>(null);
  const [printingReceiptId, setPrintingReceiptId] = useState<string | null>(null);

  // status updates in flight
  const [updatingOrderId, setUpdatingOrderId] = useState<string | null>(null);
  const [updatingPaymentOrderId, setUpdatingPaymentOrderId] = useState<string | null>(null);
  const [simulatingPixId, setSimulatingPixId] = useState<string | null>(null);

  // ── Print handlers ────────────────────────────────────────────────────────
  const handlePrintReceipt = async (order: Order) => {
    setPrintingReceiptId(order.id);
    try {
      let orderToPrint = order;
      if (!order.order_items || order.order_items.length === 0) {
        const { data: items, error: itemsError } = await supabase
          .from('order_items')
          .select('id, product_id, product_name, product_price, quantity, total_price')
          .eq('order_id', order.id)
          .order('product_name', { ascending: true });

        if (itemsError) throw itemsError;
        orderToPrint = { ...order, order_items: (items as OrderItem[]) || [] };
      }
      printReceipt(orderToPrint);
    } catch (err) {
      console.error('[ADMIN-ORDERS] handlePrintReceipt error:', err);
      toast.error('Erro ao carregar itens para impressão do comprovante.');
    } finally {
      setPrintingReceiptId(null);
    }
  };

  const handlePrintOrderA4 = async () => {
    if (!selectedOrder) return;
    try {
      let orderToPrint = selectedOrder;
      if (!selectedOrder.order_items || selectedOrder.order_items.length === 0) {
        const { data: items, error: itemsError } = await supabase
          .from('order_items')
          .select('id, product_id, product_name, product_price, quantity, total_price')
          .eq('order_id', selectedOrder.id)
          .order('product_name', { ascending: true });

        if (itemsError) throw itemsError;
        orderToPrint = { ...selectedOrder, order_items: (items as OrderItem[]) || [] };
      }
      printOrderA4(orderToPrint);
    } catch (err) {
      console.error('[ADMIN-ORDERS] handlePrintOrderA4 error:', err);
      toast.error('Erro ao carregar itens para impressão do pedido.');
    }
  };

  // ── Fetch all orders with joined profile + shipping_address ─────────────
  const fetchOrders = useCallback(async (isSilent = false) => {
    try {
      if (!isSilent) setLoading(true);
      else setIsRefreshing(true);
      setError(null);

      const { data, error: fetchError } = await supabase
        .from('orders')
        .select(`
          id, user_id, status, payment_status, payment_method,
          subtotal, shipping_cost, total,
          shipping_distance_meters, shipping_distance_km, shipping_price_per_km, shipping_provider,
          delivery_type, shipping_address_id, pickup_address,
          customer_note, created_at, updated_at,
          origin, customer_name, customer_phone,
          abacate_pix_id,
          profile:profiles!orders_user_id_fkey ( id, name, phone ),
          shipping_address:addresses!orders_shipping_address_id_fkey (
            id, street, number, complement, neighborhood, city, state, zip_code
          )
        `)
        .order('created_at', { ascending: false });

      if (fetchError) throw fetchError;
      setOrders((data as unknown as Order[]) || []);
    } catch (err: unknown) {
      console.error('[ADMIN-ORDERS] fetchOrders error:', err);
      const errObj = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
      const errMsg =
        (typeof errObj['message'] === 'string' && errObj['message']) ||
        (typeof errObj['details'] === 'string' && errObj['details']) ||
        (typeof errObj['hint'] === 'string' && errObj['hint']) ||
        'Erro desconhecido ao carregar pedidos.';
      const errCode = typeof errObj['code'] === 'string' ? errObj['code'] : 'UNKNOWN';
      setError(`Erro do Supabase: ${errMsg} (Code: ${errCode})`);
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchOrders();
  }, [fetchOrders]);

  // ── Realtime: reflect payment status changes from webhook without page reload ──
  useEffect(() => {
    const channel = supabase
      .channel('admin-orders-payment-realtime')
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'orders' },
        (payload) => {
          const updated = payload.new as Partial<Order> & { id: string };
          if (!updated?.id) return;

          // Patch the matching order in state — avoids a full re-fetch
          setOrders((prev) =>
            prev.map((o) => {
              if (o.id !== updated.id) return o;
              const patched = { ...o };
              if (updated.payment_status !== undefined) patched.payment_status = updated.payment_status;
              if (updated.status !== undefined) patched.status = updated.status;
              if (updated.updated_at !== undefined) patched.updated_at = updated.updated_at;
              return patched;
            })
          );

          // If the detail modal is open for this order, patch it too
          setSelectedOrder((prev) => {
            if (!prev || prev.id !== updated.id) return prev;
            const patched = { ...prev };
            if (updated.payment_status !== undefined) patched.payment_status = updated.payment_status;
            if (updated.status !== undefined) patched.status = updated.status;
            if (updated.updated_at !== undefined) patched.updated_at = updated.updated_at;
            return patched;
          });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  // ── Fetch order items for the detail modal ───────────────────────────────
  const detailRequest = useRef(0);
  const cancelRequest = useRef(0);
  const openDetail = async (order: Order) => {
    const request = ++detailRequest.current;
    setIsDetailOpen(true);
    setSelectedOrder({ ...order, order_items: undefined });
    setLoadingDetail(true);

    try {
      const { data, error: itemsError } = await supabase
        .from('order_items')
        .select('id, product_id, product_name, product_price, quantity, total_price')
        .eq('order_id', order.id)
        .order('product_name', { ascending: true });

      if (itemsError) throw itemsError;
      if (request === detailRequest.current) {
        setSelectedOrder(prev => prev?.id === order.id ? { ...prev, order_items: (data as OrderItem[]) || [] } : prev);
      }
    } catch (err) {
      console.error('[ADMIN-ORDERS] fetchItems error:', err);
      toast.error('Erro ao carregar itens do pedido.');
    } finally {
      if (request === detailRequest.current) setLoadingDetail(false);
    }
  };

  // ── Open cancel confirmation modal ───────────────────────────────────────
  const openCancelModal = async (order: Order) => {
    if (order.status === 'cancelled') return;
    const request = ++cancelRequest.current;
    setOrderToCancel(order);
    setIsCancelModalOpen(true);
    setCancelItems([]);
    setLoadingCancelItems(true);
    try {
      const { data, error } = await supabase.from('order_items')
        .select('id, product_id, product_name, product_price, quantity, total_price')
        .eq('order_id', order.id);
      if (error) throw error;
      if (request === cancelRequest.current) setCancelItems((data as OrderItem[]) || []);
    } catch {
      if (request === cancelRequest.current) toast.error('Não foi possível carregar os itens.');
    } finally {
      if (request === cancelRequest.current) setLoadingCancelItems(false);
    }
  };

  // ── Update order status via RPC ──────────────────────────────────────────
  const handleStatusUpdate = async (orderId: string, newStatus: OrderStatus) => {
    if (updatingOrderId || orders.find(o => o.id === orderId)?.status === 'cancelled') return;
    if (newStatus === 'cancelled' && (loadingCancelItems || !cancelItems.length || orderToCancel?.id !== orderId)) return;
    try {
      setUpdatingOrderId(orderId);

      const { data, error: rpcError } = await supabase.rpc('admin_update_order_status', {
        p_order_id: orderId,
        p_new_status: newStatus,
      });

      if (rpcError) throw rpcError;

      const res = data as { success?: boolean; message?: string; restocked?: boolean; total_units?: number } | null;
      if (res?.success !== true) throw new Error('Atualização não confirmada.');
      const successMessage = res.message || 'Status do pedido atualizado com sucesso!';

      toast.success(successMessage);

      // Optimistic state update
      setOrders((prev) =>
        prev.map((o) => (o.id === orderId ? { ...o, status: newStatus } : o))
      );

      // Update detail modal if open
      if (selectedOrder?.id === orderId) {
        setSelectedOrder((prev) => (prev?.id === orderId ? { ...prev, status: newStatus } : prev));
      }

      // Close cancel modal if it was open
      if (isCancelModalOpen && orderToCancel?.id === orderId) {
        setIsCancelModalOpen(false);
        setOrderToCancel(null);
      }
    } catch (err: unknown) {
      console.error('[ADMIN-ORDERS] handleStatusUpdate error:', err);
      toast.error('Atualização não confirmada. Confira o pedido e as movimentações de estoque.');
      setIsCancelModalOpen(false);
      setIsDetailOpen(false);
      await fetchOrders(true);
    } finally {
      setUpdatingOrderId(null);
    }
  };

  // ── Update payment status via RPC ────────────────────────────────────────
  const handlePaymentStatusUpdate = async (orderId: string, newPaymentStatus: PaymentStatus) => {
    try {
      setUpdatingPaymentOrderId(orderId);

      const { error: rpcError } = await supabase.rpc('admin_update_payment_status', {
        p_order_id: orderId,
        p_new_payment_status: newPaymentStatus,
      });

      if (rpcError) {
        // Fallback to direct update if RPC is not yet loaded
        const { error: directErr } = await supabase
          .from('orders')
          .update({ payment_status: newPaymentStatus, updated_at: new Date().toISOString() })
          .eq('id', orderId);

        if (directErr) throw directErr;
      }

      toast.success(`Status de pagamento atualizado para "${PAYMENT_STATUS_CONFIGS[newPaymentStatus]?.label || newPaymentStatus}"`);

      // Optimistic state update
      setOrders((prev) =>
        prev.map((o) => (o.id === orderId ? { ...o, payment_status: newPaymentStatus } : o))
      );

      // Update detail modal if open
      if (selectedOrder?.id === orderId) {
        setSelectedOrder((prev) => (prev ? { ...prev, payment_status: newPaymentStatus } : prev));
      }
    } catch (err: unknown) {
      console.error('[ADMIN-ORDERS] handlePaymentStatusUpdate error:', err);
      toast.error(err instanceof Error ? err.message : 'Erro ao atualizar status de pagamento.');
    } finally {
      setUpdatingPaymentOrderId(null);
    }
  };

  // ── Simulate PIX Payment (DevMode) ───────────────────────────────────────
  const handleSimulatePix = async (orderId: string) => {
    if (!window.confirm('Atenção (DEV): Deseja simular o pagamento PIX para este pedido?')) return;

    try {
      setSimulatingPixId(orderId);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Usuário não autenticado.');

      const response = await fetch(`${import.meta.env['VITE_SUPABASE_URL']}/functions/v1/simulate-abacate-payment`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ order_id: orderId }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Erro desconhecido na simulação.');
      }

      toast.success(data.message || 'Simulação aceita. Aguarde a confirmação automática pelo webhook.');
      fetchOrders(true);
    } catch (err: unknown) {
      console.error('[ADMIN-ORDERS] handleSimulatePix error:', err);
      toast.error(err instanceof Error ? err.message : 'Falha ao simular pagamento.');
    } finally {
      setSimulatingPixId(null);
    }
  };

  // ── Filtered list ────────────────────────────────────────────────────────
  const filteredOrders = useMemo(() => {
    const now = new Date();
    return orders.filter((order) => {
      // status filter
      if (statusFilter !== 'all' && order.status !== statusFilter) return false;

      // period filter
      if (periodFilter !== 'all') {
        const orderDate = new Date(order.created_at);
        const diffMs = now.getTime() - orderDate.getTime();
        const diffDays = diffMs / (1000 * 60 * 60 * 24);
        if (periodFilter === '7d' && diffDays > 7) return false;
        if (periodFilter === '30d' && diffDays > 30) return false;
        if (periodFilter === '90d' && diffDays > 90) return false;
      }

      // search
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesId = order.id.toLowerCase().includes(q);
        const matchesShortId = shortId(order.id).toLowerCase().includes(q);
        const matchesName = order.profile?.name?.toLowerCase().includes(q) ?? false;
        const matchesPhone = order.profile?.phone?.toLowerCase().includes(q) ?? false;
        if (!matchesId && !matchesShortId && !matchesName && !matchesPhone) return false;
      }

      return true;
    });
  }, [orders, statusFilter, periodFilter, searchQuery]);

  const hasActiveFilters = searchQuery.trim() !== '' || statusFilter !== 'all' || periodFilter !== 'all';

  const clearFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setPeriodFilter('all');
  };

  const copyToClipboard = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    toast.success(`${label} copiado!`);
  };

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <AdminLayout>
      <div className="space-y-6">
        {/* ── Page header ── */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold tracking-tight" style={{ color: 'var(--foreground)' }}>
                Pedidos
              </h1>
              {!loading && (
                <span
                  className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border"
                  style={{
                    backgroundColor: 'var(--muted)',
                    borderColor: 'var(--border)',
                    color: 'var(--muted-foreground)',
                  }}
                >
                  {orders.length} {orders.length === 1 ? 'pedido' : 'pedidos'}
                </span>
              )}
            </div>
            <p className="text-sm mt-1" style={{ color: 'var(--muted-foreground)' }}>
              Acompanhe, atualize e gerencie os pedidos da loja com controle de estoque e pagamentos.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => fetchOrders(true)}
              disabled={isRefreshing || loading}
              aria-label="Atualizar lista de pedidos"
              title="Atualizar lista de pedidos"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium border transition-all hover:opacity-80 disabled:opacity-50 cursor-pointer"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
                color: 'var(--foreground)',
              }}
            >
              <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>
          </div>
        </div>

        {/* ── Filters & Search ── */}
        <div
          className="p-3.5 sm:p-4 rounded-xl border flex flex-col md:flex-row gap-3 md:items-center"
          style={{
            backgroundColor: 'var(--card)',
            borderColor: 'var(--border)',
          }}
        >
          {/* Search */}
          <div className="relative flex-1">
            <Search
              className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none"
              style={{ color: 'var(--muted-foreground)' }}
            />
            <input
              type="text"
              placeholder="Buscar por cliente, telefone ou ID do pedido..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-10 py-2 rounded-lg border text-sm transition-all outline-none focus:ring-2 focus:ring-primary/20"
              style={{
                backgroundColor: 'var(--background)',
                borderColor: 'var(--border)',
                color: 'var(--foreground)',
              }}
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                aria-label="Limpar busca"
                title="Limpar busca"
                className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-md transition-colors hover:opacity-80"
                style={{ color: 'var(--muted-foreground)' }}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Status Filter */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filtrar por status"
            className="w-full md:w-48 px-3 py-2 rounded-lg border text-xs font-medium outline-none focus:ring-2 focus:ring-primary/20 cursor-pointer"
            style={{
              backgroundColor: 'var(--background)',
              borderColor: 'var(--border)',
              color: 'var(--foreground)',
            }}
          >
            <option value="all">Todos os status</option>
            {NORMAL_STATUS_FLOW.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
            <option value="cancelled">Cancelado</option>
          </select>

          {/* Period Filter */}
          <select
            value={periodFilter}
            onChange={(e) => setPeriodFilter(e.target.value)}
            aria-label="Filtrar por período"
            className="w-full md:w-44 px-3 py-2 rounded-lg border text-xs font-medium outline-none focus:ring-2 focus:ring-primary/20 cursor-pointer"
            style={{
              backgroundColor: 'var(--background)',
              borderColor: 'var(--border)',
              color: 'var(--foreground)',
            }}
          >
            <option value="all">Todo período</option>
            <option value="7d">Últimos 7 dias</option>
            <option value="30d">Últimos 30 dias</option>
            <option value="90d">Últimos 90 dias</option>
          </select>

          {hasActiveFilters && (
            <button
              onClick={clearFilters}
              aria-label="Limpar todos os filtros"
              title="Limpar todos os filtros"
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border transition-colors hover:opacity-80"
              style={{
                backgroundColor: 'var(--background)',
                borderColor: 'var(--border)',
                color: 'var(--muted-foreground)',
              }}
            >
              <X className="w-3.5 h-3.5" />
              <span>Limpar</span>
            </button>
          )}
        </div>

        {/* ── Content ── */}
        {loading ? (
          /* Skeletons */
          <div className="space-y-3">
            <div
              className="hidden lg:block rounded-xl border overflow-hidden"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="h-11 border-b" style={{ backgroundColor: 'var(--muted)', borderColor: 'var(--border)' }} />
              {[1, 2, 3, 4, 5].map((i) => (
                <div
                  key={i}
                  className="flex items-center justify-between p-4 border-b last:border-0 animate-pulse"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <div className="h-4 w-20 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="space-y-1.5 w-1/5">
                    <div className="h-4 w-32 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                    <div className="h-3 w-20 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  </div>
                  <div className="h-3 w-24 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-5 w-20 rounded-full" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-5 w-24 rounded-full" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-4 w-16 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-8 w-32 rounded-lg" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-8 w-20 rounded-lg" style={{ backgroundColor: 'var(--muted)' }} />
                </div>
              ))}
            </div>

            <div className="lg:hidden space-y-3">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="rounded-2xl border p-4 space-y-3 animate-pulse"
                  style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
                >
                  <div className="flex justify-between">
                    <div className="h-4 w-24 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                    <div className="h-4 w-20 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  </div>
                  <div className="h-4 w-40 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-10 w-full rounded-xl" style={{ backgroundColor: 'var(--muted)' }} />
                </div>
              ))}
            </div>
          </div>
        ) : error ? (
          /* Error State */
          <div
            className="p-8 sm:p-12 rounded-xl border text-center max-w-md mx-auto"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
            }}
          >
            <div
              className="w-12 h-12 rounded-full mx-auto mb-4 flex items-center justify-center"
              style={{
                backgroundColor: 'rgba(220, 38, 38, 0.1)',
                color: 'var(--destructive)',
              }}
            >
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h3 className="text-base font-semibold mb-1" style={{ color: 'var(--foreground)' }}>
              Não foi possível carregar os pedidos.
            </h3>
            <p className="text-xs mb-6" style={{ color: 'var(--muted-foreground)' }}>
              Verifique sua conexão e tente novamente.
            </p>
            <button
              onClick={() => fetchOrders()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-all hover:opacity-90"
              style={{
                backgroundColor: 'var(--primary)',
                color: 'var(--primary-foreground)',
              }}
            >
              <RefreshCw className="w-4 h-4" />
              Tentar novamente
            </button>
          </div>
        ) : filteredOrders.length === 0 ? (
          /* Empty States */
          <div
            className="p-8 sm:p-12 rounded-xl border text-center"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
            }}
          >
            <div
              className="w-14 h-14 rounded-2xl mx-auto mb-4 flex items-center justify-center border"
              style={{
                backgroundColor: 'var(--background)',
                borderColor: 'var(--border)',
                color: 'var(--muted-foreground)',
              }}
            >
              <ShoppingBag className="w-7 h-7" />
            </div>
            <h3 className="text-base font-semibold mb-1" style={{ color: 'var(--foreground)' }}>
              {orders.length === 0 ? 'Você ainda não possui pedidos registrados.' : 'Nenhum pedido corresponde aos filtros atuais.'}
            </h3>
            <p className="text-sm max-w-md mx-auto mb-6" style={{ color: 'var(--muted-foreground)' }}>
              {orders.length === 0
                ? 'Quando seus clientes realizarem compras na loja, os pedidos aparecerão aqui.'
                : 'Tente ajustar os termos de pesquisa, o status ou o período selecionado.'}
            </p>
            {hasActiveFilters && (
              <button
                onClick={clearFilters}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-medium border transition-all hover:opacity-80"
                style={{
                  backgroundColor: 'var(--background)',
                  borderColor: 'var(--border)',
                  color: 'var(--foreground)',
                }}
              >
                <X className="w-4 h-4" />
                Limpar filtros
              </button>
            )}
          </div>
        ) : (
          <>
            {/* ── Totals summary bar ── */}
            <div
              className="flex items-center justify-between text-xs px-1"
              style={{ color: 'var(--muted-foreground)' }}
            >
              <span>
                {filteredOrders.length} {filteredOrders.length === 1 ? 'pedido exibido' : 'pedidos exibidos'}
              </span>
              <span>
                Total: <strong style={{ color: 'var(--foreground)' }}>{formatCurrency(filteredOrders.reduce((s, o) => s + o.total, 0))}</strong>
              </span>
            </div>

            {/* ── Desktop table ── */}
            <div
              className="hidden lg:block overflow-hidden rounded-xl border shadow-xs"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
              }}
            >
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr
                    className="border-b text-xs font-semibold uppercase tracking-wider"
                    style={{
                      backgroundColor: 'var(--muted)',
                      borderColor: 'var(--border)',
                      color: 'var(--muted-foreground)',
                    }}
                  >
                    <th className="px-4 py-3">Pedido</th>
                    <th className="px-4 py-3">Cliente</th>
                    <th className="px-4 py-3">Data</th>
                    <th className="px-4 py-3">Modalidade</th>
                    <th className="px-4 py-3">Pagamento</th>
                    <th className="px-4 py-3">Total</th>
                    <th className="px-4 py-3 min-w-[190px]">Status do Pedido</th>
                    <th className="px-4 py-3 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--border)' }}>
                  {filteredOrders.map((order) => {
                    const isUpdating = updatingOrderId !== null;
                    const isCancelled = order.status === 'cancelled';
                    const currentCfg = ALL_STATUS_CONFIGS[order.status] || ALL_STATUS_CONFIGS.pending;
                    const StatusIcon = currentCfg.icon;

                    const PaymentIcon = getPaymentIcon(order.payment_method);
                    const paymentStatusCfg = PAYMENT_STATUS_CONFIGS[order.payment_status] || PAYMENT_STATUS_CONFIGS.pending;
                    const statusLabel = getOrderStatusLabel(order.status, order.delivery_type);

                    return (
                      <tr
                        key={order.id}
                        className="hover:bg-muted/40 transition-colors"
                        style={{ color: 'var(--foreground)' }}
                      >
                        {/* ID */}
                        <td className="px-4 py-3.5">
                          <button
                            onClick={() => copyToClipboard(order.id, 'ID do pedido')}
                            aria-label={`Copiar ID ${order.id}`}
                            title="Clique para copiar o ID completo"
                            className="inline-flex items-center gap-1 font-mono text-xs font-semibold px-2 py-1 rounded border transition-colors hover:opacity-80"
                            style={{
                              backgroundColor: 'var(--background)',
                              borderColor: 'var(--border)',
                              color: 'var(--foreground)',
                            }}
                          >
                            <span>{shortId(order.id)}</span>
                            <Copy className="w-3 h-3 text-muted-foreground" />
                          </button>
                        </td>

                        {/* Cliente */}
                        <td className="px-4 py-3.5">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold truncate">
                              {order.profile?.name ?? 'Cliente sem nome'}
                            </p>
                            {order.profile?.phone && (
                              <p className="text-xs text-muted-foreground truncate mt-0.5">
                                {order.profile.phone}
                              </p>
                            )}
                          </div>
                        </td>

                        {/* Data */}
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
                            <Calendar className="w-3.5 h-3.5" />
                            <span>{formatDate(order.created_at)}</span>
                          </div>
                        </td>

                        {/* Modalidade */}
                        <td className="px-4 py-3.5">
                          <div className="space-y-0.5">
                            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                              {order.delivery_type === 'delivery' ? (
                                <Truck className="w-3.5 h-3.5 text-primary" />
                              ) : (
                                <Package className="w-3.5 h-3.5 text-primary" />
                              )}
                              <span>{DELIVERY_TYPE_LABELS[order.delivery_type] ?? order.delivery_type}</span>
                            </div>
                            {order.delivery_type === 'delivery' && (() => {
                              const distLabel = formatDistanceKmBRL(order.shipping_distance_km, order.shipping_distance_meters);
                              return (
                                <div className="text-[11px] text-muted-foreground">
                                  {distLabel ? <span>{distLabel} · </span> : null}
                                  <span>
                                    {order.shipping_cost > 0 ? formatCurrency(order.shipping_cost) : 'Frete R$ 0,00'}
                                  </span>
                                </div>
                              );
                            })()}
                          </div>
                        </td>

                        {/* Pagamento (Método + Status) */}
                        <td className="px-4 py-3.5">
                          <div className="space-y-1">
                            <div className="flex items-center gap-1.5 text-xs font-medium">
                              <PaymentIcon className="w-3.5 h-3.5 text-primary flex-shrink-0" />
                              <span className="truncate max-w-[140px]">
                                {paymentLabel(PAYMENT_METHOD_LABELS, order.payment_method, order.delivery_type)}
                              </span>
                            </div>
                            <span
                              className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border"
                              style={{
                                backgroundColor: paymentStatusCfg.bg,
                                color: paymentStatusCfg.text,
                                borderColor: paymentStatusCfg.border,
                              }}
                            >
                              {paymentStatusCfg.label}
                            </span>
                          </div>
                        </td>

                        {/* Total */}
                        <td className="px-4 py-3.5">
                          <span className="text-sm font-bold">
                            {formatCurrency(order.total)}
                          </span>
                        </td>

                        {/* Status visual control */}
                        <td className="px-4 py-3.5">
                          {isCancelled ? (
                            <div className="flex items-center gap-1.5">
                              <span
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold border"
                                style={{
                                  backgroundColor: CANCELLED_STATUS_CONFIG.bg,
                                  color: CANCELLED_STATUS_CONFIG.text,
                                  borderColor: CANCELLED_STATUS_CONFIG.border,
                                }}
                              >
                                <Ban className="w-3.5 h-3.5" />
                                Cancelado
                              </span>
                              <span
                                className="text-[10px] font-medium px-2 py-0.5 rounded-full border text-muted-foreground"
                                style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                                title="Consulte o histórico de movimentações para confirmar a reposição"
                              >
                                Verifique o histórico
                              </span>
                            </div>
                          ) : (
                            <div className="relative">
                              <select
                                disabled={isUpdating}
                                value={order.status}
                                onChange={(e) => {
                                  const nextStatus = e.target.value as OrderStatus;
                                  if (nextStatus === 'cancelled') {
                                    openCancelModal(order);
                                  } else {
                                    handleStatusUpdate(order.id, nextStatus);
                                  }
                                }}
                                aria-label={`Alterar status do pedido ${shortId(order.id)}`}
                                className="w-full appearance-none pl-8 pr-7 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-all disabled:opacity-50 disabled:cursor-not-allowed outline-none focus:ring-2 focus:ring-primary/20"
                                style={{
                                  backgroundColor: currentCfg.bg,
                                  color: currentCfg.text,
                                  borderColor: currentCfg.border,
                                }}
                              >
                                {NORMAL_STATUS_FLOW.map((s) => (
                                  <option
                                    key={s.value}
                                    value={s.value}
                                    style={{ backgroundColor: 'var(--card)', color: 'var(--foreground)' }}
                                  >
                                    {s.value === 'shipped' && order.delivery_type === 'pickup'
                                      ? 'Pronto para retirada'
                                      : s.label}
                                  </option>
                                ))}
                                <option
                                  value="cancelled"
                                  style={{ backgroundColor: 'var(--card)', color: 'var(--destructive)' }}
                                >
                                  ⚠️ Cancelar pedido
                                </option>
                              </select>
                              <StatusIcon
                                className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                                style={{ color: currentCfg.text }}
                              />
                              {isUpdating ? (
                                <Loader2
                                  className="w-3.5 h-3.5 animate-spin absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                                  style={{ color: currentCfg.text }}
                                />
                              ) : (
                                <ChevronDown
                                  className="w-3.5 h-3.5 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none opacity-60"
                                  style={{ color: currentCfg.text }}
                                />
                              )}
                            </div>
                          )}
                        </td>

                        {/* Actions */}
                        <td className="px-4 py-3.5 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              onClick={() => handlePrintReceipt(order)}
                              disabled={printingReceiptId === order.id}
                              aria-label={`Imprimir comprovante ${shortId(order.id)}`}
                              title="Imprimir Comprovante (Cupom 80mm)"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors hover:opacity-80 cursor-pointer disabled:opacity-50"
                              style={{
                                backgroundColor: 'var(--background)',
                                borderColor: 'var(--border)',
                                color: 'var(--foreground)',
                              }}
                            >
                              {printingReceiptId === order.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                              ) : (
                                <Receipt className="w-3.5 h-3.5 text-primary" />
                              )}
                              <span className="hidden xl:inline">Comprovante</span>
                            </button>

                            <button
                              onClick={() => openDetail(order)}
                              aria-label={`Ver detalhes do pedido ${shortId(order.id)}`}
                              title="Ver detalhes do pedido"
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors hover:opacity-80 cursor-pointer"
                              style={{
                                backgroundColor: 'var(--background)',
                                borderColor: 'var(--border)',
                                color: 'var(--foreground)',
                              }}
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>Detalhes</span>
                            </button>

                            {!isCancelled && (
                              <button
                                onClick={() => openCancelModal(order)}
                                disabled={isUpdating}
                                aria-label={`Cancelar pedido ${shortId(order.id)}`}
                                title="Cancelar pedido e devolver estoque"
                                className="p-1.5 rounded-lg border text-xs font-medium transition-colors hover:bg-destructive/10 text-destructive cursor-pointer disabled:opacity-50"
                                style={{
                                  backgroundColor: 'var(--background)',
                                  borderColor: 'var(--border)',
                                }}
                              >
                                <Ban className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* ── Mobile/Tablet cards ── */}
            <div className="lg:hidden space-y-3">
              {filteredOrders.map((order) => {
                const isUpdating = updatingOrderId !== null;
                const isCancelled = order.status === 'cancelled';
                const currentCfg = ALL_STATUS_CONFIGS[order.status] || ALL_STATUS_CONFIGS.pending;
                const StatusIcon = currentCfg.icon;

                const PaymentIcon = getPaymentIcon(order.payment_method);
                const paymentStatusCfg = PAYMENT_STATUS_CONFIGS[order.payment_status] || PAYMENT_STATUS_CONFIGS.pending;

                return (
                  <div
                    key={order.id}
                    className="rounded-2xl p-4 border space-y-3 shadow-xs"
                    style={{
                      backgroundColor: 'var(--card)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    {/* Top Row: ID, Client, Total */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <span className="font-mono text-xs font-bold" style={{ color: 'var(--foreground)' }}>
                          {shortId(order.id)}
                        </span>
                        <p className="text-sm font-semibold truncate mt-0.5" style={{ color: 'var(--foreground)' }}>
                          {order.profile?.name ?? 'Cliente sem nome'}
                        </p>
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-0.5">
                          <Calendar className="w-3 h-3" />
                          <span>{formatDate(order.created_at)}</span>
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        <span className="text-sm font-bold text-primary block">
                          {formatCurrency(order.total)}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground mt-0.5">
                          {order.delivery_type === 'delivery' ? (
                            <Truck className="w-3 h-3 text-primary" />
                          ) : (
                            <Package className="w-3 h-3 text-primary" />
                          )}
                          {DELIVERY_TYPE_LABELS[order.delivery_type] ?? order.delivery_type}
                        </span>
                        {order.delivery_type === 'delivery' && (() => {
                          const distLabel = formatDistanceKmBRL(order.shipping_distance_km, order.shipping_distance_meters);
                          return (
                            <span className="block text-[10px] text-muted-foreground">
                              {distLabel ? `${distLabel} · ` : ''}
                              {order.shipping_cost > 0 ? `Frete ${formatCurrency(order.shipping_cost)}` : 'Frete R$ 0,00'}
                            </span>
                          );
                        })()}
                      </div>
                    </div>

                    {/* Payment Info */}
                    <div
                      className="p-2.5 rounded-xl border flex items-center justify-between text-xs"
                      style={{
                        backgroundColor: 'var(--background)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <div className="flex items-center gap-1.5">
                        <PaymentIcon className="w-3.5 h-3.5 text-primary flex-shrink-0" />
                        <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                          {paymentLabel(PAYMENT_METHOD_LABELS, order.payment_method, order.delivery_type)}
                        </span>
                      </div>
                      <span
                        className="px-2 py-0.5 rounded-full text-[10px] font-semibold border"
                        style={{
                          backgroundColor: paymentStatusCfg.bg,
                          color: paymentStatusCfg.text,
                          borderColor: paymentStatusCfg.border,
                        }}
                      >
                        {paymentStatusCfg.label}
                      </span>
                    </div>

                    {/* Status Changer Bar & Actions */}
                    <div
                      className="pt-2.5 border-t flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      {isCancelled ? (
                        <div className="flex items-center gap-2">
                          <span
                            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold border"
                            style={{
                              backgroundColor: CANCELLED_STATUS_CONFIG.bg,
                              color: CANCELLED_STATUS_CONFIG.text,
                              borderColor: CANCELLED_STATUS_CONFIG.border,
                            }}
                          >
                            <Ban className="w-3.5 h-3.5" />
                            Cancelado
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            Verifique o histórico
                          </span>
                        </div>
                      ) : (
                        <div className="relative flex-1">
                          <select
                            disabled={isUpdating}
                            value={order.status}
                            onChange={(e) => {
                              const nextStatus = e.target.value as OrderStatus;
                              if (nextStatus === 'cancelled') {
                                openCancelModal(order);
                              } else {
                                handleStatusUpdate(order.id, nextStatus);
                              }
                            }}
                            className="w-full appearance-none pl-8 pr-7 py-2 rounded-lg text-xs font-semibold border cursor-pointer transition-all disabled:opacity-50 outline-none"
                            style={{
                              backgroundColor: currentCfg.bg,
                              color: currentCfg.text,
                              borderColor: currentCfg.border,
                            }}
                          >
                            {NORMAL_STATUS_FLOW.map((s) => (
                              <option key={s.value} value={s.value} style={{ backgroundColor: 'var(--card)', color: 'var(--foreground)' }}>
                                Status: {s.value === 'shipped' && order.delivery_type === 'pickup'
                                  ? 'Pronto para retirada'
                                  : s.label}
                              </option>
                            ))}
                            <option value="cancelled" style={{ backgroundColor: 'var(--card)', color: 'var(--destructive)' }}>
                              ⚠️ Cancelar pedido
                            </option>
                          </select>
                          <StatusIcon
                            className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                            style={{ color: currentCfg.text }}
                          />
                          {isUpdating ? (
                            <Loader2
                              className="w-3.5 h-3.5 animate-spin absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                              style={{ color: currentCfg.text }}
                            />
                          ) : (
                            <ChevronDown
                              className="w-3.5 h-3.5 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none opacity-60"
                              style={{ color: currentCfg.text }}
                            />
                          )}
                        </div>
                      )}

                      <div className="flex items-center gap-2 justify-end flex-wrap">
                        <button
                          onClick={() => handlePrintReceipt(order)}
                          disabled={printingReceiptId === order.id}
                          className="px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors hover:opacity-80 cursor-pointer flex items-center gap-1 disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--background)',
                            borderColor: 'var(--border)',
                            color: 'var(--foreground)',
                          }}
                          title="Imprimir Comprovante (Cupom 80mm)"
                        >
                          {printingReceiptId === order.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                          ) : (
                            <Receipt className="w-3.5 h-3.5 text-primary" />
                          )}
                          <span>Comprovante</span>
                        </button>

                        <button
                          onClick={() => openDetail(order)}
                          className="px-3 py-2 rounded-lg text-xs font-medium border transition-colors hover:opacity-80 cursor-pointer"
                          style={{
                            backgroundColor: 'var(--background)',
                            borderColor: 'var(--border)',
                            color: 'var(--foreground)',
                          }}
                        >
                          Detalhes
                        </button>
                        {!isCancelled && (
                          <button
                            onClick={() => openCancelModal(order)}
                            className="p-2 rounded-lg border text-xs font-medium transition-colors text-destructive hover:bg-destructive/10 cursor-pointer"
                            style={{
                              backgroundColor: 'var(--background)',
                              borderColor: 'var(--border)',
                            }}
                            title="Cancelar pedido"
                          >
                            <Ban className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* ── CANCELLATION CONFIRMATION MODAL ── */}
      <Dialog open={isCancelModalOpen} onOpenChange={open => { if (!updatingOrderId) setIsCancelModalOpen(open); }}>
        <DialogContent
          className="sm:max-w-md max-h-[90dvh] overflow-y-auto"
          style={{
            backgroundColor: 'var(--card)',
            borderColor: 'var(--border)',
            color: 'var(--foreground)',
          }}
        >
          <DialogHeader>
            <div className="flex items-center gap-3">
              <div
                className="w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0"
                style={{ backgroundColor: 'rgba(220, 38, 38, 0.12)', color: 'var(--destructive)' }}
              >
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <DialogTitle className="text-base font-bold" style={{ color: 'var(--foreground)' }}>
                  Confirmar Cancelamento do Pedido
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground">
                  Pedido {orderToCancel ? shortId(orderToCancel.id) : ''}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Warning callout */}
            <div
              className="p-3.5 rounded-xl border text-xs leading-relaxed space-y-1"
              style={{
                backgroundColor: 'rgba(220, 38, 38, 0.08)',
                borderColor: 'rgba(220, 38, 38, 0.2)',
                color: 'var(--destructive)',
              }}
            >
              <p className="font-semibold flex items-center gap-1.5">
                <RotateCcw className="w-3.5 h-3.5" />
                Devolução automática de estoque
              </p>
              <p className="opacity-90">
                Confira os itens antes de cancelar. O estoque será reposto e o pedido não poderá ser reaberto.
                O cancelamento não faz estorno automático. Se houve pagamento, confira o reembolso separadamente.
              </p>
            </div>

            {/* Order info summary */}
            {orderToCancel && (
              <div
                className="p-3.5 rounded-xl border text-xs space-y-2"
                style={{
                  backgroundColor: 'var(--background)',
                  borderColor: 'var(--border)',
                }}
              >
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Cliente:</span>
                  <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                    {orderToCancel.profile?.name ?? '—'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Total do pedido:</span>
                  <span className="font-bold text-primary">
                    {formatCurrency(orderToCancel.total)}
                  </span>
                </div>

                {/* Items preview to be restored */}
                <div className="pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                  <p className="font-semibold mb-1" style={{ color: 'var(--foreground)' }}>
                    Itens que retornarão ao estoque:
                  </p>
                  {loadingCancelItems ? (
                    <div className="flex items-center gap-2 text-muted-foreground py-1">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                      <span>Carregando itens...</span>
                    </div>
                  ) : cancelItems.length > 0 ? (
                    <div className="space-y-1">
                      {cancelItems.map((item) => (
                        <div key={item.id} className="flex justify-between text-muted-foreground">
                          <span className="truncate pr-2">• {item.product_name}</span>
                          <span className="font-medium text-success whitespace-nowrap">
                            +{item.quantity} un.
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-muted-foreground italic">Nenhum item confirmado. Feche e abra o pedido novamente.</p>
                  )}
                </div>
              </div>
            )}
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <button
              type="button"
              disabled={!!updatingOrderId}
              onClick={() => {
                setIsCancelModalOpen(false);
                setOrderToCancel(null);
              }}
              className="px-4 py-2.5 rounded-xl text-xs font-semibold border transition-colors hover:bg-muted cursor-pointer"
              style={{
                backgroundColor: 'var(--background)',
                borderColor: 'var(--border)',
                color: 'var(--foreground)',
              }}
            >
              Voltar
            </button>
            <button
              type="button"
              disabled={updatingOrderId !== null || loadingCancelItems || !cancelItems.length ||
                !orderToCancel || orders.find(o => o.id === orderToCancel.id)?.status === 'cancelled'}
              onClick={() => {
                if (orderToCancel) {
                  handleStatusUpdate(orderToCancel.id, 'cancelled');
                }
              }}
              className="px-4 py-2.5 rounded-xl text-xs font-semibold text-white transition-all hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
              style={{ backgroundColor: 'var(--destructive)' }}
            >
              {updatingOrderId !== null ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Cancelando e devolvendo estoque...</span>
                </>
              ) : (
                <>
                  <Ban className="w-3.5 h-3.5" />
                  <span>Confirmar cancelamento</span>
                </>
              )}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── DETAIL MODAL ── */}
      <Dialog open={isDetailOpen} onOpenChange={setIsDetailOpen}>
        <DialogContent
          className="sm:max-w-2xl max-h-[92vh] overflow-y-auto"
          style={{
            backgroundColor: 'var(--card)',
            borderColor: 'var(--border)',
            color: 'var(--foreground)',
          }}
        >
          <DialogHeader>
            <div className="flex items-center justify-between gap-3 pr-6 flex-wrap">
              <DialogTitle className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                Detalhes do Pedido {selectedOrder ? shortId(selectedOrder.id) : ''}
              </DialogTitle>
              {selectedOrder && !loadingDetail && (
                <div className="flex items-center gap-2 flex-wrap no-print">
                  <button
                    type="button"
                    onClick={() => handlePrintReceipt(selectedOrder)}
                    disabled={printingReceiptId === selectedOrder.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:bg-muted cursor-pointer shadow-sm disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                    title="Imprimir comprovante compacto (80mm)"
                    aria-label="Imprimir Comprovante"
                  >
                    {printingReceiptId === selectedOrder.id ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                    ) : (
                      <Receipt className="w-3.5 h-3.5 text-primary" />
                    )}
                    <span>Imprimir Comprovante</span>
                  </button>

                  <button
                    type="button"
                    onClick={handlePrintOrderA4}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:bg-muted cursor-pointer shadow-sm"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                    title="Imprimir folha detalhada A4 do pedido"
                    aria-label="Imprimir Pedido A4"
                  >
                    <Printer className="w-3.5 h-3.5 text-primary" />
                    <span>Imprimir Pedido (A4)</span>
                  </button>
                </div>
              )}
            </div>
          </DialogHeader>

          {!selectedOrder ? null : loadingDetail ? (
            <div className="space-y-3 py-8 text-center">
              <Loader2 className="w-6 h-6 animate-spin mx-auto text-primary mb-2" />
              <p className="text-xs text-muted-foreground">Carregando detalhes do pedido...</p>
            </div>
          ) : (
            <div className="space-y-5 py-2">
              {/* Status Progression Workflow */}
              <div
                className="p-4 rounded-2xl border space-y-3"
                style={{
                  backgroundColor: 'var(--background)',
                  borderColor: 'var(--border)',
                }}
              >
                <div className="flex items-center justify-between">
                  <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Fluxo do Pedido
                  </p>
                  {selectedOrder.status === 'cancelled' && (
                    <span
                      className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-0.5 rounded-full border"
                      style={{
                        backgroundColor: CANCELLED_STATUS_CONFIG.bg,
                        color: CANCELLED_STATUS_CONFIG.text,
                        borderColor: CANCELLED_STATUS_CONFIG.border,
                      }}
                    >
                      <Ban className="w-3 h-3" />
                      Cancelado
                    </span>
                  )}
                </div>

                {/* Progression steps */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                  {NORMAL_STATUS_FLOW.map((s) => {
                    const isActive = selectedOrder.status === s.value;
                    const Icon = s.icon;
                    const isUpdating = updatingOrderId === selectedOrder.id;
                    const stepLabel = s.value === 'shipped' && selectedOrder.delivery_type === 'pickup'
                      ? 'Pronto p/ retirada'
                      : s.label;

                    return (
                      <button
                        key={s.value}
                        type="button"
                        disabled={isUpdating || isActive || selectedOrder.status === 'cancelled'}
                        onClick={() => handleStatusUpdate(selectedOrder.id, s.value)}
                        className={`p-2.5 rounded-xl text-xs font-semibold flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer border ${
                          isActive
                            ? 'ring-2 shadow-sm'
                            : 'hover:opacity-80 opacity-75 hover:opacity-100'
                        }`}
                        style={{
                          backgroundColor: isActive ? s.bg : 'var(--card)',
                          color: isActive ? s.text : 'var(--muted-foreground)',
                          borderColor: isActive ? s.text : 'var(--border)',
                        }}
                      >
                        <Icon className="w-4 h-4" />
                        <span className="text-[11px] whitespace-nowrap">{stepLabel}</span>
                        {isActive && <span className="text-[10px] font-bold">✓ Atual</span>}
                      </button>
                    );
                  })}
                </div>

                {/* Separate Cancel Button */}
                {selectedOrder.status !== 'cancelled' ? (
                  <div className="pt-2 flex justify-end border-t" style={{ borderColor: 'var(--border)' }}>
                    <button
                      type="button"
                      onClick={() => openCancelModal(selectedOrder)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
                    >
                      <Ban className="w-3.5 h-3.5" />
                      Cancelar pedido e devolver estoque
                    </button>
                  </div>
                ) : (
                  <div
                    className="p-2.5 rounded-xl text-xs flex items-center gap-2 border"
                    style={{
                      backgroundColor: 'rgba(220, 38, 38, 0.08)',
                      borderColor: 'rgba(220, 38, 38, 0.2)',
                      color: 'var(--destructive)',
                    }}
                  >
                    <RotateCcw className="w-4 h-4 flex-shrink-0" />
                    <span>Pedido cancelado. Confira a reposição no histórico de estoque.</span>
                  </div>
                )}
              </div>

              {/* Visual Payment Section */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <DollarSign className="w-3.5 h-3.5 text-primary" />
                  <span>Pagamento</span>
                </h3>
                <div
                  className="p-4 rounded-2xl border space-y-3"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {/* Método de Pagamento */}
                    <div>
                      <span className="text-muted-foreground text-xs block mb-1">Método:</span>
                      <div className="flex items-center gap-2 font-semibold text-sm" style={{ color: 'var(--foreground)' }}>
                        {(() => {
                          const Icon = getPaymentIcon(selectedOrder.payment_method);
                          return <Icon className="w-4 h-4 text-primary" />;
                        })()}
                        <span>
                          {paymentLabel(PAYMENT_METHOD_LABELS, selectedOrder.payment_method, selectedOrder.delivery_type)}
                        </span>
                      </div>
                    </div>

                    {/* Status do Pagamento (com controle para Admin) */}
                    <div>
                      <span className="text-muted-foreground text-xs block mb-1">Status do Pagamento:</span>
                      <div className="flex items-center gap-2">
                        <select
                          disabled={updatingPaymentOrderId === selectedOrder.id}
                          value={selectedOrder.payment_status}
                          onChange={(e) =>
                            handlePaymentStatusUpdate(selectedOrder.id, e.target.value as PaymentStatus)
                          }
                          aria-label="Atualizar status do pagamento"
                          className="px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-all disabled:opacity-50 outline-none focus:ring-2 focus:ring-primary/20"
                          style={{
                            backgroundColor: PAYMENT_STATUS_CONFIGS[selectedOrder.payment_status]?.bg || 'var(--card)',
                            color: PAYMENT_STATUS_CONFIGS[selectedOrder.payment_status]?.text || 'var(--foreground)',
                            borderColor: PAYMENT_STATUS_CONFIGS[selectedOrder.payment_status]?.border || 'var(--border)',
                          }}
                        >
                          <option value="pending">Pendente</option>
                          <option value="paid">Pago</option>
                          <option value="failed">Falhou</option>
                          <option value="cancelled">Cancelado</option>
                          <option value="refunded">Reembolsado</option>
                        </select>
                        {updatingPaymentOrderId === selectedOrder.id && (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Dev Mode Simulation Button */}
                  {selectedOrder.payment_method === 'abacate_pix' && selectedOrder.abacate_pix_id && selectedOrder.payment_status !== 'paid' && (
                    <div className="pt-3 border-t mt-3 flex justify-end" style={{ borderColor: 'var(--border)' }}>
                      <button
                        type="button"
                        onClick={() => handleSimulatePix(selectedOrder.id)}
                        disabled={simulatingPixId === selectedOrder.id}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-primary bg-primary/10 hover:bg-primary/20 transition-colors cursor-pointer border border-primary/20"
                      >
                        {simulatingPixId === selectedOrder.id ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Simulando pagamento...</span>
                          </>
                        ) : (
                          <>
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>SIMULAR PAGAMENTO PIX (DEV)</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </section>

              {/* Customer info */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <User className="w-3.5 h-3.5 text-primary" />
                  <span>Informações do Cliente</span>
                </h3>
                <div
                  className="p-3.5 rounded-xl border grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <div>
                    <span className="text-muted-foreground block text-[11px]">Nome:</span>
                    <span className="font-semibold text-sm" style={{ color: 'var(--foreground)' }}>
                      {selectedOrder.profile?.name ?? '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[11px]">Telefone:</span>
                    <span className="font-semibold text-sm" style={{ color: 'var(--foreground)' }}>
                      {selectedOrder.profile?.phone ?? '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[11px]">Data de criação:</span>
                    <span className="font-medium" style={{ color: 'var(--foreground)' }}>
                      {formatDate(selectedOrder.created_at)}
                    </span>
                  </div>
                </div>
              </section>

              {/* Delivery info */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-primary" />
                  <span>Entrega / Recebimento</span>
                </h3>
                <div
                  className="p-3.5 rounded-xl border text-xs space-y-1.5"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      {selectedOrder.delivery_type === 'delivery' ? (
                        <Truck className="w-4 h-4 text-primary" />
                      ) : (
                        <Package className="w-4 h-4 text-primary" />
                      )}
                      <span className="font-bold" style={{ color: 'var(--foreground)' }}>
                        {DELIVERY_TYPE_LABELS[selectedOrder.delivery_type] ?? selectedOrder.delivery_type}
                      </span>
                    </div>
                    {selectedOrder.delivery_type === 'delivery' && (() => {
                      const distLabel = formatDistanceKmBRL(selectedOrder.shipping_distance_km, selectedOrder.shipping_distance_meters);
                      const providerLabel = getShippingProviderLabel(selectedOrder.shipping_provider);
                      if (!distLabel && selectedOrder.shipping_price_per_km == null && !providerLabel) return null;
                      return (
                        <div className="flex items-center gap-2 flex-wrap text-[11px]">
                          {distLabel && (
                            <span
                              className="px-2 py-0.5 rounded-full font-semibold"
                              style={{ backgroundColor: 'rgba(59,130,246,0.12)', color: 'var(--primary)' }}
                            >
                              Distância (rota): {distLabel}
                            </span>
                          )}
                          {selectedOrder.shipping_price_per_km != null && (
                            <span className="text-muted-foreground">
                              Tarifa: {formatCurrency(Number(selectedOrder.shipping_price_per_km))}/km
                            </span>
                          )}
                          {providerLabel && (
                            <span className="text-muted-foreground">
                              ({providerLabel})
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  </div>

                  {selectedOrder.delivery_type === 'delivery' && selectedOrder.shipping_address ? (
                    <p className="text-muted-foreground leading-relaxed">
                      {selectedOrder.shipping_address.street}, nº {selectedOrder.shipping_address.number}
                      {selectedOrder.shipping_address.complement && ` (${selectedOrder.shipping_address.complement})`}
                      <br />
                      {selectedOrder.shipping_address.neighborhood} — {selectedOrder.shipping_address.city}/{selectedOrder.shipping_address.state}
                      <br />
                      CEP: {selectedOrder.shipping_address.zip_code}
                    </p>
                  ) : (
                    <p className="text-muted-foreground leading-relaxed">
                      {selectedOrder.pickup_address || 'R. Urupema, nº 150 - São Cosme de Baixo, Santa Luzia - MG'}
                    </p>
                  )}
                </div>
              </section>

              {/* Order items */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Package className="w-3.5 h-3.5 text-primary" />
                  <span>Itens do Pedido ({selectedOrder.order_items?.length || 0})</span>
                </h3>
                {selectedOrder.order_items && selectedOrder.order_items.length > 0 ? (
                  <div
                    className="overflow-hidden rounded-xl border"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <table className="w-full text-xs">
                      <thead>
                        <tr style={{ backgroundColor: 'var(--muted)' }}>
                          <th className="px-3 py-2 text-left font-semibold uppercase text-muted-foreground">Produto</th>
                          <th className="px-3 py-2 text-center font-semibold uppercase text-muted-foreground">Qtd</th>
                          <th className="px-3 py-2 text-right font-semibold uppercase text-muted-foreground">Unit.</th>
                          <th className="px-3 py-2 text-right font-semibold uppercase text-muted-foreground">Subtotal</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y" style={{ borderColor: 'var(--border)' }}>
                        {selectedOrder.order_items.map((item) => (
                          <tr key={item.id} style={{ color: 'var(--foreground)' }}>
                            <td className="px-3 py-2.5 font-medium">
                              {item.product_name}
                            </td>
                            <td className="px-3 py-2.5 text-center text-muted-foreground font-semibold">
                              {item.quantity}
                            </td>
                            <td className="px-3 py-2.5 text-right text-muted-foreground">
                              {formatCurrency(item.product_price)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-bold" style={{ color: 'var(--foreground)' }}>
                              {formatCurrency(item.total_price)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground italic">Nenhum item encontrado.</p>
                )}
              </section>

              {/* Totals Breakdown */}
              <section
                className="p-3.5 rounded-xl border space-y-1.5 text-xs"
                style={{
                  backgroundColor: 'var(--background)',
                  borderColor: 'var(--border)',
                }}
              >
                <div className="flex justify-between text-muted-foreground">
                  <span>Subtotal:</span>
                  <span>{formatCurrency(selectedOrder.subtotal)}</span>
                </div>
                {selectedOrder.delivery_type === 'delivery' && (() => {
                  const distLabel = formatDistanceKmBRL(selectedOrder.shipping_distance_km, selectedOrder.shipping_distance_meters);
                  return distLabel ? (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Distância por rota:</span>
                      <span className="font-medium" style={{ color: 'var(--foreground)' }}>{distLabel}</span>
                    </div>
                  ) : null;
                })()}
                <div className="flex justify-between text-muted-foreground">
                  <span>Frete:</span>
                  <span className={selectedOrder.shipping_cost > 0 ? 'font-medium' : 'text-success font-medium'} style={selectedOrder.shipping_cost > 0 ? { color: 'var(--foreground)' } : undefined}>
                    {selectedOrder.shipping_cost > 0 ? formatCurrency(selectedOrder.shipping_cost) : 'Grátis'}
                  </span>
                </div>
                <div
                  className="flex justify-between pt-2 border-t font-bold text-sm"
                  style={{ borderColor: 'var(--border)', color: 'var(--foreground)' }}
                >
                  <span>Total:</span>
                  <span className="text-primary text-base font-black">{formatCurrency(selectedOrder.total)}</span>
                </div>
              </section>

              {/* Customer note */}
              {selectedOrder.customer_note && (
                <section className="space-y-1">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <FileText className="w-3.5 h-3.5 text-primary" />
                    <span>Observações do Cliente</span>
                  </h3>
                  <p
                    className="text-xs p-3 rounded-xl border leading-relaxed"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--muted-foreground)',
                    }}
                  >
                    {selectedOrder.customer_note}
                  </p>
                </section>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </AdminLayout>
  );
}
