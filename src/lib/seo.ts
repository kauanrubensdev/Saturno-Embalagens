export const SITE_URL = 'https://www.saturnoembalagens.com.br';
export const BRAND_NAME = 'Saturno Embalagens';
export const INSTAGRAM_URL = 'https://www.instagram.com/saturnoembalagens/';
export const CONTACT_URL = SITE_URL + '/contato';
export const STORE_MAP_URL = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent('Saturno Embalagens, Rua Urupema, 150, Santa Luzia, MG, 33130-140');

export const websiteSchema = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  '@id': SITE_URL + '/#website',
  name: BRAND_NAME,
  url: SITE_URL + '/',
  inLanguage: 'pt-BR',
  publisher: { '@id': SITE_URL + '/#store' },
};

export function pageUrl(kind: 'product' | 'catalog', slug: string) {
  return SITE_URL + '/' + kind + '/' + encodeURIComponent(slug);
}

export function isPrivatePath(pathname: string) {
  return /^\/(?:admin|account|cart|checkout|login|register|forgot-password|reset-password)(?:\/|$)/i.test(pathname);
}

export function sitemapXml(categories: { slug: string }[], products: { slug: string }[]) {
  const urls = new Set([SITE_URL + '/', SITE_URL + '/catalog', SITE_URL + '/politicas', CONTACT_URL]);
  for (const c of categories) if (c.slug) urls.add(pageUrl('catalog', c.slug));
  for (const p of products) if (p.slug && p.slug !== 'teste') urls.add(pageUrl('product', p.slug));
  const escapeXml = (value: string) => value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  }[char] ?? char));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + [...urls].map(url => '  <url><loc>' + escapeXml(url) + '</loc></url>').join('\n')
    + '\n</urlset>\n';
}

export function safeJsonLd(value: unknown) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function plainDescription(value?: string | null) {
  return value?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() ?? '';
}

export function productSchema(
  product: { name: string; slug: string; description: string | null; sku: string | null; category: { name: string } | null },
  offer: { price: number; stock: number; sku?: string | null },
  images: string[],
) {
  if (product.slug === 'teste' || !Number.isFinite(offer.price) || offer.price < 0) return null;
  const image = [...new Set(images.flatMap(value => {
    try {
      const url = new URL(value, SITE_URL);
      return ['https:', 'http:'].includes(url.protocol) ? [url.href] : [];
    } catch { return []; }
  }))];
  if (!image.length) return null;
  const url = pageUrl('product', product.slug);
  const description = plainDescription(product.description);
  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    url,
    image,
    ...(description ? { description } : {}),
    ...(offer.sku ? { sku: offer.sku } : {}),
    ...(product.category ? { category: product.category.name } : {}),
    offers: {
      '@type': 'Offer',
      url,
      price: offer.price.toFixed(2),
      priceCurrency: 'BRL',
      availability: 'https://schema.org/' + (offer.stock > 0 ? 'InStock' : 'OutOfStock'),
      seller: { '@type': 'Organization', name: 'Saturno Embalagens', '@id': SITE_URL + '/#store' },
    },
  };
}

export const storeSchema = {
  '@context': 'https://schema.org',
  '@type': 'Store',
  '@id': SITE_URL + '/#store',
  name: BRAND_NAME,
  url: SITE_URL + '/',
  description: 'Loja de caixas e embalagens para pizza, bolos, doces e salgados em Santa Luzia, MG, com compra online, entrega local e retirada.',
  email: 'saturnoembalagens@yahoo.com.br',
  sameAs: [INSTAGRAM_URL],
  hasMap: STORE_MAP_URL,
  logo: SITE_URL + '/favicon.png',
  telephone: '+55 31 99483-8720',
  address: {
    '@type': 'PostalAddress',
    streetAddress: 'Rua Urupema, 150',
    addressLocality: 'Santa Luzia',
    addressRegion: 'MG',
    postalCode: '33130-140',
    addressCountry: 'BR',
  },
};

/** Only categories with at least one active, public product belong in the sitemap. */
export function populatedCategories<T extends { id: string }>(
  categories: T[],
  products: { category_id: string | null }[],
) {
  const ids = new Set(products.map(product => product.category_id).filter(Boolean));
  return categories.filter(category => ids.has(category.id));
}

export function breadcrumbSchema(items: { name: string; url: string }[]) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}
