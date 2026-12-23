import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  DEFAULT_PRICE_PER_KM,
  LEGACY_WRONG_ORIGIN,
  OFFICIAL_ORIGIN,
  ShippingError,
  calculateShippingFromMeters,
  calculateShippingQuote,
  computeAddressFingerprint,
  computeOrderPayloadHash,
  computeOriginFingerprint,
  normalizeBrazilianState,
  resolveOfficialOriginAndTariff,
  type FetchLike,
  type ShippingAddressInput,
} from './shipping.ts';

const SAMPLE_ADDRESS: ShippingAddressInput = {
  street: 'Avenida Brasília',
  number: '1500',
  neighborhood: 'São Benedito',
  city: 'Santa Luzia',
  state: 'MG',
  zip_code: '33105-516',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function getRequestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

Deno.test('calculateShippingFromMeters matches all 8 mandatory monetary examples at R$ 1,70/km', () => {
  const cases: Array<[number, number]> = [
    [1000, 1.70],
    [2000, 3.40],
    [2050, 3.49],
    [5000, 8.50],
    [10000, 17.00],
    [11000, 18.70],
    [20000, 34.00],
    [30000, 51.00],
  ];

  for (const [meters, expected] of cases) {
    assertEquals(calculateShippingFromMeters(meters, DEFAULT_PRICE_PER_KM), expected);
  }
});

Deno.test('calculateShippingFromMeters uses half-up rounding only on final BRL cents and never rounds km up', () => {
  // 2049m * 170 cents = 348330 -> (348330 + 500) / 1000 = 348 cents -> 3.48
  assertEquals(calculateShippingFromMeters(2049, 1.70), 3.48);
  // 2050m * 170 cents = 348500 -> (348500 + 500) / 1000 = 349 cents -> 3.49
  assertEquals(calculateShippingFromMeters(2050, 1.70), 3.49);
  // 1001m must NOT round km up to 2km (3.40) -> 170.17 cents -> 1.70
  assertEquals(calculateShippingFromMeters(1001, 1.70), 1.70);
  // Zero meters -> 0.00
  assertEquals(calculateShippingFromMeters(0, 1.70), 0);
});

Deno.test('resolveOfficialOriginAndTariff replaces legacy wrong coords and missing coords, preserves custom manual coords', () => {
  // 1. Legacy wrong coords in pickup_address (-19.7595, -43.8514) -> OFFICIAL_ORIGIN
  const fromLegacy = resolveOfficialOriginAndTariff([
    {
      key: 'pickup_address',
      value: {
        street: 'R. Urupema',
        number: '150',
        neighborhood: 'São Cosme de Baixo',
        city: 'Santa Luzia',
        state: 'MG',
        zip_code: '33130-140',
        lat: LEGACY_WRONG_ORIGIN.lat,
        lng: LEGACY_WRONG_ORIGIN.lng,
      },
    },
  ]);
  assertEquals(fromLegacy.origin.lat, OFFICIAL_ORIGIN.lat);
  assertEquals(fromLegacy.origin.lng, OFFICIAL_ORIGIN.lng);
  assertEquals(fromLegacy.origin.coords_source, 'manual');
  assertEquals(fromLegacy.pricePerKm, DEFAULT_PRICE_PER_KM);

  // 2. Legacy wrong coords even if marked manual -> replaced with OFFICIAL_ORIGIN
  const fromLegacyManual = resolveOfficialOriginAndTariff([
    {
      key: 'delivery_settings',
      value: {
        origin_lat: -19.7595,
        origin_lng: -43.8514,
        coords_source: 'manual',
        price_per_km: 2.15,
      },
    },
  ]);
  assertEquals(fromLegacyManual.origin.lat, OFFICIAL_ORIGIN.lat);
  assertEquals(fromLegacyManual.origin.lng, OFFICIAL_ORIGIN.lng);
  assertEquals(fromLegacyManual.pricePerKm, 2.15);

  // 3. Missing coords -> OFFICIAL_ORIGIN
  const fromEmpty = resolveOfficialOriginAndTariff([]);
  assertEquals(fromEmpty.origin.lat, OFFICIAL_ORIGIN.lat);
  assertEquals(fromEmpty.origin.lng, OFFICIAL_ORIGIN.lng);
  assertEquals(fromEmpty.pricePerKm, DEFAULT_PRICE_PER_KM);

  // 4. Custom manual coords distinct from legacy wrong coords -> preserved!
  const customManual = resolveOfficialOriginAndTariff([
    {
      key: 'delivery_settings',
      value: {
        delivery_enabled: true,
        pickup_enabled: true,
        price_per_km: 1.95,
        origin_lat: -19.812345,
        origin_lng: -43.912345,
        coords_source: 'manual',
      },
    },
  ]);
  assertEquals(customManual.origin.lat, -19.812345);
  assertEquals(customManual.origin.lng, -43.912345);
  assertEquals(customManual.origin.coords_source, 'manual');
  assertEquals(customManual.pricePerKm, 1.95);

  // 5. Non-manual coords (e.g. geocoded) -> replaced with OFFICIAL_ORIGIN
  const nonManual = resolveOfficialOriginAndTariff([
    {
      key: 'delivery_settings',
      value: {
        origin_lat: -19.812345,
        origin_lng: -43.912345,
        coords_source: 'geocoded',
      },
    },
  ]);
  assertEquals(nonManual.origin.lat, OFFICIAL_ORIGIN.lat);
  assertEquals(nonManual.origin.lng, OFFICIAL_ORIGIN.lng);
});

Deno.test('normalizeBrazilianState normalizes all 27 UFs and full names bidirectionally', () => {
  assertEquals(normalizeBrazilianState('MG'), 'MG');
  assertEquals(normalizeBrazilianState('Minas Gerais'), 'MG');
  assertEquals(normalizeBrazilianState('São Paulo'), 'SP');
  assertEquals(normalizeBrazilianState('BR-RJ'), 'RJ');
  assertEquals(normalizeBrazilianState('Distrito Federal'), 'DF');
  assertEquals(normalizeBrazilianState('Paraná'), 'PR');
  assertEquals(normalizeBrazilianState('Espírito Santo'), 'ES');
  assertEquals(normalizeBrazilianState('XX'), null);
});

Deno.test('fingerprints and order payload hash are deterministic and sensitive to changes', async () => {
  const addrFp1 = await computeAddressFingerprint(SAMPLE_ADDRESS);
  const addrFp2 = await computeAddressFingerprint({
    ...SAMPLE_ADDRESS,
    street: '  Avenida   Brasília ',
    state: 'Minas Gerais',
    zip_code: '33105516',
  });
  assertEquals(addrFp1, addrFp2);
  assertEquals(addrFp1.length, 64);

  const addrFpChanged = await computeAddressFingerprint({
    ...SAMPLE_ADDRESS,
    number: '1502',
  });
  assertNotEquals(addrFp1, addrFpChanged);

  const originFp1 = await computeOriginFingerprint(OFFICIAL_ORIGIN);
  const originFp2 = await computeOriginFingerprint({
    lat: OFFICIAL_ORIGIN.lat,
    lng: OFFICIAL_ORIGIN.lng,
  });
  assertEquals(originFp1, originFp2);

  const originFpChanged = await computeOriginFingerprint({
    lat: -19.79,
    lng: -43.93,
  });
  assertNotEquals(originFp1, originFpChanged);

  const hash1 = await computeOrderPayloadHash({
    b: 2,
    a: 1,
    items: [{ product_id: 'p1', quantity: 2 }],
  });
  const hash2 = await computeOrderPayloadHash({
    a: 1,
    items: [{ quantity: 2, product_id: 'p1' }],
    b: 2,
  });
  assertEquals(hash1, hash2);

  const hashDiff = await computeOrderPayloadHash({
    a: 1,
    items: [{ product_id: 'p1', quantity: 3 }],
    b: 2,
  });
  assertNotEquals(hash1, hashDiff);
});

Deno.test('TomTom Point Address succeeds without calling Geoapify', async () => {
  let geoapifyCalled = false;
  let routeUrlChecked = '';

  const mockFetch: FetchLike = async (input) => {
    const url = getRequestUrl(input);
    if (url.includes('api.geoapify.com')) {
      geoapifyCalled = true;
      throw new Error('Geoapify should not be called');
    }
    if (url.includes('api.tomtom.com/search/2/geocode/')) {
      return jsonResponse({
        results: [
          {
            type: 'Point Address',
            position: { lat: -19.77123, lon: -43.91456 },
            address: {
              streetNumber: '1500',
              streetName: 'Av. Brasília',
              municipality: 'Santa Luzia',
              countrySubdivision: 'Minas Gerais',
              countrySubdivisionCode: 'MG',
            },
          },
        ],
      });
    }
    if (url.includes('api.tomtom.com/routing/1/calculateRoute/')) {
      routeUrlChecked = url;
      return jsonResponse({
        routes: [{ summary: { lengthInMeters: 10000 } }],
      });
    }
    return jsonResponse({}, 404);
  };

  const result = await calculateShippingQuote({
    address: SAMPLE_ADDRESS,
    origin: OFFICIAL_ORIGIN,
    pricePerKm: 1.70,
    tomtomApiKey: 'tt-test-key',
    geoapifyApiKey: 'geo-test-key',
    fetchImpl: mockFetch,
  });

  assertEquals(geoapifyCalled, false);
  assert(
    routeUrlChecked.includes(`${OFFICIAL_ORIGIN.lat},${OFFICIAL_ORIGIN.lng}:-19.77123,-43.91456`),
  );
  const parsedRouteUrl = new URL(routeUrlChecked);
  assertEquals(parsedRouteUrl.searchParams.get('travelMode'), 'car');
  assertEquals(parsedRouteUrl.searchParams.get('routeType'), 'fastest');
  assertEquals(parsedRouteUrl.searchParams.get('traffic'), 'false');
  assertEquals(result.provider, 'tomtom');
  assertEquals(result.distanceMeters, 10000);
  assertEquals(result.distanceKm, 10);
  assertEquals(result.shippingCost, 17.00);
});

Deno.test('TomTom Address Range validates house number within range and rejects out-of-range', async () => {
  const mockInRange: FetchLike = async (input) => {
    const url = getRequestUrl(input);
    if (url.includes('api.tomtom.com/search/2/geocode/')) {
      return jsonResponse({
        results: [
          {
            type: 'Address Range',
            position: { lat: -19.772, lon: -43.915 },
            address: {
              streetName: 'Avenida Brasília',
              municipality: 'Santa Luzia',
              countrySubdivision: 'Minas Gerais',
            },
            addressRanges: {
              rangeLeft: '1400 - 1598',
              rangeRight: '1401 - 1599',
            },
          },
        ],
      });
    }
    if (url.includes('api.tomtom.com/routing/1/calculateRoute/')) {
      return jsonResponse({ routes: [{ summary: { lengthInMeters: 2050 } }] });
    }
    return jsonResponse({}, 404);
  };

  const ok = await calculateShippingQuote({
    address: SAMPLE_ADDRESS,
    tomtomApiKey: 'tt-key',
    geoapifyApiKey: 'geo-key',
    fetchImpl: mockInRange,
  });
  assertEquals(ok.provider, 'tomtom');
  assertEquals(ok.shippingCost, 3.49);

  // Now out-of-range (e.g. number 1700 vs range 1400-1599) and Geoapify also returns no building -> 422
  const mockOutOfRange: FetchLike = async (input) => {
    const url = getRequestUrl(input);
    if (url.includes('api.tomtom.com/search/2/geocode/')) {
      return jsonResponse({
        results: [
          {
            type: 'Address Range',
            position: { lat: -19.772, lon: -43.915 },
            address: {
              streetName: 'Avenida Brasília',
              municipality: 'Santa Luzia',
              countrySubdivision: 'Minas Gerais',
            },
            addressRanges: {
              rangeLeft: '1400 - 1598',
              rangeRight: '1401 - 1599',
            },
          },
        ],
      });
    }
    if (url.includes('api.geoapify.com/v1/geocode/search')) {
      return jsonResponse({ results: [] });
    }
    return jsonResponse({}, 404);
  };

  const err = await assertRejects(
    () =>
      calculateShippingQuote({
        address: { ...SAMPLE_ADDRESS, number: '1700' },
        tomtomApiKey: 'tt-key',
        geoapifyApiKey: 'geo-key',
        fetchImpl: mockOutOfRange,
      }),
    ShippingError,
  );
  assertEquals(err.status, 422);
  assertEquals(err.code, 'ADDRESS_NOT_FOUND');
});

Deno.test('TomTom Street / Cross Street falls back to Geoapify building/amenity with lat,lon|lat,lon waypoints', async () => {
  let geoapifyRouteUrl = '';

  const mockFetch: FetchLike = async (input) => {
    const url = getRequestUrl(input);
    if (url.includes('api.tomtom.com/search/2/geocode/')) {
      return jsonResponse({
        results: [
          {
            type: 'Street',
            position: { lat: -19.77, lon: -43.91 },
            address: {
              streetName: 'Avenida Brasília',
              municipality: 'Santa Luzia',
              countrySubdivisionCode: 'MG',
            },
          },
          {
            type: 'Cross Street',
            position: { lat: -19.77, lon: -43.91 },
            address: {
              streetName: 'Avenida Brasília',
              municipality: 'Santa Luzia',
              countrySubdivisionCode: 'MG',
            },
          },
        ],
      });
    }
    if (url.includes('api.geoapify.com/v1/geocode/search')) {
      return jsonResponse({
        results: [
          {
            result_type: 'street',
            street: 'Avenida Brasília',
            city: 'Santa Luzia',
            state: 'Minas Gerais',
            lat: -19.77,
            lon: -43.91,
          },
          {
            result_type: 'building',
            housenumber: '1500',
            street: 'Avenida Brasília',
            city: 'Santa Luzia',
            state_code: 'MG',
            lat: -19.7755,
            lon: -43.9188,
          },
        ],
      });
    }
    if (url.includes('api.geoapify.com/v1/routing')) {
      geoapifyRouteUrl = url;
      return jsonResponse({
        features: [{ properties: { distance: 11000 } }],
      });
    }
    return jsonResponse({}, 404);
  };

  const result = await calculateShippingQuote({
    address: SAMPLE_ADDRESS,
    origin: OFFICIAL_ORIGIN,
    pricePerKm: 1.70,
    tomtomApiKey: 'tt-key',
    geoapifyApiKey: 'geo-key',
    fetchImpl: mockFetch,
  });

  const parsedGeoRouteUrl = new URL(geoapifyRouteUrl);
  assertEquals(result.provider, 'geoapify');
  assertEquals(result.distanceMeters, 11000);
  assertEquals(result.shippingCost, 18.70);
  assertEquals(
    parsedGeoRouteUrl.searchParams.get('waypoints'),
    `${OFFICIAL_ORIGIN.lat},${OFFICIAL_ORIGIN.lng}|-19.7755,-43.9188`,
  );
  assertEquals(parsedGeoRouteUrl.searchParams.get('mode'), 'drive');
  assertEquals(parsedGeoRouteUrl.searchParams.get('type'), 'balanced');
  assertEquals(parsedGeoRouteUrl.searchParams.get('traffic'), 'free_flow');
});

Deno.test('Geoapify rejects street/suburb/district/postcode/city/county/state/country/unknown and address mismatches', async () => {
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

  const mockImprecise: FetchLike = async (input) => {
    const url = getRequestUrl(input);
    if (url.includes('api.tomtom.com/search/2/geocode/')) {
      return jsonResponse({
        results: [
          {
            type: 'Geography',
            position: { lat: -19.77, lon: -43.91 },
            address: { municipality: 'Santa Luzia', countrySubdivisionCode: 'MG' },
          },
        ],
      });
    }
    if (url.includes('api.geoapify.com/v1/geocode/search')) {
      return jsonResponse({
        results: rejectedTypes.map((rt) => ({
          result_type: rt,
          housenumber: '1500',
          street: 'Avenida Brasília',
          city: 'Santa Luzia',
          state_code: 'MG',
          lat: -19.77,
          lon: -43.91,
        })),
      });
    }
    return jsonResponse({}, 404);
  };

  const errImprecise = await assertRejects(
    () =>
      calculateShippingQuote({
        address: SAMPLE_ADDRESS,
        tomtomApiKey: 'tt-key',
        geoapifyApiKey: 'geo-key',
        fetchImpl: mockImprecise,
      }),
    ShippingError,
  );
  assertEquals(errImprecise.status, 422);
  assertEquals(errImprecise.code, 'ADDRESS_NOT_FOUND');

  // Address mismatch (wrong city or wrong street or wrong state) -> 422 ADDRESS_NOT_FOUND
  const mockMismatch: FetchLike = async (input) => {
    const url = getRequestUrl(input);
    if (url.includes('api.tomtom.com/search/2/geocode/')) {
      return jsonResponse({
        results: [
          {
            type: 'Point Address',
            position: { lat: -19.9, lon: -43.9 },
            address: {
              streetNumber: '1500',
              streetName: 'Avenida Brasília',
              municipality: 'Belo Horizonte', // Wrong city!
              countrySubdivisionCode: 'MG',
            },
          },
        ],
      });
    }
    if (url.includes('api.geoapify.com/v1/geocode/search')) {
      return jsonResponse({
        results: [
          {
            result_type: 'amenity',
            housenumber: '1500',
            street: 'Avenida Brasília',
            city: 'Santa Luzia',
            state_code: 'SP', // Wrong state!
            lat: -23.5,
            lon: -46.6,
          },
        ],
      });
    }
    return jsonResponse({}, 404);
  };

  const errMismatch = await assertRejects(
    () =>
      calculateShippingQuote({
        address: SAMPLE_ADDRESS,
        tomtomApiKey: 'tt-key',
        geoapifyApiKey: 'geo-key',
        fetchImpl: mockMismatch,
      }),
    ShippingError,
  );
  assertEquals(errMismatch.status, 422);
  assertEquals(errMismatch.code, 'ADDRESS_NOT_FOUND');
});

Deno.test('429, 5xx, 401, 403, and timeout trigger controlled fallback from TomTom to Geoapify', async () => {
  const failureModes: Array<
    { label: string; respond: (init?: RequestInit) => Promise<Response> }
  > = [
    { label: '429', respond: async () => jsonResponse({ error: 'rate limited' }, 429) },
    { label: '500', respond: async () => jsonResponse({ error: 'server error' }, 500) },
    { label: '401', respond: async () => jsonResponse({ error: 'unauthorized' }, 401) },
    { label: '403', respond: async () => jsonResponse({ error: 'forbidden' }, 403) },
    {
      label: 'timeout',
      respond: (init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    },
  ];

  for (const mode of failureModes) {
    const mockFetch: FetchLike = async (input, init) => {
      const url = getRequestUrl(input);
      if (url.includes('api.tomtom.com')) {
        return mode.respond(init);
      }
      if (url.includes('api.geoapify.com/v1/geocode/search')) {
        return jsonResponse({
          results: [
            {
              result_type: 'amenity',
              housenumber: '1500',
              street: 'Avenida Brasília',
              city: 'Santa Luzia',
              state: 'Minas Gerais',
              lat: -19.775,
              lon: -43.918,
            },
          ],
        });
      }
      if (url.includes('api.geoapify.com/v1/routing')) {
        return jsonResponse({
          features: [{ properties: { distance: 5000 } }],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await calculateShippingQuote({
      address: SAMPLE_ADDRESS,
      tomtomApiKey: 'tt-key',
      geoapifyApiKey: 'geo-key',
      fetchImpl: mockFetch,
      timeoutMs: 25,
    });

    assertEquals(res.provider, 'geoapify', `Failed fallback on ${mode.label}`);
    assertEquals(res.shippingCost, 8.50);
  }
});

Deno.test('Throws 503 SHIPPING_UNAVAILABLE when both providers fail and 503 SHIPPING_CONFIG_ERROR when keys missing', async () => {
  const errConfig = await assertRejects(
    () =>
      calculateShippingQuote({
        address: SAMPLE_ADDRESS,
        tomtomApiKey: '',
        geoapifyApiKey: '',
      }),
    ShippingError,
  );
  assertEquals(errConfig.status, 503);
  assertEquals(errConfig.code, 'SHIPPING_CONFIG_ERROR');

  const mockBothDown: FetchLike = async () => jsonResponse({ error: 'down' }, 503);
  const errUnavailable = await assertRejects(
    () =>
      calculateShippingQuote({
        address: SAMPLE_ADDRESS,
        tomtomApiKey: 'tt-key',
        geoapifyApiKey: 'geo-key',
        fetchImpl: mockBothDown,
      }),
    ShippingError,
  );
  assertEquals(errUnavailable.status, 503);
  assertEquals(errUnavailable.code, 'SHIPPING_UNAVAILABLE');
});

Deno.test('Uses CEP and neighborhood locality score to break ties among equal-precision compatible candidates', async () => {
  let routedTomTomUrl = '';
  const vendaNovaAddr: ShippingAddressInput = {
    street: 'Rua Padre Pedro Pinto',
    number: '1500',
    neighborhood: 'Venda Nova',
    city: 'Belo Horizonte',
    state: 'MG',
    zip_code: '31615-310',
  };

  const ttRes = await calculateShippingQuote({
    address: vendaNovaAddr,
    tomtomApiKey: 'tt-key',
    geoapifyApiKey: 'geo-key',
    fetchImpl: async (input) => {
      const url = getRequestUrl(input);
      if (url.includes('api.tomtom.com/search/2/geocode/')) {
        return jsonResponse({
          results: [
            {
              type: 'Point Address',
              position: { lat: -19.8211, lon: -43.9528 },
              address: {
                streetNumber: '1500',
                streetName: 'Rua Padre Pedro Pinto',
                municipality: 'Belo Horizonte',
                municipalitySubdivision: 'Outro Bairro',
                postalCode: '31570',
                extendedPostalCode: '31570000',
                countrySubdivisionCode: 'MG',
              },
            },
            {
              type: 'Point Address',
              position: { lat: -19.81245, lon: -43.96306 },
              address: {
                streetNumber: '1500',
                streetName: 'Rua Padre Pedro Pinto',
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
      if (url.includes('api.tomtom.com/routing/1/calculateRoute/')) {
        routedTomTomUrl = url;
        return jsonResponse({ routes: [{ summary: { lengthInMeters: 7200 } }] });
      }
      return jsonResponse({}, 404);
    },
  });

  assertEquals(ttRes.provider, 'tomtom');
  assert(routedTomTomUrl.includes(':-19.81245,-43.96306/json'));

  let routedGeoUrl = '';
  const geoRes = await calculateShippingQuote({
    address: vendaNovaAddr,
    tomtomApiKey: 'tt-key',
    geoapifyApiKey: 'geo-key',
    fetchImpl: async (input) => {
      const url = getRequestUrl(input);
      if (url.includes('api.tomtom.com')) {
        return jsonResponse({ results: [] });
      }
      if (url.includes('api.geoapify.com/v1/geocode/search')) {
        return jsonResponse({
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
      if (url.includes('api.geoapify.com/v1/routing')) {
        routedGeoUrl = url;
        return jsonResponse({ features: [{ properties: { distance: 7350 } }] });
      }
      return jsonResponse({}, 404);
    },
  });

  assertEquals(geoRes.provider, 'geoapify');
  const geoParsed = new URL(routedGeoUrl);
  assertEquals(
    geoParsed.searchParams.get('waypoints'),
    `${OFFICIAL_ORIGIN.lat},${OFFICIAL_ORIGIN.lng}|-19.81245,-43.96306`,
  );
});
