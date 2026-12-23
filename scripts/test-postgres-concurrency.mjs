#!/usr/bin/env node
/**
 * Saturno Embalagens — Real Multi-Connection PostgreSQL Concurrency Test
 *
 * Launches 6 genuinely concurrent `psql` processes (6 independent PostgreSQL
 * connections / backend transactions synchronized on `pg_sleep` against server
 * `clock_timestamp()`) competing for 2 units of inventory via
 * `public.create_ecommerce_order_atomic`.
 *
 * Covers BOTH:
 *   1) Simple product (stock_quantity = 2) with 6 concurrent buyers (qty = 1 each)
 *   2) Product variant (variant stock_quantity = 2, parent untouched = 100) with
 *      6 concurrent buyers (qty = 1 each)
 *
 * Assertions per scenario:
 *   - Exactly 2 approved orders (with 2 distinct order IDs)
 *   - Exactly 4 rejected with `INSUFFICIENT_STOCK`
 *   - Final stock_quantity === 0 (never negative)
 *   - Exactly 2 `'out'` stock_movements (zero duplicates)
 *   - Exactly 2 consumed quotes and 4 unconsumed quotes
 *
 * Usage (against an isolated PostgreSQL instance with Fase 1 applied):
 *   DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres" node scripts/test-postgres-concurrency.mjs
 */

import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(
    'Usage: DATABASE_URL="postgresql://..." node scripts/test-postgres-concurrency.mjs\n' +
      'Requires psql in PATH and an isolated PostgreSQL database with 20261222140000_km_based_shipping.sql applied.',
  );
  process.exit(0);
}

const databaseUrl = (process.env.DATABASE_URL || '').trim();
if (!databaseUrl) {
  console.error(
    '[ERROR] DATABASE_URL environment variable is required.\n' +
      'Point DATABASE_URL to an isolated/local PostgreSQL instance with migrations applied (never run against production).',
  );
  process.exit(2);
}

const psqlCheck = spawnSync('psql', ['--version'], { encoding: 'utf8' });
if (psqlCheck.error || psqlCheck.status !== 0) {
  console.error(
    '[ERROR] psql CLI was not found in PATH. Install PostgreSQL client tools (psql) to run real multi-connection concurrency tests.',
  );
  process.exit(2);
}

function runPsqlSync(sql) {
  const res = spawnSync(
    'psql',
    [databaseUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8' },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`psql failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function runPsqlAsync(sql) {
  return new Promise((resolve) => {
    const child = spawn(
      'psql',
      [databaseUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      resolve({ status: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      resolve({ status: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function uuid() {
  return crypto.randomUUID();
}

async function runConcurrencyScenario({ label, isVariant }) {
  const tag = uuid().slice(0, 8);
  const categoryId = uuid();
  const productId = uuid();
  const variantId = isVariant ? uuid() : null;
  const buyers = Array.from({ length: 6 }, (_, idx) => ({
    idx: idx + 1,
    userId: uuid(),
    addressId: uuid(),
    quoteId: uuid(),
    idempotencyKey: `conc-${tag}-${idx + 1}`,
  }));

  const userValues = buyers
    .map(
      (b) =>
        `('${b.userId}', 'authenticated', 'authenticated', 'conc_${tag}_${b.idx}@saturno.local', '{"name":"Comprador ${b.idx}","phone":"3199999000${b.idx}"}'::jsonb, NOW(), NOW())`,
    )
    .join(',\n');

  const addressValues = buyers
    .map(
      (b) =>
        `('${b.addressId}', '${b.userId}', 'Avenida Brasília', '${1500 + b.idx}', 'São Benedito', 'Santa Luzia', 'MG', '33105-516')`,
    )
    .join(',\n');

  const addrFp = 'a'.repeat(64);
  const origFp = 'b'.repeat(64);

  const quoteValues = buyers
    .map(
      (b) =>
        `('${b.quoteId}', '${b.userId}', '${b.addressId}', '${addrFp}', '${origFp}', 1.70, 5000, 5.000, 8.50, 'tomtom', NOW() + INTERVAL '15 minutes')`,
    )
    .join(',\n');

  const setupSql = `
    BEGIN;
    INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at)
    VALUES ${userValues};

    INSERT INTO public.categories (id, name, slug, is_active)
    VALUES ('${categoryId}', 'Conc Cat ${tag}', 'conc-cat-${tag}', true);

    INSERT INTO public.products (id, category_id, name, slug, price, stock_quantity, is_active)
    VALUES ('${productId}', '${categoryId}', 'Conc Prod ${tag}', 'conc-prod-${tag}', 20.00, ${isVariant ? 100 : 2}, true);

    ${
      isVariant
        ? `INSERT INTO public.product_variants (id, product_id, name, price, stock_quantity, is_active, sort_order)
           VALUES ('${variantId}', '${productId}', 'Variação Única', 25.00, 2, true, 1);`
        : ''
    }

    INSERT INTO public.addresses (id, user_id, street, number, neighborhood, city, state, zip_code)
    VALUES ${addressValues};

    INSERT INTO public.shipping_quotes (id, user_id, address_id, address_fingerprint, origin_fingerprint, price_per_km, distance_meters, distance_km, shipping_cost, provider, expires_at)
    VALUES ${quoteValues};
    COMMIT;
  `;

  const teardownSql = `
    BEGIN;
    DELETE FROM public.stock_movements WHERE product_id = '${productId}';
    DELETE FROM public.orders WHERE id IN (SELECT order_id FROM public.shipping_quotes WHERE id IN (${buyers.map((b) => `'${b.quoteId}'`).join(',')}));
    DELETE FROM public.shipping_quotes WHERE id IN (${buyers.map((b) => `'${b.quoteId}'`).join(',')});
    DELETE FROM public.products WHERE id = '${productId}';
    DELETE FROM public.categories WHERE id = '${categoryId}';
    DELETE FROM public.addresses WHERE id IN (${buyers.map((b) => `'${b.addressId}'`).join(',')});
    DELETE FROM auth.users WHERE id IN (${buyers.map((b) => `'${b.userId}'`).join(',')});
    COMMIT;
  `;

  try {
    runPsqlSync(setupSql);

    // Synchronize all 6 independent PostgreSQL connections to wake at the exact same DB timestamp
    const targetEpoch = runPsqlSync(
      `SELECT EXTRACT(EPOCH FROM (clock_timestamp() + interval '1500 milliseconds'))::TEXT;`,
    );

    const itemJson = isVariant
      ? `[{"product_id":"${productId}","variant_id":"${variantId}","quantity":1}]`
      : `[{"product_id":"${productId}","quantity":1}]`;

    const outcomes = await Promise.all(
      buyers.map((b) => {
        const sql = `
          SELECT pg_sleep(GREATEST(0, ${targetEpoch} - EXTRACT(EPOCH FROM clock_timestamp())));
          BEGIN;
          SELECT set_config('request.jwt.claim.role', 'service_role', true);
          SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
          SET LOCAL ROLE service_role;
          SELECT public.create_ecommerce_order_atomic(
            '${b.userId}'::uuid,
            'delivery',
            '${b.addressId}'::uuid,
            NULL,
            'abacate_pix',
            'conc_${tag}_${b.idx}@saturno.local',
            'Comprador ${b.idx}',
            NULL,
            NULL,
            '${itemJson}'::jsonb,
            '${b.quoteId}'::uuid,
            '${addrFp}',
            '${origFp}',
            1.70,
            '${b.idempotencyKey}',
            'hash-${b.idempotencyKey}'
          );
          COMMIT;
        `;
        return runPsqlAsync(sql);
      }),
    );

    const approved = [];
    const approvedOrderIds = new Set();
    const rejected = [];
    for (const out of outcomes) {
      let parsedOrderJson = null;
      for (const line of out.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const candidate = JSON.parse(trimmed);
            if (candidate && typeof candidate === 'object' && 'success' in candidate) {
              parsedOrderJson = candidate;
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      }
      if (out.status === 0 && parsedOrderJson?.success === true && parsedOrderJson?.order?.id) {
        approved.push(out);
        approvedOrderIds.add(parsedOrderJson.order.id);
      } else {
        rejected.push(out);
      }
    }

    assert.equal(approvedOrderIds.size, 2, `[${label}] Expected 2 distinct returned order IDs`);

    assert.equal(
      approved.length,
      2,
      `[${label}] Expected 2 approved orders, got ${approved.length}. Errors: ${rejected.map((r) => r.stderr).join(' | ')}`,
    );
    assert.equal(
      rejected.length,
      4,
      `[${label}] Expected 4 rejected orders, got ${rejected.length}.`,
    );
    for (const rej of rejected) {
      assert.match(
        rej.stderr,
        /INSUFFICIENT_STOCK/,
        `[${label}] Expected INSUFFICIENT_STOCK rejection, got: ${rej.stderr}`,
      );
    }

    const dbCheckRaw = runPsqlSync(`
      SELECT json_build_object(
        'product_stock', (SELECT stock_quantity FROM public.products WHERE id = '${productId}'),
        'variant_stock', ${isVariant ? `(SELECT stock_quantity FROM public.product_variants WHERE id = '${variantId}')` : 'NULL'},
        'order_count', (SELECT COUNT(*) FROM public.orders WHERE id IN (SELECT order_id FROM public.shipping_quotes WHERE id IN (${buyers.map((b) => `'${b.quoteId}'`).join(',')}) AND order_id IS NOT NULL)),
        'movement_count', (SELECT COUNT(*) FROM public.stock_movements WHERE product_id = '${productId}' AND movement_type = 'out'),
        'consumed_quotes', (SELECT COUNT(*) FROM public.shipping_quotes WHERE id IN (${buyers.map((b) => `'${b.quoteId}'`).join(',')}) AND consumed_at IS NOT NULL)
      )::TEXT;
    `);
    const dbCheck = JSON.parse(dbCheckRaw);

    assert.equal(dbCheck.order_count, 2, `[${label}] Expected 2 distinct orders in DB`);
    assert.equal(dbCheck.movement_count, 2, `[${label}] Expected 2 out stock_movements in DB`);
    assert.equal(dbCheck.consumed_quotes, 2, `[${label}] Expected 2 consumed shipping quotes`);

    if (isVariant) {
      assert.equal(dbCheck.variant_stock, 0, `[${label}] Final variant stock must be 0`);
      assert.equal(dbCheck.product_stock, 100, `[${label}] Parent product stock must stay 100`);
    } else {
      assert.equal(dbCheck.product_stock, 0, `[${label}] Final simple product stock must be 0`);
    }

    console.log(
      `[PASS] ${label}: 6 real PostgreSQL connections -> 2 approved, 4 INSUFFICIENT_STOCK, final stock=0, 2 stock_movements.`,
    );
  } finally {
    try {
      runPsqlSync(teardownSql);
    } catch (cleanupErr) {
      console.warn(
        `[WARN] Cleanup failed for ${label}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
      );
    }
  }
}

async function main() {
  console.log('Running real PostgreSQL multi-connection concurrency tests...');
  await runConcurrencyScenario({ label: 'Simple Product (6 buyers x 2 stock)', isVariant: false });
  await runConcurrencyScenario({ label: 'Product Variant (6 buyers x 2 stock)', isVariant: true });
  console.log('ALL REAL POSTGRESQL CONCURRENCY TESTS PASSED.');
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
