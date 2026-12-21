import React, { useState, useMemo, useEffect } from 'react';
import {
  Search,
  Plus,
  Minus,
  Trash2,
  AlertTriangle,
  ShoppingBag,
  Store,
  CreditCard,
  Banknote,
  CheckCircle2,
  Tag,
  Phone,
  Layers,
  FileCheck,
  Package,
  X,
  Send,
  RotateCcw,
  Maximize2,
  Edit3,
  LayoutGrid,
  List,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { Product, Shop, OrderItem, PaymentMethod, Route, Order, ReturnedOrderItem } from '../types';
import { AddShopModal } from './AddShopModal';
import { OfflineProductImage } from './OfflineProductImage';
import { getBusinessInfo, parseBanglaNumber, normalizeBanglaDigits, openExternalLinkSafe } from '../lib/storage';
import { ProductImageLightboxModal } from './ProductImageLightboxModal';

interface OrderBookingViewProps {
  products: Product[];
  shops: Shop[];
  routes?: Route[];
  orders?: Order[];
  onOrderCreated: (order: any) => void;
  onAddShop: (shop: Shop) => void;
  selectedShopIdProp?: string;
  onCartCountChange?: (count: number) => void;
  editingOrder?: Order | null;
  onCancelEditOrder?: () => void;
  onUpdateOrder?: (order: Order) => void;
  isLoadingProducts?: boolean;
  onRetryLoadProducts?: () => void;
}

export const OrderBookingView: React.FC<OrderBookingViewProps> = ({
  products,
  shops,
  routes = [],
  orders = [],
  onOrderCreated,
  onAddShop,
  selectedShopIdProp,
  onCartCountChange,
  editingOrder = null,
  onCancelEditOrder,
  onUpdateOrder,
  isLoadingProducts = false,
  onRetryLoadProducts,
}) => {
  // Selected shop
  const [selectedShopId, setSelectedShopId] = useState<string>(
    editingOrder?.shopId || selectedShopIdProp || shops[0]?.id || ''
  );

  const [routeFilter, setRouteFilter] = useState<string>(() => {
    if (editingOrder?.shopRoute) return editingOrder.shopRoute;
    return 'all';
  });
  const [shopSearch, setShopSearch] = useState<string>('');

  // Cart
  type CartEntry = {
    quantity: number;
    unitPrice: number;
    selectedUnit: string;
    fallbackName?: string;
    fallbackTradeOfferQty?: number;
    fallbackSupplier?: string;
  };
  const [cart, setCart] = useState<{ [productId: string]: CartEntry }>({});
  const [productSelectedUnits, setProductSelectedUnits] = useState<{
    [productId: string]: string;
  }>({});
  const [discountPercent, setDiscountPercent] = useState<number>(0);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('DUE');
  const [paidAmountInput, setPaidAmountInput] = useState<string>('');
  const [orderNotes, setOrderNotes] = useState<string>('');

  // UI/UX view preferences
  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem('munsi_order_view_mode');
      if (saved === 'grid' || saved === 'list') return saved;
    }
    return 'list';
  });
  const [isShopSelectorExpanded, setIsShopSelectorExpanded] = useState<boolean>(false);
  const [isReturnCardExpanded, setIsReturnCardExpanded] = useState<boolean>(false);
  const [undoRemovedItem, setUndoRemovedItem] = useState<{
    productId: string;
    entry: CartEntry;
    name: string;
  } | null>(null);
  const undoTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('munsi_order_view_mode', viewMode);
    }
  }, [viewMode]);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const triggerUndoToast = (productId: string, entry: CartEntry, name: string) => {
    setUndoRemovedItem({ productId, entry, name });
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
    }
    undoTimerRef.current = setTimeout(() => {
      setUndoRemovedItem(null);
    }, 4500);
  };

  const handleUndoRemove = () => {
    if (!undoRemovedItem) return;
    setCart((prev) => ({
      ...prev,
      [undoRemovedItem.productId]: undoRemovedItem.entry,
    }));
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
    }
    setUndoRemovedItem(null);
  };

  const hasTenFreeOfferRule = (desc?: string): boolean =>
    Boolean(
      desc &&
        !desc.includes('%') &&
        /(?:^|[^\d০-৯])(?:১০|10)\s*(?:\+|টি|টা|পিসে?|কার্টুনে?|বক্সে?|কেজিতে?|ডজনে?|প্যাকেটে?|বস্তায়?|বস্তা)?\s*(?:এ|তে|নিলে|কিনলে)?\s*(?:১|1)\s*(?:টি|টা|পিস)?\s*(?:ফ্রি|free)/i.test(
          desc
        )
    );

  const lastLoadedEditKeyRef = React.useRef<string | null>(null);
  const wasEditingRef = React.useRef<boolean>(false);
  const productsRef = React.useRef<Product[]>(products);
  productsRef.current = products;
  const shopsRef = React.useRef<Shop[]>(shops);
  shopsRef.current = shops;

  // Synchronize from editingOrder ONLY when entering/switching edit mode (never wipe user edits on background product refresh)
  useEffect(() => {
    if (editingOrder) {
      const editKey = `${editingOrder.id}::${editingOrder.updatedAt || ''}`;
      if (lastLoadedEditKeyRef.current === editKey) {
        return;
      }
      lastLoadedEditKeyRef.current = editKey;
      wasEditingRef.current = true;

      setSelectedShopId(editingOrder.shopId);
      const matchedShop = shopsRef.current.find((s) => s.id === editingOrder.shopId);
      const targetRoute = matchedShop?.routeArea || editingOrder.shopRoute || 'all';
      setRouteFilter(targetRoute || 'all');
      setShopSearch('');

      const curProducts = productsRef.current;
      const initialCart: { [productId: string]: CartEntry } = {};
      const initialUnits: { [productId: string]: string } = {};

      editingOrder.items.forEach((it) => {
        const matchedProd =
          curProducts.find((p) => p.id === it.productId) ||
          curProducts.find((p) => p.banglaName === it.productName || p.name === it.productName);
        const prodKey = matchedProd ? matchedProd.id : (it.productId || `custom-${it.productName}`);
        const u = it.unit || matchedProd?.unit || 'পিস';
        const existingQty = initialCart[prodKey]?.quantity || 0;
        initialCart[prodKey] = {
          quantity: existingQty + (Number(it.quantity) || 0),
          unitPrice: Number(it.unitPrice) || 0,
          selectedUnit: u,
          fallbackName: it.productName,
          fallbackTradeOfferQty: it.tradeOfferQty,
          fallbackSupplier: it.supplier,
        };
        initialUnits[prodKey] = u;
      });

      setCart(initialCart);
      setProductSelectedUnits(initialUnits);
      setDiscountPercent(editingOrder.discountPercent || 0);
      setPaymentMethod(editingOrder.paymentMethod || 'DUE');
      setPaidAmountInput(
        editingOrder.deliveryStatus === 'DELIVERED'
          ? String(Number(editingOrder.paidAmount) || 0)
          : editingOrder.paidAmount
          ? String(editingOrder.paidAmount)
          : ''
      );
      setOrderNotes(editingOrder.notes || '');
      setLastBookedOrder(null);
    } else {
      if (wasEditingRef.current) {
        wasEditingRef.current = false;
        lastLoadedEditKeyRef.current = null;
        setCart({});
        setProductSelectedUnits({});
        setDiscountPercent(0);
        setPaymentMethod('DUE');
        setPaidAmountInput('');
        setOrderNotes('');
      }
      if (selectedShopIdProp) {
        setSelectedShopId(selectedShopIdProp);
        setIsShopSelectorExpanded(false);
        setIsReturnCardExpanded(false);
        setRepeatNotice(null);
        if (typeof window !== 'undefined') {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      }
    }
  }, [editingOrder, selectedShopIdProp]);

  // Product Catalog search & filter
  const [productSearch, setProductSearch] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');

  // Modals
  const [isAddShopModalOpen, setIsAddShopModalOpen] = useState(false);
  const [isCartDrawerOpen, setIsCartDrawerOpen] = useState(false);
  const [lastBookedOrder, setLastBookedOrder] = useState<any | null>(null);
  const [lightboxProduct, setLightboxProduct] = useState<Product | null>(null);
  const [bookingFeedback, setBookingFeedback] = useState<string | null>(null);
  const bookingFeedbackTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const showBookingError = (msg: string) => {
    if (bookingFeedbackTimerRef.current) {
      clearTimeout(bookingFeedbackTimerRef.current);
    }
    setBookingFeedback(msg);
    bookingFeedbackTimerRef.current = setTimeout(() => {
      setBookingFeedback(null);
      bookingFeedbackTimerRef.current = null;
    }, 4000);
  };

  const handleOneClickWhatsAppLastOrder = (ord: any) => {
    if (!ord) return;
    const biz = getBusinessInfo();
    const orderDateLabel = ord.orderDate
      ? new Date(ord.orderDate).toLocaleString('en-GB')
      : new Date().toLocaleString('en-GB');
    const paidAmt = Number(ord.paidAmount) || 0;
    const dueAmt = Number(ord.dueAmount) || 0;
    const discAmt = Number(ord.discountAmount) || 0;
    const lines = [
      `*${biz.banglaName} - সেলস অর্ডার মেমো*`,
      ord.memoNumber ? `মেমো নং: ${ord.memoNumber}` : '',
      `তারিখ: ${orderDateLabel}`,
      `---------------------------------`,
      `দোকান/ক্রেতা: ${ord.shopName}`,
      `মোবাইল: ${ord.shopPhone || '—'}`,
      `ঠিকানা: ${ord.shopAddress || '—'}`,
      `---------------------------------`,
      `পণ্যসমূহ:`,
      ...(ord.items || []).map(
        (it: any, idx: number) =>
          `${idx + 1}. ${it.productName} - ${it.quantity} ${it.unit} @ ৳${it.unitPrice} = ৳${it.lineTotal}`
      ),
      `---------------------------------`,
      discAmt > 0 ? `ছাড়: -৳${discAmt}` : '',
      `*মোট বিল: ৳${ord.netTotal}*`,
      `অগ্রিম / জমা: ৳${paidAmt}`,
      `বাঁকী: ৳${dueAmt}`,
    ].filter(Boolean);

    const text = encodeURIComponent(lines.join('\n'));
    const rawPhone = normalizeBanglaDigits(ord.shopPhone || '');
    const digitsOnly = rawPhone.replace(/[^0-9]/g, '');
    const cleanPhone = !digitsOnly
      ? ''
      : digitsOnly.startsWith('880')
      ? digitsOnly
      : digitsOnly.startsWith('0')
      ? `88${digitsOnly}`
      : `880${digitsOnly}`;

    const url = cleanPhone
      ? `https://wa.me/${cleanPhone}?text=${text}`
      : `https://wa.me/?text=${text}`;
    openExternalLinkSafe(url);
  };

  // Distinct routes derived from shops and the dynamic routes prop
  const availableRouteNames = useMemo(() => {
    const rSet = new Set<string>();
    // From dynamic routes prop
    routes.forEach((r) => {
      if (r?.banglaName?.trim()) rSet.add(r.banglaName.trim());
    });
    // From existing shops (fallback/legacy)
    shops.forEach((s) => {
      if (s?.routeArea?.trim()) rSet.add(s.routeArea.trim());
    });
    return Array.from(rSet);
  }, [shops, routes]);

  // Distinct categories
  const categories = useMemo(() => {
    const cSet = new Set<string>();
    products.forEach((p) => {
      if (p?.category) cSet.add(p.category);
    });
    return Array.from(cSet);
  }, [products]);

  // Filtered shops
  const filteredShops = useMemo(() => {
    const q = normalizeBanglaDigits(shopSearch || '').trim().toLowerCase();
    const selRoute = routeFilter.trim();
    return shops.filter((s) => {
      if (!s) return false;
      const sRoute = (s.routeArea || '').trim();
      const matchRoute = routeFilter === 'all' || sRoute === selRoute;
      const matchText =
        q === '' ||
        (s.name || '').toLowerCase().includes(q) ||
        (s.ownerName || '').toLowerCase().includes(q) ||
        normalizeBanglaDigits(s.phone || '').includes(q) ||
        (s.address || '').toLowerCase().includes(q);
      return matchRoute && matchText;
    });
  }, [shops, routeFilter, shopSearch]);

  // Keep selectedShopId synchronized when routeFilter or shopSearch changes (allow freely changing shop during edit)
  useEffect(() => {
    if (editingOrder && selectedShopId === editingOrder.shopId && !shops.some((s) => s.id === editingOrder.shopId)) {
      // Keep direct/custom shop ID from the edited memo instead of overriding it
      return;
    }
    if (filteredShops.length > 0) {
      const existsInFiltered = filteredShops.some((s) => s.id === selectedShopId);
      if (!existsInFiltered) {
        setSelectedShopId(filteredShops[0].id);
      }
    } else if (selectedShopId !== '' && !editingOrder) {
      setSelectedShopId('');
    }
  }, [filteredShops, selectedShopId, editingOrder, shops]);

  const selectedShop = useMemo(() => {
    const matched =
      shops.find((s) => s.id === selectedShopId) ||
      filteredShops.find((s) => s.id === selectedShopId);
    if (matched) return matched;
    if (editingOrder && selectedShopId === editingOrder.shopId) {
      return {
        id: editingOrder.shopId || 'shop-direct-customer',
        name: editingOrder.shopName,
        ownerName: editingOrder.customerName || editingOrder.shopName,
        phone: editingOrder.shopPhone || '',
        address: editingOrder.shopAddress || '',
        routeArea: editingOrder.shopRoute || '',
        category: 'রুট দোকান',
        previousDue: editingOrder.previousDueAtBooking || 0,
        lat: 25.28,
        lng: 89.35,
        createdAt: editingOrder.orderDate,
      } as Shop;
    }
    return filteredShops[0] || null;
  }, [shops, filteredShops, selectedShopId, editingOrder]);

  // Tool #5: Find most recent order for the selected shop
  const lastShopOrder = useMemo(() => {
    if (!selectedShop || !orders || orders.length === 0) return null;
    const shopOrders = orders
      .filter(
        (o) =>
          o.deliveryStatus !== 'CANCELLED' &&
          o.items &&
          o.items.length > 0 &&
          (o.shopId === selectedShop.id ||
            (o.shopName && o.shopName.trim().toLowerCase() === selectedShop.name.trim().toLowerCase()))
      )
      .sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());
    return shopOrders[0] || null;
  }, [selectedShop, orders]);

  const [repeatNotice, setRepeatNotice] = useState<string | null>(null);

  // Helper to determine the effective unit for a product
  const getEffectiveUnit = (productId: string, prod: Product): string => {
    if (cart[productId]?.selectedUnit) {
      return cart[productId].selectedUnit;
    }
    if (productSelectedUnits[productId]) {
      return productSelectedUnits[productId];
    }
    return prod.unit || 'পিস';
  };

  // Helper to get available units for a product in dropdown
  const getAvailableUnitsForProduct = (prod: Product, currentUnit?: string): string[] => {
    const base = prod.unit || 'পিস';
    const list: string[] = [base];

    // Always give option for 'পিস' if not already base unit
    if (base !== 'পিস') {
      list.push('পিস');
    }

    // If not 'ডজন', give 'ডজন' option
    if (base !== 'ডজন') {
      list.push('ডজন');
    }

    if (currentUnit && !list.includes(currentUnit)) {
      list.push(currentUnit);
    }

    return Array.from(new Set(list));
  };

  // Helper to calculate default price for chosen unit (ড্রপডাউন বক্সে সেই অনুযায়ী ১ পিসের দাম ও অন্যান্য এককের দর বসবে)
  const getDefaultPriceForUnit = (prod: Product, targetUnit: string): number => {
    const baseUnit = prod.unit || 'পিস';
    const piecesPerBase =
      prod.piecesPerUnit && prod.piecesPerUnit > 0
        ? prod.piecesPerUnit
        : baseUnit === 'ডজন'
        ? 12
        : baseUnit === 'পাতা'
        ? 10
        : baseUnit === 'বক্স' || baseUnit === 'কার্টুন'
        ? 24
        : baseUnit === 'প্যাকেট'
        ? 12
        : 1;

    // Single piece price (১ পিসের দাম)
    const unitPrice = Number(prod.unitPrice) || 0;
    const onePiecePrice =
      baseUnit === 'পিস'
        ? unitPrice
        : unitPrice / piecesPerBase;

    if (targetUnit === baseUnit) {
      return unitPrice;
    }
    if (targetUnit === 'পিস') {
      return +(onePiecePrice.toFixed(2));
    }
    if (targetUnit === 'ডজন') {
      return +((onePiecePrice * 12).toFixed(2));
    }
    if (targetUnit === 'পাতা') {
      return +((onePiecePrice * 10).toFixed(2));
    }
    if (targetUnit === 'বক্স' || targetUnit === 'কার্টুন') {
      return +((onePiecePrice * 24).toFixed(2));
    }
    if (targetUnit === 'প্যাকেট') {
      return +((onePiecePrice * 12).toFixed(2));
    }
    if (prod.piecesPerUnit && prod.piecesPerUnit > 0 && targetUnit === prod.unit) {
      return unitPrice;
    }

    return unitPrice;
  };

  // Helper to calculate max available stock in terms of the chosen unit
  const getMaxStockForUnit = (prod: Product, targetUnit: string): number => {
    const baseUnit = prod.unit || 'পিস';
    const piecesPerBase =
      prod.piecesPerUnit && prod.piecesPerUnit > 0
        ? prod.piecesPerUnit
        : baseUnit === 'ডজন'
        ? 12
        : baseUnit === 'পাতা'
        ? 10
        : baseUnit === 'বক্স' || baseUnit === 'কার্টুন'
        ? 24
        : baseUnit === 'প্যাকেট'
        ? 12
        : 1;

    const targetPiecesPerUnit =
      targetUnit === baseUnit
        ? piecesPerBase
        : targetUnit === 'ডজন'
        ? 12
        : targetUnit === 'পাতা'
        ? 10
        : targetUnit === 'বক্স' || targetUnit === 'কার্টুন'
        ? 24
        : targetUnit === 'প্যাকেট'
        ? 12
        : 1;

    // Total stock in single pieces (plus pieces already reserved by this memo if editing)
    let reservedBaseUnits = 0;
    if (editingOrder) {
      for (const it of editingOrder.items) {
        const isMatch =
          it.productId === prod.id ||
          it.productName === prod.banglaName ||
          it.productName === prod.name;
        if (isMatch) {
          const itRaw = (Number(it.quantity) || 0) + (Number(it.tradeOfferQty) || 0);
          const itUnit = it.unit || baseUnit;
          const unitPieces = (u: string): number => {
            if (u === baseUnit) return piecesPerBase;
            if (u === 'ডজন' || u === 'প্যাকেট') return 12;
            if (u === 'পাতা') return 10;
            if (u === 'বক্স' || u === 'কার্টুন') return 24;
            if (u === 'পিস') return 1;
            return prod.piecesPerUnit && prod.piecesPerUnit > 0 ? prod.piecesPerUnit : 1;
          };
          if (itUnit === baseUnit) {
            reservedBaseUnits += itRaw;
          } else {
            const totalItemPieces = itRaw * unitPieces(itUnit);
            reservedBaseUnits += totalItemPieces / piecesPerBase;
          }
        }
      }
    }

    const stock = (Number(prod.stock) || 0) + reservedBaseUnits;
    const totalPieces =
      baseUnit === 'পিস'
        ? stock
        : stock * piecesPerBase;

    if (targetUnit === baseUnit) {
      return Math.floor(stock * 100) / 100;
    }
    if (targetUnit === 'পিস') {
      return Math.floor(totalPieces);
    }
    return Math.floor(totalPieces / targetPiecesPerUnit);
  };

  const handleUnitChange = (productId: string, newUnit: string) => {
    const prod = products.find((p) => p.id === productId);
    if (!prod) return;

    setProductSelectedUnits((prev) => ({ ...prev, [productId]: newUnit }));

    setCart((prev) => {
      if (!prev[productId] || prev[productId].quantity <= 0) return prev;
      const currentEntry = prev[productId];
      const newPrice = getDefaultPriceForUnit(prod, newUnit);
      const maxStock = getMaxStockForUnit(prod, newUnit);
      const clampedQty = maxStock > 0 ? Math.max(1, Math.min(currentEntry.quantity, maxStock)) : currentEntry.quantity;

      return {
        ...prev,
        [productId]: {
          ...currentEntry,
          quantity: clampedQty,
          unitPrice: newPrice,
          selectedUnit: newUnit,
        },
      };
    });
  };

  const handleRepeatLastOrder = () => {
    if (!lastShopOrder) return;
    const nextCart: {
      [productId: string]: {
        quantity: number;
        unitPrice: number;
        selectedUnit: string;
      };
    } = { ...cart };
    let addedCount = 0;

    lastShopOrder.items.forEach((it) => {
      const matchedProd =
        products.find((p) => p.id === it.productId) ||
        products.find((p) => p.banglaName === it.productName || p.name === it.productName);
      if (matchedProd && matchedProd.stock > 0) {
        const itemUnit = it.unit || (matchedProd.unit || 'পিস');
        const maxStock = getMaxStockForUnit(matchedProd, itemUnit);
        const safeQty = Math.min(it.quantity, maxStock);
        if (safeQty > 0) {
          nextCart[matchedProd.id] = {
            quantity: safeQty,
            unitPrice: it.unitPrice || getDefaultPriceForUnit(matchedProd, itemUnit),
            selectedUnit: itemUnit,
          };
          addedCount++;
        }
      }
    });

    if (addedCount > 0) {
      setCart(nextCart);
      setRepeatNotice(`${lastShopOrder.shopName}-এর আগের মেমো (#${lastShopOrder.memoNumber}) থেকে ${addedCount}টি পণ্য কার্টে যুক্ত হয়েছে!`);
      setTimeout(() => setRepeatNotice(null), 4000);
    } else {
      setRepeatNotice('আগের অর্ডারের পণ্যগুলোর স্টক বর্তমানে শেষ অথবা ক্যাটালগে নেই।');
      setTimeout(() => setRepeatNotice(null), 4000);
    }
  };

  const handleAddReturnedItemsToCart = () => {
    if (!lastShopOrder) return;

    // Get returned items either from structured returnedItems or by matching returnReason
    const itemsToAdd: { productId?: string; productName: string; unit: string; quantity: number; unitPrice: number; actionNote?: string }[] = [];

    if (lastShopOrder.returnedItems && lastShopOrder.returnedItems.length > 0) {
      lastShopOrder.returnedItems.forEach((ri) => {
        if (ri.quantity > 0) {
          itemsToAdd.push(ri);
        }
      });
    } else if ((lastShopOrder.returnAmount || 0) > 0 || lastShopOrder.returnReason) {
      lastShopOrder.items.forEach((it) => {
        if (lastShopOrder.returnReason && lastShopOrder.returnReason.includes(it.productName)) {
          itemsToAdd.push({
            productId: it.productId,
            productName: it.productName,
            unit: it.unit,
            quantity: 1,
            unitPrice: it.unitPrice,
            actionNote: 'পরের বার নেব',
          });
        }
      });
      if (itemsToAdd.length === 0 && lastShopOrder.items.length > 0) {
        itemsToAdd.push({
          ...lastShopOrder.items[0],
          quantity: 1,
          actionNote: 'পরের বার নেব',
        });
      }
    }

    if (itemsToAdd.length === 0) {
      setRepeatNotice('নির্দিষ্ট কোনো রিটার্ন পণ্য পাওয়া যায়নি।');
      setTimeout(() => setRepeatNotice(null), 4000);
      return;
    }

    const nextCart: {
      [productId: string]: {
        quantity: number;
        unitPrice: number;
        selectedUnit: string;
      };
    } = { ...cart };
    let addedCount = 0;

    itemsToAdd.forEach((it) => {
      const matchedProd =
        products.find((p) => p.id === it.productId) ||
        products.find((p) => p.banglaName === it.productName || p.name === it.productName);
      if (matchedProd && matchedProd.stock > 0) {
        const itemUnit = it.unit || (matchedProd.unit || 'পিস');
        const maxStock = getMaxStockForUnit(matchedProd, itemUnit);
        const safeQty = Math.min(it.quantity, maxStock);
        if (safeQty > 0) {
          nextCart[matchedProd.id] = {
            quantity: (nextCart[matchedProd.id]?.quantity || 0) + safeQty,
            unitPrice: it.unitPrice || getDefaultPriceForUnit(matchedProd, itemUnit),
            selectedUnit: itemUnit,
          };
          addedCount++;
        }
      }
    });

    if (addedCount > 0) {
      setCart(nextCart);
      setRepeatNotice(`পূর্বের মেমো (#${lastShopOrder.memoNumber}) থেকে ${addedCount}টি রিটার্ন/পেন্ডিং পণ্য কার্টে যুক্ত করা হয়েছে!`);
      setTimeout(() => setRepeatNotice(null), 4000);
    } else {
      setRepeatNotice('ফেরত পণ্যের স্টক শেষ অথবা পণ্যটি ক্যাটালগে নেই।');
      setTimeout(() => setRepeatNotice(null), 4000);
    }
  };

  // Filtered products
  const filteredProducts = useMemo(() => {
    const q = normalizeBanglaDigits(productSearch || '').trim().toLowerCase();
    return products.filter((p) => {
      if (!p) return false;
      const matchCat = selectedCategory === 'all' || p.category === selectedCategory;
      const matchText =
        q === '' ||
        (p.name || '').toLowerCase().includes(q) ||
        (p.banglaName || '').toLowerCase().includes(q) ||
        normalizeBanglaDigits(p.sku || '').toLowerCase().includes(q);
      return matchCat && matchText;
    });
  }, [products, selectedCategory, productSearch]);

  // Cart calculation (preserves custom/deleted items while editing a memo)
  const cartItems: OrderItem[] = useMemo(() => {
    return Object.entries(cart)
      .filter(([_, data]) => data.quantity > 0)
      .map(([productId, data]) => {
        const prod = products.find((p) => p.id === productId);
        const qty = data.quantity;
        const price = Number(data.unitPrice) || 0;

        if (!prod) {
          const fallbackUnit = data.selectedUnit || 'পিস';
          return {
            productId,
            productName: data.fallbackName || productId,
            unit: fallbackUnit,
            unitPrice: price,
            quantity: qty,
            tradeOfferQty: data.fallbackTradeOfferQty || 0,
            lineTotal: +(price * qty).toFixed(2),
            supplier: data.fallbackSupplier || undefined,
          };
        }

        const unit = data.selectedUnit || getEffectiveUnit(productId, prod);

        // Trade offer logic: only grant 1 free per 10 for explicit free-offer wording (ignore "১০% ছাড়" or "২১০ টাকা")
        let tradeOfferQty = 0;
        const hasTenFreeOffer = Boolean(
          prod.tradeOfferDesc &&
            !prod.tradeOfferDesc.includes('%') &&
            /(?:^|[^\d০-৯])(?:১০|10)\s*(?:\+|টি|টা|পিসে?|কার্টুনে?|বক্সে?|কেজিতে?|ডজনে?|প্যাকেটে?|বস্তায়?|বস্তা)?\s*(?:এ|তে|নিলে|কিনলে)?\s*(?:১|1)\s*(?:টি|টা|পিস)?\s*(?:ফ্রি|free)/i.test(
              prod.tradeOfferDesc
            )
        );
        if (hasTenFreeOffer) {
          tradeOfferQty = qty >= 10 ? Math.floor(qty / 10) : 0;
        } else if (data.fallbackTradeOfferQty && editingOrder) {
          tradeOfferQty = data.fallbackTradeOfferQty;
        }

        const lineTotal = +(price * qty).toFixed(2);
        return {
          productId: prod.id,
          productName: prod.banglaName || prod.name,
          unit: unit,
          unitPrice: price,
          quantity: qty,
          tradeOfferQty,
          lineTotal,
          supplier: prod.supplier || data.fallbackSupplier || undefined,
        };
      });
  }, [cart, products, productSelectedUnits, editingOrder]);

  const subTotal = useMemo(() => {
    return +(cartItems.reduce((sum, item) => sum + item.lineTotal, 0)).toFixed(2);
  }, [cartItems]);

  const discountAmount = useMemo(() => {
    if (discountPercent <= 0) return 0;
    return Math.round((subTotal * discountPercent) / 100);
  }, [subTotal, discountPercent]);

  const netTotal = useMemo(() => {
    return Math.max(0, +(subTotal - discountAmount).toFixed(2));
  }, [subTotal, discountAmount]);

  // Total quantity count in cart
  const totalCartItemCount = useMemo(() => {
    return cartItems.reduce((sum, item) => sum + item.quantity, 0);
  }, [cartItems]);

  useEffect(() => {
    onCartCountChange?.(totalCartItemCount);
  }, [totalCartItemCount, onCartCountChange]);

  const isEditingDeliveredOrder = editingOrder?.deliveryStatus === 'DELIVERED';
  const existingReturnAmount = editingOrder ? Math.max(0, Number(editingOrder.returnAmount || 0)) : 0;
  const effectiveDeliverableBill = Math.max(0, +(netTotal - existingReturnAmount).toFixed(2));

  // At new order booking time, goods are not delivered yet (paidAmount = 0, dueAmount = 0).
  // When editing an already DELIVERED memo, preserve & allow editing paidAmount / dueAmount accurately!
  const paidAmount = useMemo(() => {
    if (!isEditingDeliveredOrder) return 0;
    const parsed = parseBanglaNumber(paidAmountInput, 0);
    if (isNaN(parsed) || parsed < 0) return 0;
    return Math.min(effectiveDeliverableBill, +(parsed).toFixed(2));
  }, [isEditingDeliveredOrder, paidAmountInput, effectiveDeliverableBill]);

  const dueAmount = useMemo(() => {
    if (!isEditingDeliveredOrder) return 0;
    return Math.max(0, +(effectiveDeliverableBill - paidAmount).toFixed(2));
  }, [isEditingDeliveredOrder, effectiveDeliverableBill, paidAmount]);

  const totalOutstandingAfterOrder = useMemo(() => {
    if (!selectedShop) return 0;
    if (isEditingDeliveredOrder && editingOrder) {
      const oldDueOnSelectedShop =
        editingOrder.shopId === selectedShop.id ? Number(editingOrder.dueAmount || 0) : 0;
      return Math.max(0, (selectedShop.previousDue || 0) - oldDueOnSelectedShop + dueAmount);
    }
    return selectedShop.previousDue || 0;
  }, [selectedShop, isEditingDeliveredOrder, editingOrder, dueAmount]);

  // Handlers
  const handleQuantityChange = (productId: string, delta: number) => {
    const prod = products.find((p) => p.id === productId);
    if (!prod) {
      // Allow decreasing/removing custom or unlisted items in cart
      setCart((prev) => {
        const current = prev[productId];
        if (!current) return prev;
        const nextQty = current.quantity + delta;
        if (nextQty <= 0) {
          triggerUndoToast(productId, current, current.fallbackName || productId);
          const copy = { ...prev };
          delete copy[productId];
          return copy;
        }
        return { ...prev, [productId]: { ...current, quantity: nextQty } };
      });
      return;
    }

    const curUnit = getEffectiveUnit(productId, prod);
    const maxStock = getMaxStockForUnit(prod, curUnit);

    setCart((prev) => {
      const current = prev[productId] || {
        quantity: 0,
        unitPrice: getDefaultPriceForUnit(prod, curUnit),
        selectedUnit: curUnit,
      };
      const nextQty = current.quantity + delta;

      if (nextQty <= 0) {
        if (current.quantity > 0) {
          triggerUndoToast(productId, current, prod.banglaName || prod.name);
        }
        const copy = { ...prev };
        delete copy[productId];
        return copy;
      }
      if (delta > 0 && nextQty > maxStock) {
        showBookingError(`দুঃখিত! এই পণ্যের সর্বোচ্চ স্টক মাত্র ${maxStock} ${curUnit}`);
        return prev;
      }
      return {
        ...prev,
        [productId]: {
          ...current,
          quantity: nextQty,
          selectedUnit: curUnit,
        },
      };
    });
  };

  const handleSetExactQuantity = (productId: string, val: string) => {
    const num = Math.round(parseBanglaNumber(val, NaN));
    const prod = products.find((p) => p.id === productId);
    if (!prod) {
      if (isNaN(num) || num <= 0) {
        setCart((prev) => {
          const copy = { ...prev };
          delete copy[productId];
          return copy;
        });
      } else {
        setCart((prev) =>
          prev[productId] ? { ...prev, [productId]: { ...prev[productId], quantity: num } } : prev
        );
      }
      return;
    }

    const curUnit = getEffectiveUnit(productId, prod);
    const maxStock = getMaxStockForUnit(prod, curUnit);

    if (isNaN(num) || num <= 0) {
      setCart((prev) => {
        const copy = { ...prev };
        delete copy[productId];
        return copy;
      });
      return;
    }

    const clamped = Math.min(num, maxStock);
    if (num > maxStock) {
      showBookingError(`সর্বোচ্চ স্টক মাত্র ${maxStock} ${curUnit}`);
    }
    setCart((prev) => ({
      ...prev,
      [productId]: {
        ...(prev[productId] || {
          unitPrice: getDefaultPriceForUnit(prod, curUnit),
          selectedUnit: curUnit,
        }),
        quantity: clamped,
        selectedUnit: curUnit,
      },
    }));
  };

  const handleUpdatePrice = (productId: string, newPrice: string) => {
    const price = parseBanglaNumber(newPrice, NaN);
    if (isNaN(price) || price < 0) return;

    setCart((prev) => {
      if (!prev[productId]) return prev;
      return {
        ...prev,
        [productId]: { ...prev[productId], unitPrice: price },
      };
    });
  };

  const handleClearCart = () => {
    if (cartItems.length > 0) {
      setCart({});
    }
  };

  const handleSubmitOrder = (): boolean => {
    if (!selectedShop) {
      showBookingError('দয়া করে প্রথমে একটি দোকান সিলেক্ট করুন');
      return false;
    }
    if (cartItems.length === 0) {
      showBookingError('অর্ডার কার্টে অন্তত একটি পণ্য যোগ করুন');
      return false;
    }

    if (editingOrder) {
      const nextPaymentMethod: PaymentMethod = isEditingDeliveredOrder
        ? dueAmount === 0
          ? paymentMethod === 'DUE'
            ? 'CASH'
            : paymentMethod
          : paidAmount > 0
          ? 'PARTIAL'
          : 'DUE'
        : paymentMethod;

      const updatedOrder: Order = {
        ...editingOrder,
        shopId: selectedShop.id,
        shopName: selectedShop.name,
        shopPhone: selectedShop.phone,
        shopAddress: selectedShop.address,
        shopRoute: selectedShop.routeArea || editingOrder.shopRoute,
        items: cartItems,
        subTotal,
        discountPercent,
        discountAmount,
        netTotal,
        paidAmount,
        dueAmount,
        previousDueAtBooking:
          editingOrder.shopId === selectedShop.id
            ? editingOrder.previousDueAtBooking
            : selectedShop.previousDue || 0,
        totalOutstandingAfterOrder,
        paymentMethod: nextPaymentMethod,
        notes: orderNotes,
        syncedWithSheets: false,
      };

      if (onUpdateOrder) {
        onUpdateOrder(updatedOrder);
      }
      return true;
    }

    const memoNumber = `MS-${Date.now().toString().slice(-6)}`;
    const orderData = {
      memoNumber,
      shopId: selectedShop.id,
      shopName: selectedShop.name,
      shopPhone: selectedShop.phone,
      shopAddress: selectedShop.address,
      shopRoute: selectedShop.routeArea,
      items: cartItems,
      subTotal,
      discountPercent,
      discountAmount,
      netTotal,
      paidAmount,
      dueAmount,
      previousDueAtBooking: selectedShop.previousDue,
      totalOutstandingAfterOrder,
      paymentMethod,
      deliveryStatus: 'PENDING' as const,
      notes: orderNotes,
    };

    setLastBookedOrder(orderData);
    onOrderCreated(orderData);

    // Reset form
    setCart({});
    setDiscountPercent(0);
    setPaidAmountInput('');
    setOrderNotes('');
    return true;
  };

  return (
    <div className="max-w-7xl mx-auto px-2.5 sm:px-4 pt-3 pb-36 md:pb-24 lg:pb-6 space-y-2.5 sm:space-y-3">
      {/* Edit Mode Top Prominent Banner */}
      {editingOrder && (
        <div className="bg-linear-to-r from-amber-50 to-orange-50 border-2 border-amber-400 rounded-2xl p-4 shadow-md flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 animate-in fade-in">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-amber-500 text-amber-950 flex items-center justify-center shrink-0 shadow-xs">
              <Edit3 className="w-5 h-5 text-neutral-950" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-black uppercase tracking-wider bg-amber-300 text-amber-950 px-2 py-0.5 rounded-md">
                  মেমো এডিট মোড
                </span>
                <span className="font-extrabold text-sm sm:text-base text-neutral-900">
                  মেমো #{editingOrder.memoNumber}
                </span>
                <span className="text-xs text-neutral-600 font-bold">
                  ({editingOrder.shopName} - {editingOrder.shopRoute})
                </span>
              </div>
              <p className="text-xs text-neutral-700 mt-1">
                পূর্বের মেমোর দোকান, রুট ও পণ্যসমূহ সরাসরি লোড হয়েছে। নতুন পণ্য যোগ করতে পারেন অথবা পরিমাণ পরিবর্তন করে নিচে <strong>'মেমো আপডেট সংরক্ষণ করুন'</strong> বাটনে চাপুন।
              </p>
            </div>
          </div>
          {onCancelEditOrder && (
            <button
              type="button"
              onClick={onCancelEditOrder}
              className="shrink-0 px-3 py-2 bg-white hover:bg-neutral-100 text-neutral-800 border border-neutral-300 rounded-xl font-bold text-xs flex items-center gap-1.5 cursor-pointer shadow-2xs transition-colors"
            >
              <X className="w-4 h-4 text-rose-600" />
              <span>এডিট বাতিল / নতুন অর্ডার</span>
            </button>
          )}
        </div>
      )}

      {/* 1-Click WhatsApp Memo Send Banner right after booking an order */}
      {lastBookedOrder && (
        <div className="bg-emerald-900 text-white rounded-2xl p-3.5 sm:p-4 shadow-lg border border-emerald-700 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 animate-in fade-in">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-700 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-5 h-5 text-emerald-200" />
            </div>
            <div>
              <h4 className="font-extrabold text-xs sm:text-sm">
                অর্ডার সফলভাবে কাটা হয়েছে! ({lastBookedOrder.shopName} - ৳{lastBookedOrder.netTotal.toLocaleString()})
              </h4>
              <p className="text-[11px] text-emerald-200">
                মেমো #{lastBookedOrder.memoNumber} ক্রেতার হোয়াটসঅ্যাপে পাঠাতে নিচের বাটনে ক্লিক করুন
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={() => handleOneClickWhatsAppLastOrder(lastBookedOrder)}
              className="flex-1 sm:flex-initial px-4 py-2.5 bg-[#25D366] hover:bg-[#1ebd5a] text-white font-black text-xs rounded-xl shadow-md flex items-center justify-center gap-1.5 transition-all cursor-pointer"
            >
              <Send className="w-4 h-4" />
              <span>হোয়াটসঅ্যাপে এক ক্লিকে মেমো পাঠান</span>
            </button>
            <button
              type="button"
              onClick={() => setLastBookedOrder(null)}
              className="p-2 rounded-xl bg-emerald-800 hover:bg-emerald-700 text-emerald-200 cursor-pointer"
              title="বন্ধ করুন"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      {bookingFeedback && (
        <div className="bg-rose-50 border border-rose-300 text-rose-800 rounded-2xl px-3.5 py-2.5 text-xs font-bold flex items-center justify-between gap-2 shadow-xs">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{bookingFeedback}</span>
          </div>
          <button
            type="button"
            onClick={() => setBookingFeedback(null)}
            className="text-rose-500 hover:text-rose-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {/* Top Shop Selector & Quick Info Bar — Compact 1-line when selected */}
      <div className="bg-white rounded-2xl shadow-sm border border-neutral-200/90 p-2.5 sm:p-3 transition-all">
        {selectedShop && !isShopSelectorExpanded ? (
          <div className="space-y-2">
            {/* Compact 1-Line Active Shop Bar */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-200/80 flex items-center justify-center shrink-0">
                  <Store className="w-4 h-4 text-emerald-800" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="font-extrabold text-sm text-neutral-900 truncate leading-tight">
                    {selectedShop.name}
                  </h3>
                  <div className="flex items-center gap-1.5 text-[11px] text-neutral-500 leading-tight mt-0.5 flex-nowrap overflow-hidden">
                    <span className="truncate min-w-0">
                      {selectedShop.routeArea || 'রুট নেই'}
                    </span>
                    <span className="shrink-0">•</span>
                    {(Number(selectedShop.previousDue) || 0) > 0 ? (
                      <span
                        className={`font-bold flex items-center gap-0.5 whitespace-nowrap shrink-0 ${
                          (Number(selectedShop.previousDue) || 0) > 8000
                            ? 'text-rose-700'
                            : 'text-amber-700'
                        }`}
                      >
                        {(Number(selectedShop.previousDue) || 0) > 8000 && (
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                        )}
                        বকেয়া: ৳{(Number(selectedShop.previousDue) || 0).toLocaleString('en-IN')}
                      </span>
                    ) : (
                      <span className="text-emerald-700 font-semibold whitespace-nowrap shrink-0">নগদ</span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {selectedShop.phone && (
                  <a
                    href={`tel:${selectedShop.phone}`}
                    className="w-8 h-8 rounded-xl bg-neutral-100 hover:bg-neutral-200 text-neutral-700 flex items-center justify-center border border-neutral-200 transition-colors"
                    title={`কল করুন: ${selectedShop.phone}`}
                  >
                    <Phone className="w-3.5 h-3.5" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setIsShopSelectorExpanded(true)}
                  className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-neutral-50 text-neutral-800 border border-neutral-300 text-xs font-bold whitespace-nowrap cursor-pointer transition-colors"
                >
                  বদলান
                </button>
                <button
                  type="button"
                  onClick={() => setIsAddShopModalOpen(true)}
                  className="px-2.5 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold whitespace-nowrap flex items-center gap-0.5 cursor-pointer transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>নতুন</span>
                </button>
              </div>
            </div>

            {/* 1-Click Repeat Last Order Slim Strip */}
            {lastShopOrder && (
              <button
                type="button"
                onClick={handleRepeatLastOrder}
                className="w-full py-1.5 px-3 rounded-xl bg-teal-50/70 hover:bg-teal-100 text-teal-900 border border-teal-200 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                title={`সর্বশেষ মেমো #${lastShopOrder.memoNumber} (${lastShopOrder.items.length}টি পণ্য, ৳${lastShopOrder.netTotal}) এক ক্লিকে কার্টে কপি করুন`}
              >
                <RotateCcw className="w-3.5 h-3.5 text-teal-700" />
                <span>আগের অর্ডার কপি করুন ({lastShopOrder.items.length} পদ)</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-bold text-neutral-800 flex items-center gap-1.5">
                <Store className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>দোকান নির্বাচন করুন</span>
              </label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setIsAddShopModalOpen(true)}
                  className="flex items-center gap-1 px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-xl text-xs font-bold whitespace-nowrap cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>নতুন দোকান</span>
                </button>
                {selectedShop && (
                  <button
                    type="button"
                    onClick={() => setIsShopSelectorExpanded(false)}
                    className="p-1.5 rounded-xl bg-neutral-100 hover:bg-neutral-200 text-neutral-700 cursor-pointer"
                    title="বন্ধ করুন"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {/* Shop typing search bar */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-neutral-400" />
              <input
                type="text"
                value={shopSearch}
                onChange={(e) => setShopSearch(e.target.value)}
                placeholder="দোকানের নাম, প্রোপ্রাইটর বা ফোন নম্বর লিখে খুঁজুন..."
                className="w-full text-xs pl-8 pr-12 py-2 rounded-xl border border-neutral-300 focus:outline-hidden focus:ring-2 focus:ring-emerald-600 text-neutral-900 bg-white"
              />
              {shopSearch && (
                <button
                  type="button"
                  onClick={() => setShopSearch('')}
                  className="absolute right-2.5 top-1.5 text-xs text-neutral-400 hover:text-neutral-600 p-0.5 cursor-pointer"
                >
                  ক্লিয়ার
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {/* Route Filter */}
              <select
                value={routeFilter}
                onChange={(e) => setRouteFilter(e.target.value)}
                className="w-full text-xs py-2 px-2.5 bg-neutral-50 border border-neutral-300 rounded-xl focus:ring-2 focus:ring-emerald-500 font-medium text-neutral-800"
              >
                <option value="all">সব রুট / এলাকা ({shops.length} দোকান)</option>
                {availableRouteNames.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>

              {/* Shop Dropdown */}
              <select
                value={selectedShop?.id || ''}
                onChange={(e) => {
                  setSelectedShopId(e.target.value);
                  setIsReturnCardExpanded(false);
                  setRepeatNotice(null);
                  if (e.target.value) {
                    setIsShopSelectorExpanded(false);
                    if (typeof window !== 'undefined') {
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }
                  }
                }}
                className="w-full text-xs py-2 px-2.5 bg-neutral-50 border border-neutral-300 rounded-xl font-bold text-neutral-900 focus:ring-2 focus:ring-emerald-600"
              >
                {filteredShops.length === 0 ? (
                  <option value="">এই রুটে কোনো দোকান পাওয়া যায়নি</option>
                ) : (
                  filteredShops.map((s) => {
                    const sDue = Number(s.previousDue) || 0;
                    return (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.ownerName || 'মালিক'}) {sDue > 0 ? `- বাকী: ৳${sDue}` : '- নগদ'}
                      </option>
                    );
                  })
                )}
              </select>
            </div>
          </div>
        )}

        {/* Notices & Return Follow-up */}
        {selectedShop && (repeatNotice || (lastShopOrder && ((lastShopOrder.returnAmount || 0) > 0 || (lastShopOrder.returnedItems && lastShopOrder.returnedItems.length > 0) || (lastShopOrder.returnReason && lastShopOrder.returnReason.trim() !== '')))) && (
          <div className="mt-2.5 space-y-2">
            {repeatNotice && (
              <div className="px-3 py-2 rounded-xl bg-teal-900 text-white text-xs font-bold flex items-center justify-between animate-in fade-in">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-teal-300 shrink-0" />
                  <span>{repeatNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setRepeatNotice(null)}
                  className="text-teal-200 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Return & Follow-up Information Card for Selected Shop (Collapsed 1-line strip by default) */}
            {lastShopOrder &&
              ((lastShopOrder.returnAmount || 0) > 0 ||
                (lastShopOrder.returnedItems && lastShopOrder.returnedItems.length > 0) ||
                (lastShopOrder.returnReason && lastShopOrder.returnReason.trim() !== '')) && (
                <div className="bg-linear-to-r from-amber-50 to-orange-50 border border-amber-300 rounded-xl overflow-hidden shadow-2xs">
                  <button
                    type="button"
                    onClick={() => setIsReturnCardExpanded((prev) => !prev)}
                    className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-amber-100/60 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <RotateCcw className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                      <span className="text-[11px] font-extrabold text-amber-950 truncate">
                        রিটার্ন ফলো-আপ (৳{(lastShopOrder.returnAmount || 0).toLocaleString('en-IN')})
                        {lastShopOrder.returnedItems && lastShopOrder.returnedItems.length > 0
                          ? ` • ${lastShopOrder.returnedItems.length} পদ`
                          : ''}
                      </span>
                    </div>
                    <span className="text-[11px] font-bold text-amber-800 flex items-center gap-0.5 whitespace-nowrap shrink-0">
                      <span>{isReturnCardExpanded ? 'লুকান' : 'দেখুন'}</span>
                      {isReturnCardExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </span>
                  </button>

                  {isReturnCardExpanded && (
                    <div className="p-3 sm:p-3.5 border-t border-amber-200 animate-in fade-in space-y-2.5">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2 border-b border-amber-200">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 shadow-2xs">
                            <RotateCcw className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-black text-amber-950">
                                পূর্বের ডেলিভারিতে পণ্য রিটার্ন / পেন্ডিং ফলো-আপ হিসাব
                              </span>
                              <span className="text-[10px] font-bold bg-amber-200 text-amber-900 px-2 py-0.5 rounded-full">
                                মেমো #{lastShopOrder.memoNumber}
                              </span>
                            </div>
                            <p className="text-[11px] text-amber-800">
                              তারিখ: {new Date(lastShopOrder.orderDate).toLocaleDateString('bn-BD')} • মোট ফেরত সমন্বয়: <strong className="font-mono">৳{(lastShopOrder.returnAmount || 0).toLocaleString('en-IN')}</strong>
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={handleAddReturnedItemsToCart}
                            className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white font-extrabold text-xs flex items-center gap-1.5 cursor-pointer shadow-xs transition-all"
                            title="ফেরত দেওয়া পণ্যগুলো নতুন অর্ডারে সরাসরি যুক্ত করতে ক্লিক করুন"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>ফেরত পণ্যগুলো কার্টে যুক্ত করুন</span>
                          </button>
                        </div>
                      </div>

                      {/* Returned items breakdown */}
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-extrabold text-amber-900 flex items-center gap-1.5">
                          <span>দোকানদার যে পণ্যগুলো ফেরত দিয়েছিলেন বা পরের বার নেওয়ার কথা বলেছিলেন:</span>
                        </div>

                        {lastShopOrder.returnedItems && lastShopOrder.returnedItems.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            {lastShopOrder.returnedItems.map((rit, idx) => (
                              <div
                                key={idx}
                                className="bg-white/90 border border-amber-200 rounded-xl p-2.5 flex items-center justify-between gap-2 text-xs shadow-2xs"
                              >
                                <div className="min-w-0">
                                  <span className="font-extrabold text-neutral-900 block truncate">{rit.productName}</span>
                                  <span className="text-[10px] text-neutral-600">
                                    {rit.quantity} {rit.unit} @ ৳{rit.unitPrice} = ৳{(rit.quantity * rit.unitPrice).toLocaleString('en-IN')}
                                  </span>
                                </div>
                                <span
                                  className={`text-[10px] font-extrabold px-2 py-0.5 rounded-md shrink-0 ${
                                    rit.actionNote === 'পরের বার নেব'
                                      ? 'bg-blue-100 text-blue-900 border border-blue-300'
                                      : rit.actionNote === 'ড্যামেজ / নষ্ট'
                                      ? 'bg-rose-100 text-rose-900 border border-rose-300'
                                      : 'bg-amber-100 text-amber-900'
                                  }`}
                                >
                                  {rit.actionNote || rit.returnReason || 'ফেরত'}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="bg-white/90 border border-amber-200 rounded-xl p-2.5 text-xs text-amber-950 flex items-center justify-between">
                            <span>
                              বিবরণ: <strong>{lastShopOrder.returnReason || 'পণ্য ফেরত সমন্বিত'}</strong> (ফেরতের পরিমাণ: ৳{(lastShopOrder.returnAmount || 0).toLocaleString('en-IN')})
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
          </div>
        )}
      </div>

      {/* Main Layout: Product Catalog (Left) + Cart & Order Summary (Right on Desktop) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: Product Catalog */}
        <div className="lg:col-span-7 xl:col-span-8 space-y-2.5">
          {/* Catalog Controls - Sticky Search, List/Grid Toggle & Clean Categories */}
          <div className="sticky top-[52px] sm:top-[56px] md:top-[98px] z-20 bg-white/98 backdrop-blur-md p-2.5 sm:p-3 rounded-2xl shadow-sm border border-neutral-200/90 space-y-2 transition-all">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
                <input
                  type="text"
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                  placeholder="পণ্য বা ব্র্যান্ড খুঁজুন..."
                  className="w-full text-xs sm:text-sm pl-9 pr-12 py-2 rounded-xl border border-neutral-300 focus:outline-hidden focus:ring-2 focus:ring-emerald-600 text-neutral-900 bg-white"
                />
                {productSearch && (
                  <button
                    type="button"
                    onClick={() => setProductSearch('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-semibold text-neutral-400 hover:text-neutral-600 cursor-pointer"
                  >
                    ক্লিয়ার
                  </button>
                )}
              </div>

              {/* Segmented List / Grid View Switch */}
              <div
                className="flex items-center bg-neutral-100 border border-neutral-200 rounded-xl p-0.5 shrink-0"
                role="group"
                aria-label="পণ্য দেখার ধরন"
              >
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  className={`p-1.5 rounded-lg transition-all cursor-pointer ${
                    viewMode === 'list'
                      ? 'bg-emerald-800 text-white shadow-2xs'
                      : 'text-neutral-500 hover:text-neutral-800'
                  }`}
                  title="কম্প্যাক্ট লিস্ট ভিউ"
                  aria-label="লিস্ট ভিউ"
                >
                  <List className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  className={`p-1.5 rounded-lg transition-all cursor-pointer ${
                    viewMode === 'grid'
                      ? 'bg-emerald-800 text-white shadow-2xs'
                      : 'text-neutral-500 hover:text-neutral-800'
                  }`}
                  title="বড় ছবির গ্রিড ভিউ"
                  aria-label="গ্রিড ভিউ"
                >
                  <LayoutGrid className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Category Chips (no scrollbar) */}
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar text-xs">
              <button
                type="button"
                onClick={() => setSelectedCategory('all')}
                className={`px-3 py-1 rounded-full shrink-0 font-medium transition-colors cursor-pointer ${
                  selectedCategory === 'all'
                    ? 'bg-emerald-800 text-white font-bold'
                    : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
                }`}
              >
                সকল ({products.length})
              </button>
              {categories.map((cat) => (
                <button
                  type="button"
                  key={cat}
                  onClick={() => setSelectedCategory(cat)}
                  className={`px-3 py-1 rounded-full shrink-0 font-medium transition-colors cursor-pointer ${
                    selectedCategory === cat
                      ? 'bg-emerald-800 text-white font-bold'
                      : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

          {/* Loading Skeleton / Catalog Unavailable Retry / Empty Search State */}
          {products.length === 0 && isLoadingProducts ? (
            <div className="space-y-2" aria-label="পণ্য লোড হচ্ছে">
              {[0, 1, 2, 3, 4].map((idx) => (
                <div
                  key={idx}
                  className="bg-white rounded-2xl border border-neutral-200 p-2.5 flex items-center gap-2.5 animate-pulse"
                >
                  <div className="w-[68px] h-[68px] rounded-xl bg-neutral-200/80 shrink-0" />
                  <div className="flex-1 space-y-2">
                    <div className="h-3.5 bg-neutral-200/80 rounded-md w-3/4" />
                    <div className="h-3 bg-neutral-100 rounded-md w-1/2" />
                    <div className="h-6 bg-neutral-100 rounded-lg w-20 ml-auto" />
                  </div>
                </div>
              ))}
            </div>
          ) : products.length === 0 ? (
            <div className="bg-white rounded-2xl border border-neutral-200 p-8 text-center">
              <Package className="w-8 h-8 text-amber-500/70 mx-auto mb-2" />
              <p className="text-sm font-bold text-neutral-800">পণ্য তালিকা লোড হয়নি</p>
              <p className="text-xs text-neutral-500 mt-1">
                নেটওয়ার্ক বা সার্ভার সাময়িক ব্যস্ত থাকতে পারে। নিচের বাটনে চাপ দিয়ে আবার লোড করুন।
              </p>
              {onRetryLoadProducts && (
                <button
                  type="button"
                  onClick={onRetryLoadProducts}
                  className="mt-3.5 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-800 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs cursor-pointer transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>পুনরায় লোড করুন</span>
                </button>
              )}
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="bg-white rounded-2xl border border-neutral-200 p-8 text-center">
              <Package className="w-8 h-8 text-neutral-300 mx-auto mb-2" />
              <p className="text-sm font-bold text-neutral-700">কোনো পণ্য পাওয়া যায়নি</p>
              <p className="text-xs text-neutral-500 mt-0.5">অন্য নাম বা ক্যাটাগরি দিয়ে খুঁজে দেখুন</p>
            </div>
          ) : null}

          {/* Product Catalog: Compact List View (68px zoomable thumb) OR 2-Column Big-Image Grid */}
          {viewMode === 'list' ? (
            <div className="space-y-2">
              {filteredProducts.map((prod) => {
                const inCartQty = cart[prod.id]?.quantity || 0;
                const currentUnit = getEffectiveUnit(prod.id, prod);
                const maxStock = getMaxStockForUnit(prod, currentUnit);
                const currentPrice = cart[prod.id]?.unitPrice ?? getDefaultPriceForUnit(prod, currentUnit);
                const isOutOfStock = maxStock <= 0;
                const isLowStock =
                  !isOutOfStock &&
                  (currentUnit === 'ডজন'
                    ? maxStock <= Math.max(1, Math.floor(prod.minStockAlert / 12))
                    : maxStock <= prod.minStockAlert);
                const isTenFree = hasTenFreeOfferRule(prod.tradeOfferDesc);
                const freeEarned = isTenFree ? Math.floor(inCartQty / 10) : 0;
                const neededForNext = isTenFree && inCartQty > 0 ? (inCartQty % 10 === 0 ? 0 : 10 - (inCartQty % 10)) : 0;
                const progressPct = isTenFree && inCartQty > 0 ? (inCartQty % 10 === 0 ? 100 : (inCartQty % 10) * 10) : 0;

                return (
                  <div
                    key={prod.id}
                    className={`rounded-2xl p-2.5 border transition-all ${
                      inCartQty > 0
                        ? 'bg-emerald-50/60 border-emerald-500 shadow-2xs'
                        : 'bg-white border-neutral-200 hover:border-neutral-300'
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      {/* Medium 68x68px Clickable Thumbnail with Zoom Hint */}
                      <button
                        type="button"
                        onClick={() => (prod.imageUrl || prod._offlineBlobUrl) && setLightboxProduct(prod)}
                        title="বড় করে ছবি দেখুন"
                        className="w-[68px] h-[68px] rounded-xl bg-gradient-to-b from-[#FAFBFD] to-[#EEF1F5] border border-neutral-200 overflow-hidden shrink-0 flex items-center justify-center p-1 relative cursor-pointer group/img"
                      >
                        {(prod.imageUrl || prod._offlineBlobUrl) ? (
                          <>
                            <OfflineProductImage
                              product={prod}
                              alt={prod.banglaName}
                              className="w-full h-full object-contain group-hover/img:scale-105 transition-transform"
                              loading="lazy"
                              fallback={<Package className="w-6 h-6 text-neutral-400" />}
                            />
                            <span className="absolute bottom-1 right-1 w-4 h-4 rounded-md bg-black/55 text-white flex items-center justify-center pointer-events-none">
                              <Maximize2 className="w-2.5 h-2.5" />
                            </span>
                          </>
                        ) : (
                          <Package className="w-6 h-6 text-neutral-400" />
                        )}
                      </button>

                      {/* Info + Controls */}
                      <div className="min-w-0 flex-1 flex flex-col gap-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <h4 className="font-bold text-[13.5px] sm:text-sm text-neutral-900 leading-snug truncate">
                              {prod.banglaName}
                            </h4>
                            <div className="flex items-center gap-1.5 flex-wrap text-[11px] leading-tight mt-0.5">
                              <span className="font-extrabold text-neutral-900">
                                ৳{currentPrice}
                                <span className="font-medium text-neutral-500">/{currentUnit}</span>
                              </span>
                              <span className="text-neutral-300">•</span>
                              <span
                                className={`font-semibold ${
                                  isOutOfStock
                                    ? 'text-rose-700'
                                    : isLowStock
                                    ? 'text-amber-700'
                                    : 'text-emerald-700'
                                }`}
                              >
                                {isOutOfStock ? 'স্টক শেষ' : `স্টক: ${Number(maxStock.toFixed(2)).toLocaleString('en-IN')}`}
                              </span>
                            </div>
                          </div>

                          {/* Unit Selector (compact) */}
                          <select
                            value={currentUnit}
                            onChange={(e) => handleUnitChange(prod.id, e.target.value)}
                            className="text-[11px] font-bold bg-white hover:bg-neutral-50 text-neutral-800 py-1 px-1.5 rounded-lg border border-neutral-300 focus:outline-hidden focus:ring-1 focus:ring-emerald-600 cursor-pointer shrink-0 max-w-[88px]"
                            title="একক নির্বাচন করুন"
                          >
                            {getAvailableUnitsForProduct(prod, currentUnit).map((u) => (
                              <option key={u} value={u}>
                                {u}
                              </option>
                            ))}
                          </select>
                        </div>

                        {/* Offer Line or Add/Stepper Row */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            {prod.tradeOfferDesc ? (
                              <span className="inline-flex items-center gap-1 text-[10.5px] font-bold text-amber-800 bg-amber-50 border border-amber-200/80 px-1.5 py-0.5 rounded-md max-w-full truncate">
                                <Tag className="w-2.5 h-2.5 shrink-0" />
                                <span className="truncate">{prod.tradeOfferDesc}</span>
                              </span>
                            ) : prod.unit !== 'পিস' && currentUnit === prod.unit && prod.piecesPerUnit && prod.piecesPerUnit > 1 ? (
                              <span className="text-[10.5px] text-neutral-500 font-medium">
                                ১ পিস = ৳{(prod.unitPrice / prod.piecesPerUnit).toFixed(2)}
                              </span>
                            ) : (
                              <span className="text-[10.5px] text-neutral-400 truncate block">
                                {prod.name}
                              </span>
                            )}
                          </div>

                          {inCartQty > 0 ? (
                            <div className="flex items-center gap-1 bg-white p-0.5 rounded-xl border border-emerald-400 shrink-0 shadow-2xs">
                              <button
                                type="button"
                                onClick={() => handleQuantityChange(prod.id, -1)}
                                className="w-7 h-7 rounded-lg flex items-center justify-center text-neutral-700 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                                aria-label="১ কমান"
                              >
                                <Minus className="w-3.5 h-3.5" />
                              </button>
                              <input
                                type="number"
                                value={inCartQty}
                                onChange={(e) => handleSetExactQuantity(prod.id, e.target.value)}
                                className="w-9 text-center text-xs font-extrabold bg-transparent text-neutral-900 focus:outline-hidden"
                                min="0"
                                max={maxStock}
                              />
                              <button
                                type="button"
                                onClick={() => handleQuantityChange(prod.id, 1)}
                                disabled={inCartQty >= maxStock}
                                className="w-7 h-7 rounded-lg flex items-center justify-center text-emerald-800 hover:bg-emerald-50 disabled:opacity-35 cursor-pointer"
                                aria-label="১ বাড়ান"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              id={`add-to-cart-${prod.id}`}
                              onClick={() => handleQuantityChange(prod.id, 1)}
                              disabled={maxStock <= 0}
                              className="flex items-center gap-1 px-3 py-1.5 bg-emerald-800 hover:bg-emerald-700 active:bg-emerald-900 text-white rounded-xl text-xs font-bold shadow-2xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              <span>যোগ</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Expanded Inline Row when in cart: Editable Price + Quick +5/+10 + Free-Offer Progress */}
                    {inCartQty > 0 && (
                      <div className="mt-2 pt-2 border-t border-emerald-200/80 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1 text-[11px] font-bold text-emerald-900">
                            <span className="text-neutral-500 font-medium">দর:</span>
                            <span>৳</span>
                            <input
                              type="number"
                              step="any"
                              value={cart[prod.id]?.unitPrice ?? currentPrice}
                              onChange={(e) => handleUpdatePrice(prod.id, e.target.value)}
                              className="w-16 px-1.5 py-0.5 text-xs font-black text-emerald-900 bg-white border border-emerald-300 rounded-lg focus:ring-1 focus:ring-emerald-600 focus:outline-hidden"
                            />
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleQuantityChange(prod.id, 5)}
                              disabled={inCartQty >= maxStock}
                              className="px-2 py-0.5 rounded-lg bg-white hover:bg-emerald-100 text-emerald-900 border border-emerald-300 text-[11px] font-extrabold disabled:opacity-35 cursor-pointer transition-colors"
                            >
                              +5
                            </button>
                            <button
                              type="button"
                              onClick={() => handleQuantityChange(prod.id, 10)}
                              disabled={inCartQty >= maxStock}
                              className="px-2 py-0.5 rounded-lg bg-white hover:bg-emerald-100 text-emerald-900 border border-emerald-300 text-[11px] font-extrabold disabled:opacity-35 cursor-pointer transition-colors"
                            >
                              +10
                            </button>
                          </div>
                        </div>

                        {isTenFree && (
                          <div className="flex items-center gap-2 text-[10.5px]">
                            <div className="flex-1 h-1.5 rounded-full bg-amber-100 overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-300 ${
                                  neededForNext === 0 ? 'bg-emerald-600' : 'bg-amber-500'
                                }`}
                                style={{ width: `${progressPct}%` }}
                              />
                            </div>
                            <span className={`font-bold shrink-0 ${neededForNext === 0 ? 'text-emerald-700' : 'text-amber-800'}`}>
                              {neededForNext === 0
                                ? `✓ +${freeEarned} ${currentUnit} ফ্রি!`
                                : `${freeEarned > 0 ? `+${freeEarned} ফ্রি • ` : ''}আর ${neededForNext}টি নিলে +১ ফ্রি`}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
              {filteredProducts.map((prod) => {
                const inCartQty = cart[prod.id]?.quantity || 0;
                const currentUnit = getEffectiveUnit(prod.id, prod);
                const maxStock = getMaxStockForUnit(prod, currentUnit);
                const currentPrice = cart[prod.id]?.unitPrice ?? getDefaultPriceForUnit(prod, currentUnit);
                const isOutOfStock = maxStock <= 0;
                const isLowStock =
                  !isOutOfStock &&
                  (currentUnit === 'ডজন'
                    ? maxStock <= Math.max(1, Math.floor(prod.minStockAlert / 12))
                    : maxStock <= prod.minStockAlert);
                const isTenFree = hasTenFreeOfferRule(prod.tradeOfferDesc);
                const freeEarned = isTenFree ? Math.floor(inCartQty / 10) : 0;
                const neededForNext = isTenFree && inCartQty > 0 ? (inCartQty % 10 === 0 ? 0 : 10 - (inCartQty % 10)) : 0;

                return (
                  <div
                    key={prod.id}
                    className={`rounded-2xl p-2 border transition-all flex flex-col justify-between ${
                      inCartQty > 0
                        ? 'bg-emerald-50/50 border-emerald-500 ring-1 ring-emerald-500/40'
                        : 'bg-white border-neutral-200 hover:border-neutral-300'
                    }`}
                  >
                    <div>
                      {/* Big Clickable Product Image */}
                      <button
                        type="button"
                        onClick={() => (prod.imageUrl || prod._offlineBlobUrl) && setLightboxProduct(prod)}
                        title="বড় করে ছবি দেখুন"
                        className="w-full h-28 sm:h-32 rounded-xl bg-gradient-to-b from-[#FAFBFD] to-[#EEF1F5] border border-neutral-200/80 overflow-hidden flex items-center justify-center p-1.5 relative cursor-pointer group/img"
                      >
                        {(prod.imageUrl || prod._offlineBlobUrl) ? (
                          <>
                            <OfflineProductImage
                              product={prod}
                              alt={prod.banglaName}
                              className="w-full h-full object-contain group-hover/img:scale-105 transition-transform"
                              loading="lazy"
                              fallback={<Package className="w-8 h-8 text-neutral-400" />}
                            />
                            <span className="absolute bottom-1.5 right-1.5 w-5 h-5 rounded-md bg-black/55 text-white flex items-center justify-center pointer-events-none">
                              <Maximize2 className="w-3 h-3" />
                            </span>
                          </>
                        ) : (
                          <Package className="w-8 h-8 text-neutral-400" />
                        )}

                        <span
                          className={`absolute top-1.5 right-1.5 text-[9.5px] font-bold px-1.5 py-0.5 rounded-md shadow-2xs ${
                            isOutOfStock
                              ? 'bg-rose-600 text-white'
                              : isLowStock
                              ? 'bg-amber-100 text-amber-900 border border-amber-300'
                              : 'bg-white/90 text-emerald-800 border border-emerald-200'
                          }`}
                        >
                          {isOutOfStock ? 'শেষ' : `${Number(maxStock.toFixed(2)).toLocaleString('en-IN')}`}
                        </span>
                      </button>

                      <div className="mt-1.5 px-0.5">
                        <h4 className="font-bold text-xs sm:text-[13px] text-neutral-900 leading-snug line-clamp-2 min-h-[2.2em]">
                          {prod.banglaName}
                        </h4>
                        <div className="flex items-center justify-between gap-1 mt-0.5">
                          <span className="text-xs font-extrabold text-emerald-900">
                            ৳{currentPrice}
                            <span className="text-[10px] font-medium text-neutral-500">/{currentUnit}</span>
                          </span>
                        </div>
                        {prod.tradeOfferDesc && (
                          <p className="text-[9.5px] font-bold text-amber-800 bg-amber-50 border border-amber-200/70 px-1.5 py-0.5 rounded mt-1 truncate">
                            {prod.tradeOfferDesc}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="mt-2 pt-1.5 border-t border-neutral-100 space-y-1.5">
                      <select
                        value={currentUnit}
                        onChange={(e) => handleUnitChange(prod.id, e.target.value)}
                        className="w-full text-[11px] font-bold bg-neutral-100 text-neutral-800 py-1 px-1.5 rounded-lg border border-neutral-200 focus:outline-hidden focus:ring-1 focus:ring-emerald-600 cursor-pointer"
                      >
                        {getAvailableUnitsForProduct(prod, currentUnit).map((u) => (
                          <option key={u} value={u}>
                            {u}
                          </option>
                        ))}
                      </select>

                      {inCartQty > 0 ? (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between bg-white p-0.5 rounded-lg border border-emerald-400">
                            <button
                              type="button"
                              onClick={() => handleQuantityChange(prod.id, -1)}
                              className="w-7 h-7 rounded-md flex items-center justify-center text-neutral-700 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                            >
                              <Minus className="w-3.5 h-3.5" />
                            </button>
                            <input
                              type="number"
                              value={inCartQty}
                              onChange={(e) => handleSetExactQuantity(prod.id, e.target.value)}
                              className="w-8 text-center text-xs font-extrabold bg-transparent text-neutral-900 focus:outline-hidden"
                              min="0"
                              max={maxStock}
                            />
                            <button
                              type="button"
                              onClick={() => handleQuantityChange(prod.id, 1)}
                              disabled={inCartQty >= maxStock}
                              className="w-7 h-7 rounded-md flex items-center justify-center text-emerald-800 hover:bg-emerald-50 disabled:opacity-35 cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleQuantityChange(prod.id, 5)}
                              disabled={inCartQty >= maxStock}
                              className="flex-1 py-0.5 rounded bg-white border border-emerald-300 text-[10px] font-extrabold text-emerald-900 disabled:opacity-35 cursor-pointer"
                            >
                              +5
                            </button>
                            <button
                              type="button"
                              onClick={() => handleQuantityChange(prod.id, 10)}
                              disabled={inCartQty >= maxStock}
                              className="flex-1 py-0.5 rounded bg-white border border-emerald-300 text-[10px] font-extrabold text-emerald-900 disabled:opacity-35 cursor-pointer"
                            >
                              +10
                            </button>
                          </div>
                          {isTenFree && (
                            <p className={`text-[9.5px] font-bold text-center ${neededForNext === 0 ? 'text-emerald-700' : 'text-amber-800'}`}>
                              {neededForNext === 0 ? `+${freeEarned} ফ্রি!` : `আর ${neededForNext}টি নিলে ফ্রি`}
                            </p>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          id={`add-to-cart-${prod.id}`}
                          onClick={() => handleQuantityChange(prod.id, 1)}
                          disabled={maxStock <= 0}
                          className="w-full flex items-center justify-center gap-1 py-1.5 bg-emerald-800 hover:bg-emerald-700 active:bg-emerald-900 text-white rounded-lg text-xs font-bold shadow-2xs transition-colors disabled:opacity-40 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>যোগ</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Cart & Order Billing Panel (Desktop only — mobile uses single bottom bar + drawer) */}
        <div className="hidden lg:block lg:col-span-5 xl:col-span-4 space-y-3">
          <div className="bg-white rounded-2xl shadow-md border border-neutral-200/90 p-4 sticky top-[115px]">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-200">
              <div className="flex items-center gap-2">
                <ShoppingBag className="w-5 h-5 text-emerald-700" />
                <h3 className="font-bold text-base text-neutral-900">অর্ডার কার্ট</h3>
                <span className="text-xs font-bold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">
                  {cartItems.length} আইটেম
                </span>
              </div>
              {cartItems.length > 0 && (
                <button
                  onClick={handleClearCart}
                  className="text-xs text-rose-600 hover:text-rose-700 font-medium flex items-center gap-1"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>মুছুন</span>
                </button>
              )}
            </div>

            {/* Cart Items List */}
            <div className="py-3 max-h-56 overflow-y-auto divide-y divide-neutral-100 space-y-2">
              {cartItems.length === 0 ? (
                <div className="text-center py-6 text-neutral-400">
                  <ShoppingBag className="w-8 h-8 mx-auto mb-1.5 opacity-40" />
                  <p className="text-xs font-medium">কার্ট খালি রয়েছে</p>
                  <p className="text-[11px] text-neutral-400">বাম পাশের পণ্য তালিকা থেকে যোগ করুন</p>
                </div>
              ) : (
                cartItems.map((item) => (
                  <div key={item.productId} className="pt-2 first:pt-0 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-neutral-900 truncate">{item.productName}</p>
                      <p className="text-neutral-500 text-[11px]">
                        {item.quantity} {item.unit} × ৳{item.unitPrice}
                        {item.tradeOfferQty ? (
                          <span className="text-emerald-700 font-bold ml-1">
                            (+ {item.tradeOfferQty} {item.unit} ফ্রি)
                          </span>
                        ) : null}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-extrabold text-neutral-900">৳{item.lineTotal.toLocaleString()}</span>
                      <button
                        onClick={() => handleQuantityChange(item.productId, -item.quantity)}
                        className="p-1 text-neutral-400 hover:text-rose-600"
                        title="রিমুভ"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Calculations & Discounts */}
            {cartItems.length > 0 && (
              <div className="border-t border-neutral-200 pt-3 space-y-2 text-xs">
                {/* Subtotal */}
                <div className="flex justify-between text-neutral-600">
                  <span>সাবটোটাল:</span>
                  <span className="font-bold text-neutral-900">৳{subTotal.toLocaleString()}</span>
                </div>

                {/* Cash Discount Selector */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-neutral-600">ক্যাশ ডিসকাউন্ট (%):</span>
                  <div className="flex items-center gap-1">
                    {[0, 2, 3, 5].map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => setDiscountPercent(pct)}
                        className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                          discountPercent === pct
                            ? 'bg-emerald-700 text-white'
                            : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
                        }`}
                      >
                        {pct}%
                      </button>
                    ))}
                  </div>
                </div>

                {discountAmount > 0 && (
                  <div className="flex justify-between text-emerald-700 font-semibold">
                    <span>ডিসকাউন্ট ছাড়:</span>
                    <span>-৳{discountAmount.toLocaleString()}</span>
                  </div>
                )}

                {/* Net Total */}
                <div className="flex justify-between text-sm font-extrabold text-neutral-900 bg-emerald-50/70 p-2 rounded-xl border border-emerald-200">
                  <span>নিট প্রদেয় (Net Total):</span>
                  <span className="text-emerald-800 text-base">৳{netTotal.toLocaleString()}</span>
                </div>

                {isEditingDeliveredOrder ? (
                  <>
                    <div className="p-2.5 bg-emerald-50/90 border border-emerald-300 rounded-xl text-[11px] text-emerald-950 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-extrabold">✅ ডেলিভারি সম্পন্ন মেমো এডিট</span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setPaidAmountInput(String(effectiveDeliverableBill))}
                            className="px-2 py-0.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded text-[10px] font-bold cursor-pointer"
                          >
                            পূর্ণ নগদ
                          </button>
                          <button
                            type="button"
                            onClick={() => setPaidAmountInput('0')}
                            className="px-2 py-0.5 bg-rose-600 hover:bg-rose-700 text-white rounded text-[10px] font-bold cursor-pointer"
                          >
                            সব বাকি
                          </button>
                        </div>
                      </div>
                      {existingReturnAmount > 0 && (
                        <div className="flex justify-between text-rose-700 font-bold">
                          <span>আগের রিটার্ন/ফেরত বাদ:</span>
                          <span>-৳{existingReturnAmount.toLocaleString()}</span>
                        </div>
                      )}
                      <div>
                        <label className="block font-bold text-neutral-700 mb-1">
                          নগদ জমা / অগ্রিম (সর্বোচ্চ ৳{effectiveDeliverableBill.toLocaleString()}):
                        </label>
                        <input
                          type="number"
                          min="0"
                          max={effectiveDeliverableBill}
                          value={paidAmountInput}
                          onChange={(e) => setPaidAmountInput(e.target.value)}
                          placeholder="0"
                          className="w-full px-2.5 py-1.5 text-xs font-extrabold text-emerald-900 bg-white border border-emerald-300 rounded-lg focus:outline-hidden focus:ring-1 focus:ring-emerald-600 font-mono"
                        />
                      </div>
                    </div>

                    <div className="rounded-xl border border-neutral-300 overflow-hidden bg-white shadow-xs">
                      <table className="w-full text-xs font-bold border-collapse">
                        <tbody>
                          <tr className="border-b border-neutral-200">
                            <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 w-1/2 border-r border-neutral-200">
                              {existingReturnAmount > 0 ? 'মোট (রিটার্ন বাদে)' : 'মোট'}
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-emerald-800 text-sm">
                              ৳{effectiveDeliverableBill.toLocaleString()}
                            </td>
                          </tr>
                          <tr className="border-b border-neutral-200">
                            <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                              অগ্রিম / নগদ জমা
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-emerald-700 text-sm">
                              ৳{paidAmount.toLocaleString()}
                            </td>
                          </tr>
                          <tr>
                            <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                              বাঁকী
                            </td>
                            <td className={`px-3 py-2 text-right font-mono text-sm ${dueAmount > 0 ? 'text-rose-700' : 'text-neutral-700'}`}>
                              ৳{dueAmount.toLocaleString()}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : (
                  <>
                    {/* Next-Day Delivery Payment Info Notice */}
                    <div className="p-2.5 bg-amber-50/90 border border-amber-200 rounded-xl text-[11px] text-amber-900 leading-relaxed">
                      <span className="font-extrabold block text-amber-950">📦 ডেলিভারির সময় পেমেন্ট ও বাকি হিসাব:</span>
                      <span>পরের দিন দোকানে মাল বুঝিয়ে দেওয়ার সময় <strong>"দৈনিক অর্ডার ও মেমো"</strong> থেকে নগদ টাকা বা বাকি এন্ট্রি করুন।</span>
                    </div>

                    {/* Financial Summary - Mot, Agrim, Baki */}
                    <div className="rounded-xl border border-neutral-300 overflow-hidden bg-white shadow-xs">
                      <table className="w-full text-xs font-bold border-collapse">
                        <tbody>
                          <tr className="border-b border-neutral-200">
                            <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 w-1/2 border-r border-neutral-200">
                              মোট
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-emerald-800 text-sm">
                              ৳{netTotal.toLocaleString()}
                            </td>
                          </tr>
                          <tr className="border-b border-neutral-200">
                            <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                              অগ্রিম
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-neutral-900 text-sm h-7"></td>
                          </tr>
                          <tr>
                            <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                              বাঁকী
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-neutral-900 text-sm h-7"></td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </>
                )}

                {/* Notes Input */}
                <div>
                  <input
                    type="text"
                    value={orderNotes}
                    onChange={(e) => setOrderNotes(e.target.value)}
                    placeholder="বিশেষ দ্রষ্টব্য / ডেলিভারি সময় (ঐচ্ছিক)"
                    className="w-full text-[11px] p-2 border border-neutral-300 rounded-xl"
                  />
                </div>

                {/* Confirm Button */}
                <button
                  id="btn-confirm-order"
                  onClick={handleSubmitOrder}
                  className={`w-full py-3 text-white rounded-xl font-bold text-sm shadow-md transition-all flex items-center justify-center gap-2 mt-2 cursor-pointer ${
                    editingOrder
                      ? 'bg-amber-600 hover:bg-amber-700 active:bg-amber-800'
                      : 'bg-emerald-700 hover:bg-emerald-600 active:bg-emerald-800'
                  }`}
                >
                  <FileCheck className="w-4 h-4" />
                  <span>
                    {editingOrder
                      ? `💾 মেমো #${editingOrder.memoNumber} আপডেট সংরক্ষণ করুন`
                      : 'অর্ডার কনফার্ম ও মেমো তৈরি'}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Undo Removed Item Toast */}
      {undoRemovedItem && (
        <div
          className={`fixed left-2.5 right-2.5 lg:left-auto lg:right-6 lg:w-96 z-40 bg-neutral-900 text-white rounded-2xl px-3.5 py-2.5 shadow-xl flex items-center justify-between gap-3 animate-in fade-in ${
            cartItems.length > 0 ? 'bottom-[136px] md:bottom-[76px] lg:bottom-6' : 'bottom-[68px] md:bottom-4 lg:bottom-6'
          }`}
        >
          <span className="text-xs font-semibold truncate">
            <strong>{undoRemovedItem.name}</strong> বাদ দেওয়া হয়েছে
          </span>
          <button
            type="button"
            onClick={handleUndoRemove}
            className="px-3 py-1 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-neutral-950 font-extrabold text-xs shrink-0 cursor-pointer transition-colors"
          >
            ফিরিয়ে আনুন
          </button>
        </div>
      )}

      {/* Single Smart Sticky Bottom Summary Bar (Mobile/Tablet only, hidden when cart is empty) */}
      {cartItems.length > 0 && (
        <div className="lg:hidden fixed bottom-[68px] md:bottom-4 left-2.5 right-2.5 z-30 animate-in fade-in">
          <div className="bg-emerald-900 text-white rounded-2xl px-3.5 py-2.5 shadow-2xl border border-emerald-700/80 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold text-emerald-200 leading-tight">
                {cartItems.length} পদ • মোট {totalCartItemCount}
              </p>
              <p className="text-lg font-black leading-tight tracking-tight">
                ৳{netTotal.toLocaleString()}
              </p>
            </div>
            <button
              id="floating-cart-view-btn"
              type="button"
              onClick={() => setIsCartDrawerOpen(true)}
              className="px-4 py-2.5 bg-white hover:bg-emerald-50 active:scale-98 text-emerald-950 rounded-xl font-extrabold text-xs sm:text-sm shadow-sm flex items-center gap-1.5 shrink-0 cursor-pointer transition-all"
            >
              <span>মেমো দেখুন</span>
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </div>
      )}

      {/* Cart Review & Checkout Slide-Over Modal / Drawer */}
      {isCartDrawerOpen && (
        <div className="fixed inset-0 z-50 bg-neutral-900/60 backdrop-blur-xs flex items-center justify-center sm:justify-end p-2 sm:p-0 animate-in fade-in">
          <div className="bg-white w-full sm:max-w-md h-full sm:h-[96vh] sm:my-auto sm:mr-4 rounded-3xl shadow-2xl border border-neutral-200 flex flex-col overflow-hidden animate-in slide-in-from-right duration-200">
            {/* Drawer Header */}
            <div className="p-4 bg-emerald-800 text-white flex items-center justify-between shadow-xs">
              <div className="flex items-center gap-2">
                <ShoppingBag className="w-5 h-5 text-emerald-200" />
                <div>
                  <h3 className="font-bold text-base leading-tight">অর্ডার মেমো</h3>
                  <p className="text-[11px] text-emerald-200">
                    {selectedShop ? selectedShop.name : 'দোকান সিলেক্ট করুন'} ({cartItems.length} পদ • মোট {totalCartItemCount})
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsCartDrawerOpen(false)}
                className="p-1.5 rounded-xl bg-emerald-900/80 hover:bg-emerald-700 text-white transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Drawer Body: Items & Billing */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
              {bookingFeedback && (
                <div className="bg-rose-50 border border-rose-300 text-rose-800 rounded-xl px-3 py-2 text-xs font-bold flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                    <span>{bookingFeedback}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setBookingFeedback(null)}
                    className="text-rose-500 hover:text-rose-800 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              {/* Items List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between pb-1 border-b border-neutral-200 text-neutral-500 font-semibold">
                  <span>কার্ডে যুক্ত পণ্যসমূহ</span>
                  {cartItems.length > 0 && (
                    <button
                      onClick={handleClearCart}
                      className="text-rose-600 hover:text-rose-700 text-[11px] flex items-center gap-1 font-medium cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>সব মুছুন</span>
                    </button>
                  )}
                </div>

                {cartItems.length === 0 ? (
                  <div className="text-center py-8 text-neutral-400">
                    <ShoppingBag className="w-10 h-10 mx-auto mb-2 opacity-30 text-neutral-400" />
                    <p className="font-bold text-neutral-600">আপনার কার্ড খালি</p>
                    <p className="text-[11px] text-neutral-400 mt-0.5">পণ্য তালিকা থেকে "+ কার্ডে যোগ" করুন</p>
                  </div>
                ) : (
                  cartItems.map((item) => (
                    <div
                      key={item.productId}
                      className="p-3 bg-neutral-50 rounded-2xl border border-neutral-200 space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="font-bold text-neutral-900 truncate">{item.productName}</p>
                          <div className="flex items-center gap-2 mt-1">
                            <select
                              value={item.unit}
                              onChange={(e) => handleUnitChange(item.productId, e.target.value)}
                              className="text-[10px] font-bold bg-white text-neutral-800 px-1.5 py-0.5 rounded border border-neutral-300 focus:outline-hidden cursor-pointer"
                              title="একক পরিবর্তন"
                            >
                              {(() => {
                                const matchedProd = products.find((p) => p.id === item.productId);
                                const available = matchedProd
                                  ? getAvailableUnitsForProduct(matchedProd, item.unit)
                                  : Array.from(new Set([item.unit, 'পিস', 'ডজন']));
                                return available.map((u) => (
                                  <option key={u} value={u}>
                                    {u} {matchedProd ? `(৳${getDefaultPriceForUnit(matchedProd, u)})` : ''}
                                  </option>
                                ));
                              })()}
                            </select>
                            <span className="text-[10px] bg-emerald-50 text-emerald-800 px-1.5 py-0.5 rounded border border-emerald-200 font-bold">
                              দর: ৳{item.unitPrice}/{item.unit}
                            </span>
                            {item.tradeOfferQty ? (
                              <span className="text-[10px] text-emerald-700 font-bold flex items-center gap-0.5">
                                <Tag className="w-2.5 h-2.5" />
                                +{item.tradeOfferQty} {item.unit} ফ্রি
                              </span>
                            ) : null}
                          </div>
                        </div>
                        <button
                          onClick={() => handleQuantityChange(item.productId, -item.quantity)}
                          className="p-1 text-neutral-400 hover:text-rose-600 transition-colors"
                          title="রিমুভ"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-neutral-100">
                        {/* Price Edit (User requested: "অর্ডার কাটার সময় দামকোয়ান্টিটি ইডিট করা যাবে") */}
                        <div className="space-y-1">
                          <label className="text-[10px] font-bold text-neutral-500 block">একক দর (৳):</label>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              value={item.unitPrice}
                              onChange={(e) => handleUpdatePrice(item.productId, e.target.value)}
                              className="w-16 p-1 text-xs font-black text-emerald-800 bg-white border border-neutral-300 rounded-lg focus:ring-1 focus:ring-emerald-500"
                            />
                            <span className="text-[10px] text-neutral-400">/ {item.unit}</span>
                          </div>
                        </div>

                        {/* Quantity Edit */}
                        <div className="space-y-1">
                          <label className="text-[10px] font-bold text-neutral-500 block">পরিমাণ ({item.unit}):</label>
                          <div className="flex items-center gap-1 bg-white p-1 rounded-xl border border-neutral-300">
                            <button
                              onClick={() => handleQuantityChange(item.productId, -1)}
                              className="w-7 h-7 rounded-lg bg-neutral-100 flex items-center justify-center text-neutral-700 hover:bg-rose-50 hover:text-rose-600 font-bold"
                            >
                              <Minus className="w-3.5 h-3.5" />
                            </button>
                            <input
                              type="number"
                              value={item.quantity}
                              onChange={(e) => handleSetExactQuantity(item.productId, e.target.value)}
                              className="w-8 text-center font-bold text-xs bg-transparent focus:outline-hidden"
                            />
                            <button
                              onClick={() => handleQuantityChange(item.productId, 1)}
                              className="w-7 h-7 rounded-lg bg-neutral-100 flex items-center justify-center text-neutral-700 hover:bg-emerald-50 hover:text-emerald-700 font-bold"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="ml-auto text-right">
                          <label className="text-[10px] font-bold text-neutral-500 block">মোট:</label>
                          <span className="font-extrabold text-neutral-900 text-sm font-mono">
                            ৳{item.lineTotal.toLocaleString()}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Discount & Payment Controls if items exist */}
              {cartItems.length > 0 && (
                <div className="space-y-3 pt-2 border-t border-neutral-200">
                  {/* Discount buttons */}
                  <div>
                    <span className="font-bold text-neutral-700 block mb-1.5">নগদ ডিসকাউন্ট:</span>
                    <div className="grid grid-cols-4 gap-1.5">
                      {[0, 2, 3, 5].map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setDiscountPercent(d)}
                          className={`py-1.5 rounded-xl font-bold border transition-colors cursor-pointer ${
                            discountPercent === d
                              ? 'bg-emerald-700 text-white border-emerald-700'
                              : 'bg-neutral-100 text-neutral-700 border-neutral-200 hover:bg-neutral-200'
                          }`}
                        >
                          {d === 0 ? 'নাই' : `${d}% ছাড়`}
                        </button>
                      ))}
                    </div>
                  </div>

                  {isEditingDeliveredOrder ? (
                    <>
                      <div className="p-2.5 bg-emerald-50/90 border border-emerald-300 rounded-xl text-[11px] text-emerald-950 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-extrabold">✅ ডেলিভারি সম্পন্ন মেমো এডিট</span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setPaidAmountInput(String(effectiveDeliverableBill))}
                              className="px-2 py-0.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded text-[10px] font-bold cursor-pointer"
                            >
                              পূর্ণ নগদ
                            </button>
                            <button
                              type="button"
                              onClick={() => setPaidAmountInput('0')}
                              className="px-2 py-0.5 bg-rose-600 hover:bg-rose-700 text-white rounded text-[10px] font-bold cursor-pointer"
                            >
                              সব বাকি
                            </button>
                          </div>
                        </div>
                        {existingReturnAmount > 0 && (
                          <div className="flex justify-between text-rose-700 font-bold">
                            <span>আগের রিটার্ন/ফেরত বাদ:</span>
                            <span>-৳{existingReturnAmount.toLocaleString()}</span>
                          </div>
                        )}
                        <div>
                          <label className="block font-bold text-neutral-700 mb-1">
                            নগদ জমা / অগ্রিম (সর্বোচ্চ ৳{effectiveDeliverableBill.toLocaleString()}):
                          </label>
                          <input
                            type="number"
                            min="0"
                            max={effectiveDeliverableBill}
                            value={paidAmountInput}
                            onChange={(e) => setPaidAmountInput(e.target.value)}
                            placeholder="0"
                            className="w-full px-2.5 py-1.5 text-xs font-extrabold text-emerald-900 bg-white border border-emerald-300 rounded-lg focus:outline-hidden focus:ring-1 focus:ring-emerald-600 font-mono"
                          />
                        </div>
                      </div>

                      <div className="rounded-2xl border border-neutral-300 overflow-hidden bg-white shadow-xs">
                        <table className="w-full text-xs font-bold border-collapse">
                          <tbody>
                            <tr className="border-b border-neutral-200">
                              <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 w-1/2 border-r border-neutral-200">
                                {existingReturnAmount > 0 ? 'মোট (রিটার্ন বাদে)' : 'মোট'}
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-emerald-800 text-sm">
                                ৳{effectiveDeliverableBill.toLocaleString()}
                              </td>
                            </tr>
                            <tr className="border-b border-neutral-200">
                              <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                                অগ্রিম / নগদ জমা
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-emerald-700 text-sm">
                                ৳{paidAmount.toLocaleString()}
                              </td>
                            </tr>
                            <tr>
                              <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                                বাঁকী
                              </td>
                              <td className={`px-3 py-2 text-right font-mono text-sm ${dueAmount > 0 ? 'text-rose-700' : 'text-neutral-700'}`}>
                                ৳{dueAmount.toLocaleString()}
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </>
                  ) : (
                    <>
                      {/* Next-Day Delivery Payment Info Notice */}
                      <div className="p-2.5 bg-amber-50/90 border border-amber-200 rounded-xl text-[11px] text-amber-900 leading-relaxed">
                        <span className="font-extrabold block text-amber-950">📦 ডেলিভারির সময় পেমেন্ট ও বাকি হিসাব:</span>
                        <span>পরের দিন দোকানে মাল বুঝিয়ে দেওয়ার সময় <strong>"দৈনিক অর্ডার ও মেমো"</strong> থেকে নগদ টাকা বা বাকি এন্ট্রি করুন।</span>
                      </div>

                      {/* Calculations - Mot, Agrim, Baki structure */}
                      <div className="rounded-2xl border border-neutral-300 overflow-hidden bg-white shadow-xs">
                        <table className="w-full text-xs font-bold border-collapse">
                          <tbody>
                            <tr className="border-b border-neutral-200">
                              <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 w-1/2 border-r border-neutral-200">
                                মোট
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-emerald-800 text-sm">
                                ৳{netTotal.toLocaleString()}
                              </td>
                            </tr>
                            <tr className="border-b border-neutral-200">
                              <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                                অগ্রিম
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-neutral-900 text-sm h-8"></td>
                            </tr>
                            <tr>
                              <td className="px-3 py-2 bg-neutral-100/80 text-neutral-800 border-r border-neutral-200">
                                বাঁকী
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-neutral-900 text-sm h-8"></td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}

                  {/* Order Notes */}
                  <div>
                    <label className="font-bold text-neutral-700 block mb-1">অর্ডার নোট / মন্তব্য:</label>
                    <input
                      type="text"
                      value={orderNotes}
                      onChange={(e) => setOrderNotes(e.target.value)}
                      placeholder="জরুরি ডেলিভারি বা মন্তব্য..."
                      className="w-full p-2 border border-neutral-300 rounded-xl"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Drawer Footer: Confirm Button */}
            {cartItems.length > 0 && (
              <div className="p-4 bg-white border-t border-neutral-200">
                <button
                  type="button"
                  onClick={() => {
                    if (handleSubmitOrder()) {
                      setIsCartDrawerOpen(false);
                    }
                  }}
                  className={`w-full py-3 text-white rounded-2xl font-black text-sm shadow-lg hover:shadow-xl transition-all flex items-center justify-center gap-2 cursor-pointer ${
                    editingOrder
                      ? 'bg-amber-600 hover:bg-amber-700 active:bg-amber-800'
                      : 'bg-emerald-700 hover:bg-emerald-600 active:bg-emerald-800'
                  }`}
                >
                  <FileCheck className="w-5 h-5" />
                  <span>
                    {editingOrder
                      ? `💾 মেমো #${editingOrder.memoNumber} আপডেট সংরক্ষণ করুন (৳${netTotal.toLocaleString()})`
                      : `অর্ডার কনফার্ম ও মেমো তৈরি (৳${netTotal.toLocaleString()})`}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add New Shop Modal with Map Location & Route Name */}
      <AddShopModal
        isOpen={isAddShopModalOpen}
        onClose={() => setIsAddShopModalOpen(false)}
        onSaveShop={(newShop) => {
          onAddShop(newShop);
          setShopSearch('');
          if (routeFilter !== 'all' && routeFilter !== newShop.routeArea) {
            setRouteFilter('all');
          }
          setSelectedShopId(newShop.id);
        }}
        existingShops={shops}
        routes={routes}
        initialRoute={routeFilter !== 'all' ? routeFilter : undefined}
      />

      {/* Fullscreen Product Image Lightbox Modal for SR, DSR, Admin */}
      <ProductImageLightboxModal
        isOpen={!!lightboxProduct}
        product={lightboxProduct}
        onClose={() => setLightboxProduct(null)}
        onAddToCart={(qty) => {
          if (lightboxProduct) {
            const currentQty = cart[lightboxProduct.id]?.quantity || 0;
            handleQuantityChange(lightboxProduct.id, qty - currentQty);
          }
        }}
        cartQty={lightboxProduct ? cart[lightboxProduct.id]?.quantity || 0 : 0}
      />
    </div>
  );
};
