import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sitemapXml, safeJsonLd, productSchema, isPrivatePath, storeSchema, websiteSchema, CONTACT_URL, INSTAGRAM_URL, populatedCategories, breadcrumbSchema } from '../src/lib/seo.ts';

import { catalogHead, categoryCopy } from '../src/lib/storefront.ts';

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

test('only populated categories appear in sitemap, even for sold-out active products', () => {
  const cats = [{ id: 'a', slug: 'pizza' }, { id: 'b', slug: 'hamburguer' }];
  const active = [{ category_id: 'a', slug: 'pizza-1', stock: 0 }, { category_id: null, slug: 'other' }];
  const xml = sitemapXml(populatedCategories(cats, active), active);
  assert.match(xml, /\/catalog\/pizza/);
  assert.doesNotMatch(xml, /\/catalog\/hamburguer/);
  assert.match(xml, /\/product\/pizza-1/);
  assert.deepEqual(populatedCategories(cats, []), []);
});
test('category copy is unique, and confirmed empty categories are noindex', () => {
  const pizza = catalogHead('caixas-de-pizza', 'catalog', { name: 'Caixas de Pizza', empty: false });
  const empty = catalogHead('caixas-de-pizza', 'catalog', { name: 'Caixas de Pizza', empty: true });
  const unknown = catalogHead('caixas-de-pizza', 'catalog');
  assert.ok(pizza.meta.some(m => m.title?.includes('Santa Luzia')));
  assert.ok(pizza.meta.some(m => m.name === 'description' && m.content === categoryCopy('caixas-de-pizza').description));
  assert.ok(empty.meta.some(m => m.name === 'robots' && m.content === 'noindex, follow'));
  assert.ok(!unknown.meta.some(m => m.name === 'robots'));
  assert.equal(unknown.links[0].href, 'https://www.saturnoembalagens.com.br/catalog/caixas-de-pizza');
  assert.equal(categoryCopy('toString'), undefined);
});
test('breadcrumb positions and URLs are explicit', () => {
  const schema = breadcrumbSchema([{ name: 'Catálogo', url: 'https://www.saturnoembalagens.com.br/catalog' }, { name: 'Pizza', url: 'https://www.saturnoembalagens.com.br/catalog/pizza' }]);
  assert.equal(schema['@type'], 'BreadcrumbList');
  assert.deepEqual(schema.itemListElement.map(x => x.position), [1, 2]);
  assert.equal(schema.itemListElement[1].item, 'https://www.saturnoembalagens.com.br/catalog/pizza');
});

test('brand and website resolve to a single canonical business identity', () => {
  assert.equal(websiteSchema['@type'], 'WebSite');
  assert.equal(websiteSchema.name, storeSchema.name);
  assert.equal(websiteSchema.url, storeSchema.url);
  assert.equal(websiteSchema.publisher['@id'], storeSchema['@id']);
  assert.deepEqual(storeSchema.sameAs, [INSTAGRAM_URL]);
  assert.equal(storeSchema.email, 'saturnoembalagens@yahoo.com.br');
  assert.match(sitemapXml([], []), new RegExp(CONTACT_URL + '</loc>'));
  assert.ok(!('openingHours' in storeSchema));
  assert.ok(!('aggregateRating' in storeSchema));
});
