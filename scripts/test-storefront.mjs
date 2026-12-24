import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const source = stripTypeScriptTypes(read('src/lib/storefront.ts'));
const { displayOffer, normalizeSearch, catalogHead } = await import('data:text/javascript,' + encodeURIComponent(source));
const option = (price, stock_quantity = 2, is_active = true) => ({ price, stock_quantity, is_active });
const offer = (...product_variants) => displayOffer({ price: 65, stock_quantity: 0, product_variants });
assert.deepEqual(offer(), { price: 65, isAvailable: false, from: false });
assert.deepEqual(offer(option(66.9), option(66.9)), { price: 66.9, isAvailable: true, from: false });
assert.deepEqual(offer(option(44.9), option(25.9)), { price: 25.9, isAvailable: true, from: true });
assert.equal(offer(option(20,0),option(42)).price,42);
assert.equal(offer(option(20,2,false),option(42)).price,42);
assert.equal(offer(option(20,0)).isAvailable,false);
assert.equal(normalizeSearch('  PÁPEL   Térmico '),'papel termico');
assert.equal(catalogHead('teste','product').meta[1].content,'noindex, nofollow');
assert.equal(catalogHead('caixa-de-bolo','product').links[0].href,'https://www.saturnoembalagens.com.br/product/caixa-de-bolo');
for (const route of ['catalog','catalog.$categorySlug','index']) {
  const s = read('src/routes/' + route + '.tsx');
  assert.ok(s.includes(".neq('slug', 'teste')"));
  assert.ok(s.includes('product_variants(is_active, stock_quantity, price)'));
}
console.log('15 verificações de vitrine aprovadas');
