import { supabase } from '../integrations/supabase/client';
import { merchantFeedXml, type FeedProduct } from './merchant-feed';

const PAGE_SIZE = 250;

export async function merchantFeedResponse(request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  try {
    const signal = AbortSignal.timeout(8000);
    const products: FeedProduct[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await supabase.from('products')
        .select('id,name,slug,description,price,stock_quantity,is_active,image_url,images,category:categories(name),product_images(image_url,sort_order,is_primary),product_variants(id,price,stock_quantity,is_active,sort_order)')
        .eq('is_active', true).neq('slug', 'teste').eq('product_variants.is_active', true)
        .order('id').range(offset, offset + PAGE_SIZE - 1).abortSignal(signal);
      if (error || !data) throw error ?? new Error('Merchant feed query failed');
      products.push(...data as unknown as FeedProduct[]);
      if (data.length < PAGE_SIZE) break;
    }
    return new Response(request.method === 'HEAD' ? null : merchantFeedXml(products), {
      headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=0, s-maxage=300', 'x-robots-tag': 'noindex' },
    });
  } catch (error) {
    console.error('[MERCHANT-FEED]', error);
    return new Response(request.method === 'HEAD' ? null : 'Merchant feed temporarily unavailable', {
      status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' },
    });
  }
}
