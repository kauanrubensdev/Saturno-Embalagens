import { SITE_URL, pageUrl, plainDescription } from './seo.ts';

export type FeedProduct = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price: number;
  stock_quantity: number;
  is_active: boolean;
  image_url: string | null;
  images: string[] | null;
  category: { name: string } | null;
  product_images: { image_url: string; sort_order: number; is_primary: boolean }[];
  product_variants: { id: string; price: number; stock_quantity: number; is_active: boolean; sort_order: number }[];
};

function xml(value: string) {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[&<>"']/g, c => escapes[c] ?? c);
}

function imageUrls(product: FeedProduct) {
  const gallery = product.product_images?.length
    ? [...product.product_images].sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || a.sort_order - b.sort_order).map(i => i.image_url)
    : product.images?.length ? product.images : product.image_url ? [product.image_url] : [];
  return [...new Set(gallery.flatMap(value => {
    if (!value?.trim()) return [];
    try {
      const url = new URL(value, SITE_URL);
      return url.protocol === 'https:' || url.protocol === 'http:' ? [url.href] : [];
    } catch { return []; }
  }))];
}

export function defaultFeedOffer(product: FeedProduct) {
  // Same ordering and selection as the product detail page on a fresh visit.
  const options = (product.product_variants ?? []).filter(v => v.is_active).sort((a, b) => a.sort_order - b.sort_order);
  const selected = options.find(v => v.stock_quantity > 0) ?? options[0];
  return {
    price: Number(selected ? selected.price : product.price),
    stock: Number(selected ? selected.stock_quantity : product.stock_quantity),
  };
}

export function merchantFeedXml(products: FeedProduct[]) {
  const tag = (key: string, value: string) => '    <g:' + key + '>' + xml(value) + '</g:' + key + '>';
  const items = products.flatMap(product => {
    if (!product.is_active || !product.id || !product.slug || product.slug === 'teste' || !product.name.trim()) return [];
    const images = imageUrls(product);
    const primary = images[0];
    const offer = defaultFeedOffer(product);
    if (!primary || !Number.isFinite(offer.price) || offer.price <= 0 || !Number.isFinite(offer.stock)) return [];
    // One item per canonical landing page. Additional variants require
    // URLs that preselect the specific option before they can be syndicated.
    const fields = [
      tag('id', product.id),
      tag('title', product.name.trim().slice(0, 150)),
      tag('description', (plainDescription(product.description) || product.name).slice(0, 5000)),
      tag('link', pageUrl('product', product.slug)),
      tag('image_link', primary),
      ...images.slice(1, 11).map(image => tag('additional_image_link', image)),
      tag('condition', 'new'),
      tag('availability', offer.stock > 0 ? 'in_stock' : 'out_of_stock'),
      tag('price', offer.price.toFixed(2) + ' BRL'),
      ...(product.category?.name ? [tag('product_type', product.category.name)] : []),
    ];
    // Shipping is set separately in Merchant Center. No assumed cost, GTIN,
    // brand, MPN or product-identifier exemption is sent without confirmation.
    return ['  <item>\n' + fields.join('\n') + '\n  </item>'];
  });
  return '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n'
    + '  <title>Saturno Embalagens</title>\n  <link>' + SITE_URL + '/</link>\n  <description>Catálogo público de produtos da Saturno Embalagens</description>\n'
    + items.join('\n') + '\n</channel>\n</rss>\n';
}
