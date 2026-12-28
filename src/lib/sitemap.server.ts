import { supabase } from '../integrations/supabase/client';
import { sitemapXml } from './seo';

const PAGE_SIZE = 500;

async function allSlugs(table: 'categories' | 'products', signal: AbortSignal) {
  const rows: { slug: string }[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = supabase.from(table).select('slug').eq('is_active', true);
    if (table === 'products') query = query.neq('slug', 'teste');
    const { data, error } = await query.order('slug').range(offset, offset + PAGE_SIZE - 1).abortSignal(signal);
    if (error || !data) throw error ?? new Error('Sitemap query failed');
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

export async function sitemapResponse(request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  try {
    const signal = AbortSignal.timeout(8000);
    const [categories, products] = await Promise.all([
      allSlugs('categories', signal), allSlugs('products', signal),
    ]);
    return new Response(request.method === 'HEAD' ? null : sitemapXml(categories, products), {
      headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=0, s-maxage=300' },
    });
  } catch (error) {
    console.error('[SITEMAP]', error);
    return new Response(request.method === 'HEAD' ? null : 'Sitemap temporarily unavailable', {
      status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' },
    });
  }
}
