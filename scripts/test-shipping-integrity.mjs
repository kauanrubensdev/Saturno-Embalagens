/**
 * Integrity & Regression Test Suite for Km-Based Shipping & Atomic Checkout
 *
 * Uses Node.js 24 native ESM + node:test + node:assert/strict and imports
 * `../supabase/functions/_shared/shipping.ts` directly.
 *
 * Structure:
 *   Suite 1: Real functions from supabase/functions/_shared/shipping.ts
 *   Suite 2: Local in-memory transactional simulator (explicitly complements
 *            scripts/test-postgres-rpc.sql; does not replace real PostgreSQL execution)
 *   Suite 3: Static SQL audit of supabase/migrations/20261222140000_km_based_shipping.sql
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BRAZILIAN_STATES,
  DEFAULT_PRICE_PER_KM,
  LEGACY_WRONG_ORIGIN,
  OFFICIAL_ORIGIN,
  QUOTE_TTL_MINUTES,
  ShippingError,
  assertWithinDeliveryArea,
  MAX_DELIVERY_DISTANCE_METERS,
  areCitiesCompatible,
  areStreetsCompatible,
  calculateShippingBreakdown,
  calculateShippingFromMeters,
  calculateShippingQuote,
  computeAddressFingerprint,
  computeOrderPayloadHash,
  computeOriginFingerprint,
  normalizeBrazilianState,
  normalizeStreetName,
  resolveOfficialOriginAndTariff,
} from '../supabase/functions/_shared/shipping.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SAMPLE_ADDRESS = {
  street: 'Avenida Brasília',
  number: '1500',
  neighborhood: 'São Benedito',
  city: 'Santa Luzia',
  state: 'MG',
  zip_code: '33105-516',
};

function makeJsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeTomTomPointGeocode(overrides = {}) {
  return {
    results: [
      {
        type: 'Point Address',
        position: { lat: -19.79124, lon: -43.92198 },
        address: {
          streetName: 'Avenida Brasília',
          streetNumber: '1500',
          municipality: 'Santa Luzia',
          countrySubdivisionCode: 'MG',
          ...overrides.address,
        },
        ...overrides.item,
      },
    ],
  };
}

function makeTomTomRoute(lengthInMeters) {
  return {
    routes: [{ summary: { lengthInMeters } }],
  };
}

function makeGeoapifyBuildingGeocode(overrides = {}) {
  return {
    results: [
      {
        result_type: 'building',
        lat: -19.79138,
        lon: -43.92184,
        street: 'Avenida Brasília',
        housenumber: '1500',
        city: 'Santa Luzia',
        state_code: 'MG',
        ...overrides,
      },
    ],
  };
}

function makeGeoapifyRoute(distanceMeters) {
  return {
    features: [{ properties: { distance: distanceMeters } }],
  };
}

// =============================================================================
// SUITE 1: Real functions from supabase/functions/_shared/shipping.ts
// =============================================================================

describe('Suite 1 — _shared/shipping.ts core logic', () => {
  it('verifies all 8 mandatory monetary examples at R$ 1.70/km', () => {
    assert.equal(DEFAULT_PRICE_PER_KM, 1.7);
    const cases = [
      [1000, 1.7],
      [2000, 3.4],
      [2050, 3.49],
      [5000, 8.5],
      [10000, 17.0],
      [11000, 18.7],
      [20000, 34.0],
      [30000, 51.0],
    ];

    for (const [meters, expectedCost] of cases) {
      assert.equal(
        calculateShippingFromMeters(meters, 1.7),
        expectedCost,
        `Expected ${meters}m @ R$1.70/km to equal R$ ${expectedCost.toFixed(2)}`,
      );
    }
  });

  it('rounds half-up ONLY on final BRL cents (never rounding km up)', () => {
    // 1002m * 170 = 170340 -> +500 = 170840 / 1000 = 170 cents (R$ 1.70)
    assert.equal(calculateShippingFromMeters(1002, 1.7), 1.7);
    // 1003m * 170 = 170510 -> +500 = 171010 / 1000 = 171 cents (R$ 1.71)
    assert.equal(calculateShippingFromMeters(1003, 1.7), 1.71);
    // Exact half-cent boundary: 2050m * 170 = 348500 -> +500 = 349000 / 1000 = 349 cents (R$ 3.49)
    const breakdown = calculateShippingBreakdown(2050, 1.7);
    assert.equal(breakdown.distanceMeters, 2050);
    assert.equal(breakdown.distanceKm, 2.05);
    assert.equal(breakdown.shippingCents, 349);
    assert.equal(breakdown.shippingCost, 3.49);

    assert.equal(calculateShippingFromMeters(0, 1.7), 0);
    assert.throws(() => calculateShippingFromMeters(-1, 1.7));
    assert.throws(() => calculateShippingFromMeters(1000, -0.01));
  });

  it('preserves official origin, replaces legacy wrong coords, and preserves custom manual coords', () => {
    assert.equal(OFFICIAL_ORIGIN.lat, -19.780838);
    assert.equal(OFFICIAL_ORIGIN.lng, -43.936634);
    assert.equal(LEGACY_WRONG_ORIGIN.lat, -19.7595);
    assert.equal(LEGACY_WRONG_ORIGIN.lng, -43.8514);

    // 1. Legacy wrong coordinates must be replaced by OFFICIAL_ORIGIN
    const legacyFixed = resolveOfficialOriginAndTariff([
      {
        key: 'delivery_settings',
        value: {
          delivery_enabled: true,
          pickup_enabled: true,
          pricing_mode: 'per_km',
          price_per_km: 1.7,
          origin_lat: -19.7595,
          origin_lng: -43.8514,
          coords_source: 'manual',
        },
      },
    ]);
    assert.equal(legacyFixed.origin.lat, -19.780838);
    assert.equal(legacyFixed.origin.lng, -43.936634);
    assert.equal(legacyFixed.pricePerKm, 1.7);

    // 2. Missing coords fallback to OFFICIAL_ORIGIN
    const missingFixed = resolveOfficialOriginAndTariff([]);
    assert.equal(missingFixed.origin.lat, -19.780838);
    assert.equal(missingFixed.origin.lng, -43.936634);

    // 3. Custom manual coordinates distinct from legacy wrong coords MUST be preserved
    const customManual = resolveOfficialOriginAndTariff([
      {
        key: 'delivery_settings',
        value: {
          delivery_enabled: true,
          pickup_enabled: true,
          pricing_mode: 'per_km',
          price_per_km: 2.15,
          origin_lat: -19.801234,
          origin_lng: -43.945678,
          coords_source: 'manual',
        },
      },
    ]);
    assert.equal(customManual.origin.lat, -19.801234);
    assert.equal(customManual.origin.lng, -43.945678);
    assert.equal(customManual.origin.coords_source, 'manual');
    assert.equal(customManual.pricePerKm, 2.15);

    // 4. Non-manual coords must not override OFFICIAL_ORIGIN
    const nonManual = resolveOfficialOriginAndTariff([
      {
        key: 'delivery_settings',
        value: {
          origin_lat: -19.801234,
          origin_lng: -43.945678,
          coords_source: 'geocoded',
        },
      },
    ]);
    assert.equal(nonManual.origin.lat, -19.780838);
    assert.equal(nonManual.origin.lng, -43.936634);
  });

  it('normalizes all 27 Brazilian states, streets, and cities accurately', () => {
    assert.equal(Object.keys(BRAZILIAN_STATES).length, 27);
    assert.equal(normalizeBrazilianState('Minas Gerais'), 'MG');
    assert.equal(normalizeBrazilianState('BR-SP'), 'SP');
    assert.equal(normalizeBrazilianState('São Paulo'), 'SP');
    assert.equal(normalizeBrazilianState('Distrito Federal'), 'DF');
    assert.equal(normalizeBrazilianState('Unknown'), null);

    assert.equal(
      areStreetsCompatible('Av. Pref. Sebastião Fernandes', 'Avenida Prefeito Sebastião Fernandes'),
      true,
    );
    assert.equal(
      areStreetsCompatible('Rua Dom Pedro II', 'Rua Dom Pedro I'),
      false,
    );
    assert.equal(normalizeStreetName('R. Pe. Pedro Pinto'), 'rua padre pedro pinto');
    assert.equal(areCitiesCompatible('Belo Horizonte', 'Belo Horizonte MG'), true);
    assert.equal(areCitiesCompatible('Santa Luzia', 'Vespasiano'), false);
  });

  it('computes deterministic SHA-256 fingerprints and order payload hashes', async () => {
    const fp1 = await computeAddressFingerprint(SAMPLE_ADDRESS);
    const fp2 = await computeAddressFingerprint({
      street: '  avenida brasília ',
      number: '1500',
      neighborhood: 'SÃO BENEDITO',
      city: 'santa luzia',
      state: 'Minas Gerais',
      zip_code: '33105516',
    });
    assert.equal(fp1.length, 64);
    assert.equal(fp1, fp2);

    const fpChanged = await computeAddressFingerprint({ ...SAMPLE_ADDRESS, number: '1502' });
    assert.notEqual(fp1, fpChanged);

    const orig1 = await computeOriginFingerprint(OFFICIAL_ORIGIN);
    const orig2 = await computeOriginFingerprint({ lat: -19.780838, lng: -43.936634 });
    const origChanged = await computeOriginFingerprint({ lat: -19.780938, lng: -43.936634 });
    assert.equal(orig1, orig2);
    assert.notEqual(orig1, origChanged);

    const hashA = await computeOrderPayloadHash({ b: 2, a: [{ z: 1, x: 2 }] });
    const hashB = await computeOrderPayloadHash({ a: [{ x: 2, z: 1 }], b: 2 });
    assert.equal(hashA, hashB);
  });

  it('accepts TomTom Point Address and Address Range (within range) and verifies routing', async () => {
    const urlsCalled = [];
    const fetchMock = async (url) => {
      const s = String(url);
      urlsCalled.push(s);
      if (s.includes('api.tomtom.com/search/2/geocode')) {
        return makeJsonResponse(makeTomTomPointGeocode());
      }
      if (s.includes('api.tomtom.com/routing/1/calculateRoute')) {
        return makeJsonResponse(makeTomTomRoute(10000));
      }
      throw new Error(`Unexpected URL: ${s}`);
    };

    const result = await calculateShippingQuote({
      address: SAMPLE_ADDRESS,
      tomtomApiKey: 'tt-secret-key',
      geoapifyApiKey: 'geo-secret-key',
      fetchImpl: fetchMock,
    });

    assert.equal(result.provider, 'tomtom');
    assert.equal(result.distanceMeters, 10000);
    assert.equal(result.distanceKm, 10);
    assert.equal(result.shippingCost, 17);
    assert.equal(urlsCalled.length, 2);
    const parsedTomTomRoute = new URL(urlsCalled[1]);
    assert.equal(parsedTomTomRoute.searchParams.get('travelMode'), 'car');
    assert.equal(parsedTomTomRoute.searchParams.get('routeType'), 'fastest');
    assert.equal(parsedTomTomRoute.searchParams.get('traffic'), 'false');

    // Address Range within rangeLeft
    const rangeResult = await calculateShippingQuote({
      address: {
        street: 'Avenida Prefeito Sebastião Fernandes',
        number: '479',
        neighborhood: 'Centro',
        city: 'Vespasiano',
        state: 'MG',
        zip_code: '33200-322',
      },
      tomtomApiKey: 'tt-secret-key',
      geoapifyApiKey: 'geo-secret-key',
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('api.tomtom.com/search/2/geocode')) {
          return makeJsonResponse({
            results: [
              {
                type: 'Address Range',
                position: { lat: -19.69155, lon: -43.9235 },
                address: {
                  streetName: 'Avenida Prefeito Sebastião Fernandes',
                  municipality: 'Vespasiano',
                  countrySubdivision: 'Minas Gerais',
                },
                addressRanges: { rangeLeft: '401-499', rangeRight: '400-500' },
              },
            ],
          });
        }
        return makeJsonResponse(makeTomTomRoute(14120));
      },
    });
    assert.equal(rangeResult.provider, 'tomtom');
    assert.equal(rangeResult.shippingCost, 24);
  });

  it('falls back to Geoapify when TomTom returns imprecise Street or Cross Street', async () => {
    for (const impreciseType of ['Street', 'Cross Street']) {
      let geoRoutingUrl = '';
      const result = await calculateShippingQuote({
        address: SAMPLE_ADDRESS,
        tomtomApiKey: 'tt-secret-key',
        geoapifyApiKey: 'geo-secret-key',
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes('api.tomtom.com/search/2/geocode')) {
            return makeJsonResponse({
              results: [
                {
                  type: impreciseType,
                  position: { lat: -19.79, lon: -43.92 },
                  address: {
                    streetName: 'Avenida Brasília',
                    municipality: 'Santa Luzia',
                    countrySubdivisionCode: 'MG',
                  },
                },
              ],
            });
          }
          if (s.includes('api.geoapify.com/v1/geocode/search')) {
            return makeJsonResponse(makeGeoapifyBuildingGeocode());
          }
          if (s.includes('api.geoapify.com/v1/routing')) {
            geoRoutingUrl = s;
            return makeJsonResponse(makeGeoapifyRoute(11000));
          }
          throw new Error(`Unexpected call: ${s}`);
        },
      });

      assert.equal(result.provider, 'geoapify');
      assert.equal(result.distanceMeters, 11000);
      assert.equal(result.shippingCost, 18.7);
      // Verify Geoapify waypoints format is strictly lat,lon|lat,lon and routing params are explicit
      const parsed = new URL(geoRoutingUrl);
      assert.equal(
        parsed.searchParams.get('waypoints'),
        `${OFFICIAL_ORIGIN.lat},${OFFICIAL_ORIGIN.lng}|-19.79138,-43.92184`,
      );
      assert.equal(parsed.searchParams.get('mode'), 'drive');
      assert.equal(parsed.searchParams.get('type'), 'balanced');
      assert.equal(parsed.searchParams.get('traffic'), 'free_flow');
    }
  });

  it('breaks ties across equal-precision compatible candidates using CEP and neighborhood locality score', async () => {
    const vendaNovaAddr = {
      street: 'Rua Padre Pedro Pinto',
      number: '1500',
      neighborhood: 'Venda Nova',
      city: 'Belo Horizonte',
      state: 'MG',
      zip_code: '31615-310',
    };

    let routedTomTomUrl = '';
    const ttRes = await calculateShippingQuote({
      address: vendaNovaAddr,
      tomtomApiKey: 'tt-secret-key',
      geoapifyApiKey: 'geo-secret-key',
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('api.tomtom.com/search/2/geocode')) {
          return makeJsonResponse({
            results: [
              {
                type: 'Point Address',
                position: { lat: -19.8211, lon: -43.9528 },
                address: {
                  streetName: 'Rua Padre Pedro Pinto',
                  streetNumber: '1500',
                  municipality: 'Belo Horizonte',
                  municipalitySubdivision: 'Outro',
                  postalCode: '31570',
                  extendedPostalCode: '31570000',
                  countrySubdivisionCode: 'MG',
                },
              },
              {
                type: 'Point Address',
                position: { lat: -19.81245, lon: -43.96306 },
                address: {
                  streetName: 'Rua Padre Pedro Pinto',
                  streetNumber: '1500',
                  municipality: 'Belo Horizonte',
                  municipalitySubdivision: 'Venda Nova',
                  postalCode: '31615',
                  extendedPostalCode: '31615310',
                  countrySubdivisionCode: 'MG',
                },
              },
            ],
          });
        }
        if (s.includes('api.tomtom.com/routing/1/calculateRoute')) {
          routedTomTomUrl = s;
          return makeJsonResponse(makeTomTomRoute(7200));
        }
        throw new Error(`Unexpected URL: ${s}`);
      },
    });
    assert.equal(ttRes.provider, 'tomtom');
    assert.ok(routedTomTomUrl.includes(':-19.81245,-43.96306/json'));

    let routedGeoUrl = '';
    const geoRes = await calculateShippingQuote({
      address: vendaNovaAddr,
      tomtomApiKey: 'tt-secret-key',
      geoapifyApiKey: 'geo-secret-key',
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('api.tomtom.com')) {
          return makeJsonResponse({ results: [] });
        }
        if (s.includes('api.geoapify.com/v1/geocode/search')) {
          return makeJsonResponse({
            results: [
              {
                result_type: 'building',
                lat: -19.8211,
                lon: -43.9528,
                street: 'Rua Padre Pedro Pinto',
                housenumber: '1500',
                suburb: 'Outro',
                city: 'Belo Horizonte',
                state_code: 'MG',
                postcode: '31570-000',
              },
              {
                result_type: 'building',
                lat: -19.81245,
                lon: -43.96306,
                street: 'Rua Padre Pedro Pinto',
                housenumber: '1500',
                suburb: 'Venda Nova',
                city: 'Belo Horizonte',
                state_code: 'MG',
                postcode: '31615-310',
              },
            ],
          });
        }
        if (s.includes('api.geoapify.com/v1/routing')) {
          routedGeoUrl = s;
          return makeJsonResponse(makeGeoapifyRoute(7350));
        }
        throw new Error(`Unexpected URL: ${s}`);
      },
    });
    assert.equal(geoRes.provider, 'geoapify');
    const parsedGeo = new URL(routedGeoUrl);
    assert.equal(
      parsedGeo.searchParams.get('waypoints'),
      `${OFFICIAL_ORIGIN.lat},${OFFICIAL_ORIGIN.lng}|-19.81245,-43.96306`,
    );
  });

  it('falls back to Geoapify on TomTom HTTP 429, 5xx, 401, 403, and timeout', async () => {
    for (const failureMode of [429, 500, 503, 401, 403, 'timeout']) {
      const result = await calculateShippingQuote({
        address: SAMPLE_ADDRESS,
        tomtomApiKey: 'tt-secret-key',
        geoapifyApiKey: 'geo-secret-key',
        timeoutMs: 25,
        fetchImpl: async (url, init) => {
          const s = String(url);
          if (s.includes('api.tomtom.com')) {
            if (failureMode === 'timeout') {
              return await new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  reject(new DOMException('The operation was aborted.', 'AbortError'));
                });
              });
            }
            return makeJsonResponse({ error: 'failed' }, failureMode);
          }
          if (s.includes('api.geoapify.com/v1/geocode/search')) {
            return makeJsonResponse(makeGeoapifyBuildingGeocode({ result_type: 'amenity' }));
          }
          if (s.includes('api.geoapify.com/v1/routing')) {
            return makeJsonResponse(makeGeoapifyRoute(5000));
          }
          throw new Error(`Unexpected URL: ${s}`);
        },
      });

      assert.equal(result.provider, 'geoapify', `Fallback failed for mode ${failureMode}`);
      assert.equal(result.shippingCost, 8.5);
    }
  });

  it('rejects imprecise Geoapify result_types with 422 ADDRESS_NOT_FOUND', async () => {
    const rejectedTypes = [
      'street',
      'suburb',
      'district',
      'postcode',
      'city',
      'county',
      'state',
      'country',
      'unknown',
    ];

    for (const badType of rejectedTypes) {
      await assert.rejects(
        () =>
          calculateShippingQuote({
            address: SAMPLE_ADDRESS,
            tomtomApiKey: 'tt-secret-key',
            geoapifyApiKey: 'geo-secret-key',
            fetchImpl: async (url) => {
              const s = String(url);
              if (s.includes('api.tomtom.com')) {
                return makeJsonResponse({
                  results: [
                    {
                      type: 'Street',
                      position: { lat: -19.79, lon: -43.92 },
                      address: {
                        streetName: 'Avenida Brasília',
                        municipality: 'Santa Luzia',
                        countrySubdivisionCode: 'MG',
                      },
                    },
                  ],
                });
              }
              return makeJsonResponse(makeGeoapifyBuildingGeocode({ result_type: badType }));
            },
          }),
        (err) => {
          assert.ok(err instanceof ShippingError);
          assert.equal(err.code, 'ADDRESS_NOT_FOUND');
          assert.equal(err.status, 422);
          return true;
        },
      );
    }

    // Out-of-range TomTom Address Range + wrong-number Geoapify building -> 422 ADDRESS_NOT_FOUND
    await assert.rejects(
      () =>
        calculateShippingQuote({
          address: SAMPLE_ADDRESS,
          tomtomApiKey: 'tt-secret-key',
          geoapifyApiKey: 'geo-secret-key',
          fetchImpl: async (url) => {
            const s = String(url);
            if (s.includes('api.tomtom.com')) {
              return makeJsonResponse({
                results: [
                  {
                    type: 'Address Range',
                    position: { lat: -19.79, lon: -43.92 },
                    address: {
                      streetName: 'Avenida Brasília',
                      municipality: 'Santa Luzia',
                      countrySubdivisionCode: 'MG',
                    },
                    addressRanges: { rangeLeft: '100-300', rangeRight: '101-301' },
                  },
                ],
              });
            }
            return makeJsonResponse(makeGeoapifyBuildingGeocode({ housenumber: '999' }));
          },
        }),
      (err) => {
        assert.ok(err instanceof ShippingError);
        assert.equal(err.code, 'ADDRESS_NOT_FOUND');
        assert.equal(err.status, 422);
        return true;
      },
    );
  });

  it('throws 503 SHIPPING_UNAVAILABLE when both providers fail without leaking API keys', async () => {
    const secretTomTom = 'tt_live_super_secret_token_999';
    const secretGeo = 'geo_live_super_secret_token_888';

    await assert.rejects(
      () =>
        calculateShippingQuote({
          address: SAMPLE_ADDRESS,
          tomtomApiKey: secretTomTom,
          geoapifyApiKey: secretGeo,
          fetchImpl: async () => makeJsonResponse({ message: 'service unavailable' }, 503),
        }),
      (err) => {
        assert.ok(err instanceof ShippingError);
        assert.equal(err.code, 'SHIPPING_UNAVAILABLE');
        assert.equal(err.status, 503);
        assert.equal(err.message.includes(secretTomTom), false);
        assert.equal(err.message.includes(secretGeo), false);
        return true;
      },
    );

    await assert.rejects(
      () =>
        calculateShippingQuote({
          address: SAMPLE_ADDRESS,
          tomtomApiKey: '',
          geoapifyApiKey: '',
        }),
      (err) => {
        assert.ok(err instanceof ShippingError);
        assert.equal(err.code, 'SHIPPING_CONFIG_ERROR');
        assert.equal(err.status, 503);
        return true;
      },
    );
  });
});

// =============================================================================
// SUITE 2: Local Transactional Simulator (Complements scripts/test-postgres-rpc.sql)
// =============================================================================

class TransactionalCheckoutSimulator {
  constructor() {
    this.seq = 1;
    this.nowMs = Date.parse('2026-12-22T23:30:00.000Z');
    this.settings = {
      delivery_enabled: true,
      pickup_enabled: true,
      price_per_km: 1.7,
      origin: { ...OFFICIAL_ORIGIN },
      accept_orders: true,
    };
    this.addresses = new Map();
    this.products = new Map();
    this.variants = new Map();
    this.carts = new Map();
    this.cartItems = [];
    this.quotes = new Map();
    this.orders = new Map();
    this.orderItems = [];
    this.stockMovements = [];
    this._txLock = Promise.resolve();
  }

  _nextId(prefix) {
    const n = String(this.seq++).padStart(12, '0');
    return `${prefix}-0000-4000-8000-${n}`;
  }

  async _withSerializedLock(fn) {
    const run = this._txLock.then(fn, fn);
    this._txLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  _snapshotState() {
    return {
      products: new Map(Array.from(this.products.entries(), ([k, v]) => [k, { ...v }])),
      variants: new Map(Array.from(this.variants.entries(), ([k, v]) => [k, { ...v }])),
      carts: new Map(Array.from(this.carts.entries(), ([k, v]) => [k, { ...v }])),
      cartItems: this.cartItems.map((c) => ({ ...c })),
      quotes: new Map(Array.from(this.quotes.entries(), ([k, v]) => [k, { ...v }])),
      orders: new Map(Array.from(this.orders.entries(), ([k, v]) => [k, { ...v }])),
      orderItems: this.orderItems.map((i) => ({ ...i })),
      stockMovements: this.stockMovements.map((m) => ({ ...m })),
    };
  }

  _restoreState(snap) {
    this.products = snap.products;
    this.variants = snap.variants;
    this.carts = snap.carts;
    this.cartItems = snap.cartItems;
    this.quotes = snap.quotes;
    this.orders = snap.orders;
    this.orderItems = snap.orderItems;
    this.stockMovements = snap.stockMovements;
  }

  _getOrCreateCart(userId) {
    for (const c of this.carts.values()) {
      if (c.user_id === userId) return c;
    }
    const cart = { id: this._nextId('00000001'), user_id: userId };
    this.carts.set(cart.id, cart);
    return cart;
  }

  addToCart({ userId, productId, quantity = 1, variantId = null }) {
    const prod = this.products.get(productId);
    if (!prod || !prod.is_active) {
      return { success: false, code: 'PRODUCT_INACTIVE' };
    }

    const activeVariants = Array.from(this.variants.values()).filter(
      (v) => v.product_id === productId && v.is_active,
    );

    let availableStock = prod.stock_quantity;
    if (activeVariants.length > 0) {
      if (!variantId) {
        return { success: false, code: 'VARIANT_REQUIRED' };
      }
      const matched = activeVariants.find((v) => v.id === variantId);
      if (!matched) {
        return { success: false, code: 'VARIANT_NOT_FOUND' };
      }
      if (matched.stock_quantity <= 0) {
        return { success: false, code: 'INSUFFICIENT_STOCK' };
      }
      availableStock = matched.stock_quantity;
    } else {
      if (variantId) {
        return { success: false, code: 'VARIANT_NOT_FOUND' };
      }
      if (availableStock <= 0) {
        return { success: false, code: 'INSUFFICIENT_STOCK' };
      }
    }

    const cart = this._getOrCreateCart(userId);
    const existing = this.cartItems.find(
      (ci) =>
        ci.cart_id === cart.id &&
        ci.product_id === productId &&
        (ci.variant_id ?? null) === (variantId ?? null),
    );
    const nextQty = (existing ? existing.quantity : 0) + quantity;
    if (nextQty > availableStock) {
      return { success: false, code: 'INSUFFICIENT_STOCK' };
    }

    if (existing) {
      existing.quantity = nextQty;
      return { success: true, item: { ...existing } };
    }

    const created = {
      id: this._nextId('00000002'),
      cart_id: cart.id,
      product_id: productId,
      variant_id: variantId ?? null,
      quantity,
    };
    this.cartItems.push(created);
    return { success: true, item: { ...created } };
  }

  insertRawCartRow({ cartId, productId, variantId = null, quantity = 1 }) {
    if (variantId !== null) {
      const matched = this.variants.get(variantId);
      if (!matched || matched.product_id !== productId) {
        throw new Error('INVALID_CART_VARIANT');
      }
      const dupVariant = this.cartItems.some(
        (ci) => ci.cart_id === cartId && ci.product_id === productId && ci.variant_id === variantId,
      );
      if (dupVariant) {
        throw new Error('UNIQUE_VIOLATION_VARIANT');
      }
    } else {
      const dupNull = this.cartItems.some(
        (ci) => ci.cart_id === cartId && ci.product_id === productId && ci.variant_id === null,
      );
      if (dupNull) {
        throw new Error('UNIQUE_VIOLATION_NULL_VARIANT');
      }
    }
    const row = {
      id: this._nextId('00000002'),
      cart_id: cartId,
      product_id: productId,
      variant_id: variantId,
      quantity,
    };
    this.cartItems.push(row);
    return row;
  }

  fetchCart(userId) {
    const cart = this._getOrCreateCart(userId);
    const rows = this.cartItems.filter((ci) => ci.cart_id === cart.id);
    const items = rows.map((ci) => {
      const prod = this.products.get(ci.product_id);
      const hasActiveVariants = Array.from(this.variants.values()).some(
        (v) => v.product_id === ci.product_id && v.is_active,
      );
      if (ci.variant_id) {
        const variant = this.variants.get(ci.variant_id);
        const isActive = Boolean(prod?.is_active && variant?.is_active && variant.product_id === ci.product_id);
        const stock = variant ? variant.stock_quantity : 0;
        const price = variant ? variant.price : prod.price;
        return {
          ...ci,
          requiresVariantSelection: false,
          variantName: variant?.name ?? null,
          price,
          stock_quantity: stock,
          is_active: isActive,
        };
      }
      if (hasActiveVariants) {
        return {
          ...ci,
          requiresVariantSelection: true,
          variantName: null,
          price: prod.price,
          stock_quantity: 0,
          is_active: false,
        };
      }
      return {
        ...ci,
        requiresVariantSelection: false,
        variantName: null,
        price: prod.price,
        stock_quantity: prod.stock_quantity,
        is_active: Boolean(prod.is_active),
      };
    });
    const subtotal = items.reduce(
      (sum, it) => (!it.requiresVariantSelection && it.is_active && it.stock_quantity > 0 ? sum + it.price * it.quantity : sum),
      0,
    );
    return {
      cartId: cart.id,
      items,
      hasUnavailableItems: items.some(
        (it) => it.requiresVariantSelection || !it.is_active || it.stock_quantity <= 0 || it.quantity > it.stock_quantity,
      ),
      subtotal: Number(subtotal.toFixed(2)),
    };
  }

  updateCartQuantity({ userId, itemId, quantity }) {
    const view = this.fetchCart(userId);
    const targetView = view.items.find((i) => i.id === itemId);
    if (!targetView) return { success: false, code: 'ITEM_NOT_FOUND' };
    if (targetView.requiresVariantSelection) return { success: false, code: 'VARIANT_REQUIRED' };
    if (quantity > targetView.stock_quantity) return { success: false, code: 'INSUFFICIENT_STOCK' };
    const row = this.cartItems.find((c) => c.id === itemId);
    row.quantity = quantity;
    return { success: true };
  }

  startBuyNow({ productId, variantId = null, quantity = 1, clientClaimedPrice = null }) {
    const prod = this.products.get(productId);
    if (!prod || !prod.is_active) {
      return { success: false, code: 'PRODUCT_INACTIVE' };
    }
    const activeVariants = Array.from(this.variants.values()).filter(
      (v) => v.product_id === productId && v.is_active,
    );
    if (activeVariants.length > 0) {
      if (!variantId) {
        return { success: false, code: 'VARIANT_REQUIRED' };
      }
      const variant = activeVariants.find((v) => v.id === variantId);
      if (!variant || variant.stock_quantity < quantity) {
        return { success: false, code: 'INSUFFICIENT_STOCK' };
      }
      // Authoritatively ignores clientClaimedPrice
      void clientClaimedPrice;
      return {
        success: true,
        item: {
          product_id: productId,
          variant_id: variant.id,
          variantName: variant.name,
          quantity,
          unitPrice: variant.price,
          stock_quantity: variant.stock_quantity,
        },
      };
    }
    if (variantId) {
      return { success: false, code: 'VARIANT_NOT_FOUND' };
    }
    if (prod.stock_quantity < quantity) {
      return { success: false, code: 'INSUFFICIENT_STOCK' };
    }
    void clientClaimedPrice;
    return {
      success: true,
      item: {
        product_id: productId,
        variant_id: null,
        variantName: null,
        quantity,
        unitPrice: prod.price,
        stock_quantity: prod.stock_quantity,
      },
    };
  }

  async createQuote({ userId, addressId, provider, distanceMeters, ttlMinutes = QUOTE_TTL_MINUTES }) {
    const addr = this.addresses.get(addressId);
    assert.ok(addr && addr.user_id === userId, 'Address must belong to user');
    const address_fingerprint = await computeAddressFingerprint(addr);
    const origin_fingerprint = await computeOriginFingerprint(this.settings.origin);
    const breakdown = calculateShippingBreakdown(distanceMeters, this.settings.price_per_km);
    const quote = {
      id: this._nextId('11111111'),
      user_id: userId,
      address_id: addressId,
      address_fingerprint,
      origin_fingerprint,
      price_per_km: breakdown.pricePerKm,
      distance_meters: breakdown.distanceMeters,
      distance_km: breakdown.distanceKm,
      shipping_cost: breakdown.shippingCost,
      provider,
      expires_at: new Date(this.nowMs + ttlMinutes * 60 * 1000).toISOString(),
      consumed_at: null,
      order_id: null,
    };
    this.quotes.set(quote.id, quote);
    return { ...quote };
  }

  async createOrder({
    userId,
    deliveryType,
    shippingAddressId = null,
    shippingQuoteId = null,
    paymentMethod = 'abacate_pix',
    items,
    idempotencyKey,
    recalculateQuoteFn = null,
  }) {
    const sortedItems = [...items]
      .map((i) => ({
        product_id: i.product_id,
        variant_id: i.variant_id ?? null,
        quantity: i.quantity,
      }))
      .sort((a, b) =>
        a.product_id.localeCompare(b.product_id) ||
        (a.variant_id ?? '').localeCompare(b.variant_id ?? ''),
      );

    const payloadHash = await computeOrderPayloadHash({
      delivery_type: deliveryType,
      shipping_address_id: deliveryType === 'delivery' ? shippingAddressId : null,
      payment_method: paymentMethod,
      shipping_quote_id: deliveryType === 'delivery' ? shippingQuoteId : null,
      items: sortedItems,
    });

    return this._withSerializedLock(async () => {
      // 1. Idempotency check FIRST (before stock or quote validation)
      const existingOrder = Array.from(this.orders.values()).find(
        (o) => o.user_id === userId && o.idempotency_key === idempotencyKey,
      );
      if (existingOrder) {
        if (existingOrder.idempotency_payload_hash !== payloadHash) {
          return {
            status: 409,
            body: { code: 'IDEMPOTENCY_CONFLICT', error: 'Idempotency key reused with different payload.' },
          };
        }
        const existingItems = this.orderItems.filter((i) => i.order_id === existingOrder.id);
        return {
          status: 200,
          body: {
            success: true,
            idempotent_replay: true,
            order: { ...existingOrder },
            items: existingItems.map((i) => ({ ...i })),
          },
        };
      }

      // 2. Shipping quote validation (preserving valid quote WITHOUT recalculating!)
      let lockedQuote = null;
      let shippingCost = 0;
      let shippingProvider = 'pickup';
      let shippingDistanceMeters = null;
      let shippingDistanceKm = null;
      let shippingPricePerKm = null;

      if (deliveryType === 'delivery') {
        const addr = this.addresses.get(shippingAddressId);
        if (!addr) {
          return { status: 404, body: { code: 'ADDRESS_NOT_FOUND_DB' } };
        }
        if (addr.user_id !== userId) {
          return { status: 403, body: { code: 'ADDRESS_FORBIDDEN' } };
        }

        const expectedAddrFp = await computeAddressFingerprint(addr);
        const expectedOrigFp = await computeOriginFingerprint(this.settings.origin);
        const quote = shippingQuoteId ? this.quotes.get(shippingQuoteId) : null;

        let invalidReason = null;
        if (!quote) {
          invalidReason = 'quote_not_found';
        } else if (quote.user_id !== userId) {
          return { status: 403, body: { code: 'QUOTE_FORBIDDEN' } };
        } else if (quote.consumed_at !== null || quote.order_id !== null) {
          invalidReason = 'quote_consumed';
        } else if (Date.parse(quote.expires_at) <= this.nowMs) {
          invalidReason = 'quote_expired';
        } else if (quote.address_id !== addr.id || quote.address_fingerprint !== expectedAddrFp) {
          invalidReason = 'address_changed';
        } else if (quote.origin_fingerprint !== expectedOrigFp) {
          invalidReason = 'origin_changed';
        } else if (Math.round(quote.price_per_km * 100) !== Math.round(this.settings.price_per_km * 100)) {
          invalidReason = 'tariff_changed';
        }

        if (invalidReason) {
          const freshQuote = recalculateQuoteFn ? await recalculateQuoteFn() : null;
          return {
            status: 409,
            body: { code: 'SHIPPING_CHANGED', reason: invalidReason, quote: freshQuote },
          };
        }

        lockedQuote = quote;
        shippingCost = quote.shipping_cost;
        shippingProvider = quote.provider;
        shippingDistanceMeters = quote.distance_meters;
        shippingDistanceKm = quote.distance_km;
        shippingPricePerKm = quote.price_per_km;
      }

      // 3. Atomic transaction block (full rollback on failure of ANY item)
      const snapshot = this._snapshotState();
      try {
        const orderId = this._nextId('22222222');
        const createdOrder = {
          id: orderId,
          user_id: userId,
          origin: 'ecommerce',
          status: 'pending',
          payment_status: 'pending',
          payment_method: paymentMethod,
          delivery_type: deliveryType,
          shipping_address_id: deliveryType === 'delivery' ? shippingAddressId : null,
          shipping_quote_id: lockedQuote ? lockedQuote.id : null,
          shipping_provider: shippingProvider,
          shipping_distance_meters: shippingDistanceMeters,
          shipping_distance_km: shippingDistanceKm,
          shipping_price_per_km: shippingPricePerKm,
          shipping_cost: shippingCost,
          subtotal: 0,
          total: 0,
          idempotency_key: idempotencyKey,
          idempotency_payload_hash: payloadHash,
        };
        this.orders.set(orderId, createdOrder);

        if (lockedQuote) {
          lockedQuote.consumed_at = new Date(this.nowMs).toISOString();
          lockedQuote.order_id = orderId;
        }

        let subtotalCents = 0;
        const createdItems = [];

        for (const item of sortedItems) {
          const prod = this.products.get(item.product_id);
          if (!prod || !prod.is_active) {
            throw { status: 422, code: 'PRODUCT_INACTIVE' };
          }

          let unitPrice = prod.price;
          let itemName = prod.name;
          let variantName = null;

          if (item.variant_id) {
            const variant = this.variants.get(item.variant_id);
            if (!variant || variant.product_id !== prod.id || !variant.is_active) {
              throw { status: 422, code: 'VARIANT_NOT_FOUND' };
            }
            if (variant.stock_quantity < item.quantity) {
              throw { status: 409, code: 'INSUFFICIENT_STOCK' };
            }
            // Variant-only decrement (NO double decrement on parent product!)
            variant.stock_quantity -= item.quantity;
            unitPrice = variant.price;
            variantName = variant.name;
            itemName = `${prod.name} (${variant.name})`;
          } else {
            const hasActiveVariants = Array.from(this.variants.values()).some(
              (v) => v.product_id === prod.id && v.is_active,
            );
            if (hasActiveVariants) {
              throw { status: 422, code: 'VARIANT_REQUIRED' };
            }
            if (prod.stock_quantity < item.quantity) {
              throw { status: 409, code: 'INSUFFICIENT_STOCK' };
            }
            prod.stock_quantity -= item.quantity;
          }

          const lineCents = Math.round(unitPrice * 100) * item.quantity;
          subtotalCents += lineCents;
          const lineItem = {
            id: this._nextId('33333333'),
            order_id: orderId,
            product_id: prod.id,
            variant_id: item.variant_id,
            variant_name: variantName,
            product_name: itemName,
            product_price: unitPrice,
            quantity: item.quantity,
            total_price: Number((lineCents / 100).toFixed(2)),
          };
          this.orderItems.push(lineItem);
          createdItems.push(lineItem);

          this.stockMovements.push({
            id: this._nextId('44444444'),
            product_id: prod.id,
            variant_id: item.variant_id,
            quantity: item.quantity,
            movement_type: 'out',
            reason: `Pedido #${orderId.slice(0, 8).toUpperCase()}`,
            reference: orderId,
          });
        }

        createdOrder.subtotal = Number((subtotalCents / 100).toFixed(2));
        createdOrder.total = Number(((subtotalCents + Math.round(shippingCost * 100)) / 100).toFixed(2));

        return {
          status: 201,
          body: {
            success: true,
            idempotent_replay: false,
            order: { ...createdOrder },
            items: createdItems.map((i) => ({ ...i })),
          },
        };
      } catch (txErr) {
        this._restoreState(snapshot);
        return {
          status: txErr.status ?? 500,
          body: { code: txErr.code ?? 'TX_FAILED' },
        };
      }
    });
  }

  async adminCancelOrder(orderId) {
    return this._withSerializedLock(async () => {
      const order = this.orders.get(orderId);
      assert.ok(order, 'Order must exist');
      if (order.status === 'cancelled') {
        return { success: true, status: 'cancelled', restocked: false };
      }

      const alreadyRestocked = this.stockMovements.some(
        (m) =>
          m.reference === orderId &&
          m.movement_type === 'in' &&
          m.reason === 'Devolução de estoque - pedido cancelado',
      );

      if (!alreadyRestocked) {
        const items = this.orderItems.filter((i) => i.order_id === orderId);
        for (const item of items) {
          if (item.variant_id) {
            const variant = this.variants.get(item.variant_id);
            assert.ok(variant, 'Variant must exist for restock');
            variant.stock_quantity += item.quantity;
          } else {
            const prod = this.products.get(item.product_id);
            assert.ok(prod, 'Product must exist for restock');
            prod.stock_quantity += item.quantity;
          }

          this.stockMovements.push({
            id: this._nextId('55555555'),
            product_id: item.product_id,
            variant_id: item.variant_id,
            quantity: item.quantity,
            movement_type: 'in',
            reason: 'Devolução de estoque - pedido cancelado',
            reference: orderId,
          });
        }
      }

      order.status = 'cancelled';
      return { success: true, status: 'cancelled', restocked: !alreadyRestocked };
    });
  }
}

function setupSimulator() {
  const sim = new TransactionalCheckoutSimulator();
  const userA = 'aaaa0000-0000-4000-8000-000000000001';
  const userB = 'bbbb0000-0000-4000-8000-000000000002';
  const addrA = 'aaaa1111-0000-4000-8000-000000000001';
  const prodSimple = 'cccc0000-0000-4000-8000-000000000001';
  const prodParent = 'dddd0000-0000-4000-8000-000000000001';
  const varSmall = 'eeee0000-0000-4000-8000-000000000001';

  sim.addresses.set(addrA, {
    id: addrA,
    user_id: userA,
    ...SAMPLE_ADDRESS,
  });
  sim.products.set(prodSimple, {
    id: prodSimple,
    name: 'Caixa Pizza 35cm',
    price: 25.0,
    stock_quantity: 5,
    is_active: true,
  });
  sim.products.set(prodParent, {
    id: prodParent,
    name: 'Caixa Hambúrguer',
    price: 10.0,
    stock_quantity: 100,
    is_active: true,
  });
  sim.variants.set(varSmall, {
    id: varSmall,
    product_id: prodParent,
    name: 'Tamanho P',
    price: 12.5,
    stock_quantity: 10,
    is_active: true,
  });

  return { sim, userA, userB, addrA, prodSimple, prodParent, varSmall };
}

describe('Suite 2 — Local Transactional Simulator (complements PostgreSQL RPC tests)', () => {
  it('rejects expired quote, quote from another user, tariff/address/origin changes, and consumed quote', async () => {
    const { sim, userA, userB, addrA, prodSimple } = setupSimulator();

    // 1. Expired quote
    const expiredQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
      ttlMinutes: 15,
    });
    sim.nowMs += 16 * 60 * 1000;
    const expiredRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: expiredQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-expired',
      recalculateQuoteFn: () =>
        sim.createQuote({ userId: userA, addressId: addrA, provider: 'tomtom', distanceMeters: 10000 }),
    });
    assert.equal(expiredRes.status, 409);
    assert.equal(expiredRes.body.code, 'SHIPPING_CHANGED');
    assert.equal(expiredRes.body.reason, 'quote_expired');
    assert.ok(expiredRes.body.quote);

    // 2. Quote from another user -> 403 QUOTE_FORBIDDEN
    const userBQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });
    const addrB = 'bbbb1111-0000-4000-8000-000000000002';
    sim.addresses.set(addrB, { id: addrB, user_id: userB, ...SAMPLE_ADDRESS });
    const forbiddenRes = await sim.createOrder({
      userId: userB,
      deliveryType: 'delivery',
      shippingAddressId: addrB,
      shippingQuoteId: userBQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-other-user',
    });
    assert.equal(forbiddenRes.status, 403);
    assert.equal(forbiddenRes.body.code, 'QUOTE_FORBIDDEN');

    // 3. Tariff change -> 409 tariff_changed
    const tariffQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });
    sim.settings.price_per_km = 2.1;
    const tariffRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: tariffQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-tariff',
    });
    assert.equal(tariffRes.status, 409);
    assert.equal(tariffRes.body.reason, 'tariff_changed');
    sim.settings.price_per_km = 1.7;

    // 4. Address change -> 409 address_changed
    const addrQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });
    sim.addresses.get(addrA).number = '1999';
    const addrRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: addrQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-addr',
    });
    assert.equal(addrRes.status, 409);
    assert.equal(addrRes.body.reason, 'address_changed');
    sim.addresses.get(addrA).number = '1500';

    // 5. Origin change -> 409 origin_changed
    const originQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });
    sim.settings.origin.lat = -19.790001;
    const originRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: originQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-origin',
    });
    assert.equal(originRes.status, 409);
    assert.equal(originRes.body.reason, 'origin_changed');
    sim.settings.origin.lat = OFFICIAL_ORIGIN.lat;

    // 6. Consumed quote -> 409 quote_consumed
    const validQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });
    const firstOrder = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: validQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-first',
    });
    assert.equal(firstOrder.status, 201);

    const reuseQuoteRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: validQuote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'k-second-different-key',
    });
    assert.equal(reuseQuoteRes.status, 409);
    assert.equal(reuseQuoteRes.body.reason, 'quote_consumed');
  });

  it('preserves valid Geoapify quote R$ 18.70 (11 km) over TomTom R$ 17.00 (10 km) without recalculating', async () => {
    const { sim, userA, addrA, prodSimple } = setupSimulator();
    const geoQuote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'geoapify',
      distanceMeters: 11000,
    });
    assert.equal(geoQuote.shipping_cost, 18.7);

    // Even if recalculation would return TomTom 10 km (R$ 17.00), valid quote MUST NOT recalculate
    let recalcCalled = false;
    const res = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: geoQuote.id,
      items: [{ product_id: prodSimple, quantity: 2 }],
      idempotencyKey: 'k-preserve-geo',
      recalculateQuoteFn: () => {
        recalcCalled = true;
        return sim.createQuote({ userId: userA, addressId: addrA, provider: 'tomtom', distanceMeters: 10000 });
      },
    });

    assert.equal(recalcCalled, false);
    assert.equal(res.status, 201);
    assert.equal(res.body.order.shipping_provider, 'geoapify');
    assert.equal(res.body.order.shipping_distance_meters, 11000);
    assert.equal(res.body.order.shipping_cost, 18.7);
    assert.equal(res.body.order.subtotal, 50.0);
    assert.equal(res.body.order.total, 68.7);
  });

  it('replays duplicate purchase idempotently even when stock=0 and quote is consumed, and rejects conflicts with 409', async () => {
    const { sim, userA, addrA, prodSimple } = setupSimulator();
    sim.products.get(prodSimple).stock_quantity = 2;

    const quote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });

    const first = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: quote.id,
      items: [{ product_id: prodSimple, quantity: 2 }],
      idempotencyKey: 'idem-same-key',
    });
    assert.equal(first.status, 201);
    assert.equal(sim.products.get(prodSimple).stock_quantity, 0);
    assert.ok(sim.quotes.get(quote.id).consumed_at);

    // Replay same key & payload with stock=0 and quote already consumed -> 200 replay
    const replay = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: quote.id,
      items: [{ product_id: prodSimple, quantity: 2 }],
      idempotencyKey: 'idem-same-key',
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.order.id, first.body.order.id);
    assert.equal(sim.products.get(prodSimple).stock_quantity, 0);
    assert.equal(sim.orders.size, 1);
    assert.equal(sim.stockMovements.length, 1);

    // Conflict: same key with different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: quote.id,
      items: [{ product_id: prodSimple, quantity: 1 }],
      idempotencyKey: 'idem-same-key',
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(sim.orders.size, 1);
  });

  it('rolls back order, item 1, stock, and quote atomically when 2nd item fails', async () => {
    const { sim, userA, addrA, prodSimple, prodParent, varSmall } = setupSimulator();
    sim.products.get(prodSimple).stock_quantity = 5;
    sim.variants.get(varSmall).stock_quantity = 1; // insufficient for qty 3

    const quote = await sim.createQuote({
      userId: userA,
      addressId: addrA,
      provider: 'tomtom',
      distanceMeters: 10000,
    });

    const res = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: quote.id,
      items: [
        { product_id: prodSimple, quantity: 2 },
        { product_id: prodParent, variant_id: varSmall, quantity: 3 },
      ],
      idempotencyKey: 'idem-2nd-fail',
    });

    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'INSUFFICIENT_STOCK');
    assert.equal(sim.orders.size, 0);
    assert.equal(sim.orderItems.length, 0);
    assert.equal(sim.stockMovements.length, 0);
    assert.equal(sim.products.get(prodSimple).stock_quantity, 5);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 1);
    assert.equal(sim.quotes.get(quote.id).consumed_at, null);
    assert.equal(sim.quotes.get(quote.id).order_id, null);
  });

  it('handles variant stock decrement without double-decrement and cancels idempotently without double-restock', async () => {
    const { sim, userA, prodParent, varSmall } = setupSimulator();
    // Initial: parent stock = 100, variant stock = 10
    const res = await sim.createOrder({
      userId: userA,
      deliveryType: 'pickup',
      items: [{ product_id: prodParent, variant_id: varSmall, quantity: 3 }],
      idempotencyKey: 'idem-variant-pickup',
    });

    assert.equal(res.status, 201);
    assert.equal(res.body.order.shipping_cost, 0);
    assert.equal(res.body.order.shipping_provider, 'pickup');
    assert.equal(res.body.order.subtotal, 37.5);
    assert.equal(res.body.order.total, 37.5);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 7);
    assert.equal(sim.products.get(prodParent).stock_quantity, 100); // NO double decrement!

    // First cancel -> restocks variant once
    const cancel1 = await sim.adminCancelOrder(res.body.order.id);
    assert.equal(cancel1.restocked, true);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 10);
    assert.equal(sim.products.get(prodParent).stock_quantity, 100); // NO double restock!
    const restockMovements = sim.stockMovements.filter((m) => m.movement_type === 'in');
    assert.equal(restockMovements.length, 1);
    assert.equal(restockMovements[0].variant_id, varSmall);

    // Repeat cancel -> idempotent, zero extra restock
    const cancel2 = await sim.adminCancelOrder(res.body.order.id);
    assert.equal(cancel2.restocked, false);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 10);
    assert.equal(sim.stockMovements.filter((m) => m.movement_type === 'in').length, 1);
  });

  it('allows only 2 of 6 concurrent buyers competing for 2 units (zero negative stock, 2 stock movements)', async () => {
    const { sim, addrA, prodSimple } = setupSimulator();
    sim.products.get(prodSimple).stock_quantity = 2;

    const buyers = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const uid = `ffff0000-0000-4000-8000-00000000000${idx + 1}`;
        const aid = `ffff1111-0000-4000-8000-00000000000${idx + 1}`;
        sim.addresses.set(aid, { id: aid, user_id: uid, ...SAMPLE_ADDRESS });
        const quote = await sim.createQuote({
          userId: uid,
          addressId: aid,
          provider: 'tomtom',
          distanceMeters: 5000,
        });
        return { uid, aid, quoteId: quote.id, key: `concurrent-buyer-${idx + 1}` };
      }),
    );

    const results = await Promise.all(
      buyers.map((b) =>
        sim.createOrder({
          userId: b.uid,
          deliveryType: 'delivery',
          shippingAddressId: b.aid,
          shippingQuoteId: b.quoteId,
          items: [{ product_id: prodSimple, quantity: 1 }],
          idempotencyKey: b.key,
        }),
      ),
    );

    const approved = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK');

    assert.equal(approved.length, 2);
    assert.equal(rejected.length, 4);
    assert.equal(sim.products.get(prodSimple).stock_quantity, 0);
    assert.equal(sim.orders.size, 2);
    assert.equal(sim.stockMovements.length, 2);

    const uniqueOrderIds = new Set(approved.map((r) => r.body.order.id));
    assert.equal(uniqueOrderIds.size, 2);
  });

  it('supports two different variants of the same product with independent quantities, different prices, individual stock, and single restock', async () => {
    const { sim, userA, addrA, prodParent, varSmall } = setupSimulator();
    const varLarge = 'eeee0000-0000-4000-8000-000000000002';
    sim.variants.set(varLarge, {
      id: varLarge,
      product_id: prodParent,
      name: 'Tamanho G',
      price: 27.8,
      stock_quantity: 4,
      is_active: true,
    });

    // Add two distinct variants of the same product into cart
    const addSmall = sim.addToCart({ userId: userA, productId: prodParent, variantId: varSmall, quantity: 2 });
    const addLarge = sim.addToCart({ userId: userA, productId: prodParent, variantId: varLarge, quantity: 3 });
    assert.equal(addSmall.success, true);
    assert.equal(addLarge.success, true);

    // Incrementing varSmall again updates ONLY varSmall row without affecting varLarge
    const addSmallAgain = sim.addToCart({ userId: userA, productId: prodParent, variantId: varSmall, quantity: 1 });
    assert.equal(addSmallAgain.success, true);

    let cartView = sim.fetchCart(userA);
    assert.equal(cartView.items.length, 2);
    const smallRow = cartView.items.find((i) => i.variant_id === varSmall);
    const largeRow = cartView.items.find((i) => i.variant_id === varLarge);
    assert.equal(smallRow.quantity, 3);
    assert.equal(smallRow.price, 12.5);
    assert.equal(smallRow.stock_quantity, 10);
    assert.equal(largeRow.quantity, 3);
    assert.equal(largeRow.price, 27.8);
    assert.equal(largeRow.stock_quantity, 4);
    assert.equal(cartView.subtotal, 120.9); // (3 * 12.50) + (3 * 27.80)

    // Individual stock check on updateQuantity: varLarge max 4 rejected for qty 5 while varSmall allows qty 4
    const exceedLarge = sim.updateCartQuantity({ userId: userA, itemId: largeRow.id, quantity: 5 });
    assert.equal(exceedLarge.success, false);
    assert.equal(exceedLarge.code, 'INSUFFICIENT_STOCK');
    const validSmallUpdate = sim.updateCartQuantity({ userId: userA, itemId: smallRow.id, quantity: 4 });
    assert.equal(validSmallUpdate.success, true);

    // Traditional cart checkout preserves authoritative prices and decrements ONLY variant stocks
    cartView = sim.fetchCart(userA);
    const quote = await sim.createQuote({ userId: userA, addressId: addrA, provider: 'tomtom', distanceMeters: 10000 });
    const orderRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: quote.id,
      items: cartView.items.map((i) => ({ product_id: i.product_id, variant_id: i.variant_id, quantity: i.quantity })),
      idempotencyKey: 'idem-two-variants',
    });

    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.body.items.length, 2);
    assert.equal(orderRes.body.order.subtotal, 133.4); // (4 * 12.50) + (3 * 27.80)
    assert.equal(orderRes.body.order.total, 150.4); // 133.40 + 17.00
    assert.equal(sim.variants.get(varSmall).stock_quantity, 6); // 10 - 4
    assert.equal(sim.variants.get(varLarge).stock_quantity, 1); // 4 - 3
    assert.equal(sim.products.get(prodParent).stock_quantity, 100); // untouched!

    // Cancel order -> single restock of each variant, zero extra restock on duplicate cancel
    const cancel1 = await sim.adminCancelOrder(orderRes.body.order.id);
    assert.equal(cancel1.restocked, true);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 10);
    assert.equal(sim.variants.get(varLarge).stock_quantity, 4);
    assert.equal(sim.products.get(prodParent).stock_quantity, 100);
    assert.equal(sim.stockMovements.filter((m) => m.movement_type === 'in').length, 2);

    const cancel2 = await sim.adminCancelOrder(orderRes.body.order.id);
    assert.equal(cancel2.restocked, false);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 10);
    assert.equal(sim.variants.get(varLarge).stock_quantity, 4);
    assert.equal(sim.stockMovements.filter((m) => m.movement_type === 'in').length, 2);
  });

  it('preserves legacy variant_id NULL carts, enforces partial uniqueness, blocks base-price bypass (VARIANT_REQUIRED), and covers simple + direct buy flows', async () => {
    const { sim, userA, addrA, prodSimple, prodParent, varSmall } = setupSimulator();
    const cart = sim._getOrCreateCart(userA);

    // 1. Legacy cart row with variant_id NULL for a simple product -> works seamlessly
    sim.insertRawCartRow({ cartId: cart.id, productId: prodSimple, variantId: null, quantity: 2 });
    // Partial unique index forbids duplicate NULL variant row on same (cart_id, product_id)
    assert.throws(
      () => sim.insertRawCartRow({ cartId: cart.id, productId: prodSimple, variantId: null, quantity: 1 }),
      /UNIQUE_VIOLATION_NULL_VARIANT/,
    );

    // 2. Legacy cart row with variant_id NULL for a product that has active variants -> preserved but flagged & blocked
    const legacyVarRow = sim.insertRawCartRow({ cartId: cart.id, productId: prodParent, variantId: null, quantity: 1 });
    const viewWithLegacy = sim.fetchCart(userA);
    assert.equal(viewWithLegacy.items.length, 2);
    assert.equal(viewWithLegacy.hasUnavailableItems, true);
    assert.equal(viewWithLegacy.subtotal, 50.0); // Only simple product (2 * 25.00); legacy variant-less row excluded!
    assert.equal(
      viewWithLegacy.items.find((i) => i.id === legacyVarRow.id).requiresVariantSelection,
      true,
    );

    // Adding a variant-required product without variantId is blocked in addToCart, startBuyNow, AND createOrder (backend/RPC)
    const addWithoutVar = sim.addToCart({ userId: userA, productId: prodParent, variantId: null, quantity: 1 });
    assert.equal(addWithoutVar.success, false);
    assert.equal(addWithoutVar.code, 'VARIANT_REQUIRED');

    const buyNowWithoutVar = sim.startBuyNow({
      productId: prodParent,
      variantId: null,
      quantity: 1,
      clientClaimedPrice: 1.0,
    });
    assert.equal(buyNowWithoutVar.success, false);
    assert.equal(buyNowWithoutVar.code, 'VARIANT_REQUIRED');

    const quoteBypass = await sim.createQuote({ userId: userA, addressId: addrA, provider: 'tomtom', distanceMeters: 5000 });
    const rpcBypassRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'delivery',
      shippingAddressId: addrA,
      shippingQuoteId: quoteBypass.id,
      items: [{ product_id: prodParent, variant_id: null, quantity: 1 }],
      idempotencyKey: 'idem-bypass-variant-required',
    });
    assert.equal(rpcBypassRes.status, 422);
    assert.equal(rpcBypassRes.body.code, 'VARIANT_REQUIRED');

    // 3. Direct purchase (startBuyNow) with simple product (uses authoritative DB price even if client claims 1.00)
    const simpleBuyNow = sim.startBuyNow({
      productId: prodSimple,
      variantId: null,
      quantity: 2,
      clientClaimedPrice: 1.0,
    });
    assert.equal(simpleBuyNow.success, true);
    assert.equal(simpleBuyNow.item.unitPrice, 25.0);

    const simpleOrderRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'pickup',
      items: [{ product_id: prodSimple, variant_id: null, quantity: 2 }],
      idempotencyKey: 'idem-simple-buy-now',
    });
    assert.equal(simpleOrderRes.status, 201);
    assert.equal(simpleOrderRes.body.order.subtotal, 50.0);
    assert.equal(sim.products.get(prodSimple).stock_quantity, 3); // 5 - 2

    // 4. Direct purchase (startBuyNow) with valid variant uses variant price & decrements only variant stock
    const variantBuyNow = sim.startBuyNow({
      productId: prodParent,
      variantId: varSmall,
      quantity: 2,
      clientClaimedPrice: 1.0,
    });
    assert.equal(variantBuyNow.success, true);
    assert.equal(variantBuyNow.item.unitPrice, 12.5);

    const varBuyNowRes = await sim.createOrder({
      userId: userA,
      deliveryType: 'pickup',
      items: [{ product_id: prodParent, variant_id: varSmall, quantity: 2 }],
      idempotencyKey: 'idem-var-buy-now',
    });
    assert.equal(varBuyNowRes.status, 201);
    assert.equal(varBuyNowRes.body.order.subtotal, 25.0);
    assert.equal(sim.variants.get(varSmall).stock_quantity, 8);
    assert.equal(sim.products.get(prodParent).stock_quantity, 100);
  });
});

// =============================================================================
// SUITE 3: Static SQL Audit of Fase 1, Fase 2, Rollbacks & Verify Scripts
// =============================================================================

function extractCreateFunctionBlock(sql, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${escaped}\\b[\\s\\S]*?\\$\\$;`,
    'i',
  );
  const match = sql.match(pattern);
  return match ? match[0] : null;
}

function stripSqlComments(sql) {
  return stripSqlCommentsAndLiterals(sql, { keepSingleQuotedLiterals: true });
}

function stripSqlCommentsAndLiterals(sql, { keepSingleQuotedLiterals = false } = {}) {
  let out = '';
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    // Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') {
        i += 1;
      }
      out += ' ';
      continue;
    }

    // Block comment: /* ... */ (supports PostgreSQL nested block comments)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal ('...' or E'...')
    if (ch === '\'' || ((ch === 'E' || ch === 'e') && next === '\'')) {
      const start = i;
      const isEscapedLiteral = ch === 'E' || ch === 'e';
      i += isEscapedLiteral ? 2 : 1;
      while (i < n) {
        if (isEscapedLiteral && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === '\'') {
          if (sql[i + 1] === '\'') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += keepSingleQuotedLiterals ? sql.slice(start, i) : ' \'__STR__\' ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

describe('Suite 3 — Static SQL Audit of Fase 1, Fase 2, Rollbacks & Verify Scripts', () => {
  it('enforces server-only RLS, grants, and ToS compliance on public.shipping_quotes and public.settings_migration_snapshots (Fase 1)', async () => {
    const sqlPath = path.join(
      REPO_ROOT,
      'supabase',
      'migrations',
      '20261222140000_km_based_shipping.sql',
    );
    const sql = await fs.readFile(sqlPath, 'utf8');

    const createTableMatch = sql.match(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.shipping_quotes\s*\([\s\S]*?\);/i,
    );
    assert.ok(createTableMatch, 'CREATE TABLE public.shipping_quotes must exist');
    const tableSql = createTableMatch[0];

    // No destination coordinates and no raw provider payloads (TomTom ToS compliance)
    assert.doesNotMatch(tableSql, /\b(dest_lat|dest_lng|destination_lat|destination_lng|raw_payload|raw_response|provider_payload)\b/i);
    assert.match(tableSql, /consumed_at\s+IS\s+NULL\s+AND\s+order_id\s+IS\s+NULL/i);
    assert.match(tableSql, /consumed_at\s+IS\s+NOT\s+NULL\s+AND\s+order_id\s+IS\s+NOT\s+NULL/i);

    assert.match(sql, /ALTER\s+TABLE\s+public\.shipping_quotes\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.shipping_quotes\s+FROM\s+PUBLIC/i);
    assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.shipping_quotes\s+FROM\s+anon/i);
    assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.shipping_quotes\s+FROM\s+authenticated/i);
    assert.match(sql, /GRANT\s+ALL\s+ON\s+TABLE\s+public\.shipping_quotes\s+TO\s+service_role/i);
    assert.doesNotMatch(sql, /CREATE\s+POLICY[\s\S]*?ON\s+public\.shipping_quotes\b/i);

    // Server-only settings_migration_snapshots table + pre-update capture
    const snapTableMatch = sql.match(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.settings_migration_snapshots\s*\([\s\S]*?\);/i,
    );
    assert.ok(snapTableMatch, 'CREATE TABLE public.settings_migration_snapshots must exist');
    const snapSql = snapTableMatch[0];
    for (const col of [
      'migration_version',
      'setting_key',
      'existed',
      'previous_value',
      'previous_jsonb_type',
      'previous_updated_at',
      'captured_at',
    ]) {
      assert.match(snapSql, new RegExp(`\\b${col}\\b`, 'i'), `settings_migration_snapshots must define ${col}`);
    }
    assert.match(snapSql, /PRIMARY\s+KEY\s*\(\s*migration_version\s*,\s*setting_key\s*\)/i);

    assert.match(sql, /ALTER\s+TABLE\s+public\.settings_migration_snapshots\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.settings_migration_snapshots\s+FROM\s+PUBLIC/i);
    assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.settings_migration_snapshots\s+FROM\s+anon/i);
    assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.settings_migration_snapshots\s+FROM\s+authenticated/i);
    assert.match(sql, /GRANT\s+ALL\s+ON\s+TABLE\s+public\.settings_migration_snapshots\s+TO\s+service_role/i);
    assert.doesNotMatch(sql, /CREATE\s+POLICY[\s\S]*?ON\s+public\.settings_migration_snapshots\b/i);

    // Snapshot capture happens BEFORE updating public.settings using ON CONFLICT (migration_version, setting_key) DO NOTHING
    const snapInsertPattern =
      /INSERT\s+INTO\s+public\.settings_migration_snapshots[\s\S]*?ON\s+CONFLICT\s*\(\s*migration_version\s*,\s*setting_key\s*\)\s*DO\s+NOTHING\s*;/i;
    const snapInsertMatch = sql.match(snapInsertPattern);
    assert.ok(
      snapInsertMatch,
      'settings_migration_snapshots must insert with ON CONFLICT (migration_version, setting_key) DO NOTHING',
    );
    const snapInsertSql = snapInsertMatch[0];
    assert.match(snapInsertSql, /'20261222140000_km_based_shipping'/);
    assert.match(snapInsertSql, /'pickup_address'/);
    assert.match(snapInsertSql, /'delivery_settings'/);
    assert.match(snapInsertSql, /jsonb_typeof\(/i);

    const settingsUpsertIdx = sql.search(/INSERT\s+INTO\s+public\.settings\s*\(/i);
    assert.ok(settingsUpsertIdx > 0, 'settings upsert must exist');
    assert.ok(
      snapInsertMatch.index < settingsUpsertIdx,
      'Snapshot capture must execute strictly BEFORE updating public.settings',
    );
  });

  it('enforces SECURITY DEFINER, search_path, service_role grants, FOR UPDATE, and ORDER BY in RPCs', async () => {
    const sqlPath = path.join(
      REPO_ROOT,
      'supabase',
      'migrations',
      '20261222140000_km_based_shipping.sql',
    );
    const sql = await fs.readFile(sqlPath, 'utf8');

    const rpcNames = [
      'cleanup_expired_shipping_quotes',
      'create_ecommerce_order_atomic',
      'admin_update_order_status',
      'admin_create_pos_order',
    ];

    for (const fnName of rpcNames) {
      const fnBlock = extractCreateFunctionBlock(sql, fnName);
      assert.ok(fnBlock, `Function public.${fnName} must be defined`);
      assert.match(fnBlock, /SECURITY\s+DEFINER/i, `${fnName} must be SECURITY DEFINER`);
      assert.match(
        fnBlock,
        /SET\s+search_path\s*=\s*public\s*,\s*pg_temp/i,
        `${fnName} must lock search_path = public, pg_temp`,
      );
    }

    // service_role-only execution on cleanup and create_ecommerce_order_atomic
    assert.match(
      sql,
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.cleanup_expired_shipping_quotes\(INTEGER\)\s+FROM\s+PUBLIC\s*,\s*anon\s*,\s*authenticated/i,
    );
    assert.match(
      sql,
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.cleanup_expired_shipping_quotes\(INTEGER\)\s+TO\s+service_role/i,
    );
    assert.match(
      sql,
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.create_ecommerce_order_atomic\([\s\S]*?\)\s+FROM\s+PUBLIC\s*,\s*anon\s*,\s*authenticated/i,
    );
    assert.match(
      sql,
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.create_ecommerce_order_atomic\([\s\S]*?\)\s+TO\s+service_role/i,
    );


    // Locking, deterministic ORDER BY, and VARIANT_REQUIRED inside create_ecommerce_order_atomic
    const atomicFn = extractCreateFunctionBlock(sql, 'create_ecommerce_order_atomic');
    assert.match(atomicFn, /FROM\s+public\.shipping_quotes[\s\S]*?FOR\s+UPDATE/i);
    assert.match(atomicFn, /ORDER\s+BY[\s\S]*?product_id[\s\S]*?ASC[\s\S]*?FROM\s+public\.products[\s\S]*?FOR\s+UPDATE/i);
    assert.match(atomicFn, /ORDER\s+BY[\s\S]*?variant_id[\s\S]*?ASC[\s\S]*?FROM\s+public\.product_variants[\s\S]*?FOR\s+UPDATE/i);
    assert.match(atomicFn, /VARIANT_REQUIRED/i);
    assert.match(atomicFn, /set_config\(\s*'saturno\.bypass_stock_trigger'\s*,\s*'true'\s*,\s*true\s*\)/i);

    // Trigger bypass + service_role + is_admin in prevent_direct_stock_change
    const triggerFn = extractCreateFunctionBlock(sql, 'prevent_direct_stock_change');
    assert.ok(triggerFn, 'prevent_direct_stock_change must be defined');
    assert.match(triggerFn, /SET\s+search_path\s*=\s*public\s*,\s*pg_temp/i);
    assert.match(triggerFn, /current_setting\(\s*'saturno\.bypass_stock_trigger'\s*,\s*true\s*\)\s*=\s*'true'/i);
    assert.match(triggerFn, /service_role/i);
    assert.match(triggerFn, /public\.is_admin\(\)/i);
  });

  it('checks orders_payment_method_check conditionally, avoids legacy checkout premise, preserves shipping_zones, and isolates Fase 2 cutover + snapshot-faithful rollbacks', async () => {
    const fase1Path = path.join(
      REPO_ROOT,
      'supabase',
      'migrations',
      '20261222140000_km_based_shipping.sql',
    );
    const fase2Path = path.join(
      REPO_ROOT,
      'supabase',
      'migrations',
      '20261223120000_km_based_shipping_rls_cutover.sql',
    );
    const rb1Path = path.join(
      REPO_ROOT,
      'supabase',
      'rollbacks',
      '20261222140000_km_based_shipping_rollback.sql',
    );
    const rb2Path = path.join(
      REPO_ROOT,
      'supabase',
      'rollbacks',
      '20261223120000_km_based_shipping_rls_cutover_rollback.sql',
    );

    const [sql, fase2Sql, rb1Sql, rb2Sql] = await Promise.all([
      fs.readFile(fase1Path, 'utf8'),
      fs.readFile(fase2Path, 'utf8'),
      fs.readFile(rb1Path, 'utf8'),
      fs.readFile(rb2Path, 'utf8'),
    ]);

    const activeFase1 = stripSqlComments(sql);

    // shipping_zones preserved intact in all migrations
    assert.doesNotMatch(activeFase1, /\b(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b[\s\S]*?shipping_zones/i);

    // Official origin coordinates present and legacy wrong coords guarded
    assert.match(sql, /-19\.780838/);
    assert.match(sql, /-43\.936634/);
    assert.match(sql, /-19\.7595/);
    assert.match(sql, /-43\.8514/);

    // cart_items.variant_id + partial unique indexes + validation trigger in Fase 1
    assert.match(sql, /ALTER\s+TABLE\s+public\.cart_items[\s\S]*?ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+variant_id\s+UUID\s+NULL/i);
    assert.match(sql, /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+cart_items_cart_product_null_variant_uidx\s+ON\s+public\.cart_items\s*\(\s*cart_id\s*,\s*product_id\s*\)\s+WHERE\s+variant_id\s+IS\s+NULL/i);
    assert.match(sql, /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+cart_items_cart_product_variant_uidx\s+ON\s+public\.cart_items\s*\(\s*cart_id\s*,\s*product_id\s*,\s*variant_id\s*\)\s+WHERE\s+variant_id\s+IS\s+NOT\s+NULL/i);
    assert.match(sql, /CREATE\s+TRIGGER\s+cart_items_validate_variant_trg/i);

    // Conditional orders_payment_method_check via pg_get_constraintdef (no unconditional DROP+ADD)
    const paymentChkBlockMatch = activeFase1.match(
      /DO\s+\$\$[\s\S]*?orders_payment_method_check[\s\S]*?END\s+\$\$\s*;/i,
    );
    assert.ok(paymentChkBlockMatch, 'orders_payment_method_check must be checked inside a DO $$ block');
    const paymentChkBlock = paymentChkBlockMatch[0];
    assert.match(paymentChkBlock, /pg_get_constraintdef\(/i);
    for (const method of [
      'pix',
      'abacate_pix',
      'credit_card',
      'cash_on_delivery',
      'stripe_online',
      'cash',
      'pix_pos',
      'debit_card',
    ]) {
      assert.match(paymentChkBlock, new RegExp(`'${method}'`, 'i'));
    }
    assert.match(paymentChkBlock, /\bIF\b[\s\S]*?\bRAISE\s+NOTICE\b[\s\S]*?\bELSE\b[\s\S]*?ALTER\s+TABLE\s+public\.orders\s+DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+orders_payment_method_check/i);
    // Ensure no unconditional DROP CONSTRAINT outside the conditional DO block
    const withoutPaymentBlock = activeFase1.replace(paymentChkBlock, '');
    assert.doesNotMatch(
      withoutPaymentBlock,
      /DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+orders_payment_method_check/i,
    );

    // No premise of fully functional legacy client-direct checkout in production
    assert.doesNotMatch(sql, /compatíveis\s+com\s+AMBOS\s+os\s+checkouts/i);
    assert.doesNotMatch(sql, /Compatibilidade\s+transitória\s+para\s+checkout\s+antigo\s+em\s+abas\s+abertas/i);
    assert.match(sql, /order_items[\s\S]*?stock_movements[\s\S]*?is_admin\(\)/i);
    assert.match(sql, /NÃO\s+assume\s+checkout\s+legado\s+funcional\s+completo/i);

    // Fase 1 stays additive on orders/order_items/stock_movements policies until Fase 2
    assert.doesNotMatch(activeFase1, /DROP\s+POLICY\s+IF\s+EXISTS\s+"Clientes criam pedidos"/i);
    assert.doesNotMatch(activeFase1, /DROP\s+POLICY\s+IF\s+EXISTS\s+"Clientes e admins inserem itens de pedidos"/i);
    assert.doesNotMatch(activeFase1, /CREATE\s+POLICY[\s\S]*?ON\s+public\.(order_items|stock_movements)/i);

    // Fase 2 performs restrictive RLS cutover & revokes legacy decrement_checkout_stock
    assert.match(fase2Sql, /DROP\s+POLICY\s+IF\s+EXISTS\s+"Clientes criam pedidos"\s+ON\s+public\.orders/i);
    assert.match(fase2Sql, /CREATE\s+POLICY\s+"Admin insere pedidos"\s+ON\s+public\.orders\s+FOR\s+INSERT\s+WITH\s+CHECK\s*\(\s*public\.is_admin\(\)\s*\)/i);
    assert.match(fase2Sql, /DROP\s+POLICY\s+IF\s+EXISTS\s+"Clientes e admins inserem itens de pedidos"\s+ON\s+public\.order_items/i);
    assert.match(fase2Sql, /CREATE\s+POLICY\s+"Admin insere itens"\s+ON\s+public\.order_items\s+FOR\s+INSERT\s+WITH\s+CHECK\s*\(\s*public\.is_admin\(\)\s*\)/i);
    assert.match(fase2Sql, /DROP\s+POLICY\s+IF\s+EXISTS\s+"Clientes e admins registram stock_movements"\s+ON\s+public\.stock_movements/i);
    assert.match(fase2Sql, /DROP\s+POLICY\s+IF\s+EXISTS\s+"Clientes reduzem estoque na compra"\s+ON\s+public\.products/i);
    assert.match(fase2Sql, /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.decrement_checkout_stock\(UUID,\s*INTEGER,\s*UUID\)\s+FROM\s+PUBLIC\s*,\s*anon\s*,\s*authenticated/i);
    assert.match(fase2Sql, /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.decrement_checkout_stock\(UUID,\s*INTEGER,\s*UUID\)\s+TO\s+service_role/i);

    // Non-destructive rollbacks (zero DROP TABLE / DROP COLUMN / DELETE / TRUNCATE outside comments & string literals)
    const activeRb1 = stripSqlComments(rb1Sql);
    const activeRb2 = stripSqlComments(rb2Sql);
    const activeRb1NoStrings = stripSqlCommentsAndLiterals(rb1Sql);
    const activeRb2NoStrings = stripSqlCommentsAndLiterals(rb2Sql);

    assert.doesNotMatch(activeRb1NoStrings, /\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE)\b/i);
    assert.doesNotMatch(activeRb2NoStrings, /\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE)\b/i);

    // Fase 1 rollback restores exact pickup_address & delivery_settings from settings_migration_snapshots without type coercion
    assert.match(activeRb1, /FROM\s+public\.settings_migration_snapshots/i);
    assert.match(activeRb1, /migration_version\s*=\s*'20261222140000_km_based_shipping'/i);
    assert.match(activeRb1, /setting_key\s+IN\s*\(\s*'pickup_address'\s*,\s*'delivery_settings'\s*\)/i);
    assert.match(activeRb1, /INSERT\s+INTO\s+public\.settings\s*\(\s*key\s*,\s*value\s*,\s*updated_at\s*\)[\s\S]*?ON\s+CONFLICT\s*\(\s*key\s*\)\s*DO\s+UPDATE/i);
    // Mandatory snapshots abort the whole transaction (no silent partial rollback)
    assert.match(activeRb1, /^\s*BEGIN\s*;/im);
    assert.match(activeRb1, /^\s*COMMIT\s*;/im);
    assert.ok(activeRb1.search(/^\s*BEGIN\s*;/im) < activeRb1.search(/^\s*COMMIT\s*;/im));
    assert.match(activeRb1, /RAISE\s+EXCEPTION\s+'ROLLBACK_ABORTED:\s+tabela\s+public\.settings_migration_snapshots/i);
    assert.match(activeRb1, /RAISE\s+EXCEPTION\s+'ROLLBACK_ABORTED:\s+snapshot\s+obrigatório\s+ausente[^']*pickup_address/i);
    assert.match(activeRb1, /RAISE\s+EXCEPTION\s+'ROLLBACK_ABORTED:\s+snapshot\s+obrigatório\s+ausente[^']*delivery_settings/i);
    assert.doesNotMatch(activeRb1, /RAISE\s+WARNING\s+'Snapshot\s+ausente/i);
    // set_settings_updated_at documented and never disabled
    assert.match(rb1Sql, /set_settings_updated_at\s+BEFORE\s+UPDATE/);
    assert.doesNotMatch(activeRb1, /DISABLE\s+TRIGGER/i);
    assert.doesNotMatch(activeRb1, /value\s*-\s*'pricing_mode'/i);
    assert.match(activeRb1, /CREATE\s+POLICY\s+"Clientes criam pedidos"[\s\S]*?public\.is_owner\(\s*user_id\s*\)/i);

    assert.match(activeRb2, /CREATE\s+POLICY\s+"Clientes criam pedidos"[\s\S]*?public\.is_owner\(\s*user_id\s*\)/i);
    assert.match(stripSqlComments(sql), /RAISE EXCEPTION 'STOCK_RPC_PRIVILEGES_INVALID'/);
    // Both migrations and both rollbacks must preserve the restriction.
    for (const active of [stripSqlComments(sql), stripSqlComments(fase2Sql), activeRb1, activeRb2]) {
      assert.match(active, /REVOKE ALL ON FUNCTION public\.decrement_checkout_stock\(UUID, INTEGER, UUID\) FROM PUBLIC, anon, authenticated;/i);
      assert.match(active, /GRANT EXECUTE ON FUNCTION public\.decrement_checkout_stock\(UUID, INTEGER, UUID\) TO service_role;/i);
      assert.doesNotMatch(active, /GRANT\s+[^;]*decrement_checkout_stock[^;]*\bTO\b[^;]*\b(PUBLIC|anon|authenticated)\b/i);
    }

    // No double decrement / double restock on variants in RPCs
    const atomicFn = extractCreateFunctionBlock(sql, 'create_ecommerce_order_atomic');
    const cancelFn = extractCreateFunctionBlock(sql, 'admin_update_order_status');
    const posFn = extractCreateFunctionBlock(sql, 'admin_create_pos_order');
    assert.ok(atomicFn && cancelFn && posFn);
    assert.match(atomicFn, /IF\s+v_consolidated\.variant_id\s+IS\s+NOT\s+NULL[\s\S]*?UPDATE\s+public\.product_variants[\s\S]*?ELSE[\s\S]*?UPDATE\s+public\.products/i);
    assert.match(cancelFn, /IF\s+v_item\.variant_id\s+IS\s+NOT\s+NULL[\s\S]*?UPDATE\s+public\.product_variants[\s\S]*?ELSE[\s\S]*?UPDATE\s+public\.products/i);
    assert.match(posFn, /IF\s+v_consolidated\.variant_id\s+IS\s+NOT\s+NULL[\s\S]*?UPDATE\s+public\.product_variants[\s\S]*?ELSE[\s\S]*?UPDATE\s+public\.products/i);
  });

  it('wraps Fase 1, Fase 2 and both rollbacks in a single BEGIN/COMMIT with only transaction-compatible statements and no swallowed errors', async () => {
    const files = [
      ['migrations', '20261222140000_km_based_shipping.sql'],
      ['migrations', '20261223120000_km_based_shipping_rls_cutover.sql'],
      ['rollbacks', '20261222140000_km_based_shipping_rollback.sql'],
      ['rollbacks', '20261223120000_km_based_shipping_rls_cutover_rollback.sql'],
    ];
    for (const [dir, name] of files) {
      const raw = await fs.readFile(path.join(REPO_ROOT, 'supabase', dir, name), 'utf8');
      const active = stripSqlComments(raw).trim();
      const activeNoStrings = stripSqlCommentsAndLiterals(raw);

      assert.match(active, /^BEGIN\s*;/i, `${name} must start with BEGIN;`);
      assert.match(active, /COMMIT\s*;$/i, `${name} must end with COMMIT;`);
      assert.equal((active.match(/^\s*BEGIN\s*;/gim) || []).length, 1, `${name} must have exactly one BEGIN;`);
      assert.equal((active.match(/^\s*COMMIT\s*;/gim) || []).length, 1, `${name} must have exactly one COMMIT;`);
      assert.doesNotMatch(
        activeNoStrings,
        /\bCONCURRENTLY\b|\bVACUUM\b|\bADD\s+VALUE\b|\bALTER\s+SYSTEM\b|\bCREATE\s+DATABASE\b|\bSTART\s+TRANSACTION\b|\bSAVEPOINT\b|^\s*ROLLBACK\s*;|^\s*END\s+TRANSACTION\b/im,
        `${name} must not contain statements incompatible with a transaction block`,
      );
      assert.match(raw, /EXECUÇÃO TRANSACIONAL INTEGRAL/, `${name} must document transactional execution`);

      // No error swallowing outside function bodies: only prevent_direct_stock_change may catch JSON parse errors
      const totalHandlers = (activeNoStrings.match(/\bEXCEPTION\s+WHEN\b/gi) || []).length;
      if (name === '20261222140000_km_based_shipping.sql') {
        const fn = extractCreateFunctionBlock(stripSqlComments(raw), 'prevent_direct_stock_change');
        assert.ok(fn);
        const fnHandlers = (fn.match(/\bEXCEPTION\s+WHEN\b/gi) || []).length;
        assert.equal(totalHandlers, fnHandlers, 'Fase 1 must not swallow errors outside prevent_direct_stock_change');
      } else {
        assert.equal(totalHandlers, 0, `${name} must not swallow errors`);
      }
    }
  });

  it('rejects invalid Fase 1 rollback snapshots (missing, existed=false, NULL value, missing or incompatible JSON type)', async () => {
    const raw = await fs.readFile(
      path.join(REPO_ROOT, 'supabase', 'rollbacks', '20261222140000_km_based_shipping_rollback.sql'),
      'utf8',
    );
    const active = stripSqlComments(raw);
    assert.match(active, /WHEN\s+'pickup_address'\s+THEN\s+'string'/i);
    assert.match(active, /WHEN\s+'delivery_settings'\s+THEN\s+'object'/i);
    assert.match(active, /IF\s+v_snap\.existed\s+IS\s+DISTINCT\s+FROM\s+true\s+THEN\s+RAISE\s+EXCEPTION/i);
    assert.match(active, /IF\s+v_snap\.previous_value\s+IS\s+NULL\s+THEN\s+RAISE\s+EXCEPTION/i);
    assert.match(active, /IF\s+v_snap\.previous_jsonb_type\s+IS\s+NULL\s+THEN\s+RAISE\s+EXCEPTION/i);
    assert.match(active, /IF\s+v_snap\.previous_jsonb_type\s+IS\s+DISTINCT\s+FROM\s+v_expected_type\s+THEN\s+RAISE\s+EXCEPTION/i);
    assert.match(active, /IF\s+jsonb_typeof\(v_snap\.previous_value\)\s+IS\s+DISTINCT\s+FROM\s+v_expected_type\s+THEN\s+RAISE\s+EXCEPTION/i);
    assert.doesNotMatch(active, /RAISE\s+WARNING/i, 'rollback must never degrade invalid snapshots to warnings');
    // Validation loop runs entirely before the single write loop
    const firstException = active.search(/RAISE\s+EXCEPTION\s+'ROLLBACK_ABORTED/i);
    const lastException = active.lastIndexOf('ROLLBACK_ABORTED');
    const firstWrite = active.search(/INSERT\s+INTO\s+public\.settings\s*\(/i);
    assert.ok(firstException >= 0 && firstWrite > lastException, 'all validations must precede the first write to public.settings');
    assert.equal((active.match(/INSERT\s+INTO\s+public\.settings\s*\(/gi) || []).length, 1);
  });

  it('enforces strictly read-only SQL (BEGIN TRANSACTION READ ONLY ... COMMIT, zero write commands) across all 3 scripts/verify-*.sql', async () => {
    const scriptsDir = path.join(REPO_ROOT, 'scripts');
    const dirEntries = await fs.readdir(scriptsDir);
    const verifyFiles = dirEntries.filter((f) => /^verify-.*\.sql$/i.test(f)).sort();

    assert.deepEqual(verifyFiles, [
      'verify-post-fase1.sql',
      'verify-post-fase2.sql',
      'verify-pre-publish.sql',
    ]);

    const contentsByFile = new Map();
    for (const fileName of verifyFiles) {
      const fullPath = path.join(scriptsDir, fileName);
      const rawSql = await fs.readFile(fullPath, 'utf8');
      contentsByFile.set(fileName, rawSql);

      const stripped = stripSqlCommentsAndLiterals(rawSql);
      const beginMatch = stripped.match(/\bBEGIN\s+TRANSACTION\s+READ\s+ONLY\s*;/i);
      const commitMatch = stripped.match(/\bCOMMIT\s*;/i);
      assert.ok(beginMatch, `${fileName} must contain BEGIN TRANSACTION READ ONLY;`);
      assert.ok(commitMatch, `${fileName} must contain COMMIT;`);
      assert.ok(
        beginMatch.index < commitMatch.index,
        `${fileName} must open BEGIN TRANSACTION READ ONLY before COMMIT`,
      );
      assert.match(stripped, /\bSELECT\b/i, `${fileName} must execute SELECT queries`);

      // Forbidden write/DDL/DCL/NOTIFY tokens outside comments and string literals
      assert.doesNotMatch(
        stripped,
        /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|NOTIFY)\b/i,
        `${fileName} must be strictly read-only without write statements outside comments/string literals`,
      );
    }

    const preSql = contentsByFile.get('verify-pre-publish.sql');
    for (const token of [
      'version()',
      'supabase_migrations.schema_migrations',
      'public.settings',
      'pickup_address',
      'delivery_settings',
      'jsonb_typeof',
      'relrowsecurity',
      'pg_policies',
      'orders_payment_method_check',
      'cart_items',
      'decrement_checkout_stock',
      'admin_update_order_status',
      'admin_create_pos_order',
      'prevent_direct_stock_change',
      'product_variants',
      'shipping_zones',
    ]) {
      assert.ok(preSql.includes(token), `verify-pre-publish.sql must inspect ${token}`);
    }
    // settings export restricted exclusively to pickup_address and delivery_settings
    assert.match(preSql, /FROM public\.settings WHERE key IN \(''pickup_address'', ''delivery_settings''\)/);
    assert.doesNotMatch(preSql, /payment_methods|orders_stock/);
    assert.doesNotMatch(preSql, /FROM public\.settings ORDER BY key/);
    assert.doesNotMatch(preSql, /FULL\s+OUTER\s+JOIN\s+settings_rows/i);

    const post1Sql = contentsByFile.get('verify-post-fase1.sql');
    for (const token of [
      'shipping_quotes',
      'settings_migration_snapshots',
      '20261222140000_km_based_shipping',
      'previous_jsonb_type',
      'cart_items_cart_product_null_variant_uidx',
      'cart_items_cart_product_variant_uidx',
      'cart_items_validate_variant_trg',
      'orders_payment_method_check',
      'create_ecommerce_order_atomic',
      'cleanup_expired_shipping_quotes',
      'admin_update_order_status',
      'admin_create_pos_order',
      'prevent_direct_stock_change',
      'shipping_zones',
    ]) {
      assert.ok(post1Sql.includes(token), `verify-post-fase1.sql must inspect ${token}`);
    }
    // settings export restricted exclusively to pickup_address and delivery_settings
    assert.match(post1Sql, /FROM public\.settings WHERE key IN \(''pickup_address'', ''delivery_settings''\) ORDER BY key/);
    assert.doesNotMatch(post1Sql, /FROM public\.settings ORDER BY key/);
    assert.doesNotMatch(post1Sql, /FULL\s+OUTER\s+JOIN/i);
    assert.doesNotMatch(post1Sql, /\('payment_methods'\)|\('orders_stock'\)/);

    const post2Sql = contentsByFile.get('verify-post-fase2.sql');
    for (const token of [
      'Admin insere pedidos',
      'Clientes criam pedidos',
      'Admin insere itens',
      'stock_movements',
      'Clientes reduzem estoque na compra',
      'decrement_checkout_stock',
      'service_role',
      'shipping_quotes',
      'settings_migration_snapshots',
    ]) {
      assert.ok(post2Sql.includes(token), `verify-post-fase2.sql must inspect ${token}`);
    }
  });
});

describe('Delivery area — maximum 80 km by route, pickup exempt', () => {
  it('validates the exact boundary and fails closed for invalid distances', () => {
    assert.equal(MAX_DELIVERY_DISTANCE_METERS, 80000);
    for (const distance of [0, 79999, 80000]) assert.doesNotThrow(() => assertWithinDeliveryArea(distance));
    for (const distance of [80001, 999999]) {
      assert.throws(() => assertWithinDeliveryArea(distance), { code: 'OUTSIDE_DELIVERY_AREA', status: 422 });
    }
    for (const distance of [NaN, Infinity, -1]) {
      assert.throws(() => assertWithinDeliveryArea(distance), { code: 'SHIPPING_UNAVAILABLE' });
    }
  });

  it('rejects an out-of-area TomTom route without trying another provider', async () => {
    for (const meters of [80000, 80001]) {
      const result = calculateShippingQuote({
        address: SAMPLE_ADDRESS, tomtomApiKey: 'mock', geoapifyApiKey: 'mock',
        fetchImpl: async url => {
          const s = String(url);
          if (s.includes('api.tomtom.com/search/2/geocode')) return makeJsonResponse(makeTomTomPointGeocode());
          if (s.includes('api.tomtom.com/routing/1/calculateRoute')) return makeJsonResponse(makeTomTomRoute(meters));
          assert.fail('An out-of-area TomTom route must not fall back to Geoapify');
        },
      });
      if (meters === 80000) assert.equal((await result).shippingCost, 136);
      else await assert.rejects(result, { code: 'OUTSIDE_DELIVERY_AREA', status: 422 });
    }
  });

  it('enforces the same boundary for the Geoapify fallback', async () => {
    for (const meters of [80000, 80001]) {
      const result = calculateShippingQuote({
        address: SAMPLE_ADDRESS, geoapifyApiKey: 'mock',
        fetchImpl: async url => String(url).includes('/geocode/search')
          ? makeJsonResponse(makeGeoapifyBuildingGeocode())
          : makeJsonResponse(makeGeoapifyRoute(meters)),
      });
      if (meters === 80000) assert.equal((await result).shippingCost, 136);
      else await assert.rejects(result, { code: 'OUTSIDE_DELIVERY_AREA', status: 422 });
    }
  });

  it('guards cached quotes and checkout quotes before reuse or order creation', async () => {
    const calculate = await fs.readFile(path.join(REPO_ROOT,'supabase/functions/calculate-shipping/index.ts'),'utf8');
    const order = await fs.readFile(path.join(REPO_ROOT,'supabase/functions/create-order/index.ts'),'utf8');
    assert.match(calculate, /if \(existingQuote\) \{\s*assertWithinDeliveryArea\(Number\(existingQuote.distance_meters\)\)/);
    assert.match(order, /assertWithinDeliveryArea\(Number\(quote.distance_meters\)\);\s*validQuote = quote;/);
    assert.ok(order.indexOf('assertWithinDeliveryArea(Number(quote.distance_meters))') < order.indexOf("'create_ecommerce_order_atomic'"));
    assert.match(order, /p_shipping_quote_id: deliveryType === 'delivery' \? validQuote!\.id : null/);
  });
});
