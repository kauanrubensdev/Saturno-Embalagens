import { corsHeaders } from '../_shared/cors.ts';
import {
  calculateShippingQuote, resolveOfficialOriginAndTariff, ShippingError,
  type FetchLike, type SettingsRowInput,
} from '../_shared/shipping.ts';

interface Dependencies {
  settings: () => Promise<SettingsRowInput[]>;
  tomtomApiKey: string;
  geoapifyApiKey: string;
  fetchImpl: FetchLike;
}

function reply(data: object, status = 200) {
  return Response.json(data, { status, headers: { ...corsHeaders, 'Cache-Control': 'no-store' } });
}

// Short-lived, per-worker throttle. No address or route data is cached.
export function buildEstimator(deps: Dependencies) {
  let until = 0;
  let total = 0;
  const hits = new Map<string, number>();
  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return reply({ code: 'METHOD' }, 405);
    if (!req.headers.get('content-type')?.startsWith('application/json')) return reply({ code: 'INVALID' }, 415);
    const now = Date.now();
    if (now >= until) {
      hits.clear();
      total = 0;
      until = now + 60000;
    }
    const client = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const used = hits.get(client) ?? 0;
    if (used >= 10 || total >= 100) return reply({ code: 'RATE_LIMIT' }, 429);
    hits.set(client, used + 1);
    total++;
    if (Number(req.headers.get('content-length')) > 256) return reply({ code: 'INVALID' }, 413);
    const body = await req.json().catch(() => null);
    const cep = body?.cep;
    const number = body?.number;
    if (typeof cep !== 'string' || !/^\d{8}$/.test(cep) ||
        typeof number !== 'string' || !/^[1-9]\d{0,6}[A-Za-z]?$/.test(number)) {
      return reply({ code: 'INVALID' }, 400);
    }
    try {
      const rows = await deps.settings();
      if (!rows.some(row => row.key === 'delivery_settings')) throw new Error('Missing settings');
      const config = resolveOfficialOriginAndTariff(rows);
      if (!config.deliveryEnabled) return reply({ code: 'DELIVERY_DISABLED' }, 422);
      const res = await deps.fetchImpl('https://viacep.com.br/ws/' + cep + '/json/', {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error('CEP service unavailable');
      const place = await res.json();
      if (place.erro || place.cep?.replace(/\D/g, '') !== cep) return reply({ code: 'CEP_UNKNOWN' }, 422);
      if (!place.logradouro?.trim() || !place.localidade || !place.uf) {
        return reply({ code: 'CEP_GENERIC' }, 422);
      }
      const address = {
        street: place.logradouro.trim(), number, neighborhood: place.bairro || '',
        city: place.localidade, state: place.uf, zip_code: cep,
      };
      const quote = await calculateShippingQuote({
        address, origin: config.origin, pricePerKm: config.pricePerKm,
        tomtomApiKey: deps.tomtomApiKey, geoapifyApiKey: deps.geoapifyApiKey, fetchImpl: deps.fetchImpl,
      });
      return reply({
        location: address.street + ', ' + number + ' · ' + address.city + '/' + address.state,
        distance_meters: quote.distanceMeters, shipping_cost: quote.shippingCost,
      });
    } catch (error) {
      if (error instanceof ShippingError && (error.code === 'ADDRESS_NOT_FOUND' || error.code === 'OUTSIDE_DELIVERY_AREA')) {
        return reply({ code: error.code }, 422);
      }
      return reply({ code: 'UNAVAILABLE' }, 503);
    }
  };
}
