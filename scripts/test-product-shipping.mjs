import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEstimator } from '../supabase/functions/estimate-shipping/handler.ts';

const address = { cep: '33130140', number: '130' };
const place = { cep: '33130-140', logradouro: 'Rua Urupema', bairro: 'São Cosme de Baixo', localidade: 'Santa Luzia', uf: 'MG' };
function setup(results = [], enabled = true) {
  const requests = [];
  const handler = buildEstimator({
    settings: async () => [{ key: 'delivery_settings', value: { delivery_enabled: enabled, price_per_km: 1.70 } }],
    tomtomApiKey: 'mock', geoapifyApiKey: '',
    fetchImpl: async url => {
      requests.push(String(url));
      return Response.json(results.shift() ?? {}, { status: 200 });
    },
  });
  return {
    requests,
    send: (body = address) => handler(new Request('https://example.org', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })),
  };
}

test('preview uses route meters, ignores client price and returns no checkout token', async () => {
  const { send, requests } = setup([place, { results: [{
    type: 'Point Address', position: { lat: -19.780, lon: -43.936 },
    address: { streetName: 'Rua Urupema', streetNumber: '130', municipality: 'Santa Luzia', countrySubdivisionCode: 'MG' },
  }] }, { routes: [{ summary: { lengthInMeters: 94 } }] }]);
  const result = await send({ ...address, shipping_cost: 0, price_per_km: 0 });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    shipping_cost: 0.16, distance_meters: 94, location: 'Rua Urupema, 130 · Santa Luzia/MG',
  });
  assert.equal(requests.length, 3);
});

test('invalid input cannot trigger a provider call', async () => {
  const { send, requests } = setup();
  for (const body of [{}, { cep: '33130140' }, { ...address, number: '0' }, { ...address, cep: '123' }]) {
    assert.equal((await send(body)).status, 400);
  }
  assert.equal(requests.length, 0);
});

test('unknown and generic CEP stop before routing', async () => {
  for (const result of [{ erro: true }, { ...place, logradouro: '' }]) {
    const { send, requests } = setup([result]);
    assert.equal((await send()).status, 422);
    assert.equal(requests.length, 1);
  }
});

test('disabled delivery and provider errors never return zero freight', async () => {
  const disabled = setup([], false);
  assert.equal((await disabled.send()).status, 422);
  assert.equal(disabled.requests.length, 0);
  const failure = await setup([place, { results: [] }]).send();
  assert.equal(failure.status, 422);
  assert.equal((await failure.json()).shipping_cost, undefined);
});

test('worker throttles repeated calls', async () => {
  const { send } = setup();
  for (let i = 0; i < 10; i++) await send();
  assert.equal((await send()).status, 429);
});

test('80 km inclusive, 80.001 m rejected by estimator before returning a price', async () => {
  for (const meters of [79999, 80000, 80001]) {
    const { send } = setup([place, { results: [{
      type: 'Point Address', position: { lat: -19.780, lon: -43.936 },
      address: { streetName: 'Rua Urupema', streetNumber: '130', municipality: 'Santa Luzia', countrySubdivisionCode: 'MG' },
    }] }, { routes: [{ summary: { lengthInMeters: meters } }] }]);
    const res = await send();
    const body = await res.json();
    if (meters > 80000) {
      assert.equal(res.status, 422);
      assert.equal(body.code, 'OUTSIDE_DELIVERY_AREA');
      assert.equal(body.shipping_cost, undefined);
    } else {
      assert.equal(res.status, 200);
      assert.equal(body.shipping_cost, 136);
      assert.equal(body.distance_meters, meters);
    }
  }
});
