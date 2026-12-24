// Node 24. No network, project credentials or live data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';

const path = new URL('../supabase/functions/abacatepay-webhook/index.ts', import.meta.url);
const code = stripTypeScriptTypes(readFileSync(path, 'utf8').replace(/^import .*$/gm, ''));
const fixture = { id: 'pix_char_fixture', externalId: null, amount: 6706, status: 'PAID', devMode: true };

function setup(overrides = {}) {
  const order = {
    id: 'test-order', status: 'pending', payment_status: 'pending', total: 67.06,
    payment_method: 'abacate_pix', abacate_pix_id: fixture.id, ...overrides,
  };
  const seen = new Set();
  let writes = 0;
  function from(table) {
    const matches = [];
    let patch;
    return {
      select() { return this; },
      eq(k, v) { matches.push(() => order[k] === v); return this; },
      neq(k, v) { matches.push(() => order[k] !== v); return this; },
      update(values) { patch = values; return this; },
      maybeSingle() {
        assert.equal(table, 'orders');
        if (!matches.every(check => check())) return { data: null };
        if (patch) { Object.assign(order, patch); writes++; }
        return { data: { ...order } };
      },
      insert({ id }) {
        assert.equal(table, 'abacatepay_webhook_events');
        if (seen.has(id)) return { error: { code: '23505' } };
        seen.add(id);
        return {};
      },
    };
  }
  let handle;
  const env = { get: key => key === 'ABACATEPAY_API_KEY' ? 'abc_dev_fixture' : 'test-only' };
  const load = new Function('serve', 'createClient', 'Deno', 'fetch', 'console', code);
  load(fn => { handle = fn; }, () => ({ from }), { env }, () => assert.fail('network'), {
    log() {}, warn() {}, error() {},
  });
  async function send(data) {
    const body = JSON.stringify({ id: 'fixture', event: 'transparent.completed', devMode: true, data });
    const signature = createHmac('sha256', 'test-only').update(body).digest('base64');
    return handle(new Request('https://example.invalid', {
      method: 'POST', body, headers: { 'x-webhook-signature': signature },
    }));
  }
  return { send, order, writes: () => writes };
}

for (const [name, data] of [
  ['v2 by charge ID', { transparent: fixture, payerInformation: { method: 'PIX' } }],
  ['v2 by order ID', { transparent: { ...fixture, externalId: 'test-order' } }],
  ['legacy', { ...fixture, externalId: 'test-order' }],
]) {
  test(name + ' updates once', async () => {
    const { send, order, writes } = setup();
    assert.equal((await send(data)).status, 200);
    assert.equal(order.payment_status, 'paid');
    assert.equal((await send(data)).status, 200);
    assert.equal(writes(), 1);
  });
}
for (const [name, change, fields, expected] of [
  ['amount mismatch', { amount: 100 }, {}, 409],
  ['different charge', { id: 'other', externalId: 'test-order' }, {}, 409],
  ['different method', {}, { payment_method: 'stripe_online' }, 409],
  ['cancelled', {}, { status: 'cancelled' }, 200],
  ['waiting for charge ID', { externalId: 'test-order' }, { abacate_pix_id: null }, 503],
  ['unpaid', { status: 'PENDING' }, {}, 409],
  ['different environment', { devMode: false }, {}, 409],
]) {
  test(name + ' leaves order unchanged', async () => {
    const { send, writes } = setup(fields);
    assert.equal((await send({ transparent: { ...fixture, ...change } })).status, expected);
    assert.equal(writes(), 0);
  });
}
