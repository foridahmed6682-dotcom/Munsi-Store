/**
 * High-Capacity Browser IndexedDB Storage Provider
 * Provides robust offline storage (50MB - 1GB+) bypassing the 5MB localStorage limit.
 */

import { dataUrlToBlob, urlToBlob } from './imageUtils';

const DB_NAME = 'MunsiAppOfflineDB';
const DB_VERSION = 3;

export const INDEXED_DB_STORES = [
  'products',
  'shops',
  'orders',
  'categories',
  'suppliers',
  'routes',
  'dueCollections',
  'dailyExpenses',
  'offlineQueue',
  'metadata',
  'productImages',
  'snapshots',
] as const;

export type StoreName = (typeof INDEXED_DB_STORES)[number];

let dbPromise: Promise<IDBDatabase> | null = null;

export function isIndexedDBSupported(): boolean {
  return typeof window !== 'undefined' && 'indexedDB' in window;
}

export function openOfflineDatabase(): Promise<IDBDatabase> {
  if (!isIndexedDBSupported()) {
    return Promise.reject(new Error('IndexedDB is not supported in this environment'));
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        for (const store of INDEXED_DB_STORES) {
          if (!db.objectStoreNames.contains(store)) {
            if (store === 'metadata') {
              db.createObjectStore(store, { keyPath: 'key' });
            } else if (store === 'offlineQueue') {
              db.createObjectStore(store, { keyPath: 'queueId', autoIncrement: true });
            } else {
              db.createObjectStore(store, { keyPath: 'id' });
            }
          }
        }
      };

      request.onsuccess = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        resolve(db);
      };

      request.onerror = (event) => {
        console.warn('IndexedDB open failed:', (event.target as IDBOpenDBRequest).error);
        reject((event.target as IDBOpenDBRequest).error);
      };

      request.onblocked = () => {
        console.warn('IndexedDB database upgrade blocked');
      };
    } catch (err) {
      reject(err);
    }
  });

  return dbPromise;
}

export async function saveItemsToIndexedDB<T extends { id?: string | number }>(
  storeName: StoreName,
  items: T[]
): Promise<boolean> {
  if (!isIndexedDBSupported()) return false;
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);

      // Clear existing records before batch inserting to keep store in perfect sync
      store.clear();

      for (const item of items) {
        if (item) {
          store.put(item);
        }
      }

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => {
        console.warn(`IndexedDB put failed in ${storeName}:`, tx.error);
        resolve(false);
      };
    });
  } catch (err) {
    console.warn(`IndexedDB error saving to ${storeName}:`, err);
    return false;
  }
}

export async function getItemsFromIndexedDB<T>(storeName: StoreName): Promise<T[]> {
  if (!isIndexedDBSupported()) return [];
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const request = store.getAll();

      request.onsuccess = () => {
        resolve((request.result as T[]) || []);
      };

      request.onerror = () => {
        resolve([]);
      };
    });
  } catch {
    return [];
  }
}

export async function saveSingleItemToIndexedDB<T extends { id?: string | number }>(
  storeName: StoreName,
  item: T
): Promise<boolean> {
  if (!isIndexedDBSupported() || !item) return false;
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.put(item);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function deleteItemFromIndexedDB(
  storeName: StoreName,
  id: string | number
): Promise<boolean> {
  if (!isIndexedDBSupported() || !id) return false;
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function setKeyValToIndexedDB<T = any>(key: string, value: T): Promise<boolean> {
  if (!isIndexedDBSupported()) return false;
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('metadata', 'readwrite');
      const store = tx.objectStore('metadata');
      store.put({ key, value, updatedAt: Date.now() });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function getKeyValFromIndexedDB<T = any>(key: string): Promise<T | null> {
  if (!isIndexedDBSupported()) return null;
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('metadata', 'readonly');
      const store = tx.objectStore('metadata');
      const req = store.get(key);
      req.onsuccess = () => {
        resolve(req.result ? (req.result.value as T) : null);
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function removeKeyValFromIndexedDB(key: string): Promise<boolean> {
  if (!isIndexedDBSupported()) return false;
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('metadata', 'readwrite');
      const store = tx.objectStore('metadata');
      store.delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

// In-memory cache for fast blob object URLs
const offlineObjectUrlCache = new Map<string, string>();
const cachedImageSourceUrlMap = new Map<string, string>();
const attemptedPrecacheCounts = new Map<string, number>();
const offlineImageCacheListeners = new Set<() => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    attemptedPrecacheCounts.clear();
  });
}

let notifyTimer: ReturnType<typeof setTimeout> | null = null;
function notifyOfflineImageCacheListeners() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    offlineImageCacheListeners.forEach((cb) => {
      try {
        cb();
      } catch {}
    });
  }, 80);
}

export function getCachedOfflineObjectUrl(productId?: string): string | undefined {
  if (!productId) return undefined;
  return offlineObjectUrlCache.get(productId);
}

export function getCachedImageSourceUrl(productId?: string): string | undefined {
  if (!productId) return undefined;
  return cachedImageSourceUrlMap.get(productId);
}

export function invalidateCachedOfflineObjectUrl(productId?: string): void {
  if (!productId) return;
  const old = offlineObjectUrlCache.get(productId);
  offlineObjectUrlCache.delete(productId);
  cachedImageSourceUrlMap.delete(productId);
  if (old) {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(old);
      } catch {}
    }, 3000);
  }
}

export function subscribeOfflineImageCache(listener: () => void): () => void {
  offlineImageCacheListeners.add(listener);
  return () => {
    offlineImageCacheListeners.delete(listener);
  };
}

function isLikelyHtmlOrJsonBuffer(buf: ArrayBuffer): boolean {
  if (!buf || buf.byteLength < 40) return true;
  try {
    const head = new Uint8Array(buf, 0, Math.min(32, buf.byteLength));
    let prefix = '';
    for (let i = 0; i < head.length; i++) {
      prefix += String.fromCharCode(head[i]);
    }
    const trimmed = prefix.trimStart().toLowerCase();
    if (
      trimmed.startsWith('<!doc') ||
      trimmed.startsWith('<html') ||
      trimmed.startsWith('<head') ||
      trimmed.startsWith('<body') ||
      trimmed.startsWith('{')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function blobFromStoredRecord(rec: any): Blob | null {
  if (!rec) return null;
  if (rec.bytes instanceof ArrayBuffer && !isLikelyHtmlOrJsonBuffer(rec.bytes)) {
    return new Blob([rec.bytes], { type: rec.mimeType || 'image/jpeg' });
  }
  if (ArrayBuffer.isView(rec.bytes) && rec.bytes.byteLength >= 40) {
    const ab = rec.bytes.buffer.slice(rec.bytes.byteOffset, rec.bytes.byteOffset + rec.bytes.byteLength);
    if (!isLikelyHtmlOrJsonBuffer(ab as ArrayBuffer)) {
      return new Blob([ab as ArrayBuffer], { type: rec.mimeType || 'image/jpeg' });
    }
  }
  if (rec.blob instanceof Blob && rec.blob.size >= 40) {
    const t = (rec.blob.type || '').toLowerCase();
    if (!t || t.startsWith('image/') || t === 'application/octet-stream') {
      return rec.blob;
    }
  }
  if (typeof rec.dataUrl === 'string' && rec.dataUrl.startsWith('data:image/')) {
    return dataUrlToBlob(rec.dataUrl);
  }
  return null;
}

/**
 * Save raw product image bytes in IndexedDB so offline mode never depends on external OS blob files or URLs
 */
export async function saveProductImageBlobToIndexedDB(
  productId: string,
  blob: Blob,
  sourceUrl?: string
): Promise<boolean> {
  if (!isIndexedDBSupported() || !productId || !blob || blob.size < 40) return false;
  try {
    const bytes = await blob.arrayBuffer();
    if (isLikelyHtmlOrJsonBuffer(bytes)) return false;

    const mimeType =
      blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
    const cleanSourceUrl =
      sourceUrl && !sourceUrl.startsWith('blob:') ? sourceUrl : undefined;

    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('productImages', 'readwrite');
      const store = tx.objectStore('productImages');
      store.put({
        id: productId,
        bytes,
        mimeType,
        sourceUrl: cleanSourceUrl,
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => {
        try {
          const old = offlineObjectUrlCache.get(productId);
          const freshUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
          offlineObjectUrlCache.set(productId, freshUrl);
          if (cleanSourceUrl) {
            cachedImageSourceUrlMap.set(productId, cleanSourceUrl);
          }
          if (old && old !== freshUrl) {
            setTimeout(() => {
              try {
                URL.revokeObjectURL(old);
              } catch {}
            }, 5000);
          }
          notifyOfflineImageCacheListeners();
        } catch {}
        resolve(true);
      };
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

/**
 * Save product image to IndexedDB. Converts Base64 Data URL or remote image into persistent binary bytes inside IndexedDB.
 */
export async function saveProductImageToIndexedDB(
  productId: string,
  imageSource: string | Blob,
  sourceUrlOverride?: string
): Promise<boolean> {
  if (!isIndexedDBSupported() || !productId || !imageSource) return false;

  const cleanOverride =
    sourceUrlOverride && typeof sourceUrlOverride === 'string' && !sourceUrlOverride.startsWith('blob:')
      ? sourceUrlOverride.trim()
      : undefined;

  if (imageSource instanceof Blob) {
    return saveProductImageBlobToIndexedDB(productId, imageSource, cleanOverride);
  }

  if (typeof imageSource !== 'string' || imageSource.startsWith('blob:')) {
    return false;
  }

  const effectiveSourceUrl = cleanOverride || imageSource;

  // Already cached for this exact effective sourceUrl and available in memory
  if (offlineObjectUrlCache.has(productId) && cachedImageSourceUrlMap.get(productId) === effectiveSourceUrl) {
    return true;
  }

  if (imageSource.startsWith('data:')) {
    const blob = dataUrlToBlob(imageSource);
    if (blob) {
      return saveProductImageBlobToIndexedDB(productId, blob, effectiveSourceUrl);
    }
    return false;
  }

  // If remote or server URL and browser is online, fetch and cache binary bytes in IndexedDB
  if (imageSource.startsWith('http') || imageSource.startsWith('/uploads/')) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return false;
    }
    try {
      const blob = await urlToBlob(imageSource);
      if (blob) {
        return await saveProductImageBlobToIndexedDB(productId, blob, effectiveSourceUrl);
      }
    } catch {
      return false;
    }
  }

  return false;
}

let isPrecacheRunning = false;
const pendingPrecacheQueue: Array<{ id: string; imageUrl: string }> = [];
const queuedPrecacheIds = new Set<string>();

function startPrecacheWorkers(): void {
  if (isPrecacheRunning || pendingPrecacheQueue.length === 0) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  isPrecacheRunning = true;

  const CONCURRENCY = 4;
  const runWorker = async () => {
    while (pendingPrecacheQueue.length > 0) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        while (pendingPrecacheQueue.length > 0) {
          const skipped = pendingPrecacheQueue.shift();
          if (skipped) {
            queuedPrecacheIds.delete(skipped.id);
          }
        }
        break;
      }
      const task = pendingPrecacheQueue.shift();
      if (!task) break;
      queuedPrecacheIds.delete(task.id);
      const attemptKey = `${task.id}::${task.imageUrl}`;
      const ok = await saveProductImageToIndexedDB(task.id, task.imageUrl).catch(() => false);
      if (ok) {
        attemptedPrecacheCounts.delete(attemptKey);
      } else if (typeof navigator === 'undefined' || navigator.onLine) {
        attemptedPrecacheCounts.set(attemptKey, (attemptedPrecacheCounts.get(attemptKey) || 0) + 1);
      }
    }
  };

  Promise.all(Array.from({ length: CONCURRENCY }, () => runWorker()))
    .catch(() => {})
    .finally(() => {
      isPrecacheRunning = false;
      if (pendingPrecacheQueue.length > 0) {
        startPrecacheWorkers();
      }
    });
}

/**
 * Throttled background precacher that converts all product images into binary bytes inside IndexedDB
 */
export function precacheProductImagesToIndexedDB(
  products: Array<{ id?: string; imageUrl?: string }>
): void {
  if (!isIndexedDBSupported() || !Array.isArray(products) || products.length === 0) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;

  let added = false;
  for (const p of products) {
    if (!p?.id || !p.imageUrl || typeof p.imageUrl !== 'string') continue;
    const url = p.imageUrl.trim();
    if (!url || url.startsWith('blob:')) continue;
    if (offlineObjectUrlCache.has(p.id) && cachedImageSourceUrlMap.get(p.id) === url) {
      continue;
    }
    if (queuedPrecacheIds.has(p.id)) continue;
    const attemptKey = `${p.id}::${url}`;
    const prevAttempts = attemptedPrecacheCounts.get(attemptKey) || 0;
    if (prevAttempts >= 3) continue;
    queuedPrecacheIds.add(p.id);
    pendingPrecacheQueue.push({ id: p.id, imageUrl: url });
    added = true;
  }

  if (added) {
    startPrecacheWorkers();
  }
}

export function clearFailedImagePrecacheHistory(): void {
  attemptedPrecacheCounts.clear();
}

/**
 * Retrieve raw image bytes from IndexedDB and return a clean offline object URL
 */
export async function getProductImageFromIndexedDB(productId: string): Promise<string | null> {
  if (!isIndexedDBSupported() || !productId) return null;
  if (offlineObjectUrlCache.has(productId)) {
    return offlineObjectUrlCache.get(productId) || null;
  }
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('productImages', 'readonly');
      const store = tx.objectStore('productImages');
      const req = store.get(productId);
      req.onsuccess = () => {
        if (!req.result) return resolve(null);
        const blob = blobFromStoredRecord(req.result);
        if (blob && blob.size >= 40) {
          const objUrl = URL.createObjectURL(blob);
          offlineObjectUrlCache.set(productId, objUrl);
          if (req.result.sourceUrl) {
            cachedImageSourceUrlMap.set(productId, req.result.sourceUrl);
          }
          resolve(objUrl);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/**
 * Retrieves all product images as offline Object URLs from IndexedDB
 */
export async function getAllProductImagesFromIndexedDB(): Promise<Record<string, string>> {
  if (!isIndexedDBSupported()) return {};
  try {
    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('productImages', 'readonly');
      const store = tx.objectStore('productImages');
      const req = store.getAll();
      req.onsuccess = () => {
        const res: Record<string, string> = {};
        if (Array.isArray(req.result)) {
          for (const item of req.result) {
            if (item && item.id) {
              const blob = blobFromStoredRecord(item);
              if (blob && blob.size >= 40) {
                let objUrl = offlineObjectUrlCache.get(item.id);
                if (!objUrl) {
                  objUrl = URL.createObjectURL(blob);
                  offlineObjectUrlCache.set(item.id, objUrl);
                }
                if (item.sourceUrl) {
                  cachedImageSourceUrlMap.set(item.id, item.sourceUrl);
                }
                res[item.id] = objUrl;
              }
            }
          }
        }
        resolve(res);
      };
      req.onerror = () => resolve({});
    });
  } catch {
    return {};
  }
}

export async function getIndexedDBStats(): Promise<{
  supported: boolean;
  totalRecords: number;
  breakdown: Record<string, number>;
  estimatedQuotaMB?: number;
  estimatedUsageMB?: number;
}> {
  if (!isIndexedDBSupported()) {
    return { supported: false, totalRecords: 0, breakdown: {} };
  }

  try {
    const db = await openOfflineDatabase();
    const breakdown: Record<string, number> = {};
    let totalRecords = 0;

    for (const store of INDEXED_DB_STORES) {
      if (db.objectStoreNames.contains(store)) {
        const count = await new Promise<number>((resolve) => {
          try {
            const tx = db.transaction(store, 'readonly');
            const req = tx.objectStore(store).count();
            req.onsuccess = () => resolve(req.result || 0);
            req.onerror = () => resolve(0);
          } catch {
            resolve(0);
          }
        });
        breakdown[store] = count;
        totalRecords += count;
      }
    }

    let estimatedQuotaMB: number | undefined;
    let estimatedUsageMB: number | undefined;

    if (navigator.storage && navigator.storage.estimate) {
      const estimate = await navigator.storage.estimate();
      if (estimate.quota) {
        estimatedQuotaMB = Math.round(estimate.quota / (1024 * 1024));
      }
      if (estimate.usage) {
        estimatedUsageMB = Number((estimate.usage / (1024 * 1024)).toFixed(2));
      }
    }

    return {
      supported: true,
      totalRecords,
      breakdown,
      estimatedQuotaMB,
      estimatedUsageMB,
    };
  } catch (err) {
    return { supported: true, totalRecords: 0, breakdown: {} };
  }
}

/**
 * 1-Click Clear / Refresh all offline cache data in IndexedDB
 */
export async function clearAllIndexedDBData(): Promise<boolean> {
  if (!isIndexedDBSupported()) return false;
  try {
    pendingPrecacheQueue.length = 0;
    attemptedPrecacheCounts.clear();
    cachedImageSourceUrlMap.clear();
    offlineObjectUrlCache.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    });
    offlineObjectUrlCache.clear();
    notifyOfflineImageCacheListeners();

    const db = await openOfflineDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction(INDEXED_DB_STORES as unknown as string[], 'readwrite');
      for (const store of INDEXED_DB_STORES) {
        if (db.objectStoreNames.contains(store)) {
          tx.objectStore(store).clear();
        }
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

/**
 * Sync all core application data seamlessly to IndexedDB in the background.
 */
export async function syncAppDataToIndexedDB(data: {
  products?: any[];
  shops?: any[];
  orders?: any[];
  categories?: any[];
  suppliers?: any[];
  routes?: any[];
  dueCollections?: any[];
  dailyExpenses?: any[];
}): Promise<void> {
  if (!isIndexedDBSupported()) return;

  try {
    if (data.products && Array.isArray(data.products)) {
      await saveItemsToIndexedDB('products', data.products);
    }
    if (data.shops && Array.isArray(data.shops)) {
      await saveItemsToIndexedDB('shops', data.shops);
    }
    if (data.orders && Array.isArray(data.orders)) {
      await saveItemsToIndexedDB('orders', data.orders);
    }
    if (data.categories && Array.isArray(data.categories)) {
      await saveItemsToIndexedDB('categories', data.categories);
    }
    if (data.suppliers && Array.isArray(data.suppliers)) {
      await saveItemsToIndexedDB('suppliers', data.suppliers);
    }
    if (data.routes && Array.isArray(data.routes)) {
      await saveItemsToIndexedDB('routes', data.routes);
    }
    if (data.dueCollections && Array.isArray(data.dueCollections)) {
      await saveItemsToIndexedDB('dueCollections', data.dueCollections);
    }
    if (data.dailyExpenses && Array.isArray(data.dailyExpenses)) {
      await saveItemsToIndexedDB('dailyExpenses', data.dailyExpenses);
    }
  } catch (err) {
    console.warn('Background sync to IndexedDB failed:', err);
  }
}
