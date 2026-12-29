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

const CATEGORY_COPY: Readonly<Record<string, { title: string; description: string }>> = {
  'caixas-de-pizza': {
    title: 'Caixas para pizza em Santa Luzia, MG',
    description: 'Encontre caixas laminadas e de papelão para pizza. Compare os modelos e tamanhos, calcule a entrega ou retire na loja em Santa Luzia, MG.',
  },
  'caixas-de-doce-e-confeitaria': {
    title: 'Caixas para bolos, doces e confeitaria em Santa Luzia',
    description: 'Escolha caixas para bolos e doces de acordo com as medidas e quantidades do seu pedido. Compre online ou retire em Santa Luzia, MG.',
  },
  'caixas-de-salgado': {
    title: 'Caixas para salgados em Santa Luzia, MG',
    description: 'Compare as opções de caixas para salgados de festas e delivery. Confira as medidas e quantidades, com entrega ou retirada em Santa Luzia, MG.',
  },
};

export function categoryCopy(slug: string) {
  return Object.hasOwn(CATEGORY_COPY, slug) ? CATEGORY_COPY[slug] : undefined;
}

export function catalogHead(slug: string, kind: 'product' | 'catalog', details?: { name: string; description?: string | null; image_url?: string | null; empty?: boolean }) {
  const label = slug.replace(/-/g, ' ').trim();
  const copy = kind === 'catalog' && details?.empty !== true ? categoryCopy(slug) : undefined;
  const title = copy?.title || details?.name || label.charAt(0).toUpperCase() + label.slice(1);
  const description = copy?.description || details?.description?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || title + '. Confira as opções e calcule o frete ou retire em Santa Luzia, MG.';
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
      ...(kind === 'catalog' && details?.empty === true ? [{ name: 'robots', content: 'noindex, follow' }] : []),
      ...(details?.image_url ? [{ property: 'og:image', content: details.image_url }] : []),
    ],
    links: [{ rel: 'canonical', href: url }],
  };
}
