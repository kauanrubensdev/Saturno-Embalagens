import { createFileRoute, redirect } from '@tanstack/react-router';
import { useState, useEffect, useCallback, useMemo } from 'react';
import { supabase } from '@/integrations/supabase/client';
import type { Json } from '@/integrations/supabase/types';
import type { RootRouteContext } from '@/routes/__root';
import { AdminLayout } from '@/components/admin/AdminLayout';
import { useAuth } from '@/hooks/useAuth';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Store,
  Truck,
  CreditCard,
  Package,
  UserCheck,
  Save,
  RefreshCw,
  LogOut,
  KeyRound,
  CheckCircle2,
  AlertCircle,
  Clock,
  MapPin,
  Mail,
  Phone,
  Banknote,
  QrCode,
  ShieldCheck,
  Navigation,
  Loader2,
  Smartphone,
  FileText,
  ExternalLink,
  RotateCcw,
  Info,
} from 'lucide-react';

function getAuthFromRouteContext(context: unknown): RootRouteContext['auth'] | undefined {
  if (typeof context === 'object' && context !== null && 'auth' in context) {
    return (context as { auth?: RootRouteContext['auth'] }).auth;
  }
  return undefined;
}

export const Route = createFileRoute('/admin/settings')({
  beforeLoad: async ({ context }) => {
    const auth = getAuthFromRouteContext(context);
    if (!auth?.authReady) {
      return;
    }
    if (!auth.user) {
      throw redirect({ to: '/login' });
    }
    if (!auth.profile || auth.profile.role !== 'admin') {
      throw redirect({ to: '/' });
    }
  },
  component: AdminSettingsPage,
});

interface StoreInfoSettings {
  name: string;
  description: string;
  phone: string;
  email: string;
  address: string;
}

interface DeliverySettings {
  delivery_enabled: boolean;
  pickup_enabled: boolean;
  pricing_mode: 'per_km';
  price_per_km: number;
  shipping_cost: number;
  pickup_address: string;
  origin_address: string;
  origin_lat: number;
  origin_lng: number;
  coords_source: 'manual';
}

interface PickupAddressMeta {
  street: string;
  number: string;
  neighborhood: string;
  city: string;
  state: string;
  zip_code: string;
}

interface PaymentSettings {
  pix_enabled: boolean;
  card_enabled: boolean;
  apple_pay_enabled: boolean;
  google_pay_enabled: boolean;
  boleto_enabled: boolean;
  cash_on_delivery_enabled: boolean;
}

interface OrdersStockSettings {
  accept_orders: boolean;
  prep_time_minutes: number;
  stock_control: boolean;
}

const DEFAULT_PRICE_PER_KM = 1.70;
const OFFICIAL_ORIGIN_ADDRESS =
  'Rua Urupema, 150 - São Cosme de Baixo, Santa Luzia - MG, CEP 33130-140';
const OFFICIAL_ORIGIN_LAT = -19.780838;
const OFFICIAL_ORIGIN_LNG = -43.936634;
const LEGACY_WRONG_ORIGIN_LAT = -19.7595;
const LEGACY_WRONG_ORIGIN_LNG = -43.8514;

const DEFAULT_PICKUP_META: PickupAddressMeta = {
  street: 'Rua Urupema',
  number: '150',
  neighborhood: 'São Cosme de Baixo',
  city: 'Santa Luzia',
  state: 'MG',
  zip_code: '33130-140',
};

const DEFAULT_STORE_INFO: StoreInfoSettings = {
  name: 'Saturno Embalagens',
  description: 'Embalagens para delivery com qualidade e praticidade.',
  phone: '',
  email: '',
  address: OFFICIAL_ORIGIN_ADDRESS,
};

const DEFAULT_DELIVERY: DeliverySettings = {
  delivery_enabled: true,
  pickup_enabled: true,
  pricing_mode: 'per_km',
  price_per_km: DEFAULT_PRICE_PER_KM,
  shipping_cost: 0,
  pickup_address: OFFICIAL_ORIGIN_ADDRESS,
  origin_address: OFFICIAL_ORIGIN_ADDRESS,
  origin_lat: OFFICIAL_ORIGIN_LAT,
  origin_lng: OFFICIAL_ORIGIN_LNG,
  coords_source: 'manual',
};

const DEFAULT_PAYMENTS: PaymentSettings = {
  pix_enabled: true,
  card_enabled: true,
  apple_pay_enabled: true,
  google_pay_enabled: true,
  boleto_enabled: true,
  cash_on_delivery_enabled: true,
};

const DEFAULT_ORDERS_STOCK: OrdersStockSettings = {
  accept_orders: true,
  prep_time_minutes: 30,
  stock_control: true,
};

const PREVIEW_DISTANCES_KM = [1, 5, 10, 20] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLocaleNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const normalized = raw.trim().replace(',', '.');
    if (!normalized) return null;
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isLegacyWrongCoordinates(lat: number, lng: number): boolean {
  return (
    Math.abs(lat - LEGACY_WRONG_ORIGIN_LAT) < 0.0005 &&
    Math.abs(lng - LEGACY_WRONG_ORIGIN_LNG) < 0.0005
  );
}

function isValidCoordinateRange(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

function calculateShippingCentsHalfUp(distanceKm: number, pricePerKm: number): number {
  const meters = Math.round(distanceKm * 1000);
  const pricePerKmCents = Math.round(pricePerKm * 100);
  const cents = Math.floor((meters * pricePerKmCents + 500) / 1000);
  return cents / 100;
}

function formatBRL(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
}

function formatPickupFromObject(obj: Record<string, unknown>): string | null {
  const formatted = typeof obj['formatted'] === 'string' ? obj['formatted'].trim() : '';
  if (formatted) return formatted;
  const street = typeof obj['street'] === 'string' ? obj['street'].trim() : '';
  if (!street) return null;
  const number = typeof obj['number'] === 'string' ? obj['number'].trim() : '';
  const neighborhood = typeof obj['neighborhood'] === 'string' ? obj['neighborhood'].trim() : '';
  const city = typeof obj['city'] === 'string' ? obj['city'].trim() : '';
  const state = typeof obj['state'] === 'string' ? obj['state'].trim() : '';
  const zipCode = typeof obj['zip_code'] === 'string' ? obj['zip_code'].trim() : '';
  const mainPart = number ? `${street}, ${number}` : street;
  const areaPart = neighborhood ? `${mainPart} - ${neighborhood}` : mainPart;
  const cityPart = city ? `${areaPart}, ${city}${state ? ` - ${state}` : ''}` : areaPart;
  return zipCode ? `${cityPart}, CEP ${zipCode}` : cityPart;
}

// ============================================================
// AdminSwitch — Switch refinado e acessível
// ============================================================
interface AdminSwitchProps {
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}

function AdminSwitch({ id, checked, onCheckedChange, disabled = false }: AdminSwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => !disabled && onCheckedChange(!checked)}
      className="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      style={{
        backgroundColor: checked ? 'var(--primary)' : 'var(--muted)',
        border: `1px solid ${checked ? 'var(--primary)' : 'var(--border)'}`,
      }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition-transform duration-200 ease-in-out"
        style={{
          transform: checked ? 'translateX(22px)' : 'translateX(2px)',
        }}
      />
    </button>
  );
}

function AdminSettingsPage() {
  const { user, profile, logout, forgotPassword } = useAuth();

  const [storeInfo, setStoreInfo] = useState<StoreInfoSettings>(DEFAULT_STORE_INFO);
  const [delivery, setDelivery] = useState<DeliverySettings>(DEFAULT_DELIVERY);
  const [pickupMeta, setPickupMeta] = useState<PickupAddressMeta>(DEFAULT_PICKUP_META);
  const [pricePerKmInput, setPricePerKmInput] = useState<string>(DEFAULT_PRICE_PER_KM.toFixed(2));
  const [originLatInput, setOriginLatInput] = useState<string>(String(OFFICIAL_ORIGIN_LAT));
  const [originLngInput, setOriginLngInput] = useState<string>(String(OFFICIAL_ORIGIN_LNG));
  const [payments, setPayments] = useState<PaymentSettings>(DEFAULT_PAYMENTS);
  const [ordersStock, setOrdersStock] = useState<OrdersStockSettings>(DEFAULT_ORDERS_STOCK);

  const [loading, setLoading] = useState(true);
  const [savingSection, setSavingSection] = useState<string | null>(null);
  const [savingAll, setSavingAll] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Password reset dialog state
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState(false);
  const [resettingPassword, setResettingPassword] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // ── Fetch Settings ────────────────────────────────────────────────────────
  const fetchSettings = useCallback(async () => {
    try {
      setLoading(true);
      setFetchError(null);

      const settingsRes = await supabase.from('settings').select('*');
      if (settingsRes.error) throw settingsRes.error;

      if (settingsRes.data && settingsRes.data.length > 0) {
        const settingsMap = new Map<string, unknown>();
        settingsRes.data.forEach((row) => {
          settingsMap.set(row.key, row.value);
        });

        const savedStoreInfoRaw = settingsMap.get('store_info');
        const savedStoreInfo = isRecord(savedStoreInfoRaw) ? savedStoreInfoRaw : null;
        const legacyStoreName = settingsMap.get('store_name');
        const legacyPickupRaw = settingsMap.get('pickup_address');
        const legacyPickupObj = isRecord(legacyPickupRaw) ? legacyPickupRaw : null;

        const formattedLegacyPickup =
          typeof legacyPickupRaw === 'string' && legacyPickupRaw.trim()
            ? legacyPickupRaw.trim()
            : legacyPickupObj
              ? formatPickupFromObject(legacyPickupObj)
              : null;

        // Preserve structured pickup_address metadata if stored as JSON
        if (legacyPickupObj) {
          setPickupMeta({
            street:
              typeof legacyPickupObj['street'] === 'string' && legacyPickupObj['street'].trim()
                ? legacyPickupObj['street'].trim()
                : DEFAULT_PICKUP_META.street,
            number:
              typeof legacyPickupObj['number'] === 'string' && legacyPickupObj['number'].trim()
                ? legacyPickupObj['number'].trim()
                : DEFAULT_PICKUP_META.number,
            neighborhood:
              typeof legacyPickupObj['neighborhood'] === 'string' &&
              legacyPickupObj['neighborhood'].trim()
                ? legacyPickupObj['neighborhood'].trim()
                : DEFAULT_PICKUP_META.neighborhood,
            city:
              typeof legacyPickupObj['city'] === 'string' && legacyPickupObj['city'].trim()
                ? legacyPickupObj['city'].trim()
                : DEFAULT_PICKUP_META.city,
            state:
              typeof legacyPickupObj['state'] === 'string' && legacyPickupObj['state'].trim()
                ? legacyPickupObj['state'].trim()
                : DEFAULT_PICKUP_META.state,
            zip_code:
              typeof legacyPickupObj['zip_code'] === 'string' && legacyPickupObj['zip_code'].trim()
                ? legacyPickupObj['zip_code'].trim()
                : DEFAULT_PICKUP_META.zip_code,
          });
        } else {
          setPickupMeta(DEFAULT_PICKUP_META);
        }

        // 1. Store info
        const legacyStoreNamePt =
          isRecord(legacyStoreName) && typeof legacyStoreName['pt'] === 'string'
            ? legacyStoreName['pt']
            : typeof legacyStoreName === 'string'
              ? legacyStoreName
              : null;

        setStoreInfo({
          name:
            (typeof savedStoreInfo?.['name'] === 'string' && savedStoreInfo['name']) ||
            legacyStoreNamePt ||
            DEFAULT_STORE_INFO.name,
          description:
            typeof savedStoreInfo?.['description'] === 'string'
              ? savedStoreInfo['description']
              : DEFAULT_STORE_INFO.description,
          phone: typeof savedStoreInfo?.['phone'] === 'string' ? savedStoreInfo['phone'] : '',
          email: typeof savedStoreInfo?.['email'] === 'string' ? savedStoreInfo['email'] : '',
          address:
            (typeof savedStoreInfo?.['address'] === 'string' && savedStoreInfo['address']) ||
            formattedLegacyPickup ||
            DEFAULT_STORE_INFO.address,
        });

        // 2. Delivery & Km-based Origin
        const savedDeliveryRaw = settingsMap.get('delivery_settings');
        const savedDelivery = isRecord(savedDeliveryRaw) ? savedDeliveryRaw : null;

        const rawPricePerKm = parseLocaleNumber(savedDelivery?.['price_per_km']);
        const resolvedPricePerKm =
          rawPricePerKm !== null && rawPricePerKm >= 0 ? rawPricePerKm : DEFAULT_PRICE_PER_KM;

        const rawLat =
          parseLocaleNumber(savedDelivery?.['origin_lat']) ??
          parseLocaleNumber(legacyPickupObj?.['lat']);
        const rawLng =
          parseLocaleNumber(savedDelivery?.['origin_lng']) ??
          parseLocaleNumber(legacyPickupObj?.['lng']);

        let resolvedLat = OFFICIAL_ORIGIN_LAT;
        let resolvedLng = OFFICIAL_ORIGIN_LNG;
        if (
          rawLat !== null &&
          rawLng !== null &&
          isValidCoordinateRange(rawLat, rawLng) &&
          !isLegacyWrongCoordinates(rawLat, rawLng)
        ) {
          resolvedLat = rawLat;
          resolvedLng = rawLng;
        }

        const resolvedPickupAddress =
          (typeof savedDelivery?.['pickup_address'] === 'string' &&
            savedDelivery['pickup_address'].trim()) ||
          formattedLegacyPickup ||
          OFFICIAL_ORIGIN_ADDRESS;

        const resolvedOriginAddress =
          (typeof savedDelivery?.['origin_address'] === 'string' &&
            savedDelivery['origin_address'].trim()) ||
          (typeof legacyPickupObj?.['origin_address'] === 'string' &&
            legacyPickupObj['origin_address'].trim()) ||
          resolvedPickupAddress;

        const nextDelivery: DeliverySettings = {
          delivery_enabled:
            typeof savedDelivery?.['delivery_enabled'] === 'boolean'
              ? savedDelivery['delivery_enabled']
              : true,
          pickup_enabled:
            typeof savedDelivery?.['pickup_enabled'] === 'boolean'
              ? savedDelivery['pickup_enabled']
              : true,
          pricing_mode: 'per_km',
          price_per_km: resolvedPricePerKm,
          shipping_cost: 0,
          pickup_address: resolvedPickupAddress,
          origin_address: resolvedOriginAddress,
          origin_lat: resolvedLat,
          origin_lng: resolvedLng,
          coords_source: 'manual',
        };

        setDelivery(nextDelivery);
        setPricePerKmInput(resolvedPricePerKm.toFixed(2));
        setOriginLatInput(String(resolvedLat));
        setOriginLngInput(String(resolvedLng));

        // 3. Payments
        const savedPaymentsRaw = settingsMap.get('payment_methods');
        const savedPayments = isRecord(savedPaymentsRaw) ? savedPaymentsRaw : null;
        setPayments({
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
        });

        // 4. Orders & Stock
        const savedOrdersStockRaw = settingsMap.get('orders_stock');
        const savedOrdersStock = isRecord(savedOrdersStockRaw) ? savedOrdersStockRaw : null;
        const parsedPrepTime = parseLocaleNumber(savedOrdersStock?.['prep_time_minutes']);
        setOrdersStock({
          accept_orders:
            typeof savedOrdersStock?.['accept_orders'] === 'boolean'
              ? savedOrdersStock['accept_orders']
              : true,
          prep_time_minutes: parsedPrepTime !== null && parsedPrepTime > 0 ? Math.round(parsedPrepTime) : 30,
          stock_control:
            typeof savedOrdersStock?.['stock_control'] === 'boolean'
              ? savedOrdersStock['stock_control']
              : true,
        });
      }
    } catch (err: unknown) {
      console.error('Error fetching settings:', err);
      const message = err instanceof Error ? err.message : 'Erro ao carregar as configurações';
      setFetchError(message);
      toast.error('Erro ao carregar as configurações.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  // Persist a specific setting key
  const saveSettingKey = async (key: string, value: Json) => {
    const { error } = await supabase
      .from('settings')
      .upsert(
        {
          key,
          value,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );
    if (error) throw error;
  };

  // Validate and build normalized delivery payloads before saving
  const buildValidatedDeliveryPayloads = (): {
    deliveryPayload: Record<string, Json>;
    pickupJsonPayload: Record<string, Json>;
    normalizedDelivery: DeliverySettings;
  } | null => {
    const parsedPrice = parseLocaleNumber(pricePerKmInput);
    if (parsedPrice === null || parsedPrice < 0) {
      toast.error('Informe uma tarifa por km válida (maior ou igual a R$ 0,00).');
      return null;
    }

    const parsedLat = parseLocaleNumber(originLatInput);
    const parsedLng = parseLocaleNumber(originLngInput);
    if (parsedLat === null || parsedLng === null || !isValidCoordinateRange(parsedLat, parsedLng)) {
      toast.error('Coordenadas inválidas. Latitude deve estar entre -90 e 90, e Longitude entre -180 e 180.');
      return null;
    }

    const cleanPickupAddress = delivery.pickup_address.trim() || OFFICIAL_ORIGIN_ADDRESS;
    const cleanOriginAddress = delivery.origin_address.trim() || cleanPickupAddress;
    const roundedPricePerKm = Number(parsedPrice.toFixed(2));

    const normalizedDelivery: DeliverySettings = {
      delivery_enabled: delivery.delivery_enabled,
      pickup_enabled: delivery.pickup_enabled,
      pricing_mode: 'per_km',
      price_per_km: roundedPricePerKm,
      shipping_cost: 0,
      pickup_address: cleanPickupAddress,
      origin_address: cleanOriginAddress,
      origin_lat: parsedLat,
      origin_lng: parsedLng,
      coords_source: 'manual',
    };

    const deliveryPayload: Record<string, Json> = {
      delivery_enabled: normalizedDelivery.delivery_enabled,
      pickup_enabled: normalizedDelivery.pickup_enabled,
      pricing_mode: 'per_km',
      price_per_km: roundedPricePerKm,
      shipping_cost: 0,
      pickup_address: cleanPickupAddress,
      origin_address: cleanOriginAddress,
      origin_lat: parsedLat,
      origin_lng: parsedLng,
      coords_source: 'manual',
    };

    const pickupJsonPayload: Record<string, Json> = {
      street: pickupMeta.street,
      number: pickupMeta.number,
      neighborhood: pickupMeta.neighborhood,
      city: pickupMeta.city,
      state: pickupMeta.state,
      zip_code: pickupMeta.zip_code,
      formatted: cleanPickupAddress,
      origin_address: cleanOriginAddress,
      lat: parsedLat,
      lng: parsedLng,
      coords_source: 'manual',
    };

    return { deliveryPayload, pickupJsonPayload, normalizedDelivery };
  };

  // Save specific section
  const handleSaveSection = async (section: 'store' | 'delivery' | 'payments' | 'orders') => {
    try {
      setSavingSection(section);

      if (section === 'store') {
        await saveSettingKey('store_info', {
          name: storeInfo.name,
          description: storeInfo.description,
          phone: storeInfo.phone,
          email: storeInfo.email,
          address: storeInfo.address,
        });
        await saveSettingKey('store_name', { pt: storeInfo.name });
      } else if (section === 'delivery') {
        const validated = buildValidatedDeliveryPayloads();
        if (!validated) return;
        await saveSettingKey('delivery_settings', validated.deliveryPayload);
        await saveSettingKey('pickup_address', validated.pickupJsonPayload);
        await saveSettingKey('free_shipping', { enabled: false, cost: 0 });
        setDelivery(validated.normalizedDelivery);
        setPricePerKmInput(validated.normalizedDelivery.price_per_km.toFixed(2));
      } else if (section === 'payments') {
        await saveSettingKey('payment_methods', {
          pix_enabled: payments.pix_enabled,
          card_enabled: payments.card_enabled,
          apple_pay_enabled: payments.apple_pay_enabled,
          google_pay_enabled: payments.google_pay_enabled,
          boleto_enabled: payments.boleto_enabled,
          cash_on_delivery_enabled: payments.cash_on_delivery_enabled,
        });
      } else if (section === 'orders') {
        await saveSettingKey('orders_stock', {
          accept_orders: ordersStock.accept_orders,
          prep_time_minutes: ordersStock.prep_time_minutes,
          stock_control: ordersStock.stock_control,
        });
      }

      toast.success('Configurações salvas com sucesso.');
    } catch (err: unknown) {
      console.error(`Error saving ${section} settings:`, err);
      toast.error('Erro ao salvar as configurações. Tente novamente.');
    } finally {
      setSavingSection(null);
    }
  };

  // Save all settings at once
  const handleSaveAll = async () => {
    const validated = buildValidatedDeliveryPayloads();
    if (!validated) return;

    try {
      setSavingAll(true);
      await Promise.all([
        saveSettingKey('store_info', {
          name: storeInfo.name,
          description: storeInfo.description,
          phone: storeInfo.phone,
          email: storeInfo.email,
          address: storeInfo.address,
        }),
        saveSettingKey('store_name', { pt: storeInfo.name }),
        saveSettingKey('delivery_settings', validated.deliveryPayload),
        saveSettingKey('pickup_address', validated.pickupJsonPayload),
        saveSettingKey('free_shipping', { enabled: false, cost: 0 }),
        saveSettingKey('payment_methods', {
          pix_enabled: payments.pix_enabled,
          card_enabled: payments.card_enabled,
          apple_pay_enabled: payments.apple_pay_enabled,
          google_pay_enabled: payments.google_pay_enabled,
          boleto_enabled: payments.boleto_enabled,
          cash_on_delivery_enabled: payments.cash_on_delivery_enabled,
        }),
        saveSettingKey('orders_stock', {
          accept_orders: ordersStock.accept_orders,
          prep_time_minutes: ordersStock.prep_time_minutes,
          stock_control: ordersStock.stock_control,
        }),
      ]);
      setDelivery(validated.normalizedDelivery);
      setPricePerKmInput(validated.normalizedDelivery.price_per_km.toFixed(2));
      toast.success('Todas as configurações foram salvas com sucesso.');
    } catch (err: unknown) {
      console.error('Error saving all settings:', err);
      toast.error('Erro ao salvar as configurações. Tente novamente.');
    } finally {
      setSavingAll(false);
    }
  };

  const handleRestoreOfficialCoords = () => {
    setDelivery((prev) => ({
      ...prev,
      origin_lat: OFFICIAL_ORIGIN_LAT,
      origin_lng: OFFICIAL_ORIGIN_LNG,
      coords_source: 'manual',
    }));
    setOriginLatInput(String(OFFICIAL_ORIGIN_LAT));
    setOriginLngInput(String(OFFICIAL_ORIGIN_LNG));
    toast.success('Coordenadas oficiais restauradas (-19.780838, -43.936634). Clique em Salvar para persistir.');
  };

  const parsedPricePerKmPreview = useMemo(() => {
    const parsed = parseLocaleNumber(pricePerKmInput);
    return parsed !== null && parsed >= 0 ? parsed : delivery.price_per_km;
  }, [pricePerKmInput, delivery.price_per_km]);

  const parsedPreviewCoords = useMemo(() => {
    const lat = parseLocaleNumber(originLatInput);
    const lng = parseLocaleNumber(originLngInput);
    if (lat !== null && lng !== null && isValidCoordinateRange(lat, lng)) {
      return { valid: true as const, lat, lng };
    }
    return {
      valid: false as const,
      lat: delivery.origin_lat,
      lng: delivery.origin_lng,
    };
  }, [originLatInput, originLngInput, delivery.origin_lat, delivery.origin_lng]);

  const osmEmbedUrl = useMemo(() => {
    const { lat, lng } = parsedPreviewCoords;
    const minLng = (lng - 0.005).toFixed(6);
    const minLat = (lat - 0.004).toFixed(6);
    const maxLng = (lng + 0.005).toFixed(6);
    const maxLat = (lat + 0.004).toFixed(6);
    return `https://www.openstreetmap.org/export/embed.html?bbox=${minLng}%2C${minLat}%2C${maxLng}%2C${maxLat}&layer=mapnik&marker=${lat}%2C${lng}`;
  }, [parsedPreviewCoords]);

  const googleMapsUrl = useMemo(() => {
    const { lat, lng } = parsedPreviewCoords;
    return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
  }, [parsedPreviewCoords]);

  const openStreetMapUrl = useMemo(() => {
    const { lat, lng } = parsedPreviewCoords;
    return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=17/${lat}/${lng}`;
  }, [parsedPreviewCoords]);

  // ── Password Reset Handlers ───────────────────────────────────────────────

  const handleSendResetEmail = async () => {
    if (!user?.email) return;
    try {
      setResettingPassword(true);
      const res = await forgotPassword(user.email);
      if (res.error) {
        toast.error(res.error);
      } else {
        toast.success(`E-mail de recuperação enviado para ${user.email}`);
        setIsPasswordModalOpen(false);
      }
    } catch (err) {
      toast.error('Erro ao enviar e-mail de recuperação.');
    } finally {
      setResettingPassword(false);
    }
  };

  const handleUpdateDirectPassword = async () => {
    if (!newPassword) {
      toast.error('Digite a nova senha.');
      return;
    }
    if (newPassword.length < 6) {
      toast.error('A senha deve ter pelo menos 6 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('As senhas não conferem.');
      return;
    }

    try {
      setResettingPassword(true);
      const { error } = await supabase.auth.updateUser({
        password: newPassword,
      });

      if (error) {
        toast.error(error.message || 'Erro ao alterar a senha.');
      } else {
        toast.success('Senha atualizada com sucesso!');
        setIsPasswordModalOpen(false);
        setNewPassword('');
        setConfirmPassword('');
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Erro ao atualizar a senha.');
    } finally {
      setResettingPassword(false);
    }
  };

  const handleLogout = async () => {
    await logout();
  };

  return (
    <AdminLayout>
      <div className="max-w-5xl mx-auto space-y-6 pb-12">
        {/* Header Title Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight" style={{ color: 'var(--foreground)' }}>
              Configurações
            </h1>
            <p className="text-sm mt-1" style={{ color: 'var(--muted-foreground)' }}>
              Gerencie as informações da loja, entrega, pagamentos, estoque e conta de acesso.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={fetchSettings}
              disabled={loading || savingAll}
              aria-label="Atualizar configurações"
              title="Atualizar configurações"
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-medium border transition-all hover:opacity-80 disabled:opacity-50 cursor-pointer"
              style={{
                backgroundColor: 'var(--card)',
                borderColor: 'var(--border)',
                color: 'var(--foreground)',
              }}
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>

            <button
              onClick={handleSaveAll}
              disabled={loading || savingAll}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer shadow-xs"
              style={{
                backgroundColor: 'var(--primary)',
                color: 'var(--primary-foreground)',
              }}
            >
              {savingAll ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Salvando tudo...</span>
                </>
              ) : (
                <>
                  <Save className="w-4 h-4" />
                  <span>Salvar tudo</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Error State */}
        {fetchError && (
          <div
            className="p-4 rounded-xl border flex items-center justify-between gap-3"
            style={{
              backgroundColor: 'rgba(220, 38, 38, 0.08)',
              borderColor: 'rgba(220, 38, 38, 0.25)',
              color: 'var(--destructive)',
            }}
          >
            <div className="flex items-center gap-2 text-sm font-medium">
              <AlertCircle className="w-5 h-5 shrink-0" />
              <span>{fetchError}</span>
            </div>
            <button
              onClick={fetchSettings}
              className="px-3 py-1.5 rounded-lg border text-xs font-semibold hover:opacity-80 transition-colors"
              style={{
                backgroundColor: 'var(--background)',
                borderColor: 'var(--destructive)',
                color: 'var(--destructive)',
              }}
            >
              Tentar novamente
            </button>
          </div>
        )}

        {/* Skeleton Loading */}
        {loading ? (
          <div className="space-y-6">
            {[1, 2, 3, 4, 5].map((i) => (
              <div
                key={i}
                className="p-6 rounded-2xl border space-y-4 animate-pulse"
                style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="space-y-2 flex-1">
                    <div className="h-5 w-48 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                    <div className="h-3 w-72 rounded" style={{ backgroundColor: 'var(--muted)' }} />
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                  <div className="h-11 w-full rounded-xl" style={{ backgroundColor: 'var(--muted)' }} />
                  <div className="h-11 w-full rounded-xl" style={{ backgroundColor: 'var(--muted)' }} />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-6">
            {/* ============================================================ */}
            {/* 1. INFORMAÇÕES DA LOJA */}
            {/* ============================================================ */}
            <section
              className="rounded-2xl border p-5 sm:p-6 shadow-xs transition-all"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-start sm:items-center gap-3">
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--primary)',
                    }}
                  >
                    <Store className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                      Informações da Loja
                    </h2>
                    <p className="text-xs sm:text-sm" style={{ color: 'var(--muted-foreground)' }}>
                      Dados cadastrais públicos e contatos do estabelecimento.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleSaveSection('store')}
                  disabled={savingSection === 'store' || savingAll}
                  className="self-end sm:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer shadow-xs"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-foreground)' }}
                >
                  {savingSection === 'store' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Salvando...</span>
                    </>
                  ) : (
                    <>
                      <Save className="w-3.5 h-3.5" />
                      <span>Salvar informações</span>
                    </>
                  )}
                </button>
              </div>

              <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-5">
                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="store-name" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                    Nome da Loja <span style={{ color: 'var(--destructive)' }}>*</span>
                  </Label>
                  <Input
                    id="store-name"
                    value={storeInfo.name}
                    onChange={(e) => setStoreInfo({ ...storeInfo, name: e.target.value })}
                    placeholder="Saturno Embalagens"
                    className="h-11 rounded-xl text-sm"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  />
                </div>

                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="store-desc" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                    Descrição da Loja
                  </Label>
                  <Textarea
                    id="store-desc"
                    rows={2}
                    value={storeInfo.description}
                    onChange={(e) => setStoreInfo({ ...storeInfo, description: e.target.value })}
                    placeholder="Embalagens para delivery com qualidade e praticidade."
                    className="rounded-xl text-sm min-h-[72px] resize-none"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="store-phone" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                    <div className="flex items-center gap-1.5">
                      <Phone className="w-3.5 h-3.5" style={{ color: 'var(--muted-foreground)' }} />
                      <span>Telefone / WhatsApp</span>
                    </div>
                  </Label>
                  <Input
                    id="store-phone"
                    value={storeInfo.phone}
                    onChange={(e) => setStoreInfo({ ...storeInfo, phone: e.target.value })}
                    placeholder="(31) 99999-9999"
                    className="h-11 rounded-xl text-sm"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="store-email" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                    <div className="flex items-center gap-1.5">
                      <Mail className="w-3.5 h-3.5" style={{ color: 'var(--muted-foreground)' }} />
                      <span>E-mail de Contato</span>
                    </div>
                  </Label>
                  <Input
                    id="store-email"
                    type="email"
                    value={storeInfo.email}
                    onChange={(e) => setStoreInfo({ ...storeInfo, email: e.target.value })}
                    placeholder="contato@saturnoembalagens.com.br"
                    className="h-11 rounded-xl text-sm"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  />
                </div>

                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="store-address" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                    <div className="flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5" style={{ color: 'var(--muted-foreground)' }} />
                      <span>Endereço Completo</span>
                    </div>
                  </Label>
                  <Input
                    id="store-address"
                    value={storeInfo.address}
                    onChange={(e) => setStoreInfo({ ...storeInfo, address: e.target.value })}
                    placeholder="R. Urupema, nº 150 - São Cosme de Baixo, Santa Luzia - MG, 33130-140"
                    className="h-11 rounded-xl text-sm"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  />
                </div>
              </div>
            </section>

            {/* ============================================================ */}
            {/* 2. ENTREGA E RETIRADA */}
            {/* ============================================================ */}
            <section
              className="rounded-2xl border p-5 sm:p-6 shadow-xs transition-all space-y-6"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              {/* Header da Seção de Entrega */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-start sm:items-center gap-3">
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--primary)',
                    }}
                  >
                    <Truck className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                      Entrega e Retirada
                    </h2>
                    <p className="text-xs sm:text-sm" style={{ color: 'var(--muted-foreground)' }}>
                      Opções de despacho, tarifa por km rodado, endereço e coordenadas de origem.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleSaveSection('delivery')}
                  disabled={savingSection === 'delivery' || savingAll}
                  className="self-end sm:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer shadow-xs"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-foreground)' }}
                >
                  {savingSection === 'delivery' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Salvando...</span>
                    </>
                  ) : (
                    <>
                      <Save className="w-3.5 h-3.5" />
                      <span>Salvar entrega</span>
                    </>
                  )}
                </button>
              </div>

              {/* Toggles e Configurações Gerais */}
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {/* Toggle Entrega */}
                  <div
                    className="flex items-center justify-between p-4 rounded-xl border"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-0.5 pr-2">
                      <Label htmlFor="toggle-delivery" className="text-sm font-semibold cursor-pointer block" style={{ color: 'var(--foreground)' }}>
                        Entrega no Endereço
                      </Label>
                      <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                        Permite envio de pedidos com frete calculado por km rodado
                      </p>
                    </div>
                    <AdminSwitch
                      id="toggle-delivery"
                      checked={delivery.delivery_enabled}
                      onCheckedChange={(checked) => setDelivery({ ...delivery, delivery_enabled: checked })}
                    />
                  </div>

                  {/* Toggle Retirada */}
                  <div
                    className="flex items-center justify-between p-4 rounded-xl border"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-0.5 pr-2">
                      <Label htmlFor="toggle-pickup" className="text-sm font-semibold cursor-pointer block" style={{ color: 'var(--foreground)' }}>
                        Retirada no Local
                      </Label>
                      <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                        Permite retirada gratuita na loja física
                      </p>
                    </div>
                    <AdminSwitch
                      id="toggle-pickup"
                      checked={delivery.pickup_enabled}
                      onCheckedChange={(checked) => setDelivery({ ...delivery, pickup_enabled: checked })}
                    />
                  </div>
                </div>

                {/* Tarifa por Km Rodado + Simulação ao Vivo */}
                <div
                  className="p-4 rounded-xl border space-y-4"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-semibold uppercase tracking-wider block" style={{ color: 'var(--muted-foreground)' }}>
                        Tarifa de Entrega por Quilômetro
                      </span>
                      <div className="text-lg font-bold mt-0.5" style={{ color: 'var(--foreground)' }}>
                        {formatBRL(parsedPricePerKmPreview)} / km
                      </div>
                    </div>

                    <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                      <Navigation className="w-3.5 h-3.5" />
                      <span>Modo ativo: Rota rodoviária por km</span>
                    </div>
                  </div>

                  <div className="pt-2 border-t flex flex-col sm:flex-row sm:items-center gap-3" style={{ borderColor: 'var(--border)' }}>
                    <div className="w-full sm:w-52 space-y-1">
                      <Label htmlFor="price-per-km-input" className="text-xs font-semibold block" style={{ color: 'var(--foreground)' }}>
                        Preço por km (R$/km)
                      </Label>
                      <Input
                        id="price-per-km-input"
                        type="text"
                        inputMode="decimal"
                        value={pricePerKmInput}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setPricePerKmInput(raw);
                          const parsed = parseLocaleNumber(raw);
                          if (parsed !== null && parsed >= 0) {
                            setDelivery((prev) => ({ ...prev, price_per_km: parsed }));
                          }
                        }}
                        placeholder="1.70"
                        className="h-10 rounded-xl text-sm font-mono"
                        style={{
                          backgroundColor: 'var(--card)',
                          borderColor: 'var(--border)',
                          color: 'var(--foreground)',
                        }}
                      />
                    </div>
                    <p className="text-xs flex-1" style={{ color: 'var(--muted-foreground)' }}>
                      Calculado sobre a distância real por rota (carro) entre o ponto de origem e o endereço do cliente. Padrão oficial: R$ 1,70/km.
                    </p>
                  </div>

                  {/* Exemplos ao vivo */}
                  <div className="pt-3 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
                    <span className="text-xs font-semibold block" style={{ color: 'var(--muted-foreground)' }}>
                      Simulação em tempo real com a tarifa atual:
                    </span>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      {PREVIEW_DISTANCES_KM.map((km) => (
                        <div
                          key={km}
                          className="p-2.5 rounded-lg border text-center"
                          style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
                        >
                          <span className="text-[11px] block" style={{ color: 'var(--muted-foreground)' }}>
                            {km} km
                          </span>
                          <span className="text-sm font-bold" style={{ color: 'var(--primary)' }}>
                            {formatBRL(calculateShippingCentsHalfUp(km, parsedPricePerKmPreview))}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Pickup & Origin Addresses */}
                <div className="grid grid-cols-1 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="pickup-address" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                      <div className="flex items-center gap-1.5">
                        <MapPin className="w-3.5 h-3.5" style={{ color: 'var(--muted-foreground)' }} />
                        <span>Endereço de Retirada no Local</span>
                      </div>
                    </Label>
                    <Input
                      id="pickup-address"
                      value={delivery.pickup_address}
                      onChange={(e) => setDelivery({ ...delivery, pickup_address: e.target.value })}
                      placeholder={OFFICIAL_ORIGIN_ADDRESS}
                      className="h-11 rounded-xl text-sm"
                      style={{
                        backgroundColor: 'var(--background)',
                        borderColor: 'var(--border)',
                        color: 'var(--foreground)',
                      }}
                    />
                    <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                      Endereço exibido aos clientes no checkout quando selecionarem &quot;Retirada no Local&quot; (sempre grátis).
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="origin-address" className="text-xs sm:text-sm font-semibold block" style={{ color: 'var(--foreground)' }}>
                      <div className="flex items-center gap-1.5">
                        <Navigation className="w-3.5 h-3.5" style={{ color: 'var(--muted-foreground)' }} />
                        <span>Endereço de Origem das Entregas</span>
                      </div>
                    </Label>
                    <Input
                      id="origin-address"
                      value={delivery.origin_address}
                      onChange={(e) => setDelivery({ ...delivery, origin_address: e.target.value })}
                      placeholder={OFFICIAL_ORIGIN_ADDRESS}
                      className="h-11 rounded-xl text-sm"
                      style={{
                        backgroundColor: 'var(--background)',
                        borderColor: 'var(--border)',
                        color: 'var(--foreground)',
                      }}
                    />
                    <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                      Endereço de referência do depósito/loja de onde partem as rotas de entrega.
                    </p>
                  </div>
                </div>
              </div>

              {/* ── Sub-seção: Coordenadas Manuais de Origem & Mapa ── */}
              <div className="pt-4 border-t space-y-4" style={{ borderColor: 'var(--border)' }}>
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-bold flex items-center gap-2" style={{ color: 'var(--foreground)' }}>
                      <MapPin className="w-4 h-4 text-primary" />
                      <span>Coordenadas da Origem (Manual)</span>
                    </h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      As coordenadas manuais são preservadas com prioridade máxima no cálculo de rotas (coords_source: manual).
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleRestoreOfficialCoords}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition-all hover:opacity-80 cursor-pointer self-start sm:self-auto"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-primary" />
                    <span>Restaurar coordenadas oficiais</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="origin-lat-input" className="text-xs font-semibold block" style={{ color: 'var(--foreground)' }}>
                      Latitude da Origem (origin_lat)
                    </Label>
                    <Input
                      id="origin-lat-input"
                      type="text"
                      inputMode="decimal"
                      value={originLatInput}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setOriginLatInput(raw);
                        const parsed = parseLocaleNumber(raw);
                        if (parsed !== null && parsed >= -90 && parsed <= 90) {
                          setDelivery((prev) => ({
                            ...prev,
                            origin_lat: parsed,
                            coords_source: 'manual',
                          }));
                        }
                      }}
                      placeholder="-19.780838"
                      className="h-11 rounded-xl text-sm font-mono"
                      style={{
                        backgroundColor: 'var(--background)',
                        borderColor: 'var(--border)',
                        color: 'var(--foreground)',
                      }}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="origin-lng-input" className="text-xs font-semibold block" style={{ color: 'var(--foreground)' }}>
                      Longitude da Origem (origin_lng)
                    </Label>
                    <Input
                      id="origin-lng-input"
                      type="text"
                      inputMode="decimal"
                      value={originLngInput}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setOriginLngInput(raw);
                        const parsed = parseLocaleNumber(raw);
                        if (parsed !== null && parsed >= -180 && parsed <= 180) {
                          setDelivery((prev) => ({
                            ...prev,
                            origin_lng: parsed,
                            coords_source: 'manual',
                          }));
                        }
                      }}
                      placeholder="-43.936634"
                      className="h-11 rounded-xl text-sm font-mono"
                      style={{
                        backgroundColor: 'var(--background)',
                        borderColor: 'var(--border)',
                        color: 'var(--foreground)',
                      }}
                    />
                  </div>
                </div>

                {!parsedPreviewCoords.valid && (
                  <div
                    className="p-3 rounded-xl border text-xs flex items-center gap-2"
                    style={{
                      backgroundColor: 'rgba(220, 38, 38, 0.08)',
                      borderColor: 'rgba(220, 38, 38, 0.25)',
                      color: 'var(--destructive)',
                    }}
                  >
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>
                      Coordenadas digitadas inválidas. Latitude deve estar entre -90 e 90 e Longitude entre -180 e 180.
                    </span>
                  </div>
                )}

                {/* Pré-visualização interativa no mapa */}
                <div
                  className="rounded-xl border overflow-hidden"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div
                    className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-semibold" style={{ color: 'var(--foreground)' }}>
                        Validação Visual do Ponto de Origem
                      </span>
                      <span
                        className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                        style={{ backgroundColor: 'rgba(59, 130, 246, 0.12)', color: 'var(--primary)' }}
                      >
                        coords_source: {delivery.coords_source}
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      <a
                        href={googleMapsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-primary hover:underline no-underline"
                      >
                        <span>Google Maps</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                      <a
                        href={openStreetMapUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-primary hover:underline no-underline"
                      >
                        <span>OpenStreetMap</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </div>

                  <div className="w-full h-56 sm:h-64 bg-muted relative">
                    <iframe
                      title="Pré-visualização da origem no OpenStreetMap"
                      src={osmEmbedUrl}
                      className="w-full h-full border-0"
                      loading="lazy"
                    />
                  </div>
                </div>

                {/* Nota sobre zonas legadas */}
                <div
                  className="p-3.5 rounded-xl border flex items-start gap-2.5 text-xs"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--muted-foreground)',
                  }}
                >
                  <Info className="w-4 h-4 shrink-0 mt-0.5 text-primary" />
                  <div className="space-y-0.5">
                    <p className="font-semibold" style={{ color: 'var(--foreground)' }}>
                      Zonas de entrega legadas por faixa de CEP desativadas
                    </p>
                    <p className="leading-relaxed">
                      As antigas regras por faixa de CEP (<code className="font-mono">shipping_zones</code>) foram desativadas e são mantidas no banco de dados apenas para histórico e compatibilidade com pedidos anteriores. Todo cálculo atual utiliza distância rodoviária por km a partir das coordenadas de origem acima.
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* ============================================================ */}
            {/* 3. PAGAMENTOS */}
            {/* ============================================================ */}
            <section
              className="rounded-2xl border p-5 sm:p-6 shadow-xs transition-all"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-start sm:items-center gap-3">
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--primary)',
                    }}
                  >
                    <CreditCard className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                      Métodos de Pagamento
                    </h2>
                    <p className="text-xs sm:text-sm" style={{ color: 'var(--muted-foreground)' }}>
                      Controle quais formas de pagamento estão disponíveis para seus clientes.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleSaveSection('payments')}
                  disabled={savingSection === 'payments' || savingAll}
                  className="self-end sm:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer shadow-xs"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-foreground)' }}
                >
                  {savingSection === 'payments' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Salvando...</span>
                    </>
                  ) : (
                    <>
                      <Save className="w-3.5 h-3.5" />
                      <span>Salvar pagamentos</span>
                    </>
                  )}
                </button>
              </div>

              <div className="mt-5 space-y-3">
                {/* PIX */}
                <div
                  className="flex items-center justify-between p-4 rounded-xl border transition-all"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-2">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--primary)',
                      }}
                    >
                      <QrCode className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <Label htmlFor="toggle-pix" className="text-sm font-semibold cursor-pointer block truncate" style={{ color: 'var(--foreground)' }}>
                        PIX
                      </Label>
                      <p className="text-xs truncate" style={{ color: 'var(--muted-foreground)' }}>
                        Pagamento instantâneo via PIX com QR Code dinâmico
                      </p>
                    </div>
                  </div>
                  <AdminSwitch
                    id="toggle-pix"
                    checked={payments.pix_enabled}
                    onCheckedChange={(checked) => setPayments({ ...payments, pix_enabled: checked })}
                  />
                </div>

                {/* Cartão */}
                <div
                  className="flex items-center justify-between p-4 rounded-xl border transition-all"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-2">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--primary)',
                      }}
                    >
                      <CreditCard className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <Label htmlFor="toggle-card" className="text-sm font-semibold cursor-pointer block truncate" style={{ color: 'var(--foreground)' }}>
                        Cartão de Crédito / Débito
                      </Label>
                      <p className="text-xs truncate" style={{ color: 'var(--muted-foreground)' }}>
                        Processamento de cartões de crédito e débito online via Stripe
                      </p>
                    </div>
                  </div>
                  <AdminSwitch
                    id="toggle-card"
                    checked={payments.card_enabled}
                    onCheckedChange={(checked) => setPayments({ ...payments, card_enabled: checked })}
                  />
                </div>

                {/* Apple Pay */}
                <div
                  className="flex items-center justify-between p-4 rounded-xl border transition-all"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-2">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--primary)',
                      }}
                    >
                      <Smartphone className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <Label htmlFor="toggle-apple-pay" className="text-sm font-semibold cursor-pointer block truncate" style={{ color: 'var(--foreground)' }}>
                        Apple Pay
                      </Label>
                      <p className="text-xs truncate" style={{ color: 'var(--muted-foreground)' }}>
                        Pagamento rápido em 1 clique em dispositivos Apple via Stripe
                      </p>
                    </div>
                  </div>
                  <AdminSwitch
                    id="toggle-apple-pay"
                    checked={payments.apple_pay_enabled}
                    onCheckedChange={(checked) => setPayments({ ...payments, apple_pay_enabled: checked })}
                  />
                </div>

                {/* Google Pay */}
                <div
                  className="flex items-center justify-between p-4 rounded-xl border transition-all"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-2">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--primary)',
                      }}
                    >
                      <Smartphone className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <Label htmlFor="toggle-google-pay" className="text-sm font-semibold cursor-pointer block truncate" style={{ color: 'var(--foreground)' }}>
                        Google Pay
                      </Label>
                      <p className="text-xs truncate" style={{ color: 'var(--muted-foreground)' }}>
                        Pagamento rápido com Carteira do Google via Stripe
                      </p>
                    </div>
                  </div>
                  <AdminSwitch
                    id="toggle-google-pay"
                    checked={payments.google_pay_enabled}
                    onCheckedChange={(checked) => setPayments({ ...payments, google_pay_enabled: checked })}
                  />
                </div>

                {/* Boleto */}
                <div
                  className="flex items-center justify-between p-4 rounded-xl border transition-all"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-2">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--primary)',
                      }}
                    >
                      <FileText className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <Label htmlFor="toggle-boleto" className="text-sm font-semibold cursor-pointer block truncate" style={{ color: 'var(--foreground)' }}>
                        Boleto Bancário
                      </Label>
                      <p className="text-xs truncate" style={{ color: 'var(--muted-foreground)' }}>
                        Emissão de boleto bancário com compensação automática via Stripe
                      </p>
                    </div>
                  </div>
                  <AdminSwitch
                    id="toggle-boleto"
                    checked={payments.boleto_enabled}
                    onCheckedChange={(checked) => setPayments({ ...payments, boleto_enabled: checked })}
                  />
                </div>

                {/* Dinheiro na entrega */}
                <div
                  className="flex items-center justify-between p-4 rounded-xl border transition-all"
                  style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-2">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--primary)',
                      }}
                    >
                      <Banknote className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <Label htmlFor="toggle-cash" className="text-sm font-semibold cursor-pointer block truncate" style={{ color: 'var(--foreground)' }}>
                        Dinheiro na Entrega
                      </Label>
                      <p className="text-xs truncate" style={{ color: 'var(--muted-foreground)' }}>
                        Pagamento em espécie no momento da entrega ou retirada no local
                      </p>
                    </div>
                  </div>
                  <AdminSwitch
                    id="toggle-cash"
                    checked={payments.cash_on_delivery_enabled}
                    onCheckedChange={(checked) => setPayments({ ...payments, cash_on_delivery_enabled: checked })}
                  />
                </div>
              </div>
            </section>

            {/* ============================================================ */}
            {/* 4. PEDIDOS E ESTOQUE */}
            {/* ============================================================ */}
            <section
              className="rounded-2xl border p-5 sm:p-6 shadow-xs transition-all"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-start sm:items-center gap-3">
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--primary)',
                    }}
                  >
                    <Package className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                      Pedidos e Estoque
                    </h2>
                    <p className="text-xs sm:text-sm" style={{ color: 'var(--muted-foreground)' }}>
                      Regras de recebimento de novos pedidos, tempo de preparo e controle de estoque.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleSaveSection('orders')}
                  disabled={savingSection === 'orders' || savingAll}
                  className="self-end sm:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer shadow-xs"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-foreground)' }}
                >
                  {savingSection === 'orders' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Salvando...</span>
                    </>
                  ) : (
                    <>
                      <Save className="w-3.5 h-3.5" />
                      <span>Salvar pedidos</span>
                    </>
                  )}
                </button>
              </div>

              <div className="mt-5 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {/* Permitir novos pedidos */}
                  <div
                    className="flex items-center justify-between p-4 rounded-xl border"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-0.5 pr-2">
                      <Label htmlFor="toggle-accept-orders" className="text-sm font-semibold cursor-pointer block" style={{ color: 'var(--foreground)' }}>
                        Permitir Novos Pedidos
                      </Label>
                      <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                        Habilita a finalização de compras no catálogo da loja
                      </p>
                    </div>
                    <AdminSwitch
                      id="toggle-accept-orders"
                      checked={ordersStock.accept_orders}
                      onCheckedChange={(checked) => setOrdersStock({ ...ordersStock, accept_orders: checked })}
                    />
                  </div>

                  {/* Controle de estoque */}
                  <div
                    className="flex items-center justify-between p-4 rounded-xl border"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-0.5 pr-2">
                      <Label htmlFor="toggle-stock-control" className="text-sm font-semibold cursor-pointer block" style={{ color: 'var(--foreground)' }}>
                        Controle de Estoque
                      </Label>
                      <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                        Subtrai automaticamente do estoque a cada pedido confirmado
                      </p>
                    </div>
                    <AdminSwitch
                      id="toggle-stock-control"
                      checked={ordersStock.stock_control}
                      onCheckedChange={(checked) => setOrdersStock({ ...ordersStock, stock_control: checked })}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4">
                  {/* Tempo estimado de preparação */}
                  <div
                    className="p-4 rounded-xl border space-y-2"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <Label htmlFor="prep-time-input" className="text-xs sm:text-sm font-semibold flex items-center gap-1.5 block" style={{ color: 'var(--foreground)' }}>
                      <Clock className="w-3.5 h-3.5" style={{ color: 'var(--muted-foreground)' }} />
                      <span>Tempo Estimado de Preparação (minutos)</span>
                    </Label>
                    <div className="flex items-center gap-3">
                      <Input
                        id="prep-time-input"
                        type="number"
                        min="5"
                        max="240"
                        value={ordersStock.prep_time_minutes}
                        onChange={(e) =>
                          setOrdersStock({
                            ...ordersStock,
                            prep_time_minutes: Math.max(1, parseInt(e.target.value, 10) || 30),
                          })
                        }
                        className="h-11 rounded-xl text-sm w-32 font-mono"
                        style={{
                          backgroundColor: 'var(--card)',
                          borderColor: 'var(--border)',
                          color: 'var(--foreground)',
                        }}
                      />
                      <span className="text-sm font-medium" style={{ color: 'var(--muted-foreground)' }}>
                        minutos (~{(ordersStock.prep_time_minutes / 60).toFixed(1).replace('.0', '')}h)
                      </span>
                    </div>
                    <p className="text-xs" style={{ color: 'var(--muted-foreground)' }}>
                      Informa ao cliente a média de tempo para produção e despacho dos pedidos.
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* ============================================================ */}
            {/* 5. CONTA ADMINISTRATIVA */}
            {/* ============================================================ */}
            <section
              className="rounded-2xl border p-5 sm:p-6 shadow-xs transition-all"
              style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-start sm:items-center gap-3">
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--primary)',
                    }}
                  >
                    <UserCheck className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                      Conta Administrativa
                    </h2>
                    <p className="text-xs sm:text-sm" style={{ color: 'var(--muted-foreground)' }}>
                      Dados da sua sessão autenticada e segurança de acesso.
                    </p>
                  </div>
                </div>

                <Badge
                  variant="default"
                  className="self-start sm:self-auto px-3 py-1 text-xs font-semibold flex items-center gap-1.5"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-foreground)' }}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Administrador
                </Badge>
              </div>

              <div className="mt-5 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {/* Nome do Administrador */}
                  <div
                    className="p-4 rounded-xl border"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <span className="text-xs font-medium uppercase tracking-wider block" style={{ color: 'var(--muted-foreground)' }}>
                      Nome do Administrador
                    </span>
                    <div className="text-sm font-semibold mt-1" style={{ color: 'var(--foreground)' }}>
                      {profile?.name ||
                        (typeof user?.user_metadata?.['name'] === 'string'
                          ? user.user_metadata['name']
                          : null) ||
                        'Administrador'}
                    </div>
                  </div>

                  {/* E-mail do Administrador */}
                  <div
                    className="p-4 rounded-xl border"
                    style={{ backgroundColor: 'var(--background)', borderColor: 'var(--border)' }}
                  >
                    <span className="text-xs font-medium uppercase tracking-wider block" style={{ color: 'var(--muted-foreground)' }}>
                      E-mail de Acesso
                    </span>
                    <div className="text-sm font-semibold mt-1 truncate" style={{ color: 'var(--foreground)' }}>
                      {user?.email || 'admin@saturnoembalagens.com.br'}
                    </div>
                  </div>
                </div>

                {/* Account Actions */}
                <div className="pt-2 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setIsPasswordModalOpen(true)}
                    className="inline-flex items-center justify-center gap-2 h-11 px-4 rounded-xl text-sm font-medium border transition-colors hover:opacity-80 cursor-pointer"
                    style={{
                      backgroundColor: 'var(--background)',
                      borderColor: 'var(--border)',
                      color: 'var(--foreground)',
                    }}
                  >
                    <KeyRound className="w-4 h-4 text-amber-500" />
                    <span>Alterar senha</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleLogout}
                    className="inline-flex items-center justify-center gap-2 h-11 px-4 rounded-xl text-sm font-semibold text-white transition-all hover:opacity-90 shadow-xs cursor-pointer"
                    style={{ backgroundColor: 'var(--destructive)' }}
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Sair da conta</span>
                  </button>
                </div>
              </div>
            </section>
          </div>
        )}

        {/* Change Password Dialog */}
        <Dialog open={isPasswordModalOpen} onOpenChange={setIsPasswordModalOpen}>
          <DialogContent
            className="sm:max-w-md rounded-2xl"
            style={{
              backgroundColor: 'var(--card)',
              borderColor: 'var(--border)',
              color: 'var(--foreground)',
            }}
          >
            <DialogHeader>
              <div className="flex items-center gap-2.5 pr-6">
                <div
                  className="w-9 h-9 rounded-lg flex items-center justify-center border shrink-0"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--primary)',
                  }}
                >
                  <KeyRound className="w-5 h-5 text-amber-500" />
                </div>
                <div>
                  <DialogTitle className="text-lg font-bold" style={{ color: 'var(--foreground)' }}>
                    Alterar Senha de Acesso
                  </DialogTitle>
                  <DialogDescription style={{ color: 'var(--muted-foreground)' }}>
                    Defina uma nova senha ou solicite o link de recuperação por e-mail.
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>

            <div className="space-y-4 py-2">
              <div className="space-y-1.5">
                <Label htmlFor="admin-new-password" style={{ color: 'var(--foreground)' }}>
                  Nova Senha
                </Label>
                <Input
                  id="admin-new-password"
                  type="password"
                  placeholder="Mínimo 6 caracteres"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="rounded-xl h-11"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="admin-confirm-password" style={{ color: 'var(--foreground)' }}>
                  Confirmar Nova Senha
                </Label>
                <Input
                  id="admin-confirm-password"
                  type="password"
                  placeholder="Repita a nova senha"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="rounded-xl h-11"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                />
              </div>

              <div className="pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                <p className="text-xs mb-2" style={{ color: 'var(--muted-foreground)' }}>
                  Prefere receber um link de redefinição no seu e-mail cadastrado?
                </p>
                <button
                  type="button"
                  onClick={handleSendResetEmail}
                  disabled={resettingPassword}
                  className="w-full inline-flex items-center justify-center gap-1.5 text-xs h-9 rounded-xl border transition-colors hover:opacity-80 cursor-pointer"
                  style={{
                    backgroundColor: 'var(--background)',
                    borderColor: 'var(--border)',
                    color: 'var(--foreground)',
                  }}
                >
                  <Mail className="w-3.5 h-3.5" />
                  <span>Enviar e-mail de recuperação para {user?.email}</span>
                </button>
              </div>
            </div>

            <DialogFooter className="flex flex-col-reverse sm:flex-row gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsPasswordModalOpen(false)}
                disabled={resettingPassword}
                className="px-4 py-2.5 rounded-xl border text-sm font-medium transition-colors hover:opacity-80 disabled:opacity-50 cursor-pointer"
                style={{
                  backgroundColor: 'var(--background)',
                  borderColor: 'var(--border)',
                  color: 'var(--foreground)',
                }}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleUpdateDirectPassword}
                disabled={resettingPassword}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 cursor-pointer"
                style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-foreground)' }}
              >
                {resettingPassword ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Atualizando...</span>
                  </>
                ) : (
                  'Atualizar senha'
                )}
              </button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </AdminLayout>
  );
}
