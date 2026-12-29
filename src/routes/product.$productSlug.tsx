import { catalogHead } from '@/lib/storefront';
import { breadcrumbSchema, pageUrl, productSchema, safeJsonLd, SITE_URL } from '@/lib/seo';
import { createFileRoute, isNotFound, notFound, Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useCart } from '@/hooks/useCart';
import { useAuth } from '@/hooks/useAuth';
import { Header } from '@/components/customer/Header';
import { Footer } from '@/components/customer/Footer';
import { ProductShipping } from '@/components/customer/ProductShipping';
import { ProductGallery } from '@/components/customer/ProductGallery';
import { toast } from 'sonner';

interface ProductImageRecord {
  id: string;
  image_url: string;
  storage_path?: string | null;
  sort_order: number;
  is_primary: boolean;
}

interface ProductVariantRecord {
  id: string;
  name: string;
  sku: string | null;
  price: number;
  stock_quantity: number;
  is_active: boolean;
  sort_order: number;
}

interface ProductDetail {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price: number;
  stock_quantity: number;
  sku: string | null;
  image_url: string | null;
  images: string[] | null;
  product_images?: ProductImageRecord[] | null;
  product_variants?: ProductVariantRecord[] | null;
  is_active: boolean;
  category: { id: string; name: string; slug: string } | null;
}

export interface ProductSizeVariant {
  id: string;
  label: string;
  price: number;
  sku?: string | null;
  stock_quantity?: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const Route = createFileRoute('/product/$productSlug')({
  head: ({ params, loaderData }) => catalogHead(params.productSlug, 'product', loaderData ?? undefined),
  loader: async ({ params }) => {
    if (!import.meta.env.SSR) return null;
    try {
      const { data, error } = await supabase.from('products')
        .select('id, name, slug, description, price, stock_quantity, sku, image_url, images, is_active, category:categories(id, name, slug), product_images(id, image_url, sort_order, is_primary), product_variants(id, name, sku, price, stock_quantity, is_active, sort_order)')
        .eq('slug', params.productSlug).eq('is_active', true)
        .eq('product_variants.is_active', true)
        .abortSignal(AbortSignal.timeout(2500)).maybeSingle();
      if (error) return null;
      if (!data) throw notFound();
      if (!Array.isArray(data.product_variants)) return null;
      return data as unknown as ProductDetail;
    } catch (error) {
      if (isNotFound(error)) throw error;
      return null;
    }
  },
  notFoundComponent: () => (
    <>
      <Header />
      <main className="mx-auto max-w-3xl px-4 py-16 text-center">
        <h1 className="text-2xl font-bold mb-4">Produto não encontrado</h1>
        <p className="mb-6">Confira as embalagens disponíveis no catálogo.</p>
        <Link to="/catalog" className="font-semibold text-primary underline">Ver catálogo</Link>
      </main>
      <Footer />
    </>
  ),
  component: ProductPage,
});

function ProductPage() {
  const { productSlug } = Route.useParams();
  const initial = Route.useLoaderData();
  return <ProductDetailPage key={productSlug} initial={initial?.slug === productSlug ? initial : null} />;
}

function initialOption(product: ProductDetail | null): ProductSizeVariant | null {
  const options = (product?.product_variants ?? []).filter(v => v.is_active)
    .sort((a,b) => a.sort_order - b.sort_order);
  const v = options.find(v => v.stock_quantity > 0) ?? options[0];
  return v ? { id: v.id, label: v.name, price: Number(v.price), sku: v.sku, stock_quantity: v.stock_quantity } : null;
}

function ProductDetailPage({ initial }: { initial: ProductDetail | null }) {
  const [seed] = useState(initial);
  const params = Route.useParams();
  const productSlug = params.productSlug;
  const navigate = useNavigate();
  const [product, setProduct] = useState<ProductDetail | null>(seed);
  const [loading, setLoading] = useState(!seed);
  const [errorType, setErrorType] = useState<'not_found' | 'error' | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [selectedSize, setSelectedSize] = useState<ProductSizeVariant | null>(() => initialOption(seed));
  const [addingToCart, setAddingToCart] = useState(false);
  const [buyingNow, setBuyingNow] = useState(false);

  const { user } = useAuth();
  const { addToCart, startBuyNow } = useCart();

  const fetchProduct = useCallback(async () => {
    setLoading(true);
    setErrorType(null);

    try {
      // 1. Fetch core product
      const { data, error: fetchError } = await supabase
        .from('products')
        .select('id, name, slug, description, price, stock_quantity, sku, image_url, images, is_active, category:categories(id, name, slug)')
        .eq('slug', productSlug)
        .eq('is_active', true)
        .single();

      if (fetchError) {
        if (fetchError.code === 'PGRST116') {
          // Record not found
          setErrorType('not_found');
        } else {
          console.error('[PRODUCT-DETAIL] Core fetch error:', {
            table: 'products',
            slug: productSlug,
            error: fetchError,
            code: fetchError.code,
            message: fetchError.message,
            details: fetchError.details,
            hint: fetchError.hint,
          });
          setErrorType('error');
        }
        setProduct(null);
        return;
      }

      if (!data) {
        setErrorType('not_found');
        setProduct(null);
        return;
      }

      const productData = data as unknown as ProductDetail;

      // Gallery is optional. A variant failure must block purchase.
      const [gallery, { data: variantsData, error: variantsError }] = await Promise.all([
        Promise.resolve(supabase.from('product_images')
          .select('id, image_url, storage_path, sort_order, is_primary')
          .eq('product_id', productData.id)
          .order('sort_order', { ascending: true })).catch(() => null),
        supabase.from('product_variants')
          .select('id, name, sku, price, stock_quantity, is_active, sort_order')
          .eq('product_id', productData.id)
          .eq('is_active', true)
          .order('sort_order', { ascending: true }),
      ]);
      if (gallery?.data?.length && !gallery.error) {
        productData.product_images = gallery.data as ProductImageRecord[];
      }
      if (variantsError) {
        console.error('[PRODUCT-DETAIL] product_variants fetch error:', variantsError);
        setErrorType('error');
        setProduct(null);
        return;
      }

      if (variantsData && variantsData.length > 0) {
        productData.product_variants = variantsData as ProductVariantRecord[];
      }

      setProduct(productData);
      setQuantity(1);

      // Extract active variants from database if available
      let variantsList: ProductSizeVariant[] = [];
      if (productData.product_variants && productData.product_variants.length > 0) {
        const activeVariants = productData.product_variants
          .filter((v) => v.is_active !== false)
          .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

        if (activeVariants.length > 0) {
          variantsList = activeVariants.map((v) => ({
            id: v.id || v.name,
            label: v.name,
            price: Number(v.price),
            sku: v.sku,
            stock_quantity: v.stock_quantity,
          }));
        }
      }

      if (variantsList.length > 0) {
        const firstAvailable = variantsList.find((v) => (v.stock_quantity ?? 0) > 0);
        setSelectedSize(firstAvailable ?? variantsList[0] ?? null);
      } else {
        setSelectedSize(null);
      }
    } catch (err) {
      console.error('[PRODUCT-DETAIL] Error:', err);
      setErrorType('error');
      setProduct(null);
    } finally {
      setLoading(false);
    }
  }, [productSlug]);

  useEffect(() => {
    if (!seed) fetchProduct();
  }, [seed, fetchProduct]);

  // Derive active DB variants dynamically (no fake sizes for simple products)
  const availableVariants: ProductSizeVariant[] = (() => {
    if (product?.product_variants && product.product_variants.length > 0) {
      const activeVariants = product.product_variants
        .filter((v) => v.is_active !== false)
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

      if (activeVariants.length > 0) {
        return activeVariants.map((v) => ({
          id: v.id || v.name,
          label: v.name,
          price: Number(v.price),
          sku: v.sku,
          stock_quantity: v.stock_quantity,
        }));
      }
    }
    return [];
  })();

  const hasDbVariants = availableVariants.length > 0;
  const activeSelectedVariant = hasDbVariants ? (selectedSize ?? availableVariants[0] ?? null) : null;

  // Unit price and stock come from the selected DB variation or base product (for simple products)
  const unitPrice = activeSelectedVariant
    ? Number(activeSelectedVariant.price)
    : Number(product?.price ?? 0);

  const currentStock = activeSelectedVariant
    ? Number(activeSelectedVariant.stock_quantity ?? 0)
    : Number(product?.stock_quantity ?? 0);
  const isAvailable = (product?.is_active ?? false) && currentStock > 0;
  const isLowStock = isAvailable && currentStock <= 5;

  const getValidatedVariantId = (): string | undefined => {
    if (!hasDbVariants) return undefined;
    if (
      activeSelectedVariant?.id &&
      UUID_REGEX.test(activeSelectedVariant.id) &&
      product?.product_variants?.some((v) => v.id === activeSelectedVariant.id)
    ) {
      return activeSelectedVariant.id;
    }
    return undefined;
  };

  const handleAddToCart = async () => {
    if (!user) {
      toast.error('Faça login para adicionar itens ao carrinho');
      return;
    }

    const resolvedVariantId = getValidatedVariantId();
    if (hasDbVariants && !resolvedVariantId) {
      toast.error('Selecione uma variação válida antes de adicionar ao carrinho.');
      return;
    }

    if (!product || !product.is_active || currentStock <= 0) {
      toast.error('Este produto ou variação não está disponível no momento.');
      return;
    }

    if (quantity > currentStock) {
      toast.error('Quantidade indisponível em estoque.');
      return;
    }

    setAddingToCart(true);
    const result = await addToCart(product.id, quantity, resolvedVariantId);
    setAddingToCart(false);

    if (result.success) {
      setQuantity(1);
    }
  };

  const handleBuyNow = async () => {
    const resolvedVariantId = getValidatedVariantId();
    if (hasDbVariants && !resolvedVariantId) {
      toast.error('Selecione uma variação válida antes de finalizar a compra.');
      return;
    }

    if (!product || !product.is_active || currentStock <= 0) {
      toast.error('Este produto ou variação não está disponível no momento.');
      return;
    }

    if (quantity > currentStock) {
      toast.error('Quantidade indisponível em estoque.');
      return;
    }

    setBuyingNow(true);
    try {
      const result = await startBuyNow(
        product.id,
        quantity,
        { ...product, price: unitPrice },
        activeSelectedVariant?.label,
        unitPrice,
        resolvedVariantId
      );
      if (!result.success) {
        return;
      }

      if (!user) {
        toast.info('Faça login para continuar sua compra.');
        navigate({ to: '/login' });
        return;
      }

      navigate({ to: '/checkout' });
    } catch (err) {
      console.error('[PRODUCT-BUY-NOW] Erro ao preparar compra:', err);
      toast.error('Não foi possível preparar a compra. Tente novamente.');
    } finally {
      setBuyingNow(false);
    }
  };

  const handleQuantityChange = (newQty: number) => {
    if (!product || currentStock <= 0) return;
    const clamped = Math.max(1, Math.min(newQty, currentStock));
    setQuantity(clamped);
  };

  const galleryImages = (() => {
    if (product?.product_images && product.product_images.length > 0) {
      const sorted = [...product.product_images].sort((a, b) => {
        if (a.is_primary && !b.is_primary) return -1;
        if (!a.is_primary && b.is_primary) return 1;
        return a.sort_order - b.sort_order;
      });
      return sorted.map((item) => item.image_url);
    }
    if (product?.images && product.images.length > 0) {
      return product.images;
    }
    if (product?.image_url) {
      return [product.image_url];
    }
    return [];
  })();

  const formattedPrice = new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(unitPrice);

  // 1. Loading Skeleton
  if (loading) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 max-w-5xl mx-auto px-4 py-8 w-full">
          {/* Breadcrumb skeleton */}
          <div className="flex items-center gap-2 mb-8 animate-pulse">
            <div className="h-4 rounded-md w-16" style={{ backgroundColor: 'var(--muted)' }} />
            <div className="h-4 rounded-md w-4" style={{ backgroundColor: 'var(--muted)' }} />
            <div className="h-4 rounded-md w-20" style={{ backgroundColor: 'var(--muted)' }} />
            <div className="h-4 rounded-md w-4" style={{ backgroundColor: 'var(--muted)' }} />
            <div className="h-4 rounded-md w-32" style={{ backgroundColor: 'var(--muted)' }} />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 sm:gap-8 lg:gap-12 animate-pulse">
            {/* Image area skeleton */}
            <div className="space-y-3">
              <div 
                className="rounded-2xl w-full aspect-square sm:aspect-auto sm:h-[420px] md:h-[460px]" 
                style={{ backgroundColor: 'var(--muted)' }} 
              />
              <div className="flex gap-2 md:hidden">
                {[1, 2, 3].map((i) => (
                  <div 
                    key={i} 
                    className="w-16 h-16 rounded-xl" 
                    style={{ backgroundColor: 'var(--muted)' }} 
                  />
                ))}
              </div>
            </div>

            {/* Info area skeleton */}
            <div className="space-y-4">
              <div className="h-4 rounded-md w-24" style={{ backgroundColor: 'var(--muted)' }} />
              <div className="space-y-2">
                <div className="h-7 sm:h-8 rounded-lg w-11/12" style={{ backgroundColor: 'var(--muted)' }} />
                <div className="h-7 sm:h-8 rounded-lg w-3/4" style={{ backgroundColor: 'var(--muted)' }} />
              </div>
              <div className="h-9 rounded-lg w-36" style={{ backgroundColor: 'var(--muted)' }} />
              <div className="h-5 rounded-full w-40" style={{ backgroundColor: 'var(--muted)' }} />
              <div className="space-y-2 pt-2">
                <div className="h-4 rounded w-20" style={{ backgroundColor: 'var(--muted)' }} />
                <div className="h-16 rounded-xl" style={{ backgroundColor: 'var(--muted)' }} />
              </div>
              <div className="pt-2">
                <div className="h-4 rounded w-20 mb-2" style={{ backgroundColor: 'var(--muted)' }} />
                <div className="h-10 rounded-xl w-36" style={{ backgroundColor: 'var(--muted)' }} />
              </div>
              <div className="h-12 rounded-xl w-full" style={{ backgroundColor: 'var(--muted)' }} />
              <div className="h-20 rounded-xl w-full" style={{ backgroundColor: 'var(--muted)' }} />
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  // 2. Fetch Error (Connection / Query failure)
  if (errorType === 'error') {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <div 
            className="text-center max-w-md w-full p-8 rounded-2xl border"
            style={{ 
              backgroundColor: 'var(--card)', 
              borderColor: 'var(--border)' 
            }}
          >
            <div 
              className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4" 
              style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)' }}
            >
              <svg className="w-7 h-7 text-red-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold mb-2" style={{ color: 'var(--foreground)' }}>
              Não foi possível carregar este produto
            </h1>
            <p className="text-sm mb-6" style={{ color: 'var(--muted-foreground)' }}>
              Ocorreu uma instabilidade ao consultar as informações do item.
            </p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
              <button 
                type="button"
                onClick={fetchProduct} 
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold transition-all cursor-pointer active:scale-95 shadow-sm"
                style={{ backgroundColor: 'var(--primary)', color: 'var(--store-ink)' }}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                Tentar novamente
              </button>
              <Link 
                to="/catalog" 
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-sm font-medium no-underline transition-all border active:scale-95"
                style={{ backgroundColor: 'var(--card)', color: 'var(--foreground)', borderColor: 'var(--border)' }}
              >
                Voltar ao catálogo
              </Link>
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  // 3. Product Not Found (404)
  if (errorType === 'not_found' || !product) {
    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
        <Header showNav />
        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <div 
            className="text-center max-w-md w-full p-8 rounded-2xl border"
            style={{ 
              backgroundColor: 'var(--card)', 
              borderColor: 'var(--border)' 
            }}
          >
            <div 
              className="w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-5" 
              style={{ backgroundColor: 'var(--muted)' }}
            >
              <svg 
                className="w-8 h-8" 
                style={{ color: 'var(--muted-foreground)' }} 
                fill="none" 
                viewBox="0 0 24 24" 
                stroke="currentColor" 
                strokeWidth={1.5}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
              </svg>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold mb-2" style={{ color: 'var(--foreground)' }}>
              Produto não encontrado
            </h1>
            <p className="text-sm mb-6" style={{ color: 'var(--muted-foreground)' }}>
              Este produto pode ter sido removido ou não está mais disponível no catálogo.
            </p>
            <Link 
              to="/catalog" 
              className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl text-sm font-semibold no-underline transition-all hover:opacity-90 active:scale-95 shadow-sm"
              style={{ backgroundColor: 'var(--primary)', color: 'var(--store-ink)' }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
              </svg>
              Voltar ao catálogo
            </Link>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  // 4. Product Loaded Success
  // Describe the option actually displayed, including the default selection on SSR.
  const structuredProduct = productSchema(product, {
    price: unitPrice,
    stock: currentStock,
    sku: activeSelectedVariant ? activeSelectedVariant.sku : product.sku,
  }, galleryImages);
  return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--background)' }}>
      {structuredProduct && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(structuredProduct) }} />}
      {structuredProduct && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbSchema([
        { name: 'Início', url: SITE_URL + '/' },
        { name: 'Catálogo', url: SITE_URL + '/catalog' },
        ...(product.category ? [{ name: product.category.name, url: pageUrl('catalog', product.category.slug) }] : []),
        { name: product.name, url: pageUrl('product', product.slug) },
      ])) }} />}
      <Header showNav />

      <main className="flex-1">
        <div className="max-w-5xl mx-auto px-4 py-8">
          {/* Breadcrumb Navigation */}
          <nav aria-label="Você está em" className="flex items-center gap-1.5 sm:gap-2 text-xs sm:text-sm mb-6 sm:mb-8 flex-wrap" style={{ color: 'var(--muted-foreground)' }}>
            <Link to="/" className="no-underline transition-colors hover:opacity-80" style={{ color: 'var(--muted-foreground)' }}>Início</Link>
            <span>/</span>
            <Link to="/catalog" className="no-underline transition-colors hover:opacity-80" style={{ color: 'var(--muted-foreground)' }}>Catálogo</Link>
            {product.category && (
              <>
                <span>/</span>
                <Link
                  to="/catalog/$categorySlug"
                  params={{ categorySlug: product.category.slug }}
                  className="no-underline transition-colors hover:opacity-80"
                  style={{ color: 'var(--muted-foreground)' }}
                >
                  {product.category.name}
                </Link>
              </>
            )}
            <span>/</span>
            <span style={{ color: 'var(--foreground)' }} className="truncate max-w-[160px] sm:max-w-xs font-medium">
              {product.name}
            </span>
          </nav>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 sm:gap-8 lg:gap-12">
            {/* Product Images Gallery (Shopee style layout) */}
            <div className="w-full">
              <ProductGallery
                images={galleryImages}
                productName={product.name}
              />
            </div>

            {/* Product Details & Purchase */}
            <div className="flex flex-col justify-start">
              {product.category && (
                <Link
                  to="/catalog/$categorySlug"
                  params={{ categorySlug: product.category.slug }}
                  className="inline-block text-xs sm:text-sm font-semibold uppercase tracking-wider mb-2 no-underline transition-opacity hover:opacity-80"
                  style={{ color: 'var(--store-emphasis)' }}
                >
                  {product.category.name}
                </Link>
              )}

              <h1 className="text-2xl sm:text-3xl md:text-3xl font-bold mb-3 leading-tight" style={{ color: 'var(--foreground)' }}>
                {product.name}
              </h1>

              {/* Price */}
              <div className="mb-4">
                <span className="text-3xl font-extrabold" style={{ color: 'var(--foreground)' }}>
                  {formattedPrice}
                </span>
              </div>

              {/* Stock Status Pill */}
              <div className="mb-6">
                {isAvailable ? (
                  <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-medium" style={{ backgroundColor: isLowStock ? 'rgba(234, 179, 8, 0.15)' : 'rgba(22, 163, 74, 0.12)' }}>
                    <span 
                      className="w-2 h-2 rounded-full" 
                      style={{ backgroundColor: isLowStock ? '#eab308' : 'var(--success)' }} 
                    />
                    <span style={{ color: isLowStock ? '#ca8a04' : 'var(--success)' }}>
                      {isLowStock 
                        ? `Estoque baixo (${currentStock} restante${currentStock > 1 ? 's' : ''})` 
                        : `Disponível (${currentStock} unidades em estoque)`}
                    </span>
                  </div>
                ) : (
                  <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-medium" style={{ backgroundColor: 'rgba(239, 68, 68, 0.12)' }}>
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--destructive)' }} />
                    <span style={{ color: 'var(--destructive)' }}>Esgotado no momento</span>
                  </div>
                )}
              </div>

              {/* Size Selector */}
              {availableVariants.length > 0 && activeSelectedVariant && (
                <div className="mb-5">
                  <div className="flex flex-wrap items-center justify-between gap-1 mb-2">
                    <span id="variant-heading" className="text-xs font-bold uppercase tracking-wider" style={{ color: 'var(--muted-foreground)' }}>
                      Escolha a variação
                    </span>
                    <span className="text-xs font-semibold" style={{ color: 'var(--store-emphasis)' }}>
                      Selecionado: {activeSelectedVariant.label} ({new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(unitPrice)})
                    </span>
                  </div>
                  <div role="group" aria-labelledby="variant-heading" className="grid grid-cols-2 sm:grid-cols-3 gap-2 sm:gap-3">
                    {availableVariants.map((variant) => {
                      const isSelected = activeSelectedVariant.id === variant.id;
                      const variantOutOfStock = (variant.stock_quantity ?? 0) <= 0;
                      return (
                        <button
                          key={variant.id}
                          disabled={variantOutOfStock}
                          aria-pressed={isSelected}
                          type="button"
                          onClick={() => {
                            setSelectedSize(variant);
                            const vStock = variant.stock_quantity ?? 0;
                            setQuantity((prev) => (vStock > 0 ? Math.min(Math.max(1, prev), vStock) : 1));
                          }}
                          className={`py-2.5 px-2.5 sm:px-3 rounded-xl text-center transition-all border cursor-pointer active:scale-95 flex flex-col items-center justify-center gap-1 ${
                            isSelected
                              ? 'ring-2 ring-primary/40 shadow-sm'
                              : 'hover:border-primary/40'
                          }`}
                          style={{
                            backgroundColor: isSelected ? 'rgba(234, 88, 12, 0.08)' : 'var(--card)',
                            borderColor: isSelected ? 'var(--primary)' : 'var(--border)',
                            color: isSelected ? 'var(--store-emphasis)' : 'var(--foreground)',
                          }}
                        >
                          <span className="text-sm font-bold break-words max-w-full">{variant.label}</span>
                          <span 
                            className="text-xs font-semibold px-2 py-0.5 rounded-full"
                            style={{
                              backgroundColor: isSelected ? 'var(--primary)' : 'var(--muted)',
                              color: isSelected ? 'var(--store-ink)' : 'var(--muted-foreground)',
                            }}
                          >
                            {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(variant.price)}
                          </span>
                          {variantOutOfStock && (
                            <span className="text-[10px] font-semibold" style={{ color: 'var(--destructive)' }}>
                              Esgotado
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Quantity Selector */}
              {isAvailable ? (
                <div className="mb-5">
                  <label className="block text-xs font-bold uppercase tracking-wider mb-2" style={{ color: 'var(--muted-foreground)' }}>
                    Quantidade
                  </label>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => handleQuantityChange(quantity - 1)}
                      disabled={quantity <= 1}
                      className="w-11 h-11 rounded-xl flex items-center justify-center transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer active:scale-95 border"
                      style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)', color: 'var(--foreground)' }}
                      aria-label="Diminuir quantidade"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M20 12H4" />
                      </svg>
                    </button>
                    <input
                      type="number"
                      aria-label="Quantidade"
                      inputMode="numeric"
                      value={quantity}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10);
                        if (!isNaN(val)) {
                          handleQuantityChange(val);
                        }
                      }}
                      onBlur={() => {
                        if (!quantity || quantity < 1) setQuantity(1);
                      }}
                      min={1}
                      max={currentStock}
                      className="w-16 h-11 rounded-xl border text-center text-base font-semibold focus-visible:ring-2 focus-visible:ring-primary transition-all"
                      style={{ 
                        borderColor: 'var(--border)', 
                        backgroundColor: 'var(--card)', 
                        color: 'var(--foreground)' 
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => handleQuantityChange(quantity + 1)}
                      disabled={quantity >= currentStock}
                      className="w-11 h-11 rounded-xl flex items-center justify-center transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer active:scale-95 border"
                      style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)', color: 'var(--foreground)' }}
                      aria-label="Aumentar quantidade"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                      </svg>
                    </button>
                    <span className="text-xs ml-1" style={{ color: 'var(--muted-foreground)' }}>
                      máx. {currentStock}
                    </span>
                  </div>
                </div>
              ) : null}

              {/* Actions: Add to Cart and Comprar Agora */}
              <div className="flex flex-col sm:flex-row gap-3 pt-2">
                {/* Add to Cart Button */}
                <button
                  type="button"
                  disabled={!isAvailable || addingToCart || buyingNow}
                  onClick={handleAddToCart}
                  className="flex-1 rounded-xl py-3.5 px-4 text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer active:scale-[0.98] border flex items-center justify-center gap-2"
                  style={{ 
                    backgroundColor: 'var(--card)',
                    borderColor: 'var(--primary)',
                    color: 'var(--store-emphasis)',
                  }}
                >
                  {addingToCart ? (
                    <>
                      <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                      </svg>
                      Adicionando...
                    </>
                  ) : isAvailable ? (
                    <>
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" />
                      </svg>
                      Adicionar ao Carrinho
                    </>
                  ) : (
                    'Produto esgotado'
                  )}
                </button>

                {/* Comprar Agora Button with High Visual Prominence */}
                <button
                  type="button"
                  disabled={!isAvailable || addingToCart || buyingNow}
                  onClick={handleBuyNow}
                  className="flex-1 rounded-xl py-3.5 px-6 text-sm sm:text-base font-bold transition-all hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer active:scale-[0.98] shadow-md flex items-center justify-center gap-2"
                  style={{ 
                    backgroundColor: 'var(--primary)',
                    color: 'var(--store-ink)',
                    boxShadow: isAvailable ? '0 4px 14px 0 rgba(234, 88, 12, 0.35)' : 'none',
                  }}
                >
                  {buyingNow ? (
                    <>
                      <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                      </svg>
                      Preparando compra...
                    </>
                  ) : isAvailable ? (
                    <>
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                      </svg>
                      Comprar Agora
                    </>
                  ) : (
                    'Indisponível'
                  )}
                </button>
              </div>

              <ProductShipping key={productSlug} />
            </div>
          </div>

          {/* Product Description Section - Full width below the main product & gallery area */}
          {product.description && (
            <section className="w-full mt-10 sm:mt-12">
              <div
                className="p-6 sm:p-8 rounded-2xl border shadow-xs"
                style={{ backgroundColor: 'var(--card)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2 mb-4 pb-3 border-b" style={{ borderColor: 'var(--border)' }}>
                  <h2 className="text-base sm:text-lg font-bold tracking-wide" style={{ color: 'var(--foreground)' }}>
                    Descrição do Produto
                  </h2>
                </div>
                <div className="prose prose-sm sm:prose-base max-w-none">
                  <p className="text-sm sm:text-base leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--foreground)' }}>
                    {product.description}
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>
      </main>

      <Footer />
    </div>
  );
}

