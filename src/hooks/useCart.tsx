import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';
import { toast } from 'sonner';

export interface CartProduct {
  id: string;
  name: string;
  slug: string;
  price: number;
  image_url: string | null;
  stock_quantity: number;
  is_active: boolean;
  selected_size?: string | undefined;
  selected_price?: number | undefined;
}

export interface CartItemType {
  id: string;
  product_id: string;
  variantId?: string | undefined;
  requiresVariantSelection?: boolean | undefined;
  quantity: number;
  product: CartProduct;
  selected_size?: string | undefined;
  selected_price?: number | undefined;
}

interface RawVariantRow {
  id: string;
  product_id: string;
  name: string;
  price: number | string;
  stock_quantity: number;
  is_active: boolean;
}

export interface Cart {
  id: string;
  user_id: string;
  items: CartItemType[];
}

export interface BuyNowItem {
  productId: string;
  variantId?: string | undefined;
  quantity: number;
  product: CartProduct;
  selectedSize?: string | undefined;
  selectedPrice?: number | undefined;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CartContextValue {
  cart: Cart | null;
  loading: boolean;
  error: string | null;
  hasUnavailableItems: boolean;
  addToCart: (
    productId: string,
    quantity?: number,
    variantId?: string
  ) => Promise<{ success: boolean; error?: string }>;
  updateQuantity: (itemId: string, quantity: number) => Promise<{ success: boolean; error?: string }>;
  removeItem: (itemId: string) => Promise<{ success: boolean; error?: string }>;
  clearCart: () => Promise<{ success: boolean; error?: string }>;
  getTotalItems: () => number;
  getSubtotal: () => number;
  refetch: () => Promise<void>;
  buyNowItem: BuyNowItem | null;
  setBuyNow: (item: BuyNowItem | null) => void;
  clearBuyNow: () => void;
  startBuyNow: (
    productId: string,
    quantity: number,
    productFallback?: Partial<CartProduct>,
    selectedSize?: string,
    selectedPrice?: number,
    variantId?: string
  ) => Promise<{ success: boolean; error?: string }>;
}

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({ children }: { children: ReactNode }) {
  const { user, authReady } = useAuth();
  const [cart, setCart] = useState<Cart | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [buyNowItem, setBuyNowItem] = useState<BuyNowItem | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const stored = sessionStorage.getItem('saturno_buy_now');
      if (stored) {
        return JSON.parse(stored) as BuyNowItem;
      }
    } catch (e) {
      console.warn('[CART] Error reading saturno_buy_now from sessionStorage', e);
    }
    return null;
  });

  const setBuyNow = useCallback((item: BuyNowItem | null) => {
    setBuyNowItem(item);
    try {
      if (item) {
        sessionStorage.setItem('saturno_buy_now', JSON.stringify(item));
      } else {
        sessionStorage.removeItem('saturno_buy_now');
      }
    } catch (e) {
      console.warn('[CART] Could not persist saturno_buy_now', e);
    }
  }, []);

  const clearBuyNow = useCallback(() => {
    setBuyNowItem(null);
    try {
      sessionStorage.removeItem('saturno_buy_now');
    } catch (e) {
      console.warn('[CART] Could not remove saturno_buy_now', e);
    }
  }, []);

  const startBuyNow = useCallback(
    async (
      productId: string,
      quantity: number = 1,
      _productFallback?: Partial<CartProduct>,
      selectedSize?: string,
      selectedPrice?: number,
      variantId?: string
    ): Promise<{ success: boolean; error?: string }> => {
      try {
        // Validate product from database
        const { data: product, error: fetchErr } = await supabase
          .from('products')
          .select('id, name, slug, price, image_url, stock_quantity, is_active')
          .eq('id', productId)
          .single();

        if (fetchErr || !product || !product.is_active) {
          toast.error('Este produto não está disponível no momento.');
          return { success: false, error: 'Este produto não está disponível no momento.' };
        }

        const normalizedVariantId =
          typeof variantId === 'string' && UUID_REGEX.test(variantId.trim())
            ? variantId.trim()
            : undefined;

        const { data: activeVariants, error: variantsFetchErr } = await supabase
          .from('product_variants')
          .select('id, name, price, stock_quantity, is_active')
          .eq('product_id', productId)
          .eq('is_active', true);

        if (variantsFetchErr) {
          throw new Error(variantsFetchErr.message);
        }

        const hasActiveVariants = Boolean(activeVariants && activeVariants.length > 0);

        let effectiveStock = product.stock_quantity;
        let effectivePrice = Number(product.price);
        let resolvedSizeLabel: string | undefined;

        if (hasActiveVariants) {
          if (!normalizedVariantId) {
            toast.error('Selecione uma variação válida para este produto.');
            return { success: false, error: 'Variant required' };
          }

          const matchedVariant = activeVariants?.find((v) => v.id === normalizedVariantId);
          if (!matchedVariant || !matchedVariant.is_active || matchedVariant.stock_quantity <= 0) {
            toast.error('Esta variação não está disponível no momento.');
            return { success: false, error: 'Esta variação não está disponível no momento.' };
          }

          effectiveStock = matchedVariant.stock_quantity;
          effectivePrice = Number(matchedVariant.price);
          resolvedSizeLabel = matchedVariant.name || selectedSize;
        } else {
          if (normalizedVariantId) {
            toast.error('A variação selecionada não é válida para este produto.');
            return { success: false, error: 'Invalid variant' };
          }
          if (effectiveStock <= 0) {
            toast.error('Este produto não está disponível no momento.');
            return { success: false, error: 'Este produto não está disponível no momento.' };
          }
        }

        if (quantity > effectiveStock) {
          toast.error('Quantidade indisponível em estoque.');
          return { success: false, error: 'Quantidade indisponível em estoque.' };
        }

        const displayName = resolvedSizeLabel
          ? `${product.name} (${resolvedSizeLabel})`
          : product.name;

        const item: BuyNowItem = {
          productId: product.id,
          ...(normalizedVariantId !== undefined ? { variantId: normalizedVariantId } : {}),
          quantity,
          ...(resolvedSizeLabel !== undefined ? { selectedSize: resolvedSizeLabel } : {}),
          selectedPrice: effectivePrice,
          product: {
            id: product.id,
            name: displayName,
            slug: product.slug,
            price: effectivePrice,
            image_url: product.image_url,
            stock_quantity: effectiveStock,
            is_active: product.is_active,
            ...(resolvedSizeLabel !== undefined ? { selected_size: resolvedSizeLabel } : {}),
            selected_price: effectivePrice,
          },
        };

        setBuyNow(item);
        return { success: true };
      } catch (err: unknown) {
        console.error('[CART] startBuyNow error:', err);
        const msg = err instanceof Error ? err.message : 'Erro ao preparar compra direta.';
        toast.error('Não foi possível preparar a compra. Tente novamente.');
        return { success: false, error: msg };
      }
    },
    [setBuyNow]
  );

  const fetchCart = useCallback(async () => {
    if (!authReady) {
      return;
    }
    if (!user) {
      setCart(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    try {
      // Get or create cart
      const { data: existingCart, error: cartError } = await supabase
        .from('cart')
        .select('id')
        .eq('user_id', user.id)
        .single();

      if (cartError && cartError.code !== 'PGRST116') {
        throw new Error(cartError.message);
      }

      let cartId = existingCart?.id;

      if (!cartId) {
        // Create cart
        const { data: newCart, error: createError } = await supabase
          .from('cart')
          .insert({ user_id: user.id })
          .select('id')
          .single();

        if (createError) throw new Error(createError.message);
        cartId = newCart.id;
      }

      // Get cart items with real-time product and variant data
      const { data: items, error: itemsError } = await supabase
        .from('cart_items')
        .select(`
          id,
          product_id,
          variant_id,
          quantity,
          product:products(id, name, slug, price, image_url, stock_quantity, is_active),
          variant:product_variants(id, product_id, name, price, stock_quantity, is_active)
        `)
        .eq('cart_id', cartId)
        .order('created_at', { ascending: true });

      if (itemsError) throw new Error(itemsError.message);

      const distinctProductIds = Array.from(
        new Set((items || []).map((row) => row.product_id))
      );
      const productsWithActiveVariants = new Set<string>();

      if (distinctProductIds.length > 0) {
        const { data: activeVariantRows, error: activeVarErr } = await supabase
          .from('product_variants')
          .select('product_id')
          .in('product_id', distinctProductIds)
          .eq('is_active', true);

        if (activeVarErr) throw new Error(activeVarErr.message);

        for (const row of activeVariantRows || []) {
          productsWithActiveVariants.add(row.product_id);
        }
      }

      let adjustedAny = false;
      const validItems: CartItemType[] = [];

      for (const item of items || []) {
        const rawProduct = Array.isArray(item.product) ? item.product[0] : item.product;
        if (!rawProduct) continue;
        const prod = rawProduct as CartProduct;

        const rawVariantCandidate = Array.isArray(item.variant)
          ? item.variant[0]
          : item.variant;
        const variantRow = (rawVariantCandidate || null) as RawVariantRow | null;

        let itemQty = item.quantity;
        let effectivePrice = Number(prod.price);
        let effectiveStock = Number(prod.stock_quantity);
        let effectiveActive = Boolean(prod.is_active);
        let selectedSize: string | undefined;
        let requiresVariantSelection = false;

        if (item.variant_id) {
          if (variantRow && variantRow.product_id === item.product_id) {
            effectivePrice = Number(variantRow.price);
            effectiveStock = Number(variantRow.stock_quantity);
            effectiveActive = Boolean(prod.is_active && variantRow.is_active);
            selectedSize = variantRow.name;
          } else {
            effectiveStock = 0;
            effectiveActive = false;
          }

          if (effectiveActive && effectiveStock > 0 && itemQty > effectiveStock) {
            itemQty = effectiveStock;
            adjustedAny = true;
            await supabase
              .from('cart_items')
              .update({ quantity: itemQty })
              .eq('id', item.id);
          }
        } else if (productsWithActiveVariants.has(item.product_id)) {
          // Legacy cart row without variant_id for a product that now requires variant selection
          requiresVariantSelection = true;
          effectiveActive = false;
          effectiveStock = 0;
        } else if (effectiveActive && effectiveStock > 0 && itemQty > effectiveStock) {
          itemQty = effectiveStock;
          adjustedAny = true;
          await supabase
            .from('cart_items')
            .update({ quantity: itemQty })
            .eq('id', item.id);
        }

        const effectiveProduct: CartProduct = {
          ...prod,
          price: effectivePrice,
          stock_quantity: effectiveStock,
          is_active: effectiveActive,
          ...(selectedSize !== undefined ? { selected_size: selectedSize } : {}),
          selected_price: effectivePrice,
        };

        validItems.push({
          id: item.id,
          product_id: item.product_id,
          ...(item.variant_id ? { variantId: item.variant_id } : {}),
          ...(requiresVariantSelection ? { requiresVariantSelection: true } : {}),
          quantity: itemQty,
          ...(selectedSize !== undefined ? { selected_size: selectedSize } : {}),
          selected_price: effectivePrice,
          product: effectiveProduct,
        });
      }

      if (adjustedAny) {
        toast.info('Quantidade disponível atualizada de acordo com o estoque atual.');
      }

      setCart({
        id: cartId,
        user_id: user.id,
        items: validItems,
      });
    } catch (err) {
      console.error('[CART] Fetch error:', err);
      setError('Não foi possível carregar o carrinho.');
    } finally {
      setLoading(false);
    }
  }, [user, authReady]);

  useEffect(() => {
    fetchCart();
  }, [fetchCart]);

  const addToCart = async (productId: string, quantity: number = 1, variantId?: string) => {
    if (!user) {
      toast.error('Faça login para adicionar itens ao carrinho');
      return { success: false, error: 'Not authenticated' };
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      toast.error('Quantidade inválida.');
      return { success: false, error: 'Invalid quantity' };
    }

    const rawVariantId = typeof variantId === 'string' ? variantId.trim() : '';
    if (rawVariantId && !UUID_REGEX.test(rawVariantId)) {
      toast.error('Variação selecionada inválida.');
      return { success: false, error: 'Invalid variant' };
    }
    const normalizedVariantId = rawVariantId || null;

    try {
      // Check product exists and is active
      const { data: product, error: productError } = await supabase
        .from('products')
        .select('id, name, stock_quantity, is_active')
        .eq('id', productId)
        .eq('is_active', true)
        .single();

      if (productError || !product) {
        toast.error('Produto não disponível no momento');
        return { success: false, error: 'Product not available' };
      }

      // Check active variants for this product
      const { data: activeVariants, error: variantsError } = await supabase
        .from('product_variants')
        .select('id, name, price, stock_quantity, is_active')
        .eq('product_id', productId)
        .eq('is_active', true);

      if (variantsError) {
        throw new Error(variantsError.message);
      }

      const hasActiveVariants = Boolean(activeVariants && activeVariants.length > 0);
      let availableStock = product.stock_quantity;
      let selectedVariantName: string | undefined;

      if (hasActiveVariants) {
        if (!normalizedVariantId) {
          toast.error('Selecione uma variação válida antes de adicionar ao carrinho.');
          return { success: false, error: 'Variant required' };
        }

        const matchedVariant = activeVariants?.find((v) => v.id === normalizedVariantId);
        if (!matchedVariant || !matchedVariant.is_active) {
          toast.error('A variação selecionada não está disponível.');
          return { success: false, error: 'Variant not available' };
        }
        if (matchedVariant.stock_quantity <= 0) {
          toast.error('Esta variação está esgotada no momento.');
          return { success: false, error: 'Variant out of stock' };
        }

        availableStock = matchedVariant.stock_quantity;
        selectedVariantName = matchedVariant.name;
      } else {
        if (normalizedVariantId) {
          toast.error('A variação selecionada não pertence a este produto.');
          return { success: false, error: 'Invalid variant' };
        }
        if (availableStock <= 0) {
          toast.error('Produto não disponível no momento');
          return { success: false, error: 'Product not available' };
        }
      }

      let cartId = cart?.id;

      if (!cartId) {
        const { data: fetchedCart, error: fetchCartErr } = await supabase
          .from('cart')
          .select('id')
          .eq('user_id', user.id)
          .maybeSingle();

        if (fetchCartErr) throw new Error(fetchCartErr.message);

        if (fetchedCart?.id) {
          cartId = fetchedCart.id;
        } else {
          const { data: newCart, error: createError } = await supabase
            .from('cart')
            .insert({ user_id: user.id })
            .select('id')
            .single();

          if (createError) throw new Error(createError.message);
          cartId = newCart.id;
        }
      }

      // Check existing item in cart by composite key (cart_id, product_id, variant_id)
      const baseExistingQuery = supabase
        .from('cart_items')
        .select('id, quantity')
        .eq('cart_id', cartId)
        .eq('product_id', productId);

      const { data: existingItem, error: existingErr } = normalizedVariantId
        ? await baseExistingQuery.eq('variant_id', normalizedVariantId).maybeSingle()
        : await baseExistingQuery.is('variant_id', null).maybeSingle();

      if (existingErr) throw new Error(existingErr.message);

      const currentQty = existingItem?.quantity || 0;
      const newQty = currentQty + quantity;

      // Validate stock against selected variation or simple product
      if (newQty > availableStock) {
        toast.error(`Quantidade máxima disponível: ${availableStock}`);
        return { success: false, error: 'Insufficient stock' };
      }

      if (existingItem) {
        const { error: updateError } = await supabase
          .from('cart_items')
          .update({ quantity: newQty })
          .eq('id', existingItem.id);

        if (updateError) throw new Error(updateError.message);
      } else {
        const { error: insertError } = await supabase
          .from('cart_items')
          .insert({
            cart_id: cartId,
            product_id: productId,
            variant_id: normalizedVariantId,
            quantity,
          });

        if (insertError) throw new Error(insertError.message);
      }

      await fetchCart();
      const label = selectedVariantName
        ? `${product.name} (${selectedVariantName})`
        : product.name;
      toast.success(`${label} adicionado ao carrinho`);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao adicionar item';
      toast.error('Não foi possível adicionar o produto ao carrinho');
      return { success: false, error: message };
    }
  };

  const updateQuantity = async (itemId: string, quantity: number) => {
    if (!cart) return { success: false, error: 'No cart' };

    const item = cart.items.find((i) => i.id === itemId);
    if (!item) return { success: false, error: 'Item not found' };

    if (quantity <= 0) {
      return removeItem(itemId);
    }

    if (item.requiresVariantSelection) {
      toast.error('Selecione uma variação na página do produto.');
      return { success: false, error: 'Variant required' };
    }

    if (quantity > item.product.stock_quantity) {
      toast.error(`Quantidade máxima disponível: ${item.product.stock_quantity}`);
      return { success: false, error: 'Insufficient stock' };
    }

    try {
      const { error: updateError } = await supabase
        .from('cart_items')
        .update({ quantity })
        .eq('id', itemId);

      if (updateError) throw new Error(updateError.message);

      await fetchCart();
      return { success: true };
    } catch (err) {
      toast.error('Erro ao atualizar quantidade');
      return { success: false, error: 'Erro ao atualizar quantidade' };
    }
  };

  const removeItem = async (itemId: string) => {
    try {
      const { error: deleteError } = await supabase
        .from('cart_items')
        .delete()
        .eq('id', itemId);

      if (deleteError) throw new Error(deleteError.message);

      await fetchCart();
      toast.success('Item removido do carrinho');
      return { success: true };
    } catch (err) {
      toast.error('Erro ao remover item do carrinho');
      return { success: false, error: 'Erro ao remover item' };
    }
  };

  const clearCart = async () => {
    if (!cart) return { success: false, error: 'No cart' };

    try {
      const { error: deleteError } = await supabase
        .from('cart_items')
        .delete()
        .eq('cart_id', cart.id);

      if (deleteError) throw new Error(deleteError.message);

      await fetchCart();
      return { success: true };
    } catch (err) {
      toast.error('Erro ao limpar carrinho');
      return { success: false, error: 'Erro ao limpar carrinho' };
    }
  };

  const getTotalItems = () => {
    if (!cart) return 0;
    return cart.items.reduce((sum, item) => sum + (item.quantity || 0), 0);
  };

  const getSubtotal = () => {
    if (!cart) return 0;
    return cart.items.reduce((sum, item) => {
      // Only count valid active items with selected variation (when applicable)
      if (item.requiresVariantSelection || !item.product.is_active || item.product.stock_quantity <= 0) {
        return sum;
      }
      const price = item.product?.price || 0;
      return sum + price * item.quantity;
    }, 0);
  };

  const hasUnavailableItems = cart?.items.some(
    (item) =>
      Boolean(item.requiresVariantSelection) ||
      !item.product.is_active ||
      item.product.stock_quantity <= 0 ||
      item.quantity > item.product.stock_quantity
  ) || false;

  return (
    <CartContext.Provider
      value={{
        cart,
        loading,
        error,
        hasUnavailableItems,
        addToCart,
        updateQuantity,
        removeItem,
        clearCart,
        getTotalItems,
        getSubtotal,
        refetch: fetchCart,
        buyNowItem,
        setBuyNow,
        clearBuyNow,
        startBuyNow,
      }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart(): CartContextValue {
  const context = useContext(CartContext);
  if (!context) {
    throw new Error('useCart must be used within a CartProvider');
  }
  return context;
}

