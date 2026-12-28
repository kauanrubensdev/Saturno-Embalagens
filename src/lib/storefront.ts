export type Offer = { price: number; stock_quantity: number; is_active: boolean };

export function displayOffer(product: {
  price: number;
  stock_quantity: number;
  product_variants?: Offer[] | null;
}) {
  const active = product.product_variants?.filter(v => v.is_active) ?? [];
  const available = active.filter(v => v.stock_quantity > 0);
  const options = available.length ? available : active;
  const prices = options.map(v => Number(v.price));
  return {
    isAvailable: active.length ? available.length > 0 : product.stock_quantity > 0,
    price: prices.length ? Math.min(...prices) : Number(product.price),
    from: new Set(prices).size > 1,
  };
}

export function normalizeSearch(text: string) {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

export function catalogHead(slug: string, kind: 'product' | 'catalog', details?: { name: string; description?: string | null; image_url?: string | null }) {
  const label = slug.replace(/-/g, ' ').trim();
  const title = details?.name || label.charAt(0).toUpperCase() + label.slice(1);
  const description = details?.description?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || title + '. Confira as opções e calcule o frete ou retire em Santa Luzia, MG.';
  const url = 'https://www.saturnoembalagens.com.br/' + kind + '/' + encodeURIComponent(slug);
  if (kind === 'product' && slug === 'teste') {
    return { meta: [{ title: 'Teste | Saturno Embalagens' }, { name: 'robots', content: 'noindex, nofollow' }] };
  }
  return {
    meta: [
      { title: title + ' | Saturno Embalagens' },
      { name: 'description', content: description },
      { property: 'og:title', content: title + ' | Saturno Embalagens' },
      { property: 'og:description', content: description },
      { property: 'og:url', content: url },
      ...(details?.image_url ? [{ property: 'og:image', content: details.image_url }] : []),
    ],
    links: [{ rel: 'canonical', href: url }],
  };
}
