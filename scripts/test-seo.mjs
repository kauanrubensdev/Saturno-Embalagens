import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sitemapXml, safeJsonLd, productSchema, isPrivatePath, storeSchema } from '../src/lib/seo.ts';

const product = { name: 'Caixa de bolo', slug: 'caixa-de-bolo', description: '<p>Caixa para bolo</p>', sku: 'BASE', category: { name: 'Confeitaria' } };
test('sitemap has canonical URLs, distinct entries and no test product', () => {
  const xml = sitemapXml([{slug: 'confeitaria'}], [{slug:'caixa-de-bolo'},{slug:'caixa-de-bolo'},{slug:'teste'},{slug:'a&b'}]);
  assert.match(xml, /<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
  assert.match(xml, /https:\/\/www.saturnoembalagens.com.br\/catalog\/confeitaria/);
  assert.match(xml, /\/product\/a%26b/);
  assert.equal(xml.match(/\/product\/caixa-de-bolo/g).length, 1);
  assert.doesNotMatch(xml, /\/product\/teste|\/admin|\/checkout/);
});
test('structured offer reflects displayed variation and stock', () => {
  const schema = productSchema(product, {price: 19.9, stock: 2, sku: 'VAR'}, ['/photo.jpg']);
  assert.equal(schema.offers.price, '19.90');
  assert.equal(schema.offers.priceCurrency, 'BRL');
  assert.equal(schema.offers.availability, 'https://schema.org/InStock');
  assert.equal(schema.sku, 'VAR');
  assert.equal(schema.description, 'Caixa para bolo');
  assert.equal(schema.image[0], 'https://www.saturnoembalagens.com.br/photo.jpg');
  assert.ok(!('aggregateRating' in schema));
  assert.equal(productSchema(product, {price: 10, stock: 0}, ['/photo.jpg']).offers.availability, 'https://schema.org/OutOfStock');
});
test('invalid offers and test products are excluded', () => {
  assert.equal(productSchema({...product, slug: 'teste'}, {price: 10, stock: 1}, ['/a.jpg']), null);
  assert.equal(productSchema(product, {price: NaN, stock: 1}, ['/a.jpg']), null);
  assert.equal(productSchema(product, {price: 10, stock: 1}, ['javascript:alert(1)']), null);
});
test('JSON-LD cannot close its script tag', () => {
  const value = { name: '</script><script>alert(1)</script>' };
  const json = safeJsonLd(value);
  assert.doesNotMatch(json, /<|>/);
  assert.deepEqual(JSON.parse(json), value);
});
test('private routes noindex without excluding public routes', () => {
  for (const path of ['/admin', '/admin/orders', '/cart', '/checkout', '/account', '/login', '/register', '/forgot-password', '/reset-password']) assert.ok(isPrivatePath(path));
  for (const path of ['/', '/catalog', '/politicas', '/product/admin', '/administrator']) assert.ok(!isPrivatePath(path));
});
test('store identity uses canonical address without invented ratings', () => {
  assert.equal(storeSchema.address.addressLocality, 'Santa Luzia');
  assert.equal(storeSchema.address.postalCode, '33130-140');
  assert.equal(storeSchema.url, 'https://www.saturnoembalagens.com.br/');
  assert.ok(!('aggregateRating' in storeSchema));
});
