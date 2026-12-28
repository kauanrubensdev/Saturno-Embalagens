export const DEFAULT_PRICE_PER_KM = 1.70;
export const MAX_DELIVERY_DISTANCE_METERS = 80_000;
export const QUOTE_TTL_MINUTES = 15;
export const DEFAULT_TIMEOUT_MS = 8000;

export interface OriginConfig {
  street: string;
  number: string;
  neighborhood: string;
  city: string;
  state: string;
  zip_code: string;
  lat: number;
  lng: number;
  coords_source: string;
}

export const OFFICIAL_ORIGIN: OriginConfig = {
  street: 'Rua Urupema',
  number: '150',
  neighborhood: 'São Cosme de Baixo',
  city: 'Santa Luzia',
  state: 'MG',
  zip_code: '33130-140',
  lat: -19.780838,
  lng: -43.936634,
  coords_source: 'manual',
};

export const LEGACY_WRONG_ORIGIN = {
  lat: -19.7595,
  lng: -43.8514,
} as const;

export interface ShippingAddressInput {
  street: string;
  number: string;
  complement?: string | null;
  neighborhood: string;
  city: string;
  state: string;
  zip_code: string;
}

export interface SettingsRowInput {
  key: string;
  value: unknown;
}

export interface ResolvedOriginAndTariff {
  origin: OriginConfig;
  pricePerKm: number;
  pricingMode: string;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  pickupAddressText: string;
}

export interface ShippingBreakdown {
  distanceMeters: number;
  distanceKm: number;
  pricePerKm: number;
  shippingCost: number;
  shippingCents: number;
}

export interface ShippingQuoteCalculationResult {
  provider: 'tomtom' | 'geoapify';
  distanceMeters: number;
  distanceKm: number;
  pricePerKm: number;
  shippingCost: number;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CalculateShippingQuoteParams {
  address: ShippingAddressInput;
  origin?: Pick<OriginConfig, 'lat' | 'lng'> & Partial<OriginConfig>;
  pricePerKm?: number;
  tomtomApiKey?: string | null;
  geoapifyApiKey?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export class ShippingError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'ShippingError';
    this.code = code;
    this.status = status;
    Object.setPrototypeOf(this, ShippingError.prototype);
  }
}

/** Route distance (one way), not straight-line radius. Pickup is exempt. */
export function assertWithinDeliveryArea(distanceMeters: number): void {
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) {
    throw new ShippingError('SHIPPING_UNAVAILABLE', 503, 'Distância da rota inválida.');
  }
  if (distanceMeters > MAX_DELIVERY_DISTANCE_METERS) {
    throw new ShippingError(
      'OUTSIDE_DELIVERY_AREA',
      422,
      'Entregamos em até 80 km de rota a partir da loja. Para este endereço, escolha a retirada na loja ou outro endereço.',
    );
  }
}

export const BRAZILIAN_STATES: Readonly<Record<string, string>> = {
  AC: 'acre',
  AL: 'alagoas',
  AP: 'amapa',
  AM: 'amazonas',
  BA: 'bahia',
  CE: 'ceara',
  DF: 'distrito federal',
  ES: 'espirito santo',
  GO: 'goias',
  MA: 'maranhao',
  MT: 'mato grosso',
  MS: 'mato grosso do sul',
  MG: 'minas gerais',
  PA: 'para',
  PB: 'paraiba',
  PR: 'parana',
  PE: 'pernambuco',
  PI: 'piaui',
  RJ: 'rio de janeiro',
  RN: 'rio grande do norte',
  RS: 'rio grande do sul',
  RO: 'rondonia',
  RR: 'roraima',
  SC: 'santa catarina',
  SP: 'sao paulo',
  SE: 'sergipe',
  TO: 'tocantins',
};

const STATE_NAME_TO_UF: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(BRAZILIAN_STATES).map(([uf, name]) => [name, uf]),
);

const STREET_TYPE_EXPANSIONS: Readonly<Record<string, string>> = {
  r: 'rua',
  av: 'avenida',
  avd: 'avenida',
  avda: 'avenida',
  al: 'alameda',
  pc: 'praca',
  pca: 'praca',
  tv: 'travessa',
  trav: 'travessa',
  rod: 'rodovia',
  est: 'estrada',
  estr: 'estrada',
  lg: 'largo',
  lgo: 'largo',
  bc: 'beco',
  vl: 'vila',
  cj: 'conjunto',
  jd: 'jardim',
  pq: 'parque',
};

const STREET_TYPE_SET = new Set([
  'rua',
  'avenida',
  'alameda',
  'praca',
  'travessa',
  'rodovia',
  'estrada',
  'largo',
  'beco',
  'viela',
  'via',
  'servidao',
]);

const STREET_TOKEN_EXPANSIONS: Readonly<Record<string, string>> = {
  pref: 'prefeito',
  pres: 'presidente',
  prof: 'professor',
  profa: 'professora',
  dr: 'doutor',
  dra: 'doutora',
  sr: 'senhor',
  sra: 'senhora',
  nsra: 'nossa senhora',
  pe: 'padre',
  sta: 'santa',
  sto: 'santo',
  cel: 'coronel',
  gal: 'general',
  gen: 'general',
  maj: 'major',
  cap: 'capitao',
  ten: 'tenente',
  sgt: 'sargento',
  sarg: 'sargento',
  dep: 'deputado',
  sen: 'senador',
  gov: 'governador',
  ver: 'vereador',
  eng: 'engenheiro',
  arq: 'arquiteto',
  mons: 'monsenhor',
  des: 'desembargador',
  com: 'comandante',
  brig: 'brigadeiro',
  alm: 'almirante',
  mal: 'marechal',
  visc: 'visconde',
};

const STREET_STOPWORDS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'a', 'o']);
const STREET_HONORIFICS = new Set([
  'prefeito',
  'presidente',
  'professor',
  'professora',
  'doutor',
  'doutora',
  'senhor',
  'senhora',
  'padre',
  'coronel',
  'general',
  'major',
  'capitao',
  'tenente',
  'sargento',
  'deputado',
  'senador',
  'governador',
  'vereador',
  'engenheiro',
  'arquiteto',
  'monsenhor',
  'desembargador',
  'comandante',
  'brigadeiro',
  'almirante',
  'marechal',
  'visconde',
  'dom',
]);

function stripAccentsLower(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[ºª°]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBasicText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function cleanZipDigits(zipCode: unknown): string {
  if (typeof zipCode !== 'string') return '';
  return zipCode.replace(/\D/g, '');
}

function formatOfficialAddressText(origin: OriginConfig): string {
  return `${origin.street}, nº ${origin.number} - ${origin.neighborhood}, ${origin.city} - ${origin.state}, ${origin.zip_code}`;
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isValidCoordinatePair(lat: number | null, lng: number | null): boolean {
  if (lat === null || lng === null) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (Math.abs(lat) < 1e-9 && Math.abs(lng) < 1e-9) return false;
  return true;
}

function isLegacyWrongCoords(lat: number, lng: number): boolean {
  return (
    Math.abs(lat - LEGACY_WRONG_ORIGIN.lat) < 1e-5 &&
    Math.abs(lng - LEGACY_WRONG_ORIGIN.lng) < 1e-5
  );
}

function toCentsBigInt(amount: number): bigint {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new Error(`Tarifa por km inválida: ${amount}`);
  }
  const fixed = amount.toFixed(2);
  const parts = fixed.split('.');
  const intPart = parts[0] ?? '0';
  const decPart = parts[1] ?? '00';
  return BigInt(intPart) * 100n + BigInt(decPart);
}

export function calculateShippingBreakdown(
  distanceMeters: number,
  pricePerKm: number = DEFAULT_PRICE_PER_KM,
): ShippingBreakdown {
  if (
    typeof distanceMeters !== 'number' ||
    !Number.isFinite(distanceMeters) ||
    distanceMeters < 0
  ) {
    throw new Error(`Distância em metros inválida: ${distanceMeters}`);
  }

  const roundedMeters = Math.round(distanceMeters);
  const metersBig = BigInt(roundedMeters);
  const pricePerKmCents = toCentsBigInt(pricePerKm);
  const cents = (metersBig * pricePerKmCents + 500n) / 1000n;
  const shippingCents = Number(cents);
  const shippingCost = Number((shippingCents / 100).toFixed(2));
  const distanceKm = Number((roundedMeters / 1000).toFixed(3));
  const normalizedPricePerKm = Number(pricePerKm.toFixed(2));

  return {
    distanceMeters: roundedMeters,
    distanceKm,
    pricePerKm: normalizedPricePerKm,
    shippingCost,
    shippingCents,
  };
}

export function calculateShippingFromMeters(
  distanceMeters: number,
  pricePerKm: number = DEFAULT_PRICE_PER_KM,
): number {
  return calculateShippingBreakdown(distanceMeters, pricePerKm).shippingCost;
}

function parseSettingsObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function resolveOfficialOriginAndTariff(
  settingsRows:
    | ReadonlyArray<SettingsRowInput>
    | Readonly<Record<string, unknown>>
    | null
    | undefined,
): ResolvedOriginAndTariff {
  const settingsMap = new Map<string, unknown>();

  if (Array.isArray(settingsRows)) {
    for (const row of settingsRows) {
      if (row && typeof row.key === 'string') {
        settingsMap.set(row.key, row.value);
      }
    }
  } else if (settingsRows && typeof settingsRows === 'object') {
    for (const [k, v] of Object.entries(settingsRows)) {
      settingsMap.set(k, v);
    }
  }

  const deliverySettings = parseSettingsObject(settingsMap.get('delivery_settings'));
  const rawPickupValue = settingsMap.get('pickup_address');
  const pickupObj = parseSettingsObject(rawPickupValue);

  const deliveryEnabled =
    deliverySettings && typeof deliverySettings.delivery_enabled === 'boolean'
      ? deliverySettings.delivery_enabled
      : true;

  const pickupEnabled =
    deliverySettings && typeof deliverySettings.pickup_enabled === 'boolean'
      ? deliverySettings.pickup_enabled
      : true;

  const pricingMode =
    deliverySettings &&
    typeof deliverySettings.pricing_mode === 'string' &&
    deliverySettings.pricing_mode.trim().length > 0
      ? deliverySettings.pricing_mode.trim()
      : 'per_km';

  const parsedTariff = deliverySettings
    ? parseFiniteNumber(deliverySettings.price_per_km)
    : null;
  const pricePerKm =
    parsedTariff !== null && parsedTariff >= 0
      ? Number(parsedTariff.toFixed(2))
      : DEFAULT_PRICE_PER_KM;

  let resolvedLat = OFFICIAL_ORIGIN.lat;
  let resolvedLng = OFFICIAL_ORIGIN.lng;
  let resolvedSource = OFFICIAL_ORIGIN.coords_source;

  const dsLat = deliverySettings ? parseFiniteNumber(deliverySettings.origin_lat) : null;
  const dsLng = deliverySettings ? parseFiniteNumber(deliverySettings.origin_lng) : null;
  const dsSource =
    deliverySettings && typeof deliverySettings.coords_source === 'string'
      ? deliverySettings.coords_source.trim().toLowerCase()
      : '';

  const paLat = pickupObj ? parseFiniteNumber(pickupObj.lat) : null;
  const paLng = pickupObj ? parseFiniteNumber(pickupObj.lng) : null;
  const paSource =
    pickupObj && typeof pickupObj.coords_source === 'string'
      ? pickupObj.coords_source.trim().toLowerCase()
      : '';

  if (dsLat !== null && dsLng !== null) {
    if (
      dsSource === 'manual' &&
      isValidCoordinatePair(dsLat, dsLng) &&
      !isLegacyWrongCoords(dsLat, dsLng)
    ) {
      resolvedLat = dsLat;
      resolvedLng = dsLng;
      resolvedSource = 'manual';
    }
  } else if (paLat !== null && paLng !== null) {
    if (
      paSource === 'manual' &&
      isValidCoordinatePair(paLat, paLng) &&
      !isLegacyWrongCoords(paLat, paLng)
    ) {
      resolvedLat = paLat;
      resolvedLng = paLng;
      resolvedSource = 'manual';
    }
  }

  const strOrDefault = (val: unknown, fallback: string): string =>
    typeof val === 'string' && val.trim().length > 0 ? val.trim() : fallback;

  const origin: OriginConfig = {
    street: strOrDefault(pickupObj?.street, OFFICIAL_ORIGIN.street),
    number: strOrDefault(pickupObj?.number, OFFICIAL_ORIGIN.number),
    neighborhood: strOrDefault(pickupObj?.neighborhood, OFFICIAL_ORIGIN.neighborhood),
    city: strOrDefault(pickupObj?.city, OFFICIAL_ORIGIN.city),
    state: normalizeBrazilianState(strOrDefault(pickupObj?.state, OFFICIAL_ORIGIN.state)) ??
      OFFICIAL_ORIGIN.state,
    zip_code: strOrDefault(pickupObj?.zip_code, OFFICIAL_ORIGIN.zip_code),
    lat: resolvedLat,
    lng: resolvedLng,
    coords_source: resolvedSource,
  };

  let pickupAddressText = formatOfficialAddressText(origin);
  if (
    deliverySettings &&
    typeof deliverySettings.pickup_address === 'string' &&
    deliverySettings.pickup_address.trim().length > 0
  ) {
    pickupAddressText = deliverySettings.pickup_address.trim();
  } else if (
    deliverySettings &&
    typeof deliverySettings.origin_address === 'string' &&
    deliverySettings.origin_address.trim().length > 0
  ) {
    pickupAddressText = deliverySettings.origin_address.trim();
  } else if (typeof rawPickupValue === 'string' && rawPickupValue.trim().length > 0 && !pickupObj) {
    pickupAddressText = rawPickupValue.trim();
  }

  return {
    origin,
    pricePerKm,
    pricingMode,
    deliveryEnabled,
    pickupEnabled,
    pickupAddressText,
  };
}

export function normalizeBrazilianState(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = stripAccentsLower(raw);
  if (!cleaned) return null;

  if (cleaned.startsWith('br ')) {
    cleaned = cleaned.slice(3).trim();
  }

  const upper = cleaned.toUpperCase();
  if (upper.length === 2 && upper in BRAZILIAN_STATES) {
    return upper;
  }

  if (cleaned in STATE_NAME_TO_UF) {
    return STATE_NAME_TO_UF[cleaned] ?? null;
  }

  return null;
}

export function normalizeStreetName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const basic = stripAccentsLower(raw);
  if (!basic) return '';

  const rawTokens = basic.split(' ').filter(Boolean);
  const expanded: string[] = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i] ?? '';
    if (i === 0 && token in STREET_TYPE_EXPANSIONS) {
      expanded.push(STREET_TYPE_EXPANSIONS[token] ?? token);
      continue;
    }
    if (token === 'n' && rawTokens[i + 1] === 'sra') {
      expanded.push('nossa', 'senhora');
      i += 1;
      continue;
    }
    if (token in STREET_TOKEN_EXPANSIONS) {
      const replacement = STREET_TOKEN_EXPANSIONS[token] ?? token;
      for (const part of replacement.split(' ')) {
        if (part) expanded.push(part);
      }
      continue;
    }
    expanded.push(token);
  }

  return expanded.join(' ');
}

function splitStreetParts(normalizedStreet: string): {
  streetType: string | null;
  coreTokens: string[];
} {
  const tokens = normalizedStreet.split(' ').filter(Boolean);
  if (tokens.length === 0) {
    return { streetType: null, coreTokens: [] };
  }

  let streetType: string | null = null;
  let rest = tokens;

  const first = tokens[0] ?? '';
  if (STREET_TYPE_SET.has(first)) {
    streetType = first;
    rest = tokens.slice(1);
  }

  const coreTokens = rest.filter((t) => !STREET_STOPWORDS.has(t));
  return { streetType, coreTokens };
}

export function areStreetsCompatible(inputStreet: unknown, candidateStreet: unknown): boolean {
  const normA = normalizeStreetName(inputStreet);
  const normB = normalizeStreetName(candidateStreet);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const partsA = splitStreetParts(normA);
  const partsB = splitStreetParts(normB);

  if (partsA.streetType && partsB.streetType && partsA.streetType !== partsB.streetType) {
    return false;
  }

  if (partsA.coreTokens.length === 0 || partsB.coreTokens.length === 0) {
    return false;
  }

  if (partsA.coreTokens.join(' ') === partsB.coreTokens.join(' ')) {
    return true;
  }

  const honTokensA = partsA.coreTokens.filter((t) => STREET_HONORIFICS.has(t));
  const honTokensB = partsB.coreTokens.filter((t) => STREET_HONORIFICS.has(t));
  if (
    honTokensA.length > 0 &&
    honTokensB.length > 0 &&
    honTokensA.join(' ') !== honTokensB.join(' ')
  ) {
    return false;
  }

  const stripHon = (tokens: string[]) => {
    const filtered = tokens.filter((t) => !STREET_HONORIFICS.has(t));
    return filtered.length > 0 ? filtered : tokens;
  };

  const honA = stripHon(partsA.coreTokens);
  const honB = stripHon(partsB.coreTokens);

  // Ensure any Arabic or Roman numeral tokens (e.g. BR-040 vs BR-381, Pedro I vs Pedro II) match
  const isNumeralToken = (t: string) =>
    /^\d+$/.test(t) || /^(?:i|ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii|xiii|xiv|xv|xx)$/i.test(t);
  const numsA = honA.filter(isNumeralToken);
  const numsB = honB.filter(isNumeralToken);
  if (numsA.join(',') !== numsB.join(',')) {
    return false;
  }

  if (honA.join(' ') === honB.join(' ')) {
    return true;
  }

  const [shorter, longer] = honA.length <= honB.length ? [honA, honB] : [honB, honA];
  if (shorter.length < 2) {
    return false;
  }

  const longerSet = new Set(longer);
  const allShorterPresent = shorter.every((t) => longerSet.has(t));
  if (!allShorterPresent) {
    return false;
  }

  return shorter.length / longer.length >= 0.6;
}

export function areCitiesCompatible(inputCity: unknown, candidateCity: unknown): boolean {
  const clean = (val: unknown): string => {
    if (typeof val !== 'string') return '';
    let s = stripAccentsLower(val);
    const parts = s.split(' ');
    if (parts.length > 1) {
      const last = parts[parts.length - 1] ?? '';
      if (last.length === 2 && last.toUpperCase() in BRAZILIAN_STATES) {
        s = parts.slice(0, -1).join(' ');
      }
    }
    return s;
  };

  const normA = clean(inputCity);
  const normB = clean(candidateCity);
  return normA.length > 0 && normA === normB;
}

interface ParsedHouseNumber {
  num: number;
  suffix: string;
}

function parseSingleHouseNumber(raw: unknown): ParsedHouseNumber | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw).trim().toUpperCase();
  if (!text) return null;

  const match = text.match(/(\d+)\s*[-/]?\s*([A-Z])?(?:\s|$)/);
  if (!match || !match[1]) return null;
  const num = Number.parseInt(match[1], 10);
  if (!Number.isFinite(num) || num <= 0) return null;
  const suffix = match[2] ?? '';
  return { num, suffix };
}

function parseNumericRange(raw: unknown): { min: number; max: number } | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(\d+)[A-Za-z]?\s*(?:-|a|ate|\.\.)\s*(\d+)[A-Za-z]?$/i);
  if (!match || !match[1] || !match[2]) return null;
  const a = Number.parseInt(match[1], 10);
  const b = Number.parseInt(match[2], 10);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

function houseNumberMatchesCandidateString(
  input: ParsedHouseNumber,
  candidateRaw: unknown,
): boolean {
  if (typeof candidateRaw !== 'string' && typeof candidateRaw !== 'number') return false;
  const parts = String(candidateRaw)
    .split(/[;,/]/)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const part of parts) {
    const range = parseNumericRange(part);
    if (range) {
      if (input.num >= range.min && input.num <= range.max) {
        return true;
      }
      continue;
    }

    const parsed = parseSingleHouseNumber(part);
    if (!parsed) continue;
    if (parsed.num !== input.num) continue;
    if (input.suffix && parsed.suffix && input.suffix !== parsed.suffix) {
      continue;
    }
    return true;
  }

  return false;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const propVal = obj[key];
    if (propVal !== undefined) {
      sorted[key] = canonicalizeValue(propVal);
    }
  }
  return sorted;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeAddressFingerprint(
  addr: ShippingAddressInput,
): Promise<string> {
  const canonical = {
    street: normalizeBasicText(addr.street),
    number: normalizeBasicText(addr.number),
    neighborhood: normalizeBasicText(addr.neighborhood),
    city: normalizeBasicText(addr.city),
    state: normalizeBrazilianState(addr.state) ?? normalizeBasicText(addr.state),
    zip_code: cleanZipDigits(addr.zip_code),
  };
  return sha256Hex(JSON.stringify(canonicalizeValue(canonical)));
}

export async function computeOriginFingerprint(
  origin: Pick<OriginConfig, 'lat' | 'lng'>,
): Promise<string> {
  const lat = parseFiniteNumber(origin?.lat);
  const lng = parseFiniteNumber(origin?.lng);
  if (!isValidCoordinatePair(lat, lng)) {
    throw new Error('Coordenadas de origem inválidas para fingerprint.');
  }
  const canonical = {
    lat: lat!.toFixed(6),
    lng: lng!.toFixed(6),
  };
  return sha256Hex(JSON.stringify(canonical));
}

export async function computeOrderPayloadHash(payload: unknown): Promise<string> {
  const canonical = canonicalizeValue(payload);
  return sha256Hex(JSON.stringify(canonical));
}

function buildGeocodeQuery(address: ShippingAddressInput): string {
  const zipDigits = cleanZipDigits(address.zip_code);
  const formattedZip =
    zipDigits.length === 8 ? `${zipDigits.slice(0, 5)}-${zipDigits.slice(5)}` : zipDigits;
  const stateUf = normalizeBrazilianState(address.state) ?? address.state.trim();
  const streetAndNumber = [address.street.trim(), address.number.trim()]
    .filter(Boolean)
    .join(', ');

  return [
    streetAndNumber,
    address.neighborhood.trim(),
    address.city.trim(),
    stateUf,
    formattedZip,
    'Brasil',
  ]
    .filter(Boolean)
    .join(', ');
}

interface FetchJsonResult {
  kind: 'ok' | 'unavailable';
  status?: number;
  data?: unknown;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<FetchJsonResult> {
  const controller = new AbortController();
  const timerId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      return { kind: 'unavailable', status: response.status };
    }

    const text = await response.text();
    try {
      const data = JSON.parse(text);
      return { kind: 'ok', status: response.status, data };
    } catch {
      return { kind: 'unavailable', status: response.status };
    }
  } catch {
    return { kind: 'unavailable' };
  } finally {
    clearTimeout(timerId);
  }
}

interface TomTomResultRecord {
  type?: unknown;
  position?: { lat?: unknown; lon?: unknown };
  address?: {
    streetNumber?: unknown;
    streetName?: unknown;
    municipality?: unknown;
    municipalitySubdivision?: unknown;
    localName?: unknown;
    postalCode?: unknown;
    extendedPostalCode?: unknown;
    countrySubdivisionCode?: unknown;
    countrySubdivision?: unknown;
    countrySubdivisionName?: unknown;
  };
  addressRanges?: {
    rangeLeft?: unknown;
    rangeRight?: unknown;
  };
}

function computeCandidateLocalityScore(
  address: ShippingAddressInput,
  candidatePostals: ReadonlyArray<unknown>,
  candidateNeighborhoods: ReadonlyArray<unknown>,
): number {
  let score = 0;

  const inputZip = cleanZipDigits(address.zip_code);
  if (inputZip.length >= 5) {
    let bestZipScore = 0;
    for (const rawPostal of candidatePostals) {
      if (typeof rawPostal !== 'string' && typeof rawPostal !== 'number') continue;
      for (const token of String(rawPostal).split(/[,;\s]+/)) {
        const candDigits = cleanZipDigits(token);
        if (!candDigits) continue;
        if (inputZip.length === 8 && candDigits === inputZip) {
          bestZipScore = Math.max(bestZipScore, 4);
        } else if (candDigits.length >= 5 && candDigits.slice(0, 5) === inputZip.slice(0, 5)) {
          bestZipScore = Math.max(bestZipScore, 2);
        }
      }
    }
    score += bestZipScore;
  }

  const normInputNeigh = stripAccentsLower(address.neighborhood ?? '');
  if (normInputNeigh.length >= 3) {
    for (const rawNeigh of candidateNeighborhoods) {
      if (typeof rawNeigh !== 'string') continue;
      const normCand = stripAccentsLower(rawNeigh);
      if (normCand.length < 3) continue;
      if (
        normCand === normInputNeigh ||
        normCand.includes(normInputNeigh) ||
        normInputNeigh.includes(normCand)
      ) {
        score += 1;
        break;
      }
    }
  }

  return score;
}

function isCompatibleTomTomResult(
  item: TomTomResultRecord,
  address: ShippingAddressInput,
  inputNumber: ParsedHouseNumber,
  inputStateUf: string,
): {
  matched: boolean;
  type: 'Point Address' | 'Address Range';
  lat: number;
  lng: number;
  localityScore: number;
} | null {
  if (!item || typeof item !== 'object') return null;
  const resultType = item.type;
  if (resultType !== 'Point Address' && resultType !== 'Address Range') {
    return null;
  }

  const lat = parseFiniteNumber(item.position?.lat);
  const lng = parseFiniteNumber(item.position?.lon);
  if (!isValidCoordinatePair(lat, lng)) return null;

  const addr = item.address;
  if (!addr || typeof addr !== 'object') return null;

  const candidateState =
    normalizeBrazilianState(addr.countrySubdivisionCode) ??
    normalizeBrazilianState(addr.countrySubdivision) ??
    normalizeBrazilianState(addr.countrySubdivisionName);
  if (!candidateState || candidateState !== inputStateUf) {
    return null;
  }

  const candidateCity =
    typeof addr.municipality === 'string' && addr.municipality.trim()
      ? addr.municipality
      : addr.localName;
  if (!areCitiesCompatible(address.city, candidateCity)) {
    return null;
  }

  if (!areStreetsCompatible(address.street, addr.streetName)) {
    return null;
  }

  const localityScore = computeCandidateLocalityScore(
    address,
    [addr.extendedPostalCode, addr.postalCode],
    [addr.municipalitySubdivision],
  );

  if (resultType === 'Point Address') {
    if (!houseNumberMatchesCandidateString(inputNumber, addr.streetNumber)) {
      return null;
    }
    return { matched: true, type: 'Point Address', lat: lat!, lng: lng!, localityScore };
  }

  // Address Range
  const streetNumRaw = addr.streetNumber;
  const streetNumRange = parseNumericRange(streetNumRaw);
  const leftRange = parseNumericRange(item.addressRanges?.rangeLeft);
  const rightRange = parseNumericRange(item.addressRanges?.rangeRight);

  if (streetNumRaw !== undefined && streetNumRaw !== null && String(streetNumRaw).trim() !== '') {
    if (streetNumRange) {
      if (inputNumber.num < streetNumRange.min || inputNumber.num > streetNumRange.max) {
        return null;
      }
      return { matched: true, type: 'Address Range', lat: lat!, lng: lng!, localityScore };
    }
    if (!houseNumberMatchesCandidateString(inputNumber, streetNumRaw)) {
      return null;
    }
    return { matched: true, type: 'Address Range', lat: lat!, lng: lng!, localityScore };
  }

  const inLeft =
    leftRange !== null && inputNumber.num >= leftRange.min && inputNumber.num <= leftRange.max;
  const inRight =
    rightRange !== null && inputNumber.num >= rightRange.min && inputNumber.num <= rightRange.max;

  if (!inLeft && !inRight) {
    return null;
  }

  return { matched: true, type: 'Address Range', lat: lat!, lng: lng!, localityScore };
}

interface GeoapifyResultRecord {
  result_type?: unknown;
  housenumber?: unknown;
  street?: unknown;
  suburb?: unknown;
  neighbourhood?: unknown;
  district?: unknown;
  postcode?: unknown;
  city?: unknown;
  town?: unknown;
  village?: unknown;
  municipality?: unknown;
  state_code?: unknown;
  state?: unknown;
  lat?: unknown;
  lon?: unknown;
}

function isCompatibleGeoapifyResult(
  item: GeoapifyResultRecord,
  address: ShippingAddressInput,
  inputNumber: ParsedHouseNumber,
  inputStateUf: string,
): {
  matched: boolean;
  resultType: 'building' | 'amenity';
  lat: number;
  lng: number;
  localityScore: number;
} | null {
  if (!item || typeof item !== 'object') return null;
  const resultType = item.result_type;
  if (resultType !== 'building' && resultType !== 'amenity') {
    return null;
  }

  const lat = parseFiniteNumber(item.lat);
  const lng = parseFiniteNumber(item.lon);
  if (!isValidCoordinatePair(lat, lng)) return null;

  const candidateState =
    normalizeBrazilianState(item.state_code) ?? normalizeBrazilianState(item.state);
  if (!candidateState || candidateState !== inputStateUf) {
    return null;
  }

  const candidateCity =
    (typeof item.city === 'string' && item.city.trim() ? item.city : null) ??
    (typeof item.town === 'string' && item.town.trim() ? item.town : null) ??
    (typeof item.village === 'string' && item.village.trim() ? item.village : null) ??
    (typeof item.municipality === 'string' && item.municipality.trim()
      ? item.municipality
      : null);

  if (!areCitiesCompatible(address.city, candidateCity)) {
    return null;
  }

  if (!areStreetsCompatible(address.street, item.street)) {
    return null;
  }

  if (!houseNumberMatchesCandidateString(inputNumber, item.housenumber)) {
    return null;
  }

  const localityScore = computeCandidateLocalityScore(
    address,
    [item.postcode],
    [item.suburb, item.neighbourhood, item.district],
  );

  return { matched: true, resultType, lat: lat!, lng: lng!, localityScore };
}

type ProviderOutcome =
  | { status: 'matched'; distanceMeters: number }
  | { status: 'not_found' }
  | { status: 'unavailable' };

async function tryTomTom(
  address: ShippingAddressInput,
  origin: { lat: number; lng: number },
  inputNumber: ParsedHouseNumber,
  inputStateUf: string,
  apiKey: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<ProviderOutcome> {
  const query = buildGeocodeQuery(address);
  const geocodeUrl = new URL(
    `https://api.tomtom.com/search/2/geocode/${encodeURIComponent(query)}.json`,
  );
  geocodeUrl.searchParams.set('key', apiKey);
  geocodeUrl.searchParams.set('countrySet', 'BR');
  geocodeUrl.searchParams.set('limit', '5');
  geocodeUrl.searchParams.set('language', 'pt-BR');
  geocodeUrl.searchParams.set('lat', String(origin.lat));
  geocodeUrl.searchParams.set('lon', String(origin.lng));

  const geoRes = await fetchJsonWithTimeout(geocodeUrl.toString(), fetchImpl, timeoutMs);
  if (geoRes.kind !== 'ok') {
    return { status: 'unavailable' };
  }

  const rawResults = (geoRes.data as { results?: unknown } | null)?.results;
  if (!Array.isArray(rawResults) || rawResults.length === 0) {
    return { status: 'not_found' };
  }

  let bestMatch: {
    type: 'Point Address' | 'Address Range';
    lat: number;
    lng: number;
    localityScore: number;
  } | null = null;

  for (const item of rawResults) {
    const candidate = isCompatibleTomTomResult(
      item as TomTomResultRecord,
      address,
      inputNumber,
      inputStateUf,
    );
    if (!candidate) continue;
    if (!bestMatch) {
      bestMatch = candidate;
      continue;
    }
    const candRank = candidate.type === 'Point Address' ? 2 : 1;
    const bestRank = bestMatch.type === 'Point Address' ? 2 : 1;
    if (
      candRank > bestRank ||
      (candRank === bestRank && candidate.localityScore > bestMatch.localityScore)
    ) {
      bestMatch = candidate;
    }
  }

  if (!bestMatch) {
    return { status: 'not_found' };
  }

  const routeUrl = new URL(
    `https://api.tomtom.com/routing/1/calculateRoute/${origin.lat},${origin.lng}:${bestMatch.lat},${bestMatch.lng}/json`,
  );
  routeUrl.searchParams.set('key', apiKey);
  routeUrl.searchParams.set('travelMode', 'car');
  routeUrl.searchParams.set('routeType', 'fastest');
  routeUrl.searchParams.set('traffic', 'false');

  const routeRes = await fetchJsonWithTimeout(routeUrl.toString(), fetchImpl, timeoutMs);
  if (routeRes.kind !== 'ok') {
    return { status: 'unavailable' };
  }

  const routes = (routeRes.data as { routes?: unknown } | null)?.routes;
  const firstRoute = Array.isArray(routes)
    ? (routes[0] as { summary?: { lengthInMeters?: unknown } } | undefined)
    : undefined;
  const lengthInMeters = parseFiniteNumber(firstRoute?.summary?.lengthInMeters);

  if (lengthInMeters === null || lengthInMeters < 0) {
    return { status: 'unavailable' };
  }

  return { status: 'matched', distanceMeters: Math.round(lengthInMeters) };
}

async function tryGeoapify(
  address: ShippingAddressInput,
  origin: { lat: number; lng: number },
  inputNumber: ParsedHouseNumber,
  inputStateUf: string,
  apiKey: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<ProviderOutcome> {
  const query = buildGeocodeQuery(address);
  const geocodeUrl = new URL('https://api.geoapify.com/v1/geocode/search');
  geocodeUrl.searchParams.set('text', query);
  geocodeUrl.searchParams.set('filter', 'countrycode:br');
  geocodeUrl.searchParams.set('bias', `proximity:${origin.lng},${origin.lat}`);
  geocodeUrl.searchParams.set('format', 'json');
  geocodeUrl.searchParams.set('limit', '5');
  geocodeUrl.searchParams.set('lang', 'pt');
  geocodeUrl.searchParams.set('apiKey', apiKey);

  const geoRes = await fetchJsonWithTimeout(geocodeUrl.toString(), fetchImpl, timeoutMs);
  if (geoRes.kind !== 'ok') {
    return { status: 'unavailable' };
  }

  const rawResults = (geoRes.data as { results?: unknown } | null)?.results;
  if (!Array.isArray(rawResults) || rawResults.length === 0) {
    return { status: 'not_found' };
  }

  let bestMatch: {
    resultType: 'building' | 'amenity';
    lat: number;
    lng: number;
    localityScore: number;
  } | null = null;
  for (const item of rawResults) {
    const candidate = isCompatibleGeoapifyResult(
      item as GeoapifyResultRecord,
      address,
      inputNumber,
      inputStateUf,
    );
    if (!candidate) continue;
    if (!bestMatch) {
      bestMatch = candidate;
      continue;
    }
    const candRank = candidate.resultType === 'building' ? 2 : 1;
    const bestRank = bestMatch.resultType === 'building' ? 2 : 1;
    if (
      candRank > bestRank ||
      (candRank === bestRank && candidate.localityScore > bestMatch.localityScore)
    ) {
      bestMatch = candidate;
    }
  }

  if (!bestMatch) {
    return { status: 'not_found' };
  }

  const routeUrl = new URL('https://api.geoapify.com/v1/routing');
  routeUrl.searchParams.set(
    'waypoints',
    `${origin.lat},${origin.lng}|${bestMatch.lat},${bestMatch.lng}`,
  );
  routeUrl.searchParams.set('mode', 'drive');
  routeUrl.searchParams.set('type', 'balanced');
  routeUrl.searchParams.set('traffic', 'free_flow');
  routeUrl.searchParams.set('apiKey', apiKey);

  const routeRes = await fetchJsonWithTimeout(routeUrl.toString(), fetchImpl, timeoutMs);
  if (routeRes.kind !== 'ok') {
    return { status: 'unavailable' };
  }

  const features = (routeRes.data as { features?: unknown } | null)?.features;
  const firstFeature = Array.isArray(features)
    ? (features[0] as { properties?: { distance?: unknown } } | undefined)
    : undefined;
  const distanceMeters = parseFiniteNumber(firstFeature?.properties?.distance);

  if (distanceMeters === null || distanceMeters < 0) {
    return { status: 'unavailable' };
  }

  return { status: 'matched', distanceMeters: Math.round(distanceMeters) };
}

export async function calculateShippingQuote(
  params: CalculateShippingQuoteParams,
): Promise<ShippingQuoteCalculationResult> {
  const {
    address,
    origin = OFFICIAL_ORIGIN,
    pricePerKm = DEFAULT_PRICE_PER_KM,
    tomtomApiKey,
    geoapifyApiKey,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = params;

  const cleanTomtomKey = typeof tomtomApiKey === 'string' ? tomtomApiKey.trim() : '';
  const cleanGeoapifyKey = typeof geoapifyApiKey === 'string' ? geoapifyApiKey.trim() : '';

  if (!cleanTomtomKey && !cleanGeoapifyKey) {
    throw new ShippingError(
      'SHIPPING_CONFIG_ERROR',
      503,
      'Serviço de cálculo de frete não configurado no servidor.',
    );
  }

  const originLat = parseFiniteNumber(origin?.lat);
  const originLng = parseFiniteNumber(origin?.lng);
  if (!isValidCoordinatePair(originLat, originLng)) {
    throw new ShippingError(
      'SHIPPING_CONFIG_ERROR',
      503,
      'Coordenadas de origem do estabelecimento inválidas.',
    );
  }

  const inputStateUf = normalizeBrazilianState(address.state);
  const inputNumber = parseSingleHouseNumber(address.number);
  if (
    !inputStateUf ||
    !inputNumber ||
    !normalizeStreetName(address.street) ||
    !stripAccentsLower(address.city)
  ) {
    throw new ShippingError(
      'ADDRESS_NOT_FOUND',
      422,
      'Não foi possível localizar o endereço com precisão. Confira a rua, número, bairro e CEP e tente novamente.',
    );
  }

  const normalizedOrigin = { lat: originLat!, lng: originLng! };
  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_TIMEOUT_MS;

  let tomtomOutcome: ProviderOutcome | null = null;
  if (cleanTomtomKey) {
    tomtomOutcome = await tryTomTom(
      address,
      normalizedOrigin,
      inputNumber,
      inputStateUf,
      cleanTomtomKey,
      fetchImpl,
      safeTimeoutMs,
    );

    if (tomtomOutcome.status === 'matched') {
      assertWithinDeliveryArea(tomtomOutcome.distanceMeters);
      const breakdown = calculateShippingBreakdown(tomtomOutcome.distanceMeters, pricePerKm);
      return {
        provider: 'tomtom',
        distanceMeters: breakdown.distanceMeters,
        distanceKm: breakdown.distanceKm,
        pricePerKm: breakdown.pricePerKm,
        shippingCost: breakdown.shippingCost,
      };
    }
  }

  let geoapifyOutcome: ProviderOutcome | null = null;
  if (cleanGeoapifyKey) {
    geoapifyOutcome = await tryGeoapify(
      address,
      normalizedOrigin,
      inputNumber,
      inputStateUf,
      cleanGeoapifyKey,
      fetchImpl,
      safeTimeoutMs,
    );

    if (geoapifyOutcome.status === 'matched') {
      assertWithinDeliveryArea(geoapifyOutcome.distanceMeters);
      const breakdown = calculateShippingBreakdown(geoapifyOutcome.distanceMeters, pricePerKm);
      return {
        provider: 'geoapify',
        distanceMeters: breakdown.distanceMeters,
        distanceKm: breakdown.distanceKm,
        pricePerKm: breakdown.pricePerKm,
        shippingCost: breakdown.shippingCost,
      };
    }
  }

  const anyUnavailable =
    tomtomOutcome?.status === 'unavailable' || geoapifyOutcome?.status === 'unavailable';

  if (anyUnavailable) {
    throw new ShippingError(
      'SHIPPING_UNAVAILABLE',
      503,
      'Não foi possível calcular o frete no momento. Tente novamente em alguns instantes.',
    );
  }

  throw new ShippingError(
    'ADDRESS_NOT_FOUND',
    422,
    'Não foi possível localizar o endereço com precisão. Confira a rua, número, bairro e CEP e tente novamente.',
  );
}
