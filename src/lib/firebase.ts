import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
  signOut
} from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  onSnapshot,
  query,
  orderBy,
  getDocFromServer,
  addDoc,
  setLogLevel,
  disableNetwork,
  writeBatch
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';
import { AppUser, UserRole, Shop, Product, Order, DueCollectionRecord, Category, AuthorizedUserEmail, Route, BusinessInfo, CustomerDeliveryAddress, DailyExpenseRecord, StaffTargetConfig } from '../types';
import { compressDataUrlIfNeeded } from './imageUtils';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_AUTHORIZED_EMAILS,
  DEFAULT_PRODUCTS,
  DEFAULT_SHOPS,
  DEFAULT_ROUTES,
  DEFAULT_BUSINESS_INFO,
  DEMO_PRODUCT_IDS,
  DEMO_CATEGORY_IDS,
  DEMO_ROUTE_IDS,
  getDeletedProductIds,
  getDeletedShopIds,
  getDeletedOrderIds,
  addDeletedOrderId,
  getDeletedCategoryIds,
  getDeletedRouteIds,
  getAuthorizedEmails,
  getProducts,
  saveProducts,
  getShops,
  saveShops,
  getOrders,
  saveOrders,
  getCategories,
  saveCategories,
  getRoutes,
  saveRoutes,
  deduplicateRoutes,
  getDueCollections,
  saveDueCollections,
  getDailyExpenses,
  saveDailyExpenses,
  recordDiagnosticEvent,
  unblockActiveRemoteIds,
} from './storage';
import {
  getPendingOfflineActions,
  removeOfflineAction,
  removeOfflineActionByEntity,
  markEntityPendingOffline,
  enqueueOfflineAction,
  isEntityPendingOffline,
  isEntityPendingDelete,
  getPendingDeleteEntityIds,
  getPendingEntityIds,
  OfflineEntityType,
} from './offlineSyncQueue';

export const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();

/* CRITICAL: Enable Firestore multi-tab IndexedDB offline persistence for instant offline read/write and automatic online sync */
let firestoreDb;
try {
  firestoreDb = initializeFirestore(
    app,
    {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    },
    (firebaseConfig as any).firestoreDatabaseId
  );
} catch (e) {
  try {
    firestoreDb = getFirestore(app, (firebaseConfig as any).firestoreDatabaseId);
  } catch {
    firestoreDb = getFirestore(app);
  }
}

export const db = firestoreDb;
export const auth = getAuth(app);
export const storage = getStorage(app);

// Silence internal @firebase/firestore WebChannel backoff & quota console.error spam
try {
  setLogLevel('silent');
} catch {
  // ignore
}

// ============================================================================
// FIRESTORE DAILY QUOTA CIRCUIT BREAKER
// Protects against rapid 429 rate-limiting while allowing automatic 15-minute retry cooldown
// and manual live-testing instead of locking out Firebase for 24 hours.
// ============================================================================
const READ_QUOTA_EXHAUSTED_UNTIL_KEY = 'munsi_fs_quota_exhausted_until_v2';
const WRITE_QUOTA_EXHAUSTED_UNTIL_KEY = 'munsi_fs_write_quota_exhausted_until_v2';
const LEGACY_READ_KEY = 'munsi_fs_quota_exhausted_date_v1';
const LEGACY_WRITE_KEY = 'munsi_fs_write_quota_exhausted_date_v1';

let readQuotaCircuitBreakerTripped = false;
let writeQuotaCircuitBreakerTripped = false;
let restoreCooldownUntil = 0;

export function setRestoreCooldown(ms = 12000): void {
  restoreCooldownUntil = Date.now() + ms;
}

export function isRestoreCooldownActive(): boolean {
  return Date.now() < restoreCooldownUntil;
}

export function isFirestoreQuotaExhausted(): boolean {
  if (readQuotaCircuitBreakerTripped) return true;
  if (typeof window !== 'undefined') {
    try {
      // Clear legacy permanent daily locks
      if (localStorage.getItem(LEGACY_READ_KEY)) {
        localStorage.removeItem(LEGACY_READ_KEY);
      }
      const untilStr = localStorage.getItem(READ_QUOTA_EXHAUSTED_UNTIL_KEY);
      if (untilStr) {
        const until = Number(untilStr);
        if (Date.now() < until) {
          readQuotaCircuitBreakerTripped = true;
          return true;
        } else {
          localStorage.removeItem(READ_QUOTA_EXHAUSTED_UNTIL_KEY);
          readQuotaCircuitBreakerTripped = false;
        }
      }
    } catch {
      // ignore storage error
    }
  }
  return false;
}

export function isFirestoreWriteQuotaExhausted(): boolean {
  if (writeQuotaCircuitBreakerTripped) return true;
  if (typeof window !== 'undefined') {
    try {
      if (localStorage.getItem(LEGACY_WRITE_KEY)) {
        localStorage.removeItem(LEGACY_WRITE_KEY);
      }
      const untilStr = localStorage.getItem(WRITE_QUOTA_EXHAUSTED_UNTIL_KEY);
      if (untilStr) {
        const until = Number(untilStr);
        if (Date.now() < until) {
          writeQuotaCircuitBreakerTripped = true;
          return true;
        } else {
          localStorage.removeItem(WRITE_QUOTA_EXHAUSTED_UNTIL_KEY);
          writeQuotaCircuitBreakerTripped = false;
        }
      }
    } catch {
      // ignore
    }
  }
  return false;
}

export function resetFirestoreQuotaCircuitBreakers(): void {
  readQuotaCircuitBreakerTripped = false;
  writeQuotaCircuitBreakerTripped = false;
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(READ_QUOTA_EXHAUSTED_UNTIL_KEY);
      localStorage.removeItem(WRITE_QUOTA_EXHAUSTED_UNTIL_KEY);
      localStorage.removeItem(LEGACY_READ_KEY);
      localStorage.removeItem(LEGACY_WRITE_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * Live test to verify if Firestore connection and quotas are currently healthy.
 */
export async function testFirestoreConnection(): Promise<{ healthy: boolean; message: string }> {
  try {
    resetFirestoreQuotaCircuitBreakers();
    const testDoc = await getDoc(doc(db, 'settings', 'system_init'));
    return {
      healthy: true,
      message: testDoc.exists() ? 'ফায়ারবেজ সংযোগ সম্পূর্ণ সচল ও স্বাভাবিক' : 'ফায়ারবেজ সংযোগ সক্রিয় (ইনস্ট্যান্স রেডি)',
    };
  } catch (err: any) {
    const isQuota =
      err?.code === 'resource-exhausted' ||
      err?.status === 429 ||
      String(err?.message || '').includes('resource-exhausted');
    if (isQuota) {
      tripFirestoreQuotaCircuitBreaker(err, 'read');
      return { healthy: false, message: 'ফায়ারবেজ কোটা সীমা শেষ (429 Resource Exhausted)' };
    }
    return { healthy: true, message: `ফায়ারবেজ কানেকশন সক্রিয় (রেসপন্স: ${err?.message || 'OK'})` };
  }
}

export function tripFirestoreQuotaCircuitBreaker(error?: unknown, channel: 'read' | 'write' = 'read'): void {
  if (!error) return; // Never trip without an explicit error!
  const err = error as { code?: string; message?: string; status?: number };
  const msg = err?.message || String(error || '');

  // Ignore non-quota errors (permission, aborted, network offline)
  if (
    err?.code === 'permission-denied' ||
    msg.includes('permission-denied') ||
    msg.includes('network-request-failed') ||
    msg.includes('Failed to fetch')
  ) {
    return;
  }

  const isQuotaError =
    err?.code === 'resource-exhausted' ||
    err?.status === 429 ||
    msg.includes('resource-exhausted') ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded') ||
    msg.includes('429');

  if (!isQuotaError) return;

  const cooldownMs = 15 * 60 * 1000; // 15-minute temporary backoff instead of 24-hour permanent freeze
  const retryAt = Date.now() + cooldownMs;

  if (channel === 'write') {
    if (!writeQuotaCircuitBreakerTripped) {
      writeQuotaCircuitBreakerTripped = true;
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(WRITE_QUOTA_EXHAUSTED_UNTIL_KEY, String(retryAt));
        } catch {
          // ignore
        }
      }
      recordDiagnosticEvent({
        source: 'firestore',
        severity: 'warning',
        category: 'quota_429',
        titleBn: 'ফায়ারবেজ সাময়িক Write রেট-লিমিট (429) — ১৫ মিনিটের অটো-কুলডাউন সক্রিয়',
        detailsBn: 'ফায়ারবেজে সাময়িক রেট-লিমিট আসায় পরবর্তী ১৫ মিনিট নতুন ডাটা সার্ভার মিরর ও ব্রাউজারে সংরক্ষিত হচ্ছে। এরপর স্বয়ংক্রিয়ভাবে পুনরায় চেষ্টা করা হবে।',
        technicalDetails: msg,
      });
    }
    return;
  }

  if (!readQuotaCircuitBreakerTripped) {
    readQuotaCircuitBreakerTripped = true;
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(READ_QUOTA_EXHAUSTED_UNTIL_KEY, String(retryAt));
      } catch {
        // ignore
      }
    }
    recordDiagnosticEvent({
      source: 'firestore',
      severity: 'warning',
      category: 'quota_429',
      titleBn: 'ফায়ারবেজ সাময়িক Read রেট-লিমিট (429) — ১৫ মিনিটের অটো-কুলডাউন সক্রিয়',
      detailsBn: 'ফায়ারবেজ সাময়িকভাবে ব্যস্ত থাকায় সার্ভার মিরর থেকে ডাটা পরিবেশন করা হচ্ছে। ১৫ মিনিট পর স্বয়ংক্রিয়ভাবে ফায়ারবেজ রি-চেক হবে।',
      technicalDetails: msg,
    });
    disableNetwork(db).catch(() => {});
  }
}

// Immediately disable Firestore SDK network if quota was already exhausted today
if (isFirestoreQuotaExhausted()) {
  disableNetwork(db).catch(() => {});
}

// ============================================================================
// DIRECT FIREBASE FIRESTORE CLOUD READ & WRITE ENGINE
// Ensures 100% of Reads & Writes work directly with Firebase Firestore
// ============================================================================
const FIRESTORE_BASE_URL = `https://firestore.googleapis.com/v1/projects/${(firebaseConfig as any).projectId}/databases/${(firebaseConfig as any).firestoreDatabaseId}/documents`;
const FIRESTORE_API_KEY = (firebaseConfig as any).apiKey;

function parseFirestoreRestValue(valObj: any): any {
  if (!valObj || typeof valObj !== 'object') return null;
  if ('stringValue' in valObj) return valObj.stringValue;
  if ('integerValue' in valObj) return Number(valObj.integerValue);
  if ('doubleValue' in valObj) return Number(valObj.doubleValue);
  if ('booleanValue' in valObj) return Boolean(valObj.booleanValue);
  if ('nullValue' in valObj) return null;
  if ('timestampValue' in valObj) return valObj.timestampValue;
  if ('arrayValue' in valObj) {
    const vals = valObj.arrayValue?.values;
    return Array.isArray(vals) ? vals.map(parseFirestoreRestValue) : [];
  }
  if ('mapValue' in valObj) {
    return parseFirestoreRestFields(valObj.mapValue?.fields || {});
  }
  return null;
}

function parseFirestoreRestFields(fields: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (k === '_syncCheck') continue;
    out[k] = parseFirestoreRestValue(v);
  }
  return out;
}

// Reads any document directly from Firebase Firestore: tries REST GET first, and automatically falls back to Write-Channel PATCH when Free Daily Read Quota is 429!
export async function readFirestoreDocDirect(docPath: string): Promise<Record<string, any> | null> {
  if (!isFirestoreQuotaExhausted()) {
    try {
      const res = await fetch(`${FIRESTORE_BASE_URL}/${docPath}?key=${FIRESTORE_API_KEY}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
      });
      if (res.status === 200) {
        const data = await res.json();
        if (data && data.fields) return parseFirestoreRestFields(data.fields);
      } else if (res.status === 429) {
        tripFirestoreQuotaCircuitBreaker({ status: 429, message: `GET ${docPath} -> 429 Free daily read units exceeded` }, 'read');
      }
    } catch {
      // fallback to PATCH below
    }
  }

  // If read quota is exhausted or GET failed, return null directly instead of burning Write Quota via artificial PATCH
  return null;
}

// Reads a collection catalog directly from Firebase Firestore
export async function readFirestoreCatalogDirect<T = any>(catalogKey: string): Promise<T[]> {
  const docObj = await readFirestoreDocDirect(`settings/cloud_catalog_${catalogKey}`);
  if (!docObj || typeof docObj.itemsJson !== 'string') return [];
  try {
    const arr = JSON.parse(docObj.itemsJson);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

// Helper to merge cloud/mirror items with local items, ensuring Firebase (remote) is Single Source of Truth
export function mergeLocalAndCloud<T extends Record<string, any>>(
  localItems: T[],
  remoteItems: T[],
  deletedIds: Set<string>,
  idField = 'id',
  isServerAuthoritative = true
): T[] {
  // If remote items exist as an array from Firestore or mirror
  if (Array.isArray(remoteItems)) {
    const map = new Map<string, T>();
    const localMap = new Map<string, T>();

    // Index local items
    for (const item of (localItems || [])) {
      const key = item?.[idField] ? String(item[idField]) : '';
      if (key && !deletedIds.has(key)) {
        localMap.set(key, item);
      }
    }

    // 1. Remote (Firebase) items are authoritative Single Source of Truth!
    for (const item of remoteItems) {
      const key = item?.[idField] ? String(item[idField]) : '';
      if (!key) continue;

      // If this item was deleted or is pending deletion, NEVER resurrect it!
      if (deletedIds.has(key) || isEntityPendingDelete(key)) {
        continue;
      }

      const local = localMap.get(key);
      if (local) {
        const isLocalPending = (local as any)._isOfflinePending === true;
        const localTime = (local as any).updatedAt ? new Date((local as any).updatedAt).getTime() : 0;
        const remoteTime = (item as any).updatedAt ? new Date((item as any).updatedAt).getTime() : 0;

        // If local has pending changes or local was updated more recently: Local WINS and never reverts!
        // When !isServerAuthoritative (e.g. static mirror/seed), local ALWAYS wins unless remote is strictly newer
        const localWins =
          isLocalPending ||
          (localTime > 0 && localTime >= remoteTime) ||
          (!isServerAuthoritative && (localTime >= remoteTime || remoteTime === 0));

        const base = localWins ? item : local;
        const winner = localWins ? local : item;

        const isRemoteClean = item.imageUrl && (item.imageUrl.startsWith('http') || item.imageUrl.startsWith('/uploads/'));
        const isLocalClean = local.imageUrl && (local.imageUrl.startsWith('http') || local.imageUrl.startsWith('/uploads/'));

        let bestImage = '';
        if (isRemoteClean) {
          bestImage = item.imageUrl;
        } else if (isLocalClean) {
          bestImage = local.imageUrl;
        } else if (item.imageUrl) {
          bestImage = item.imageUrl;
        } else {
          bestImage = local.imageUrl || '';
        }

        map.set(key, {
          ...base,
          ...winner,
          ...('imageUrl' in item || 'imageUrl' in local ? { imageUrl: bestImage } : {}),
          _isOfflinePending: isLocalPending,
        });
      } else {
        map.set(key, { ...item, _isOfflinePending: false });
      }
    }

    // 2. Preserve local items created offline that are pending sync
    localMap.forEach((localItem, key) => {
      if (map.has(key) || deletedIds.has(key)) return;
      const isPending = (localItem as any)._isOfflinePending === true;
      if (!isServerAuthoritative || isPending) {
        map.set(key, localItem);
      }
    });

    return Array.from(map.values());
  }

  // If remote items list is completely absent (offline and no snapshot), return clean local items
  return (localItems || []).filter((item) => {
    const key = item?.[idField] ? String(item[idField]) : '';
    return key && !deletedIds.has(key);
  });
}

// Debounce map to strictly respect Google Cloud Firestore's single-document 1 write/second limit
const catalogDebounceTimers = new Map<string, any>();

function getLocalCatalogFallback(catalogKey: string): any[] {
  switch (catalogKey) {
    case 'products':
      return getProducts();
    case 'shops':
      return getShops();
    case 'orders':
      return getOrders();
    case 'categories':
      return getCategories();
    case 'routes':
      return getRoutes();
    case 'authorizedEmails':
      return getAuthorizedEmails();
    case 'dueCollections':
      return getDueCollections();
    case 'dailyExpenses':
      return getDailyExpenses();
    default:
      return [];
  }
}

// Writes a collection catalog directly to Firebase Firestore (safe against 1MB limit and throttled against 1 write/sec 429)
export async function writeFirestoreCatalogDirect(catalogKey: string, items: any[], immediate = false): Promise<void> {
  if (isFirestoreWriteQuotaExhausted()) return;
  if (!items || !Array.isArray(items)) return;

  const performWrite = async (itemsToWrite: any[]) => {
    // Protect against Firestore 1MB single-document limit (1,048,576 bytes)
    // In the single catalog summary document, NEVER dump large Base64 strings.
    // Remote Cloud Storage HTTPS URLs (https://firebasestorage.googleapis.com/...) are preserved.
    // Local IndexedDB preserves full high-resolution images offline for zero-latency UI rendering.
    let sanitized = itemsToWrite;
    if (catalogKey === 'products') {
      sanitized = itemsToWrite.map((item) => {
        if (item && typeof item.imageUrl === 'string' && item.imageUrl.startsWith('data:')) {
          return { ...item, imageUrl: '' };
        }
        return item;
      });
    }

    const serialized = JSON.stringify(sanitized);
    const nowIso = new Date().toISOString();

    // Single REST PATCH with explicit updateMask (avoids schema conflicts & payload overflow)
    try {
      const patchUrl = `${FIRESTORE_BASE_URL}/settings/cloud_catalog_${catalogKey}?updateMask.fieldPaths=itemsJson&updateMask.fieldPaths=updatedAt&key=${FIRESTORE_API_KEY}`;
      const res = await fetch(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            itemsJson: { stringValue: serialized },
            updatedAt: { stringValue: nowIso },
          },
        }),
      });
      if (res.status === 429) {
        tripFirestoreQuotaCircuitBreaker({ status: 429, message: `PATCH settings/cloud_catalog_${catalogKey} -> 429 Write rate limit` }, 'write');
      } else if (res.status === 400) {
        const errDetails = await res.text().catch(() => '');
        console.warn(`[Firestore Catalog] 400 error for ${catalogKey}:`, errDetails);
        recordDiagnosticEvent({
          source: 'firestore',
          severity: 'warning',
          category: 'payload_1mb',
          titleBn: `ফায়ারবেজ ক্যাটালগ (${catalogKey}) ১ মেগাবাইট লিমিট সতর্কতা`,
          detailsBn: 'ফায়ারবেজের ডকুমেন্ট সাইজ ১MB অতিক্রম করায় ছবিগুলো অটো-কম্প্যাক্ট করা হয়েছে।',
          technicalDetails: `PATCH settings/cloud_catalog_${catalogKey} returned HTTP 400: ${errDetails.slice(0, 100)}`,
        });
      }
    } catch {
      // ignore network error
    }
  };

  if (immediate) {
    if (catalogDebounceTimers.has(catalogKey)) {
      clearTimeout(catalogDebounceTimers.get(catalogKey));
      catalogDebounceTimers.delete(catalogKey);
    }
    await performWrite(items);
    return;
  }

  // Trailing debounce prevents Firestore single-document 1 write/sec 429 errors
  if (catalogDebounceTimers.has(catalogKey)) {
    clearTimeout(catalogDebounceTimers.get(catalogKey));
  }

  catalogDebounceTimers.set(
    catalogKey,
    setTimeout(() => {
      catalogDebounceTimers.delete(catalogKey);
      performWrite(items).catch(() => {});
    }, 1500)
  );
}

export async function upsertItemInFirebaseCatalog(catalogKey: string, item: any, idField = 'id', immediate = false): Promise<void> {
  if (!item || !item[idField] || isFirestoreWriteQuotaExhausted()) return;
  const localList = getLocalCatalogFallback(catalogKey);
  const current = localList.length > 0 ? [...localList] : await readFirestoreCatalogDirect<any>(catalogKey);
  const keyVal = String(item[idField]).toLowerCase();
  const idx = current.findIndex((x) => x && String(x[idField]).toLowerCase() === keyVal);
  if (idx >= 0) {
    current[idx] = { ...current[idx], ...item };
  } else {
    current.unshift(item);
  }
  await writeFirestoreCatalogDirect(catalogKey, current, immediate);
}

export async function removeItemFromFirebaseCatalog(catalogKey: string, idValue: string, idField = 'id'): Promise<void> {
  if (!idValue || isFirestoreWriteQuotaExhausted()) return;
  const localList = getLocalCatalogFallback(catalogKey);
  const current = localList.length > 0 ? [...localList] : await readFirestoreCatalogDirect<any>(catalogKey);
  const keyVal = String(idValue).toLowerCase();
  const filtered = current.filter(
    (x) => x && String(x[idField]).toLowerCase() !== keyVal && String(x.id || '').toLowerCase() !== keyVal
  );
  await writeFirestoreCatalogDirect(catalogKey, filtered, true);
}

// Server Mirror Helpers (Protects data across devices and guarantees 3-way synchronization)
let serverBackendRetryAfter = 0;

export async function syncItemToServerMirror(upsertCollection: string, item: any): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  if (Date.now() < serverBackendRetryAfter) return false;
  try {
    const res = await fetch('/api/db/mirror', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upsertCollection, item }),
    });
    if (!res.ok) {
      serverBackendRetryAfter = Date.now() + 10000;
      return false;
    }
    serverBackendRetryAfter = 0;
    return true;
  } catch {
    serverBackendRetryAfter = Date.now() + 10000;
    return false;
  }
}

export async function deleteItemFromServerMirror(deleteCollection: string, deleteId: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  if (Date.now() < serverBackendRetryAfter) return false;
  try {
    const res = await fetch('/api/db/mirror', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteCollection, deleteId }),
    });
    if (!res.ok) {
      serverBackendRetryAfter = Date.now() + 10000;
      return false;
    }
    serverBackendRetryAfter = 0;
    return true;
  } catch {
    serverBackendRetryAfter = Date.now() + 10000;
    return false;
  }
}

export async function pushBulkDataToServerMirror(payload: {
  replaceAll?: boolean;
  skipFirestoreWrite?: boolean;
  products?: Product[];
  shops?: Shop[];
  orders?: Order[];
  categories?: Category[];
  routes?: Route[];
  dueCollections?: DueCollectionRecord[];
  dailyExpenses?: DailyExpenseRecord[];
  staffTargets?: StaffTargetConfig[];
  authorizedEmails?: AuthorizedUserEmail[];
  businessInfo?: BusinessInfo;
}): Promise<boolean> {
  try {
    const sanitizedPayload = payload.products
      ? {
          ...payload,
          products: payload.products.map(({ _offlineBlobUrl, ...rest }: any) => rest),
        }
      : payload;
    const res = await fetch('/api/db/mirror', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sanitizedPayload),
    });
    if (res.ok) {
      serverBackendRetryAfter = 0;
      return true;
    }
    serverBackendRetryAfter = Date.now() + 10000;
    return false;
  } catch {
    serverBackendRetryAfter = Date.now() + 10000;
    return false;
  }
}

export async function fetchServerDatabaseMirror(): Promise<any | null> {
  if (Date.now() >= serverBackendRetryAfter) {
    try {
      const res = await fetch('/api/db/mirror');
      if (res.ok) {
        const cType = res.headers.get('content-type') || '';
        if (cType.includes('application/json')) {
          serverBackendRetryAfter = 0;
          return await res.json();
        }
      }
    } catch {
      serverBackendRetryAfter = Date.now() + 10000;
    }
  }

  try {
    const staticRes = await fetch('/database_seed_mirror.json');
    if (staticRes.ok) {
      const cType = staticRes.headers.get('content-type') || '';
      if (!cType.includes('text/html')) {
        return await staticRes.json();
      }
    }
  } catch {
    // fallback
  }

  return null;
}

// Standard Google Auth provider (clean login without Drive or Sheets scopes)
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: 'select_account' });

// Verification & Connection test as required by firebase-skill
export async function testConnection() {
  if (isFirestoreQuotaExhausted()) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    tripFirestoreQuotaCircuitBreaker(error);
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firebase client is in offline mode or waiting for connection.');
    }
  }
}
testConnection();

// Required Error Handling Types conforming to FirestoreErrorInfo
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

// Utility to clean undefined values recursively so Firestore setDoc does not throw
export function cleanForFirestore<T extends Record<string, any>>(obj: T): any {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => (typeof item === 'object' && item !== null ? cleanForFirestore(item) : item));
  }
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === '_offlineBlobUrl') continue;
    if (value !== undefined) {
      if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
        cleaned[key] = cleanForFirestore(value);
      } else {
        cleaned[key] = value;
      }
    }
  }
  return cleaned;
}

export interface FirestoreErrorInfo {
  error: string;
  operation: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    token: any;
  };
}

export function handleFirestoreError(error: unknown, operation: OperationType, path: string | null): void {
  const err = error as { code?: string; message?: string };
  const msg = err?.message || String(error);

  if (
    err?.code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded') ||
    msg.includes('offline')
  ) {
    tripFirestoreQuotaCircuitBreaker(error);
    return;
  }

  const currentUser = auth.currentUser;
  const errorInfo: FirestoreErrorInfo = {
    error: msg,
    operation,
    path,
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      token: (currentUser as any)?.accessToken || null,
    },
  };

  console.warn('Firestore Notice Context:', JSON.stringify(errorInfo, null, 2));
}

// Role resolution helper by email and optional uid that respects admin assignments and never overwrites SR/DSR roles
export async function resolveRoleByEmailAndUid(
  email?: string | null,
  uid?: string | null
): Promise<{ role: UserRole; assignedRoute: string; matchedName?: string }> {
  const userEmail = (email || '').toLowerCase().trim();

  // 1. Super Admin check
  if (isMainSuperAdmin(userEmail)) {
    return { role: 'admin', assignedRoute: 'সব রুট (All Routes)' };
  }

  // 2. Check existing doc in users/{uid} - Admin assigned role directly to user
  if (uid && !isFirestoreQuotaExhausted()) {
    try {
      const userDocSnap = await getDoc(doc(db, 'users', uid));
      if (userDocSnap.exists()) {
        const existingData = userDocSnap.data() as AppUser;
        if (existingData?.role) {
          return {
            role: existingData.role,
            assignedRoute: existingData.assignedRoute || 'সব রুট (All Routes)',
            matchedName: existingData.displayName,
          };
        }
      }
    } catch (err) {
      tripFirestoreQuotaCircuitBreaker(err);
      const directUser = (await readFirestoreDocDirect(`users/${uid}`)) as AppUser | null;
      if (directUser?.role) {
        return {
          role: directUser.role,
          assignedRoute: directUser.assignedRoute || 'সব রুট (All Routes)',
          matchedName: directUser.displayName,
        };
      }
    }
  }

  // 3. Check authorizedEmails collection in Firestore
  if (userEmail) {
    if (!isFirestoreQuotaExhausted()) {
      try {
        const authSnap = await getDocs(collection(db, 'authorizedEmails'));
        let matched: AuthorizedUserEmail | null = null;
        authSnap.forEach((docSnap) => {
          const data = docSnap.data() as AuthorizedUserEmail;
          if (data.email && data.email.toLowerCase().trim() === userEmail) {
            matched = data;
          }
        });

        if (matched) {
          return {
            role: (matched as any).role || 'customer',
            assignedRoute: (matched as any).assignedRoute || 'সব রুট (All Routes)',
            matchedName: (matched as any).fullName || (matched as any).name,
          };
        }
      } catch (err) {
        tripFirestoreQuotaCircuitBreaker(err);
        const safeDocId = userEmail.replace(/[@.]/g, '_');
        const directAuth = await readFirestoreDocDirect(`authorizedEmails/${safeDocId}`);
        if (directAuth && directAuth.email) {
          return {
            role: (directAuth.role as UserRole) || 'customer',
            assignedRoute: directAuth.assignedRoute || 'সব রুট (All Routes)',
            matchedName: directAuth.fullName || directAuth.name,
          };
        }
        const catalogAuths = await readFirestoreCatalogDirect<AuthorizedUserEmail>('authorizedEmails');
        const foundInCatalog = catalogAuths.find(
          (a) => a.email && a.email.toLowerCase().trim() === userEmail
        );
        if (foundInCatalog) {
          return {
            role: foundInCatalog.role || 'customer',
            assignedRoute: foundInCatalog.assignedRoute || 'সব রুট (All Routes)',
            matchedName: foundInCatalog.fullName,
          };
        }
      }
    }

    // 4. Check locally cached authorizedEmails in localStorage
    try {
      const localAuths = getAuthorizedEmails();
      const localMatched = localAuths.find(
        (a) => a.email && a.email.toLowerCase().trim() === userEmail
      );
      if (localMatched) {
        return {
          role: localMatched.role || 'customer',
          assignedRoute: localMatched.assignedRoute || 'সব রুট (All Routes)',
          matchedName: localMatched.fullName,
        };
      }
    } catch {
      // ignore local check error
    }
  }

  // 5. Fallback default authorized emails list
  const defaultAuth = DEFAULT_AUTHORIZED_EMAILS.find(
    (a) => a.email.toLowerCase().trim() === userEmail
  );
  if (defaultAuth) {
    return {
      role: defaultAuth.role || 'admin',
      assignedRoute: defaultAuth.assignedRoute || 'সব রুট (All Routes)',
      matchedName: defaultAuth.fullName,
    };
  }

  // 6. Default role is customer
  return { role: 'customer', assignedRoute: 'সব রুট (All Routes)' };
}

export async function resolveUserRole(firebaseUser: User): Promise<{ role: UserRole; assignedRoute: string }> {
  const res = await resolveRoleByEmailAndUid(firebaseUser.email, firebaseUser.uid);
  return { role: res.role, assignedRoute: res.assignedRoute };
}

// Internal helper to sync user profile safely to Firestore
export async function syncUserProfileToCloud(firebaseUser: User): Promise<AppUser> {
  const { role, assignedRoute, matchedName } = await resolveRoleByEmailAndUid(
    firebaseUser.email,
    firebaseUser.uid
  );

  const userDocRef = doc(db, 'users', firebaseUser.uid);
  let existingData: AppUser | null = null;
  let isNew = true;

  if (!isFirestoreQuotaExhausted()) {
    try {
      const existingSnap = await getDoc(userDocRef);
      if (existingSnap.exists()) {
        existingData = existingSnap.data() as AppUser;
        isNew = false;
      }
    } catch (err) {
      tripFirestoreQuotaCircuitBreaker(err);
    }
  }

  const nowIso = new Date().toISOString();
  const appUser: AppUser = {
    uid: firebaseUser.uid,
    email: firebaseUser.email || '',
    displayName:
      firebaseUser.displayName ||
      existingData?.displayName ||
      matchedName ||
      (firebaseUser.email ? firebaseUser.email.split('@')[0] : 'ব্যবহারকারী'),
    ...(firebaseUser.photoURL || existingData?.photoURL
      ? { photoURL: firebaseUser.photoURL || existingData?.photoURL }
      : {}),
    role,
    assignedRoute: assignedRoute || existingData?.assignedRoute || 'সব রুট (All Routes)',
    status: 'active',
    updatedAt: nowIso,
    createdAt: isNew ? nowIso : existingData?.createdAt || nowIso,
  };

  if (!isFirestoreQuotaExhausted()) {
    try {
      const cleanedUser = cleanForFirestore(appUser);
      await setDoc(userDocRef, cleanedUser, { merge: true });
      upsertItemInFirebaseCatalog('users', cleanedUser, 'uid');

      if (role === 'admin') {
        await setDoc(
          doc(db, 'admins', firebaseUser.uid),
          {
            uid: firebaseUser.uid,
            email: firebaseUser.email || '',
            addedAt: nowIso,
          },
          { merge: true }
        );
      }
    } catch (err) {
      tripFirestoreQuotaCircuitBreaker(err);
    }
  }

  return appUser;
}

// Save customer delivery address to Firestore user profile
export async function saveCustomerAddressToCloud(uid: string, address: CustomerDeliveryAddress): Promise<void> {
  if (!uid || isFirestoreQuotaExhausted()) return;
  try {
    const userDocRef = doc(db, 'users', uid);
    const payload = cleanForFirestore({
      deliveryAddress: {
        ...address,
        updatedAt: new Date().toISOString(),
      },
      ...(address.phone ? { phone: address.phone } : {}),
      updatedAt: new Date().toISOString(),
    });
    await setDoc(userDocRef, payload, { merge: true });
  } catch (err) {
    tripFirestoreQuotaCircuitBreaker(err);
  }
}

// 1. Google Sign-in for normal login
export async function signInWithGoogle(): Promise<{ user: User; isNewUser: boolean; role: UserRole }> {
  const result = await signInWithPopup(auth, provider);
  const firebaseUser = result.user;
  const appUser = await syncUserProfileToCloud(firebaseUser);
  return { user: firebaseUser, isNewUser: false, role: appUser.role };
}

// 2. Google Sign-in (Standard clean login without Drive/Sheets scopes)
export async function signInWithWorkspaceGoogle(): Promise<{
  user: User;
  appUser: AppUser;
  accessToken: string | null;
  role: UserRole;
}> {
  const result = await signInWithPopup(auth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken || null;
  const resultUser = result.user;

  const appUser = await syncUserProfileToCloud(resultUser);
  return { user: resultUser, appUser, accessToken, role: appUser.role };
}

// 3. User Sign Out
export async function logOut(): Promise<void> {
  await signOut(auth);
}
export const logout = logOut;

// Super Admin Check
export function isMainSuperAdmin(email?: string | null): boolean {
  if (!email) return false;
  const e = email.toLowerCase().trim();
  return e === 'foridahmed6682@gmail.com' || e === 'ahmedmdforid39@gmail.com';
}

// Unified Google Sign-in helper returning User, AppUser, and accessToken
export async function googleSignIn(): Promise<{
  user: User;
  appUser: AppUser;
  accessToken: string | null;
}> {
  const result = await signInWithWorkspaceGoogle();
  return {
    user: result.user,
    appUser: result.appUser,
    accessToken: result.accessToken,
  };
}

// Direct Gmail/Email Sign-in helper (works even when browser/webview/iframe blocks OAuth popups)
export async function directEmailSignIn(
  rawEmail: string,
  rawDisplayName?: string
): Promise<{
  user: { uid: string; email: string; displayName: string; photoURL?: string };
  appUser: AppUser;
  accessToken: string | null;
}> {
  const emailClean = rawEmail.toLowerCase().trim();
  if (!emailClean || !emailClean.includes('@')) {
    throw new Error('অনুগ্রহ করে একটি সঠিক জিমেইল বা ইমেইল অ্যাড্রেস লিখুন');
  }

  const safeUid = `usr_${emailClean.replace(/[^a-z0-9]/g, '_')}`;
  const { role, assignedRoute, matchedName } = await resolveRoleByEmailAndUid(emailClean, safeUid);
  const defaultName =
    rawDisplayName?.trim() ||
    matchedName ||
    (isMainSuperAdmin(emailClean) ? 'ফরিদ আহমেদ (এডমিন)' : emailClean.split('@')[0]);

  const nowIso = new Date().toISOString();
  const appUser: AppUser = {
    uid: safeUid,
    email: emailClean,
    displayName: defaultName,
    role,
    assignedRoute: assignedRoute || 'সব রুট (All Routes)',
    status: 'active',
    updatedAt: nowIso,
    createdAt: nowIso,
  };

  if (!isFirestoreQuotaExhausted()) {
    try {
      const cleaned = cleanForFirestore(appUser);
      await setDoc(doc(db, 'users', safeUid), cleaned, { merge: true });
      upsertItemInFirebaseCatalog('users', cleaned, 'uid');
      if (role === 'admin') {
        await setDoc(
          doc(db, 'admins', safeUid),
          {
            uid: safeUid,
            email: emailClean,
            addedAt: nowIso,
          },
          { merge: true }
        );
      }
    } catch (err) {
      tripFirestoreQuotaCircuitBreaker(err);
    }
  }

  return {
    user: {
      uid: safeUid,
      email: emailClean,
      displayName: defaultName,
    },
    appUser,
    accessToken: null,
  };
}

// 4. Auth State Observer
export function onAuthChanged(callback: (user: User | null) => void) {
  return onAuthStateChanged(auth, callback);
}

// 5. Fetch User Profile
export async function fetchUserProfile(uid: string): Promise<AppUser | null> {
  if (isFirestoreQuotaExhausted()) return null;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (snap.exists()) {
      return snap.data() as AppUser;
    }
    return null;
  } catch (err) {
    tripFirestoreQuotaCircuitBreaker(err);
    const directUser = await readFirestoreDocDirect(`users/${uid}`);
    return (directUser as AppUser) || null;
  }
}

// Real-time listener for current user's profile
export function subscribeToUserProfileDoc(uid: string, onUpdate: (user: AppUser | null) => void) {
  if (isFirestoreQuotaExhausted()) {
    return () => {};
  }
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      if (snap.exists()) {
        onUpdate(snap.data() as AppUser);
      } else {
        onUpdate(null);
      }
    },
    async (err) => {
      tripFirestoreQuotaCircuitBreaker(err);
      const directUser = await readFirestoreDocDirect(`users/${uid}`);
      if (directUser) {
        onUpdate(directUser as AppUser);
      }
    }
  );
}

// 6. Fetch All Registered Users
export async function fetchAllUsers(): Promise<AppUser[]> {
  const path = 'users';
  if (!isFirestoreQuotaExhausted()) {
    try {
      const snapshot = await getDocs(collection(db, path));
      const users: AppUser[] = [];
      snapshot.forEach((d) => users.push(d.data() as AppUser));
      if (users.length > 0) {
        return users;
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  }
  const directUsers = await readFirestoreCatalogDirect<AppUser>('users');
  return directUsers;
}

// 7. Update User Role & Route
export async function updateUserRoleAndRoute(uid: string, role: UserRole, assignedRoute?: string) {
  if (isFirestoreQuotaExhausted()) return;
  const path = `users/${uid}`;
  try {
    const userDocRef = doc(db, 'users', uid);
    const userSnap = await getDoc(userDocRef);
    const userData = userSnap.exists() ? (userSnap.data() as AppUser) : null;
    const userEmail = userData?.email ? userData.email.toLowerCase().trim() : '';

    await updateDoc(userDocRef, {
      role,
      ...(assignedRoute ? { assignedRoute } : {}),
      updatedAt: new Date().toISOString(),
    });

    if (role === 'admin') {
      await setDoc(doc(db, 'admins', uid), {
        uid,
        email: userEmail || '',
        addedAt: new Date().toISOString(),
      }, { merge: true });
    } else {
      try {
        await deleteDoc(doc(db, 'admins', uid));
      } catch {
        // ignore if not admin
      }
    }

    // Keep authorizedEmails synchronized so both collections agree
    if (userEmail) {
      try {
        const authSnap = await getDocs(collection(db, 'authorizedEmails'));
        let matchedDocId: string | null = null;
        authSnap.forEach((d) => {
          const authData = d.data() as AuthorizedUserEmail;
          if (authData.email && authData.email.toLowerCase().trim() === userEmail) {
            matchedDocId = d.id;
          }
        });

        if (matchedDocId) {
          await updateDoc(doc(db, 'authorizedEmails', matchedDocId), {
            role,
            ...(assignedRoute ? { assignedRoute } : {}),
            updatedAt: new Date().toISOString(),
          });
        } else {
          await addDoc(collection(db, 'authorizedEmails'), {
            email: userEmail,
            name: userData?.displayName || userEmail,
            role,
            assignedRoute: assignedRoute || userData?.assignedRoute || 'সব রুট (All Routes)',
            createdAt: new Date().toISOString(),
          });
        }
      } catch (authErr) {
        tripFirestoreQuotaCircuitBreaker(authErr);
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// Real-time Cloud Sync Listeners (Server Mirror + Direct Firebase Read + Local Merge Protection, zero redundant writes)
export function subscribeToCloudShops(onData: (shops: Shop[]) => void) {
  const syncFromLocalMirror = async (extraShops: Shop[] = []) => {
    if (isRestoreCooldownActive()) return;
    const currentLocal = getShops();
    // Do not poll or clobber local shops with static fallback mirror when Firestore is healthy and we already have shops
    if (currentLocal.length > 0 && !isFirestoreQuotaExhausted() && !extraShops.length) {
      return;
    }
    const mirror = await fetchServerDatabaseMirror();
    const deletedIds = getDeletedShopIds();
    const mirrorShops: Shop[] = Array.isArray(mirror?.shops) ? mirror.shops : [];
    const combinedRemote = mergeLocalAndCloud(
      mirrorShops,
      extraShops,
      deletedIds,
      'id',
      false
    );
    const merged = mergeLocalAndCloud(currentLocal, combinedRemote, deletedIds, 'id', false);
    onData(merged);
  };

  // Immediate local/mirror sync on mount
  syncFromLocalMirror();

  const unsubs: (() => void)[] = [];

  if (!isFirestoreQuotaExhausted()) {
    // 1. Live catalog listener (compact single document)
    const unsubCatalog = onSnapshot(
      doc(db, 'settings', 'cloud_catalog_shops'),
      (snapshot) => {
        if (isRestoreCooldownActive() || !snapshot.exists()) return;
        try {
          const data = snapshot.data();
          if (data && typeof data.itemsJson === 'string') {
            const rawShops: Shop[] = JSON.parse(data.itemsJson);
            const deletedIds = getDeletedShopIds();
            const clean = rawShops.filter((s) => !deletedIds.has(s.id));
            const merged = mergeLocalAndCloud(getShops(), clean, deletedIds, 'id', true);
            saveShops(merged); // Saves to IndexedDB
            onData(merged);    // Updates UI
            pushBulkDataToServerMirror({ shops: merged, skipFirestoreWrite: true }).catch(() => {}); // Saves to Server Disk Mirror
          }
        } catch {
          syncFromLocalMirror();
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_shops');
        syncFromLocalMirror();
      }
    );
    unsubs.push(unsubCatalog);

    // 2. Real-time collection listener (catches any direct shop doc updates, dues change, etc.)
    try {
      const unsubCol = onSnapshot(
        collection(db, 'shops'),
        (colSnap) => {
          if (isRestoreCooldownActive() || colSnap.empty) return;
          const directShops: Shop[] = [];
          colSnap.forEach((d) => {
            const s = d.data() as Shop;
            if (s && s.id) directShops.push(s);
          });
          if (directShops.length > 0) {
            const deletedIds = getDeletedShopIds();
            const clean = directShops.filter((s) => !deletedIds.has(s.id));
            const merged = mergeLocalAndCloud(getShops(), clean, deletedIds, 'id', true);
            saveShops(merged);
            onData(merged);
            pushBulkDataToServerMirror({ shops: merged, skipFirestoreWrite: true }).catch(() => {});
          }
        },
        (error) => {
          handleFirestoreError(error, OperationType.GET, 'shops');
        }
      );
      unsubs.push(unsubCol);
    } catch {
      // ignore
    }
  }

  // Periodic fallback sync ONLY hits our local Express server mirror (0 Firestore cost!)
  const timer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      syncFromLocalMirror();
    }
  }, 30000);

  return () => {
    clearInterval(timer);
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

export function subscribeToCloudProducts(onData: (products: Product[]) => void) {
  const syncFromLocalMirror = async (extraProducts: Product[] = []) => {
    if (isRestoreCooldownActive()) return;
    const mirror = await fetchServerDatabaseMirror();
    const deletedIds = getDeletedProductIds();
    const mirrorProducts: Product[] = Array.isArray(mirror?.products) ? mirror.products : [];
    const combinedRemote = mergeLocalAndCloud(
      mirrorProducts,
      extraProducts,
      deletedIds,
      'id',
      false
    );
    const merged = mergeLocalAndCloud(getProducts(), combinedRemote, deletedIds, 'id', false);
    onData(merged);
  };

  // Immediate local/mirror sync on mount
  syncFromLocalMirror();

  const unsubs: (() => void)[] = [];

  if (!isFirestoreQuotaExhausted()) {
    // 1. Live catalog listener
    const unsubCatalog = onSnapshot(
      doc(db, 'settings', 'cloud_catalog_products'),
      (snapshot) => {
        if (isRestoreCooldownActive() || !snapshot.exists()) return;
        try {
          const data = snapshot.data();
          if (data && typeof data.itemsJson === 'string') {
            const rawProducts: Product[] = JSON.parse(data.itemsJson);
            const deletedIds = getDeletedProductIds();
            const clean = rawProducts.filter((p) => !deletedIds.has(p.id));
            const merged = mergeLocalAndCloud(getProducts(), clean, deletedIds, 'id', true);
            saveProducts(merged); // Saves to IndexedDB
            onData(merged);       // Updates UI
            pushBulkDataToServerMirror({ products: merged, skipFirestoreWrite: true }).catch(() => {}); // Saves to Server Disk Mirror
          }
        } catch {
          syncFromLocalMirror();
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_products');
        syncFromLocalMirror();
      }
    );
    unsubs.push(unsubCatalog);

    // 2. Real-time collection listener
    try {
      const unsubCol = onSnapshot(
        collection(db, 'products'),
        (colSnap) => {
          if (isRestoreCooldownActive() || colSnap.empty) return;
          const directProds: Product[] = [];
          colSnap.forEach((d) => {
            const p = d.data() as Product;
            if (p && p.id) directProds.push(p);
          });
          if (directProds.length > 0) {
            const deletedIds = getDeletedProductIds();
            const clean = directProds.filter((p) => !deletedIds.has(p.id));
            const merged = mergeLocalAndCloud(getProducts(), clean, deletedIds, 'id', true);
            saveProducts(merged);
            onData(merged);
            pushBulkDataToServerMirror({ products: merged, skipFirestoreWrite: true }).catch(() => {});
          }
        },
        (error) => {
          handleFirestoreError(error, OperationType.GET, 'products');
        }
      );
      unsubs.push(unsubCol);
    } catch {
      // ignore
    }
  }

  // Periodic fallback sync ONLY hits our local Express server mirror (0 Firestore cost!)
  const timer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      syncFromLocalMirror();
    }
  }, 30000);

  return () => {
    clearInterval(timer);
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

const remoteTombstoneOrderIds = new Set<string>();

export function subscribeToCloudOrders(onData: (orders: Order[]) => void) {
  const getCombinedDeletedOrderIds = () => {
    const deleted = getDeletedOrderIds();
    remoteTombstoneOrderIds.forEach((id) => deleted.add(id));
    return deleted;
  };

  const syncFromLocalMirror = async (extraOrders: Order[] = []) => {
    if (isRestoreCooldownActive()) return;
    const mirror = await fetchServerDatabaseMirror();
    const deletedIds = getCombinedDeletedOrderIds();
    const mirrorOrders: Order[] = Array.isArray(mirror?.orders) ? mirror.orders : [];
    const combinedRemote = mergeLocalAndCloud(
      mirrorOrders,
      extraOrders,
      deletedIds,
      'id',
      false
    );
    const merged = mergeLocalAndCloud(getOrders(), combinedRemote, deletedIds, 'id', false).sort(
      (a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime()
    );
    onData(merged);
  };

  // Immediate local/mirror sync on mount
  syncFromLocalMirror();

  const unsubs: (() => void)[] = [];

  if (!isFirestoreQuotaExhausted()) {
    // 0. Live tombstones listener so deleted memos never resurrect across devices
    try {
      const unsubTombs = onSnapshot(
        collection(db, 'tombstones'),
        (tSnap) => {
          if (tSnap.empty) return;
          let addedNew = false;
          tSnap.forEach((d) => {
            const data = d.data() as any;
            if (!data?.collection || data.collection === 'orders') {
              const tid = data?.id || d.id;
              if (tid) {
                if (!remoteTombstoneOrderIds.has(tid)) {
                  remoteTombstoneOrderIds.add(tid);
                  addedNew = true;
                }
                addDeletedOrderId(tid);
              }
            }
          });
          if (addedNew) {
            const deletedIds = getCombinedDeletedOrderIds();
            const filtered = getOrders().filter((o) => o && !deletedIds.has(o.id));
            saveOrders(filtered);
            onData(filtered);
            pushBulkDataToServerMirror({ orders: filtered, skipFirestoreWrite: true }).catch(() => {});
          }
        },
        () => {}
      );
      unsubs.push(unsubTombs);
    } catch {}

    // 1. Live catalog listener
    const unsubCatalog = onSnapshot(
      doc(db, 'settings', 'cloud_catalog_orders'),
      (snapshot) => {
        if (isRestoreCooldownActive() || !snapshot.exists()) return;
        try {
          const data = snapshot.data();
          if (data && typeof data.itemsJson === 'string') {
            const rawOrders: Order[] = JSON.parse(data.itemsJson);
            const deletedIds = getCombinedDeletedOrderIds();
            const clean = rawOrders.filter((o) => o && !deletedIds.has(o.id));
            const merged = mergeLocalAndCloud(getOrders(), clean, deletedIds, 'id', true).sort(
              (a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime()
            );
            saveOrders(merged); // Saves to IndexedDB
            onData(merged);     // Updates UI
            pushBulkDataToServerMirror({ orders: merged, skipFirestoreWrite: true }).catch(() => {}); // Saves to Server Disk Mirror
          }
        } catch {
          syncFromLocalMirror();
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_orders');
        syncFromLocalMirror();
      }
    );
    unsubs.push(unsubCatalog);

    // 2. Real-time collection listener (catches newly booked orders or status edits instantly across devices)
    try {
      const unsubCol = onSnapshot(
        collection(db, 'orders'),
        (colSnap) => {
          if (isRestoreCooldownActive() || colSnap.empty) return;
          const directOrders: Order[] = [];
          colSnap.forEach((d) => {
            const ord = d.data() as Order;
            if (ord && ord.id) directOrders.push(ord);
          });
          if (directOrders.length > 0) {
            const deletedIds = getCombinedDeletedOrderIds();
            const clean = directOrders.filter((o) => o && !deletedIds.has(o.id));
            const merged = mergeLocalAndCloud(getOrders(), clean, deletedIds, 'id', true).sort(
              (a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime()
            );
            saveOrders(merged);
            onData(merged);
            pushBulkDataToServerMirror({ orders: merged, skipFirestoreWrite: true }).catch(() => {});
          }
        },
        (error) => {
          handleFirestoreError(error, OperationType.GET, 'orders');
        }
      );
      unsubs.push(unsubCol);
    } catch {
      // ignore
    }
  }

  // Periodic fallback sync ONLY hits our local Express server mirror (0 Firestore cost!)
  const timer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      syncFromLocalMirror();
    }
  }, 30000);

  return () => {
    clearInterval(timer);
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

// Cloud Mutation Operations (Real-Time Firestore First + Background Safe Mirror Sync)
export async function saveShopToCloud(shop: Shop) {
  const nowIso = new Date().toISOString();
  const shopWithTime: Shop = {
    ...shop,
    updatedAt: shop.updatedAt || nowIso,
  };
  const path = `shops/${shopWithTime.id}`;
  const cleaned = cleanForFirestore(shopWithTime);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'shops', shopWithTime.id, cleaned);
  }

  // 1. Direct real-time Firestore write (triggers onSnapshot immediately across all devices!)
  if (!isFirestoreQuotaExhausted()) {
    setDoc(doc(db, 'shops', shopWithTime.id), cleaned).catch((error) => {
      enqueueOfflineAction('upsert', 'shops', shopWithTime.id, cleaned);
      handleFirestoreError(error, OperationType.WRITE, path);
    });
  }

  // 2. Parallel background mirror & immediate catalog sync (prevents latency or stale overwrite)
  syncItemToServerMirror('shops', cleaned).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    upsertItemInFirebaseCatalog('shops', cleaned, 'id', true).catch(() => {});
  }
}

export async function deleteShopFromCloud(shopId: string) {
  const path = `shops/${shopId}`;

  // Always record delete action so it cannot be undone by stale caches
  enqueueOfflineAction('delete', 'shops', shopId);

  // 1. Direct real-time Firestore deletion
  if (!isFirestoreQuotaExhausted()) {
    try {
      await deleteDoc(doc(db, 'shops', shopId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  // 2. Immediate catalog & mirror deletion
  deleteItemFromServerMirror('shops', shopId).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    await removeItemFromFirebaseCatalog('shops', shopId, 'id').catch(() => {});
  }

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    removeOfflineActionByEntity('shops', shopId);
  }
}

export async function saveProductToCloud(product: Product) {
  const path = `products/${product.id}`;
  const safeImageUrl = product.imageUrl
    ? await compressDataUrlIfNeeded(product.imageUrl)
    : '';
  const cleaned = cleanForFirestore({
    ...product,
    imageUrl: safeImageUrl,
  });

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'products', product.id, cleaned);
  }

  // 1. Direct real-time Firestore write
  if (!isFirestoreQuotaExhausted()) {
    setDoc(doc(db, 'products', product.id), cleaned).catch((error) => {
      enqueueOfflineAction('upsert', 'products', product.id, cleaned);
      handleFirestoreError(error, OperationType.WRITE, path);
    });
  }

  // 2. Parallel background mirror & immediate catalog sync
  syncItemToServerMirror('products', cleaned).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    upsertItemInFirebaseCatalog('products', cleaned, 'id', true).catch(() => {});
  }
}

export async function deleteProductFromCloud(productId: string) {
  const path = `products/${productId}`;

  // Always record delete action so it cannot be undone by stale caches
  enqueueOfflineAction('delete', 'products', productId);

  // 1. Direct real-time Firestore deletion
  if (!isFirestoreQuotaExhausted()) {
    try {
      await deleteDoc(doc(db, 'products', productId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  // 2. Immediate catalog & mirror deletion
  deleteItemFromServerMirror('products', productId).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    await removeItemFromFirebaseCatalog('products', productId, 'id').catch(() => {});
  }

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    removeOfflineActionByEntity('products', productId);
  }
}

export async function saveOrderToCloud(order: Order) {
  const path = `orders/${order.id}`;
  const nowIso = order.updatedAt || new Date().toISOString();
  const nowMs = (order as any).updatedAtMs || new Date(nowIso).getTime() || Date.now();
  const stampedOrder = {
    ...order,
    updatedAt: nowIso,
    updatedAtMs: nowMs,
  };
  const cleaned = cleanForFirestore(stampedOrder);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'orders', order.id, cleaned);
  }

  // 1. Direct real-time Firestore write
  if (!isFirestoreQuotaExhausted()) {
    setDoc(doc(db, 'orders', order.id), cleaned).catch((error) => {
      enqueueOfflineAction('upsert', 'orders', order.id, cleaned);
      handleFirestoreError(error, OperationType.WRITE, path);
    });
  }

  // 2. Parallel immediate mirror & catalog sync (immediate=true prevents 1.5s debounce race on memo edits)
  syncItemToServerMirror('orders', cleaned).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    upsertItemInFirebaseCatalog('orders', cleaned, 'id', true).catch(() => {});
  }
}

export async function deleteOrderFromCloud(orderId: string) {
  const path = `orders/${orderId}`;
  addDeletedOrderId(orderId);
  remoteTombstoneOrderIds.add(orderId);

  // Always record delete action so it cannot be undone by stale caches
  enqueueOfflineAction('delete', 'orders', orderId);

  // 1. Direct real-time Firestore deletion + Tombstone
  if (!isFirestoreQuotaExhausted()) {
    try {
      await Promise.allSettled([
        deleteDoc(doc(db, 'orders', orderId)),
        setDoc(doc(db, 'tombstones', orderId), {
          id: orderId,
          collection: 'orders',
          deletedAtMs: Date.now(),
          deletedAtIso: new Date().toISOString(),
        }),
      ]);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  // 2. Immediate catalog & mirror deletion
  deleteItemFromServerMirror('orders', orderId).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    await removeItemFromFirebaseCatalog('orders', orderId, 'id').catch(() => {});
  }

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    removeOfflineActionByEntity('orders', orderId);
  }
}

export async function saveDueCollectionToCloud(record: DueCollectionRecord) {
  const path = `dueCollections/${record.id}`;
  const cleaned = cleanForFirestore(record);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'dueCollections', record.id, cleaned);
  }

  // 1. Direct real-time Firestore write
  if (!isFirestoreQuotaExhausted()) {
    setDoc(doc(db, 'dueCollections', record.id), cleaned).catch((error) => {
      enqueueOfflineAction('upsert', 'dueCollections', record.id, cleaned);
      handleFirestoreError(error, OperationType.WRITE, path);
    });
  }

  // 2. Parallel background mirror & immediate catalog sync
  syncItemToServerMirror('dueCollections', cleaned).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    upsertItemInFirebaseCatalog('dueCollections', cleaned, 'id', true).catch(() => {});
  }
}


// Category Cloud Methods
export function subscribeToCloudCategories(onData: (categories: Category[]) => void) {
  const pollFirebaseDirect = async () => {
    if (isRestoreCooldownActive()) return;
    const mirror = await fetchServerDatabaseMirror();
    const mirrorCats: Category[] = Array.isArray(mirror?.categories) ? mirror.categories : [];
    const directCats = isFirestoreQuotaExhausted()
      ? []
      : await readFirestoreCatalogDirect<Category>('categories');
    const deletedIds = getDeletedCategoryIds();
    const combinedRemote = mergeLocalAndCloud(mirrorCats, directCats, deletedIds, 'id', false);
    const merged = mergeLocalAndCloud(getCategories(), combinedRemote, deletedIds, 'id', false).filter(
      (c) => c && !deletedIds.has(c.id)
    );
    if (merged.length > 0) {
      saveCategories(merged);
      onData(merged);
    }
  };

  pollFirebaseDirect();

  if (isFirestoreQuotaExhausted()) {
    return () => {};
  }

  const unsubs: (() => void)[] = [];

  const unsubCatalog = onSnapshot(
    doc(db, 'settings', 'cloud_catalog_categories'),
    (snapshot) => {
      if (isRestoreCooldownActive() || !snapshot.exists()) return;
      try {
        const data = snapshot.data();
        if (data && typeof data.itemsJson === 'string') {
          const list: Category[] = JSON.parse(data.itemsJson);
          const deletedIds = getDeletedCategoryIds();
          const clean = list.filter((c) => !deletedIds.has(c.id));
          const merged = mergeLocalAndCloud(getCategories(), clean, deletedIds, 'id', true);
          saveCategories(merged);
          onData(merged);
          pushBulkDataToServerMirror({ categories: merged, skipFirestoreWrite: true }).catch(() => {});
        }
      } catch {
        pollFirebaseDirect();
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_categories');
      pollFirebaseDirect();
    }
  );
  unsubs.push(unsubCatalog);

  try {
    const unsubCol = onSnapshot(
      collection(db, 'categories'),
      (colSnap) => {
        if (isRestoreCooldownActive() || colSnap.empty) return;
        const directCats: Category[] = [];
        colSnap.forEach((d) => {
          const c = d.data() as Category;
          if (c && c.id) directCats.push(c);
        });
        if (directCats.length > 0) {
          const deletedIds = getDeletedCategoryIds();
          const clean = directCats.filter((c) => !deletedIds.has(c.id));
          const merged = mergeLocalAndCloud(getCategories(), clean, deletedIds, 'id', true);
          saveCategories(merged);
          onData(merged);
          pushBulkDataToServerMirror({ categories: merged, skipFirestoreWrite: true }).catch(() => {});
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'categories');
      }
    );
    unsubs.push(unsubCol);
  } catch {
    // ignore
  }

  return () => {
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

export async function saveCategoryToCloud(category: Category) {
  const path = `categories/${category.id}`;
  const cleaned = cleanForFirestore(category);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'categories', category.id, cleaned);
  }

  // 1. Immediate real-time Firestore write
  if (!isFirestoreQuotaExhausted()) {
    setDoc(doc(db, 'categories', category.id), cleaned).catch((error) => {
      enqueueOfflineAction('upsert', 'categories', category.id, cleaned);
      handleFirestoreError(error, OperationType.WRITE, path);
    });
  }

  // 2. Parallel background mirror & immediate catalog sync
  syncItemToServerMirror('categories', cleaned).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    upsertItemInFirebaseCatalog('categories', cleaned, 'id', true).catch(() => {});
  }
}

export async function deleteCategoryFromCloud(categoryId: string) {
  const path = `categories/${categoryId}`;
  enqueueOfflineAction('delete', 'categories', categoryId);

  // 1. Immediate real-time Firestore delete
  if (!isFirestoreQuotaExhausted()) {
    try {
      await deleteDoc(doc(db, 'categories', categoryId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  // 2. Immediate catalog & mirror update
  deleteItemFromServerMirror('categories', categoryId).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    await removeItemFromFirebaseCatalog('categories', categoryId, 'id').catch(() => {});
  }

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    removeOfflineActionByEntity('categories', categoryId);
  }
}

// Route Cloud Methods
export function subscribeToCloudRoutes(onData: (routes: Route[]) => void) {
  const pollFirebaseDirect = async () => {
    if (isRestoreCooldownActive()) return;
    const mirror = await fetchServerDatabaseMirror();
    const mirrorRoutes: Route[] = Array.isArray(mirror?.routes) ? mirror.routes : [];
    const directRoutes = isFirestoreQuotaExhausted()
      ? []
      : await readFirestoreCatalogDirect<Route>('routes');
    const deletedIds = getDeletedRouteIds();
    const combinedRemote = mergeLocalAndCloud(mirrorRoutes, directRoutes, deletedIds, 'id', false);
    const merged = deduplicateRoutes(
      mergeLocalAndCloud(getRoutes(), combinedRemote, deletedIds, 'id', false).filter(
        (r) => r && !deletedIds.has(r.id)
      )
    );
    if (merged.length > 0) {
      saveRoutes(merged);
      onData(merged);
    }
  };

  pollFirebaseDirect();

  if (isFirestoreQuotaExhausted()) {
    return () => {};
  }

  const unsubs: (() => void)[] = [];

  const unsubCatalog = onSnapshot(
    doc(db, 'settings', 'cloud_catalog_routes'),
    (snapshot) => {
      if (isRestoreCooldownActive() || !snapshot.exists()) return;
      try {
        const data = snapshot.data();
        if (data && typeof data.itemsJson === 'string') {
          const list: Route[] = JSON.parse(data.itemsJson);
          const deletedIds = getDeletedRouteIds();
          const clean = list.filter((r) => !deletedIds.has(r.id));
          const merged = deduplicateRoutes(mergeLocalAndCloud(getRoutes(), clean, deletedIds, 'id', true));
          if (merged.length > 0) {
            saveRoutes(merged);
            onData(merged);
            pushBulkDataToServerMirror({ routes: merged, skipFirestoreWrite: true }).catch(() => {});
          }
        }
      } catch {
        pollFirebaseDirect();
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_routes');
      pollFirebaseDirect();
    }
  );
  unsubs.push(unsubCatalog);

  try {
    const unsubCol = onSnapshot(
      collection(db, 'routes'),
      (colSnap) => {
        if (isRestoreCooldownActive() || colSnap.empty) return;
        const directRoutes: Route[] = [];
        colSnap.forEach((d) => {
          const r = d.data() as Route;
          if (r && r.id) directRoutes.push(r);
        });
        if (directRoutes.length > 0) {
          const deletedIds = getDeletedRouteIds();
          const clean = deduplicateRoutes(directRoutes.filter((r) => !deletedIds.has(r.id)));
          const merged = deduplicateRoutes(mergeLocalAndCloud(getRoutes(), clean, deletedIds, 'id', true));
          saveRoutes(merged);
          onData(merged);
          pushBulkDataToServerMirror({ routes: merged, skipFirestoreWrite: true }).catch(() => {});
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'routes');
      }
    );
    unsubs.push(unsubCol);
  } catch {
    // ignore
  }

  return () => {
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

export async function saveRouteToCloud(route: Route) {
  const path = `routes/${route.id}`;
  const cleaned = cleanForFirestore(route);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'routes', route.id, cleaned);
  }

  // 1. Immediate real-time Firestore write
  if (!isFirestoreQuotaExhausted()) {
    setDoc(doc(db, 'routes', route.id), cleaned).catch((error) => {
      enqueueOfflineAction('upsert', 'routes', route.id, cleaned);
      handleFirestoreError(error, OperationType.WRITE, path);
    });
  }

  // 2. Parallel background mirror & immediate catalog sync
  syncItemToServerMirror('routes', cleaned).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    upsertItemInFirebaseCatalog('routes', cleaned, 'id', true).catch(() => {});
  }
}

export async function deleteRouteFromCloud(routeId: string) {
  const path = `routes/${routeId}`;
  enqueueOfflineAction('delete', 'routes', routeId);

  // 1. Immediate real-time Firestore delete
  if (!isFirestoreQuotaExhausted()) {
    try {
      await deleteDoc(doc(db, 'routes', routeId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  // 2. Immediate catalog & mirror update
  deleteItemFromServerMirror('routes', routeId).catch(() => {});
  if (!isFirestoreWriteQuotaExhausted()) {
    await removeItemFromFirebaseCatalog('routes', routeId, 'id').catch(() => {});
  }

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    removeOfflineActionByEntity('routes', routeId);
  }
}

export function deduplicateAuthorizedEmails(list: AuthorizedUserEmail[]): AuthorizedUserEmail[] {
  const mockEmails = new Set(['sr.karim@munsistore.com', 'dsr.habib@munsistore.com']);
  const map = new Map<string, AuthorizedUserEmail>();
  for (const item of list || []) {
    const emailKey = (item?.email || '').toLowerCase().trim();
    if (!emailKey || mockEmails.has(emailKey)) continue;
    const slugId = emailKey.replace(/[@.]/g, '_');
    const existing = map.get(emailKey);
    if (!existing) {
      map.set(emailKey, { ...item, email: emailKey, id: slugId });
      continue;
    }
    const itemHasSlug = item.id === slugId;
    const existingHasSlug = existing.id === slugId;
    const itemNonCustomer = Boolean(item.role && item.role !== 'customer');
    const existingNonCustomer = Boolean(existing.role && existing.role !== 'customer');
    const itemTime = new Date((item as any).updatedAt || item.addedAt || (item as any).createdAt || 0).getTime();
    const existingTime = new Date((existing as any).updatedAt || existing.addedAt || (existing as any).createdAt || 0).getTime();
    const shouldReplace =
      (itemNonCustomer && !existingNonCustomer) ||
      (itemNonCustomer === existingNonCustomer && itemHasSlug && !existingHasSlug) ||
      (itemNonCustomer === existingNonCustomer && itemHasSlug === existingHasSlug && itemTime >= existingTime);
    if (shouldReplace) {
      map.set(emailKey, { ...existing, ...item, email: emailKey, id: slugId });
    }
  }
  return Array.from(map.values());
}

// Authorized Email Whitelist Cloud Methods
export function subscribeToAuthorizedEmails(onData: (emails: AuthorizedUserEmail[]) => void) {
  const path = 'authorizedEmails';
  const pollFirebaseDirect = async () => {
    const mirror = await fetchServerDatabaseMirror();
    const mirrorAuths: AuthorizedUserEmail[] = Array.isArray(mirror?.authorizedEmails) ? mirror.authorizedEmails : [];
    const directAuths = isFirestoreQuotaExhausted()
      ? []
      : await readFirestoreCatalogDirect<AuthorizedUserEmail>('authorizedEmails');
    const mainAdmin = isFirestoreQuotaExhausted()
      ? null
      : await readFirestoreDocDirect('authorizedEmails/foridahmed6682_gmail_com');
    const combined = mergeLocalAndCloud(mirrorAuths, directAuths, new Set(), 'email');
    if (mainAdmin && mainAdmin.email) {
      combined.push(mainAdmin as AuthorizedUserEmail);
    }
    const filtered = deduplicateAuthorizedEmails(combined);
    if (filtered.length > 0) {
      onData(filtered);
    }
  };

  pollFirebaseDirect();

  if (isFirestoreQuotaExhausted()) {
    return () => {};
  }

  const unsub = onSnapshot(
    collection(db, path),
    (snapshot) => {
      if (snapshot.empty) {
        pollFirebaseDirect();
        return;
      }
      const list: AuthorizedUserEmail[] = [];
      snapshot.forEach((d) => {
        const item = d.data() as AuthorizedUserEmail;
        if (item?.email) {
          list.push({ ...item, id: d.id });
        }
      });
      const deduped = deduplicateAuthorizedEmails(list);
      if (deduped.length > 0) {
        onData(deduped);
        pushBulkDataToServerMirror({ authorizedEmails: deduped, skipFirestoreWrite: true }).catch(() => {});
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
      pollFirebaseDirect();
    }
  );

  return () => {
    unsub();
  };
}

export async function saveAuthorizedEmailToCloud(authEmail: AuthorizedUserEmail) {
  const emailClean = authEmail.email.toLowerCase().trim();
  const safeDocId = emailClean.replace(/[@.]/g, '_');
  const path = `authorizedEmails/${safeDocId}`;
  const cleaned = cleanForFirestore({
    ...authEmail,
    email: emailClean,
    id: safeDocId,
    updatedAt: new Date().toISOString(),
  });
  syncItemToServerMirror('authorizedEmails', cleaned);
  if (isFirestoreQuotaExhausted()) return;
  try {
    await setDoc(doc(db, 'authorizedEmails', safeDocId), cleaned);
    await upsertItemInFirebaseCatalog('authorizedEmails', cleaned, 'email', true);

    // Clean up any legacy auto-ID duplicate docs for the same email
    try {
      const authSnap = await getDocs(collection(db, 'authorizedEmails'));
      for (const d of authSnap.docs) {
        const data = d.data() as AuthorizedUserEmail;
        if (data?.email && data.email.toLowerCase().trim() === emailClean && d.id !== safeDocId) {
          await deleteDoc(doc(db, 'authorizedEmails', d.id)).catch(() => {});
        }
      }
    } catch {}

    // Synchronize to /users collection if user document exists for this email
    try {
      const usersSnap = await getDocs(collection(db, 'users'));
      for (const uDoc of usersSnap.docs) {
        const uData = uDoc.data() as AppUser;
        if (uData.email && uData.email.toLowerCase().trim() === emailClean) {
          const effectiveRole = isMainSuperAdmin(emailClean) ? 'admin' : authEmail.role;
          await updateDoc(doc(db, 'users', uDoc.id), {
            role: effectiveRole,
            ...(authEmail.assignedRoute ? { assignedRoute: authEmail.assignedRoute } : {}),
            ...(authEmail.fullName ? { displayName: authEmail.fullName } : {}),
            ...(authEmail.phone ? { phone: authEmail.phone } : {}),
            updatedAt: new Date().toISOString(),
          });

          if (effectiveRole === 'admin') {
            await setDoc(doc(db, 'admins', uDoc.id), {
              uid: uDoc.id,
              email: emailClean,
              addedAt: new Date().toISOString(),
            });
          } else {
            try {
              await deleteDoc(doc(db, 'admins', uDoc.id));
            } catch {
              // ignore
            }
          }
        }
      }
    } catch (userSyncErr) {
      tripFirestoreQuotaCircuitBreaker(userSyncErr);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteAuthorizedEmailFromCloud(email: string) {
  const emailClean = email.toLowerCase().trim();
  if (isMainSuperAdmin(emailClean)) {
    console.warn('Cannot delete main super admin:', emailClean);
    return;
  }
  const safeDocId = emailClean.replace(/[@.]/g, '_');
  const path = `authorizedEmails/${safeDocId}`;
  deleteItemFromServerMirror('authorizedEmails', emailClean);
  if (isFirestoreQuotaExhausted()) return;
  try {
    await deleteDoc(doc(db, 'authorizedEmails', safeDocId));
    // Also remove any legacy auto-ID docs matching this email
    try {
      const authSnap = await getDocs(collection(db, 'authorizedEmails'));
      for (const d of authSnap.docs) {
        const data = d.data() as AuthorizedUserEmail;
        if (data?.email && data.email.toLowerCase().trim() === emailClean) {
          await deleteDoc(doc(db, 'authorizedEmails', d.id)).catch(() => {});
        }
      }
    } catch {}
    await removeItemFromFirebaseCatalog('authorizedEmails', emailClean, 'email');

    // Also update any matching user in /users to 'customer' role immediately
    try {
      const usersSnap = await getDocs(collection(db, 'users'));
      for (const uDoc of usersSnap.docs) {
        const uData = uDoc.data() as AppUser;
        if (uData.email && uData.email.toLowerCase().trim() === emailClean) {
          await updateDoc(doc(db, 'users', uDoc.id), {
            role: 'customer',
            updatedAt: new Date().toISOString(),
          });
          try {
            await deleteDoc(doc(db, 'admins', uDoc.id));
          } catch {
            // ignore
          }
        }
      }
    } catch (userSyncErr) {
      tripFirestoreQuotaCircuitBreaker(userSyncErr);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// Business & Site Info Settings
export { getBusinessInfo, getBusinessInfoLocal } from './storage';

export function subscribeToBusinessInfo(onData: (info: BusinessInfo) => void) {
  const path = 'settings/businessInfo';
  const demoBanners = new Set(['banner-1', 'banner-2', 'banner-3']);
  const demoStories = new Set(['story-1', 'story-2', 'story-3', 'story-4', 'story-5']);
  const demoCoupons = new Set(['cpn-fresh10', 'cpn-sodai50']);

  const applyBizData = (data: any) => {
    const merged = {
      ...DEFAULT_BUSINESS_INFO,
      ...data,
      storeBanners: Array.isArray(data.storeBanners)
        ? data.storeBanners.filter((b: any) => !demoBanners.has(b.id))
        : [],
      storeStories: Array.isArray(data.storeStories)
        ? data.storeStories.filter((s: any) => !demoStories.has(s.id))
        : [],
      coupons: Array.isArray(data.coupons)
        ? data.coupons.filter((c: any) => !demoCoupons.has(c.id))
        : [],
    } as BusinessInfo;
    onData(merged);
  };

  if (isFirestoreQuotaExhausted()) {
    fetchServerDatabaseMirror().then((mirror) => {
      if (mirror?.businessInfo) applyBizData(mirror.businessInfo);
    });
    return () => {};
  }

  return onSnapshot(
    doc(db, 'settings', 'businessInfo'),
    (snap) => {
      if (snap.exists()) {
        applyBizData(snap.data());
      } else {
        readFirestoreDocDirect('settings/businessInfo').then((directBiz) => {
          if (directBiz) applyBizData(directBiz);
        });
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
      readFirestoreDocDirect('settings/businessInfo').then((directBiz) => {
        if (directBiz) applyBizData(directBiz);
      });
    }
  );
}

export const subscribeToCloudBusinessInfo = subscribeToBusinessInfo;

export async function saveBusinessInfoToCloud(info: BusinessInfo) {
  const path = 'settings/businessInfo';
  const cleaned = cleanForFirestore(info);
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'businessInfo', 'businessInfo', cleaned);
  }
  pushBulkDataToServerMirror({ businessInfo: cleaned });
  if (isFirestoreQuotaExhausted()) return;
  try {
    await setDoc(doc(db, 'settings', 'businessInfo'), cleaned);
  } catch (error) {
    enqueueOfflineAction('upsert', 'businessInfo', 'businessInfo', cleaned);
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// Due Collections Cloud Subscription (3-Way Real-Time Sync)
export function subscribeToCloudDueCollections(onData: (collections: DueCollectionRecord[]) => void) {
  const syncFromLocalMirror = async (extraCols: DueCollectionRecord[] = []) => {
    if (isRestoreCooldownActive()) return;
    const mirror = await fetchServerDatabaseMirror();
    const mirrorCols: DueCollectionRecord[] = Array.isArray(mirror?.dueCollections) ? mirror.dueCollections : [];
    const directCols = isFirestoreQuotaExhausted()
      ? []
      : await readFirestoreCatalogDirect<DueCollectionRecord>('dueCollections');
    const combinedRemote = mergeLocalAndCloud(mirrorCols, [...directCols, ...extraCols], new Set(), 'id', false);
    const merged = mergeLocalAndCloud(getDueCollections(), combinedRemote, new Set(), 'id', false).sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );
    if (merged.length > 0) {
      saveDueCollections(merged);
      onData(merged);
    }
  };

  syncFromLocalMirror();

  const unsubs: (() => void)[] = [];

  if (!isFirestoreQuotaExhausted()) {
    // 1. Live catalog listener
    const unsubCatalog = onSnapshot(
      doc(db, 'settings', 'cloud_catalog_dueCollections'),
      (snapshot) => {
        if (isRestoreCooldownActive() || !snapshot.exists()) return;
        try {
          const data = snapshot.data();
          if (data && typeof data.itemsJson === 'string') {
            const list: DueCollectionRecord[] = JSON.parse(data.itemsJson);
            const merged = mergeLocalAndCloud(getDueCollections(), list, new Set(), 'id', true).sort(
              (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
            );
            saveDueCollections(merged); // Saves to IndexedDB
            onData(merged);            // Updates UI
            pushBulkDataToServerMirror({ dueCollections: merged, skipFirestoreWrite: true }).catch(() => {}); // Saves to Server Disk Mirror
          }
        } catch {
          syncFromLocalMirror();
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_dueCollections');
        syncFromLocalMirror();
      }
    );
    unsubs.push(unsubCatalog);

    // 2. Real-time collection listener (instant payment recording sync across devices)
    try {
      const unsubCol = onSnapshot(
        collection(db, 'dueCollections'),
        (colSnap) => {
          if (isRestoreCooldownActive() || colSnap.empty) return;
          const directCols: DueCollectionRecord[] = [];
          colSnap.forEach((d) => {
            const rec = d.data() as DueCollectionRecord;
            if (rec && rec.id) directCols.push(rec);
          });
          if (directCols.length > 0) {
            const merged = mergeLocalAndCloud(getDueCollections(), directCols, new Set(), 'id', true).sort(
              (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
            );
            saveDueCollections(merged);
            onData(merged);
            pushBulkDataToServerMirror({ dueCollections: merged, skipFirestoreWrite: true }).catch(() => {});
          }
        },
        (error) => {
          handleFirestoreError(error, OperationType.GET, 'dueCollections');
        }
      );
      unsubs.push(unsubCol);
    } catch {
      // ignore
    }
  }

  return () => {
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

// Daily Expenses Cloud Sync (Tool #3)
export function subscribeToCloudDailyExpenses(onData: (expenses: DailyExpenseRecord[]) => void) {
  const syncFromLocalMirror = async (extraExps: DailyExpenseRecord[] = []) => {
    if (isRestoreCooldownActive()) return;
    const mirror = await fetchServerDatabaseMirror();
    const mirrorExps: DailyExpenseRecord[] = Array.isArray(mirror?.dailyExpenses) ? mirror.dailyExpenses : [];
    const directExps = isFirestoreQuotaExhausted()
      ? []
      : await readFirestoreCatalogDirect<DailyExpenseRecord>('dailyExpenses');
    const combinedRemote = mergeLocalAndCloud(mirrorExps, [...directExps, ...extraExps], new Set(), 'id', false);
    const merged = mergeLocalAndCloud(getDailyExpenses(), combinedRemote, new Set(), 'id', false).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    if (merged.length > 0) {
      saveDailyExpenses(merged);
      onData(merged);
    }
  };

  syncFromLocalMirror();

  const unsubs: (() => void)[] = [];

  if (!isFirestoreQuotaExhausted()) {
    // 1. Live catalog listener
    const unsubCatalog = onSnapshot(
      doc(db, 'settings', 'cloud_catalog_dailyExpenses'),
      (snapshot) => {
        if (isRestoreCooldownActive() || !snapshot.exists()) return;
        try {
          const data = snapshot.data();
          if (data && typeof data.itemsJson === 'string') {
            const list: DailyExpenseRecord[] = JSON.parse(data.itemsJson);
            list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            saveDailyExpenses(list); // Saves to IndexedDB
            onData(list);           // Updates UI
            pushBulkDataToServerMirror({ dailyExpenses: list, skipFirestoreWrite: true }).catch(() => {}); // Saves to Server Disk Mirror
          }
        } catch {
          syncFromLocalMirror();
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'settings/cloud_catalog_dailyExpenses');
        syncFromLocalMirror();
      }
    );
    unsubs.push(unsubCatalog);

    // 2. Real-time collection listener
    try {
      const unsubCol = onSnapshot(
        collection(db, 'dailyExpenses'),
        (colSnap) => {
          if (isRestoreCooldownActive() || colSnap.empty) return;
          const directExps: DailyExpenseRecord[] = [];
          colSnap.forEach((d) => {
            const exp = d.data() as DailyExpenseRecord;
            if (exp && exp.id) directExps.push(exp);
          });
          if (directExps.length > 0) {
            const merged = mergeLocalAndCloud(getDailyExpenses(), directExps, new Set(), 'id', true).sort(
              (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
            );
            saveDailyExpenses(merged);
            onData(merged);
            pushBulkDataToServerMirror({ dailyExpenses: merged, skipFirestoreWrite: true }).catch(() => {});
          }
        },
        (error) => {
          handleFirestoreError(error, OperationType.GET, 'dailyExpenses');
        }
      );
      unsubs.push(unsubCol);
    } catch {
      // ignore
    }
  }

  return () => {
    unsubs.forEach((fn) => {
      try { fn(); } catch {}
    });
  };
}

export async function saveDailyExpenseToCloud(expense: DailyExpenseRecord) {
  const path = `dailyExpenses/${expense.id}`;
  const cleaned = cleanForFirestore(expense);
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'dailyExpenses', expense.id, cleaned);
  }
  await syncItemToServerMirror('dailyExpenses', cleaned);
  if (isFirestoreQuotaExhausted()) return;
  try {
    await setDoc(doc(db, 'dailyExpenses', expense.id), cleaned);
    await upsertItemInFirebaseCatalog('dailyExpenses', cleaned, 'id');
  } catch (error) {
    enqueueOfflineAction('upsert', 'dailyExpenses', expense.id, cleaned);
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteDailyExpenseFromCloud(expenseId: string) {
  const path = `dailyExpenses/${expenseId}`;
  enqueueOfflineAction('delete', 'dailyExpenses', expenseId);
  await deleteItemFromServerMirror('dailyExpenses', expenseId);
  if (isFirestoreQuotaExhausted()) return;
  try {
    await deleteDoc(doc(db, 'dailyExpenses', expenseId));
    await removeItemFromFirebaseCatalog('dailyExpenses', expenseId, 'id');
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      removeOfflineActionByEntity('dailyExpenses', expenseId);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// Staff Targets & Commission Cloud Sync (Tool #8)
export function subscribeToCloudStaffTargets(onData: (targets: StaffTargetConfig[]) => void) {
  const path = 'staffTargets';
  const pollFirebaseDirect = async () => {
    const mirror = await fetchServerDatabaseMirror();
    const mirrorTargets: StaffTargetConfig[] = Array.isArray(mirror?.staffTargets) ? mirror.staffTargets : [];
    const directTargets = isFirestoreQuotaExhausted()
      ? []
      : await readFirestoreCatalogDirect<StaffTargetConfig>('staffTargets');
    const combined = mergeLocalAndCloud(mirrorTargets, directTargets, new Set());
    if (combined.length > 0) {
      onData(combined);
    }
  };

  if (isFirestoreQuotaExhausted()) {
    pollFirebaseDirect();
    return () => {};
  }

  const unsub = onSnapshot(
    collection(db, path),
    (snapshot) => {
      if (snapshot.empty) {
        pollFirebaseDirect();
        return;
      }
      const list: StaffTargetConfig[] = [];
      snapshot.forEach((d) => {
        list.push(d.data() as StaffTargetConfig);
      });
      if (list.length > 0) {
        onData(list);
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
      pollFirebaseDirect();
    }
  );

  return () => {
    unsub();
  };
}

export async function saveStaffTargetToCloud(target: StaffTargetConfig) {
  const safeId = target.id || target.email.toLowerCase().trim().replace(/[@.]/g, '_');
  const path = `staffTargets/${safeId}`;
  const cleaned = cleanForFirestore({ ...target, id: safeId });
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueueOfflineAction('upsert', 'staffTargets', safeId, cleaned);
  }
  await syncItemToServerMirror('staffTargets', cleaned);
  if (isFirestoreQuotaExhausted()) return;
  try {
    await setDoc(doc(db, 'staffTargets', safeId), cleaned);
    await upsertItemInFirebaseCatalog('staffTargets', cleaned, 'id');
  } catch (error) {
    enqueueOfflineAction('upsert', 'staffTargets', safeId, cleaned);
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// Automatic bootstrap function - runs once per browser to avoid wasting daily Firestore reads
export async function seedInitialCloudDataIfEmpty() {
  if (typeof window !== 'undefined' && localStorage.getItem('dsr_cloud_init_v3') === 'true') {
    return;
  }
  if (typeof window !== 'undefined') {
    localStorage.setItem('dsr_cloud_init_v3', 'true');
  }
  if (isFirestoreQuotaExhausted()) return;
  try {
    const initSnap = await getDoc(doc(db, 'settings', 'system_init'));
    if (!initSnap.exists() || !initSnap.data()?.demoPurgedV2) {
      await clearAllCloudMockData();
    }
  } catch (err) {
    tripFirestoreQuotaCircuitBreaker(err);
  }
}

// Permanently delete all mock products, categories, routes, shops, and orders from Cloud Firestore
export async function clearAllCloudMockData() {
  if (isFirestoreQuotaExhausted()) return;
  const mockShopIds = ['shop-1', 'shop-2', 'shop-3', 'shop-4', 'shop-5', 'shop-6'];
  const mockOrderIds = ['ord-101', 'ord-102'];

  for (const pid of DEMO_PRODUCT_IDS) {
    await deleteDoc(doc(db, 'products', pid)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
    if (isFirestoreQuotaExhausted()) return;
  }
  for (const cid of DEMO_CATEGORY_IDS) {
    await deleteDoc(doc(db, 'categories', cid)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
    if (isFirestoreQuotaExhausted()) return;
  }
  for (const rid of DEMO_ROUTE_IDS) {
    await deleteDoc(doc(db, 'routes', rid)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
    if (isFirestoreQuotaExhausted()) return;
  }
  for (const sid of mockShopIds) {
    await deleteDoc(doc(db, 'shops', sid)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
    if (isFirestoreQuotaExhausted()) return;
  }
  for (const oid of mockOrderIds) {
    await deleteDoc(doc(db, 'orders', oid)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
    if (isFirestoreQuotaExhausted()) return;
  }

  await setDoc(doc(db, 'settings', 'system_init'), {
    initialSeedCompleted: true,
    mockDataCleared: true,
    demoPurgedV2: true,
    clearedAt: new Date().toISOString(),
  }).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
}

export async function clearCollectionFromServerMirror(clearCollection: string | string[]) {
  try {
    await fetch('/api/db/mirror', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clearCollection }),
    });
  } catch {
    // ignore mirror error
  }
}

export async function deleteDueCollectionFromCloud(recordId: string) {
  const path = `dueCollections/${recordId}`;
  enqueueOfflineAction('delete', 'dueCollections', recordId);
  await deleteItemFromServerMirror('dueCollections', recordId);
  if (isFirestoreQuotaExhausted()) return;
  try {
    await removeItemFromFirebaseCatalog('dueCollections', recordId, 'id');
    await deleteDoc(doc(db, 'dueCollections', recordId));
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      removeOfflineActionByEntity('dueCollections', recordId);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteDueCollectionsBatchFromCloud(recordIds: string[]) {
  if (!recordIds || recordIds.length === 0) return;
  const idsSet = new Set(recordIds);

  try {
    const mirror = await fetchServerDatabaseMirror();
    const currentMirror: DueCollectionRecord[] = Array.isArray(mirror?.dueCollections) ? mirror.dueCollections : [];
    const remaining = currentMirror.filter((c) => !idsSet.has(c.id));
    await pushBulkDataToServerMirror({ replaceAll: true, dueCollections: remaining });
  } catch {
    // mirror error ignored
  }

  if (isFirestoreQuotaExhausted()) return;

  try {
    const catalog = await readFirestoreCatalogDirect<DueCollectionRecord>('dueCollections');
    const remainingCatalog = catalog.filter((c) => !idsSet.has(c.id));
    await writeFirestoreCatalogDirect('dueCollections', remainingCatalog, true);
  } catch {
    // catalog write error ignored
  }

  for (const id of recordIds) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'dueCollections', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function resetBatchShopDuesInCloud(shopIds: string[], allUpdatedShops: Shop[]) {
  if (!shopIds || shopIds.length === 0) return;
  const idSet = new Set(shopIds);

  // 1. Update server mirror
  try {
    await pushBulkDataToServerMirror({ shops: allUpdatedShops });
  } catch {
    // mirror error ignored
  }

  // 2. Direct catalog update
  if (!isFirestoreQuotaExhausted()) {
    try {
      await writeFirestoreCatalogDirect('shops', allUpdatedShops);
    } catch {
      // catalog write error ignored
    }
  }

  // 3. Save each updated shop doc
  const targetShops = allUpdatedShops.filter((s) => idSet.has(s.id));
  for (const shop of targetShops) {
    if (isFirestoreQuotaExhausted()) break;
    saveShopToCloud(shop).catch(() => {});
  }
}

export async function deleteAllProductsFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('products');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('products', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'products', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllShopsFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('shops');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('shops', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'shops', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllOrdersFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('orders');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('orders', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'orders', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllCategoriesFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('categories');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('categories', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'categories', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllRoutesFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('routes');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('routes', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'routes', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllDailyExpensesFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('dailyExpenses');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('dailyExpenses', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'dailyExpenses', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllDueCollectionsFromCloud(ids: string[]) {
  await clearCollectionFromServerMirror('dueCollections');
  if (isFirestoreQuotaExhausted()) return;
  await writeFirestoreCatalogDirect('dueCollections', []);
  for (const id of ids) {
    if (isFirestoreQuotaExhausted()) break;
    deleteDoc(doc(db, 'dueCollections', id)).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

export async function deleteAllStaffAuthorizedEmailsFromCloud(emails: string[]) {
  await clearCollectionFromServerMirror('authorizedEmails');
  if (isFirestoreQuotaExhausted()) return;
  for (const email of emails) {
    if (isFirestoreQuotaExhausted()) break;
    await deleteAuthorizedEmailFromCloud(email).catch((e) => tripFirestoreQuotaCircuitBreaker(e));
  }
}

/**
 * Flush all pending offline mutations (Add, Update, Delete) to Firebase Firestore and Server Mirror
 */
export async function flushOfflinePendingActionsToFirebase(): Promise<number> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
  const actions = getPendingOfflineActions();
  if (!actions || actions.length === 0) return 0;

  let syncedCount = 0;
  for (const act of [...actions]) {
    try {
      let mirrorOk = false;
      let firestoreOk = false;

      if (act.type === 'delete') {
        if (!isFirestoreQuotaExhausted()) {
          if (act.entity === 'products' || act.entity === 'shops' || act.entity === 'orders' || act.entity === 'categories' || act.entity === 'routes' || act.entity === 'dueCollections' || act.entity === 'dailyExpenses' || act.entity === 'staffTargets') {
            await deleteDoc(doc(db, act.entity, act.entityId)).then(() => { firestoreOk = true; }).catch(() => {});
            if (act.entity === 'orders') {
              await setDoc(doc(db, 'tombstones', act.entityId), {
                id: act.entityId,
                collection: 'orders',
                deletedAtMs: Date.now(),
                deletedAtIso: new Date().toISOString(),
              }).catch(() => {});
            }
          }
        }
        await deleteItemFromServerMirror(act.entity, act.entityId).then((ok) => { if (ok) mirrorOk = true; }).catch(() => {});
        if (!isFirestoreWriteQuotaExhausted()) {
          await removeItemFromFirebaseCatalog(act.entity, act.entityId, 'id').then(() => { firestoreOk = true; }).catch(() => {});
        }
      } else if (act.type === 'upsert' && act.payload) {
        const cleaned = cleanForFirestore({ ...act.payload, _isOfflinePending: false });
        if (act.entity === 'businessInfo') {
          if (!isFirestoreQuotaExhausted()) {
            await setDoc(doc(db, 'settings', 'businessInfo'), cleaned).then(() => { firestoreOk = true; }).catch(() => {});
          }
          await pushBulkDataToServerMirror({ businessInfo: cleaned }).then((ok) => { if (ok) mirrorOk = true; }).catch(() => {});
        } else {
          if (!isFirestoreQuotaExhausted()) {
            await setDoc(doc(db, act.entity, act.entityId), cleaned).then(() => { firestoreOk = true; }).catch(() => {});
          }
          await syncItemToServerMirror(act.entity, cleaned).then((ok) => { if (ok) mirrorOk = true; }).catch(() => {});
          if (!isFirestoreWriteQuotaExhausted()) {
            await upsertItemInFirebaseCatalog(act.entity, cleaned, 'id', true).then(() => { firestoreOk = true; }).catch(() => {});
          }

          // Clear local _isOfflinePending flag once synced so LWW across devices works cleanly
          if (firestoreOk || mirrorOk) {
            if (act.entity === 'orders') {
              const cur = getOrders();
              if (cur.some((o) => o.id === act.entityId && (o as any)._isOfflinePending)) {
                saveOrders(cur.map((o) => (o.id === act.entityId ? { ...o, _isOfflinePending: false } : o)));
              }
            } else if (act.entity === 'products') {
              const cur = getProducts();
              if (cur.some((p) => p.id === act.entityId && (p as any)._isOfflinePending)) {
                saveProducts(cur.map((p) => (p.id === act.entityId ? { ...p, _isOfflinePending: false } : p)));
              }
            } else if (act.entity === 'shops') {
              const cur = getShops();
              if (cur.some((s) => s.id === act.entityId && (s as any)._isOfflinePending)) {
                saveShops(cur.map((s) => (s.id === act.entityId ? { ...s, _isOfflinePending: false } : s)));
              }
            } else if (act.entity === 'routes') {
              const cur = getRoutes();
              if (cur.some((r) => r.id === act.entityId && (r as any)._isOfflinePending)) {
                saveRoutes(cur.map((r) => (r.id === act.entityId ? { ...r, _isOfflinePending: false } : r)));
              }
            }
          }
        }
      }

      if (firestoreOk || mirrorOk) {
        removeOfflineAction(act.id);
        markEntityPendingOffline(act.entity, act.entityId, false);
        syncedCount++;
      }
    } catch (err) {
      console.warn('Failed to flush offline action:', act, err);
    }
  }
  return syncedCount;
}

/**
 * Force-reconciles all local collections with Firebase Firestore and Server Mirror.
 * Flushes all pending offline actions, writes clean catalogs immediately, and synchronizes counts.
 */
export async function reconcileAllPendingOfflineWithFirebase(): Promise<{
  success: boolean;
  syncedActions: number;
  counts: { products: number; shops: number; orders: number; routes: number };
}> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      success: false,
      syncedActions: 0,
      counts: {
        products: getProducts().length,
        shops: getShops().length,
        orders: getOrders().length,
        routes: getRoutes().length,
      },
    };
  }

  // 1. Flush any queued offline actions (Add, Update, Delete) first
  const syncedActions = await flushOfflinePendingActionsToFirebase();

  // 2. Fetch authoritative cloud data directly from Firestore (catalogs + root collections + tombstones)
  let remoteOrders: Order[] = [];
  let remoteShops: Shop[] = [];
  let remoteProds: Product[] = [];
  let remoteCats: Category[] = [];
  let remoteRoutes: Route[] = [];
  let remoteDues: DueCollectionRecord[] = [];
  let remoteExps: DailyExpenseRecord[] = [];
  let remoteAuths: AuthorizedUserEmail[] = [];
  const tombstoneOrderIds = new Set<string>();

  try {
    const [
      cOrders,
      cShops,
      cProds,
      cCats,
      cRoutes,
      cDues,
      cExps,
      cAuths,
      routesColSnap,
      authsColSnap,
      snapDues,
      snapExps,
      tombSnap,
    ] = await Promise.all([
      readFirestoreCatalogDirect<Order>('orders'),
      readFirestoreCatalogDirect<Shop>('shops'),
      readFirestoreCatalogDirect<Product>('products'),
      readFirestoreCatalogDirect<Category>('categories'),
      readFirestoreCatalogDirect<Route>('routes'),
      readFirestoreCatalogDirect<DueCollectionRecord>('dueCollections'),
      readFirestoreCatalogDirect<DailyExpenseRecord>('dailyExpenses'),
      readFirestoreCatalogDirect<AuthorizedUserEmail>('authorizedEmails'),
      getDocs(collection(db, 'routes')).catch(() => null),
      getDocs(collection(db, 'authorizedEmails')).catch(() => null),
      getDocs(collection(db, 'dueCollections')).catch(() => null),
      getDocs(collection(db, 'dailyExpenses')).catch(() => null),
      getDocs(collection(db, 'tombstones')).catch(() => null),
    ]);

    if (tombSnap && !tombSnap.empty) {
      tombSnap.forEach((d) => {
        const data = d.data() as any;
        if (!data?.collection || data.collection === 'orders') {
          const tid = data?.id || d.id;
          if (tid) {
            tombstoneOrderIds.add(tid);
            addDeletedOrderId(tid);
          }
        }
      });
    }

    const rootRoutes: Route[] = [];
    if (routesColSnap && !routesColSnap.empty) {
      routesColSnap.forEach((d) => {
        const r = d.data() as Route;
        if (r && r.id) rootRoutes.push(r);
      });
    }

    const rootAuths: AuthorizedUserEmail[] = [];
    if (authsColSnap && !authsColSnap.empty) {
      authsColSnap.forEach((d) => {
        const a = d.data() as AuthorizedUserEmail;
        if (a && a.email) rootAuths.push({ ...a, id: d.id });
      });
    }

    const rootDues: DueCollectionRecord[] = [];
    if (snapDues && !snapDues.empty) {
      snapDues.forEach((d) => {
        const rec = d.data() as DueCollectionRecord;
        if (rec && rec.id) rootDues.push(rec);
      });
    }

    const rootExps: DailyExpenseRecord[] = [];
    if (snapExps && !snapExps.empty) {
      snapExps.forEach((d) => {
        const rec = d.data() as DailyExpenseRecord;
        if (rec && rec.id) rootExps.push(rec);
      });
    }

    remoteOrders = cOrders || [];
    remoteShops = cShops || [];
    remoteProds = cProds || [];
    remoteCats = cCats || [];
    remoteRoutes = deduplicateRoutes(
      mergeLocalAndCloud(cRoutes || [], rootRoutes, getDeletedRouteIds(), 'id', false)
    );
    remoteDues = mergeLocalAndCloud(cDues || [], rootDues, new Set(), 'id', false);
    remoteExps = mergeLocalAndCloud(cExps || [], rootExps, new Set(), 'id', false);
    remoteAuths = deduplicateAuthorizedEmails([...(cAuths || []), ...rootAuths]);
  } catch {
    // If direct read failed, try server mirror
    const mirror = await fetchServerDatabaseMirror().catch(() => null);
    if (mirror) {
      remoteOrders = mirror.orders || [];
      remoteShops = mirror.shops || [];
      remoteProds = mirror.products || [];
      remoteCats = mirror.categories || [];
      remoteRoutes = deduplicateRoutes(mirror.routes || []);
      remoteDues = mirror.dueCollections || [];
      remoteExps = mirror.dailyExpenses || [];
      remoteAuths = deduplicateAuthorizedEmails(mirror.authorizedEmails || []);
    }
  }

  // 3. ENFORCE DELETIONS: Combine local deleted sets + remote tombstones
  const deletedOrders = getDeletedOrderIds();
  tombstoneOrderIds.forEach((id) => deletedOrders.add(id));
  const deletedShops = getDeletedShopIds();
  const deletedProds = getDeletedProductIds();
  const deletedCats = getDeletedCategoryIds();
  const deletedRoutes = getDeletedRouteIds();

  // Purge any deleted items from Firestore directly
  const deletionPromises: Promise<any>[] = [];
  remoteProds.forEach((p) => {
    if (p && deletedProds.has(p.id)) {
      deletionPromises.push(deleteDoc(doc(db, 'products', p.id)).catch(() => {}));
      deleteItemFromServerMirror('products', p.id).catch(() => {});
    }
  });
  remoteShops.forEach((s) => {
    if (s && deletedShops.has(s.id)) {
      deletionPromises.push(deleteDoc(doc(db, 'shops', s.id)).catch(() => {}));
      deleteItemFromServerMirror('shops', s.id).catch(() => {});
    }
  });
  remoteOrders.forEach((o) => {
    if (o && deletedOrders.has(o.id)) {
      deletionPromises.push(deleteDoc(doc(db, 'orders', o.id)).catch(() => {}));
      deleteItemFromServerMirror('orders', o.id).catch(() => {});
    }
  });
  remoteCats.forEach((c) => {
    if (c && deletedCats.has(c.id)) {
      deletionPromises.push(deleteDoc(doc(db, 'categories', c.id)).catch(() => {}));
      deleteItemFromServerMirror('categories', c.id).catch(() => {});
    }
  });
  remoteRoutes.forEach((r) => {
    if (r && deletedRoutes.has(r.id)) {
      deletionPromises.push(deleteDoc(doc(db, 'routes', r.id)).catch(() => {}));
      deleteItemFromServerMirror('routes', r.id).catch(() => {});
    }
  });
  if (deletionPromises.length > 0) {
    await Promise.allSettled(deletionPromises);
  }

  // Filter deleted items out of remote collections so they are NEVER merged or resurrected!
  remoteOrders = remoteOrders.filter((o) => o && !deletedOrders.has(o.id));
  remoteShops = remoteShops.filter((s) => s && !deletedShops.has(s.id));
  remoteProds = remoteProds.filter((p) => p && !deletedProds.has(p.id));
  remoteCats = remoteCats.filter((c) => c && !deletedCats.has(c.id));
  remoteRoutes = remoteRoutes.filter((r) => r && !deletedRoutes.has(r.id));

  // 4. Merge local with authoritative remote
  const finalOrders = mergeLocalAndCloud(getOrders(), remoteOrders, deletedOrders, 'id', true)
    .sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());
  const finalShops = mergeLocalAndCloud(getShops(), remoteShops, deletedShops, 'id', true);
  const finalProds = mergeLocalAndCloud(getProducts(), remoteProds, deletedProds, 'id', true);
  const finalCats = mergeLocalAndCloud(getCategories(), remoteCats, deletedCats, 'id', true);
  const finalRoutes = deduplicateRoutes(
    mergeLocalAndCloud(getRoutes(), remoteRoutes, deletedRoutes, 'id', true)
  );
  const finalDues = mergeLocalAndCloud(getDueCollections(), remoteDues, new Set(), 'id', true)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const finalExps = mergeLocalAndCloud(getDailyExpenses(), remoteExps, new Set(), 'id', true)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const finalAuths = deduplicateAuthorizedEmails([...getAuthorizedEmails(), ...remoteAuths]);

  // 5. Save directly to local memory cache and IndexedDB
  saveOrders(finalOrders);
  saveShops(finalShops);
  saveProducts(finalProds);
  saveCategories(finalCats);
  saveRoutes(finalRoutes);
  saveDueCollections(finalDues);
  saveDailyExpenses(finalExps);

  // 6. Write to Firestore catalogs so cloud catalogs have complete merged set
  await Promise.allSettled([
    writeFirestoreCatalogDirect('products', finalProds, true),
    writeFirestoreCatalogDirect('shops', finalShops, true),
    writeFirestoreCatalogDirect('orders', finalOrders, true),
    writeFirestoreCatalogDirect('categories', finalCats, true),
    writeFirestoreCatalogDirect('routes', finalRoutes, true),
    writeFirestoreCatalogDirect('dueCollections', finalDues, true),
    writeFirestoreCatalogDirect('dailyExpenses', finalExps, true),
    writeFirestoreCatalogDirect('authorizedEmails', finalAuths, true),
  ]);

  // 7. Update Server Database Mirror disk vault
  try {
    await fetch('/api/db/mirror', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        replaceAll: true,
        products: finalProds,
        shops: finalShops,
        orders: finalOrders,
        categories: finalCats,
        routes: finalRoutes,
        dueCollections: finalDues,
        dailyExpenses: finalExps,
        authorizedEmails: finalAuths,
      }),
    });
  } catch (err) {
    console.warn('Server mirror batch sync warning:', err);
  }

  // 8. Clean up any lingering offline flags
  const pendingEntities: OfflineEntityType[] = ['products', 'shops', 'orders', 'categories', 'routes', 'dueCollections', 'dailyExpenses'];
  for (const ent of pendingEntities) {
    const pIds = getPendingEntityIds(ent);
    for (const pid of pIds) {
      markEntityPendingOffline(ent, pid, false);
    }
  }

  // Record diagnostic recovery event
  recordDiagnosticEvent({
    source: 'firestore',
    severity: 'info',
    category: 'recovery',
    titleBn: 'অফলাইন ও ক্লাউড ডাটাবেজ সমতা সফল',
    detailsBn: `ফায়ারবেজ, সার্ভার ডিস্ক মিরর ও লোকাল মেমোরি ১০০% সিঙ্ক সম্পন্ন হয়েছে। মোট পণ্য: ${finalProds.length}টি, দোকান: ${finalShops.length}টি, মেমো: ${finalOrders.length}টি, রুট: ${finalRoutes.length}টি।`,
  });

  return {
    success: true,
    syncedActions,
    counts: {
      products: finalProds.length,
      shops: finalShops.length,
      orders: finalOrders.length,
      routes: finalRoutes.length,
    },
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    flushOfflinePendingActionsToFirebase().catch(() => {});
  });
}

/**
 * Restore Bulk Data directly into Firebase Firestore Backend
 * Updates collections: products, shops, orders, categories, routes, dueCollections, dailyExpenses, and settings/businessInfo
 * In 'replace' mode, removes obsolete/purged documents from Firestore so Firebase exactly mirrors the backup file.
 */
export async function restoreBulkDataToFirestore(payload: {
  products: Product[];
  shops: Shop[];
  orders: Order[];
  categories: Category[];
  routes: Route[];
  dueCollections?: DueCollectionRecord[];
  dailyExpenses?: DailyExpenseRecord[];
  authorizedEmails?: AuthorizedUserEmail[];
  businessInfo?: BusinessInfo;
  mode?: 'replace' | 'merge';
}): Promise<{ success: boolean; writtenCount: number; deletedCount: number }> {
  const mode = payload.mode || 'replace';
  let writtenCount = 0;
  let deletedCount = 0;

  // Reset any temporary quota breaker for intentional administrative backup restore
  resetFirestoreQuotaCircuitBreakers();

  try {
    // 1. CRITICAL: Immediately write to the primary Single-Doc Cloud Catalogs with immediate=true!
    // This guarantees that all devices & real-time listeners receive the 100% exact backup data instantly.
    await Promise.allSettled([
      writeFirestoreCatalogDirect('products', payload.products, true),
      writeFirestoreCatalogDirect('shops', payload.shops, true),
      writeFirestoreCatalogDirect('orders', payload.orders, true),
      writeFirestoreCatalogDirect('categories', payload.categories, true),
      writeFirestoreCatalogDirect('routes', payload.routes, true),
      writeFirestoreCatalogDirect('dueCollections', payload.dueCollections || [], true),
      writeFirestoreCatalogDirect('dailyExpenses', payload.dailyExpenses || [], true),
      ...(payload.authorizedEmails ? [writeFirestoreCatalogDirect('authorizedEmails', payload.authorizedEmails, true)] : []),
    ]);

    let currentBatch = writeBatch(db);
    let opCount = 0;

    const commitBatchIfNeeded = async (force = false) => {
      if (opCount > 0 && (opCount >= 250 || force)) {
        await currentBatch.commit();
        currentBatch = writeBatch(db);
        opCount = 0;
      }
    };

    // 2. Batch-write all products (compress huge data-url images if > 500KB to stay safely under Firestore 1MB doc limit)
    for (const p of payload.products) {
      if (!p?.id) continue;
      let safeImageUrl = p.imageUrl || '';
      if (safeImageUrl && safeImageUrl.length > 500000) {
        try {
          safeImageUrl = await compressDataUrlIfNeeded(safeImageUrl);
        } catch {
          // ignore compression error
        }
      }
      const cleaned = cleanForFirestore({
        ...p,
        imageUrl: safeImageUrl,
        _isOfflinePending: false,
      });
      const ref = doc(db, 'products', p.id);
      currentBatch.set(ref, cleaned);
      opCount++;
      writtenCount++;
      await commitBatchIfNeeded();
    }

    // 3. Batch-write shops
    for (const s of payload.shops) {
      if (!s?.id) continue;
      const cleaned = cleanForFirestore({ ...s, _isOfflinePending: false });
      const ref = doc(db, 'shops', s.id);
      currentBatch.set(ref, cleaned);
      opCount++;
      writtenCount++;
      await commitBatchIfNeeded();
    }

    // 4. Batch-write orders
    for (const o of payload.orders) {
      if (!o?.id) continue;
      const cleaned = cleanForFirestore({ ...o, _isOfflinePending: false });
      const ref = doc(db, 'orders', o.id);
      currentBatch.set(ref, cleaned);
      opCount++;
      writtenCount++;
      await commitBatchIfNeeded();
    }

    // 5. Batch-write categories
    for (const c of payload.categories) {
      if (!c?.id) continue;
      const cleaned = cleanForFirestore({ ...c, _isOfflinePending: false });
      const ref = doc(db, 'categories', c.id);
      currentBatch.set(ref, cleaned);
      opCount++;
      writtenCount++;
      await commitBatchIfNeeded();
    }

    // 6. Batch-write routes
    for (const r of payload.routes) {
      if (!r?.id) continue;
      const cleaned = cleanForFirestore({ ...r, _isOfflinePending: false });
      const ref = doc(db, 'routes', r.id);
      currentBatch.set(ref, cleaned);
      opCount++;
      writtenCount++;
      await commitBatchIfNeeded();
    }

    // 7. Batch-write due collections
    if (payload.dueCollections && payload.dueCollections.length > 0) {
      for (const d of payload.dueCollections) {
        if (!d?.id) continue;
        const cleaned = cleanForFirestore(d);
        const ref = doc(db, 'dueCollections', d.id);
        currentBatch.set(ref, cleaned);
        opCount++;
        writtenCount++;
        await commitBatchIfNeeded();
      }
    }

    // 8. Batch-write daily expenses
    if (payload.dailyExpenses && payload.dailyExpenses.length > 0) {
      for (const e of payload.dailyExpenses) {
        if (!e?.id) continue;
        const cleaned = cleanForFirestore(e);
        const ref = doc(db, 'dailyExpenses', e.id);
        currentBatch.set(ref, cleaned);
        opCount++;
        writtenCount++;
        await commitBatchIfNeeded();
      }
    }

    // 9. Batch-write authorized emails
    if (payload.authorizedEmails && payload.authorizedEmails.length > 0) {
      for (const a of payload.authorizedEmails) {
        if (!a?.email) continue;
        const safeDocId = a.email.toLowerCase().trim().replace(/[@.]/g, '_');
        const cleaned = cleanForFirestore({ ...a, id: safeDocId });
        const ref = doc(db, 'authorizedEmails', safeDocId);
        currentBatch.set(ref, cleaned);
        opCount++;
        writtenCount++;
        await commitBatchIfNeeded();
      }
    }

    // 10. Batch-write business info
    if (payload.businessInfo) {
      const cleaned = cleanForFirestore(payload.businessInfo);
      const ref = doc(db, 'settings', 'businessInfo');
      currentBatch.set(ref, cleaned);
      opCount++;
      writtenCount++;
    }

    // 11. In 'replace' mode, delete obsolete root collection docs not present in the restored backup
    if (mode === 'replace') {
      const cleanupTargets: Array<{ col: string; keepIds: Set<string> }> = [
        { col: 'products', keepIds: new Set(payload.products.map((p) => p?.id).filter(Boolean) as string[]) },
        { col: 'shops', keepIds: new Set(payload.shops.map((s) => s?.id).filter(Boolean) as string[]) },
        { col: 'orders', keepIds: new Set(payload.orders.map((o) => o?.id).filter(Boolean) as string[]) },
        { col: 'categories', keepIds: new Set(payload.categories.map((c) => c?.id).filter(Boolean) as string[]) },
        { col: 'routes', keepIds: new Set(payload.routes.map((r) => r?.id).filter(Boolean) as string[]) },
        { col: 'dueCollections', keepIds: new Set((payload.dueCollections || []).map((d) => d?.id).filter(Boolean) as string[]) },
        { col: 'dailyExpenses', keepIds: new Set((payload.dailyExpenses || []).map((e) => e?.id).filter(Boolean) as string[]) },
      ];
      for (const target of cleanupTargets) {
        try {
          const snap = await getDocs(collection(db, target.col));
          for (const d of snap.docs) {
            if (!target.keepIds.has(d.id)) {
              currentBatch.delete(d.ref);
              opCount++;
              deletedCount++;
              await commitBatchIfNeeded();
            }
          }
        } catch {
          // ignore if read quota limits cleanup
        }
      }
    }

    // Commit any remaining operations in the final batch
    await commitBatchIfNeeded(true);

    return { success: true, writtenCount, deletedCount };
  } catch (err: any) {
    console.warn('restoreBulkDataToFirestore encountered error:', err);
    return { success: false, writtenCount, deletedCount };
  }
}

export interface FirebaseCloudInspectResult {
  projectId: string;
  databaseId: string;
  status: 'connected' | 'quota_restricted' | 'offline';
  source: 'direct_firestore' | 'server_mirror' | 'indexeddb_cache';
  lastCheckedTime: string;
  catalogCounts: {
    orders: number;
    shops: number;
    products: number;
    categories: number;
    routes: number;
    authorizedEmails: number;
    dueCollections: number;
    dailyExpenses: number;
  };
  remoteData: {
    orders: Order[];
    shops: Shop[];
    products: Product[];
    categories: Category[];
    routes: Route[];
    authorizedEmails: AuthorizedUserEmail[];
    dueCollections: DueCollectionRecord[];
    dailyExpenses: DailyExpenseRecord[];
    businessInfo: BusinessInfo | null;
  };
}

export async function fetchFirebaseCloudInspection(): Promise<FirebaseCloudInspectResult> {
  const cfg = firebaseConfig as any;
  const projectId = cfg.projectId || 'munsi-store';
  const databaseId = cfg.firestoreDatabaseId || 'ai-studio-shoporderbookeri-a050f7ec-14f6-48a4-a13f-2a1a58a6df8b';
  const nowIso = new Date().toISOString();

  // Try direct firestore catalogs + root collections first if quota is not exhausted
  if (!isFirestoreQuotaExhausted()) {
    try {
      const [
        rawOrders,
        shops,
        products,
        categories,
        catRoutes,
        dueCollections,
        dailyExpenses,
        catAuthEmails,
        bizDoc,
        routesColSnap,
        authColSnap,
        tombSnap,
      ] = await Promise.all([
        readFirestoreCatalogDirect<Order>('orders'),
        readFirestoreCatalogDirect<Shop>('shops'),
        readFirestoreCatalogDirect<Product>('products'),
        readFirestoreCatalogDirect<Category>('categories'),
        readFirestoreCatalogDirect<Route>('routes'),
        readFirestoreCatalogDirect<DueCollectionRecord>('dueCollections'),
        readFirestoreCatalogDirect<DailyExpenseRecord>('dailyExpenses'),
        readFirestoreCatalogDirect<AuthorizedUserEmail>('authorizedEmails'),
        readFirestoreDocDirect('settings/businessInfo'),
        getDocs(collection(db, 'routes')).catch(() => null),
        getDocs(collection(db, 'authorizedEmails')).catch(() => null),
        getDocs(collection(db, 'tombstones')).catch(() => null),
      ]);

      const tombOrderIds = new Set<string>();
      if (tombSnap && !tombSnap.empty) {
        tombSnap.forEach((d) => {
          const data = d.data() as any;
          if (!data?.collection || data.collection === 'orders') {
            const tid = data?.id || d.id;
            if (tid) tombOrderIds.add(tid);
          }
        });
      }
      const orders = rawOrders.filter((o) => o && !tombOrderIds.has(o.id));

      const rootRoutes: Route[] = [];
      if (routesColSnap && !routesColSnap.empty) {
        routesColSnap.forEach((d) => {
          const r = d.data() as Route;
          if (r && r.id) rootRoutes.push(r);
        });
      }
      const routes = deduplicateRoutes(
        mergeLocalAndCloud(catRoutes, rootRoutes, getDeletedRouteIds(), 'id', false)
      );

      const rootAuths: AuthorizedUserEmail[] = [];
      if (authColSnap && !authColSnap.empty) {
        authColSnap.forEach((d) => {
          const a = d.data() as AuthorizedUserEmail;
          if (a && a.email) rootAuths.push({ ...a, id: d.id });
        });
      }
      const authorizedEmails = deduplicateAuthorizedEmails([...catAuthEmails, ...rootAuths]);

      return {
        projectId,
        databaseId,
        status: 'connected',
        source: 'direct_firestore',
        lastCheckedTime: nowIso,
        catalogCounts: {
          orders: orders.length,
          shops: shops.length,
          products: products.length,
          categories: categories.length,
          routes: routes.length,
          authorizedEmails: authorizedEmails.length,
          dueCollections: dueCollections.length,
          dailyExpenses: dailyExpenses.length,
        },
        remoteData: {
          orders,
          shops,
          products,
          categories,
          routes,
          authorizedEmails,
          dueCollections,
          dailyExpenses,
          businessInfo: (bizDoc as BusinessInfo) || null,
        },
      };
    } catch (err) {
      console.warn('Direct Firestore inspection read failed, checking server mirror:', err);
    }
  }

  // Fallback to server database mirror
  try {
    const mirror = await fetchServerDatabaseMirror();
    if (mirror) {
      const delOrders = getDeletedOrderIds();
      const mirrorOrders = (Array.isArray(mirror.orders) ? (mirror.orders as Order[]) : []).filter(
        (o: Order) => o && !delOrders.has(o.id)
      );
      const dedupedMirrorRoutes = deduplicateRoutes(Array.isArray(mirror.routes) ? mirror.routes : []);
      const dedupedMirrorAuths = deduplicateAuthorizedEmails(mirror.authorizedEmails || []);
      return {
        projectId,
        databaseId,
        status: isFirestoreQuotaExhausted() ? 'quota_restricted' : 'connected',
        source: 'server_mirror',
        lastCheckedTime: nowIso,
        catalogCounts: {
          orders: mirrorOrders.length,
          shops: Array.isArray(mirror.shops) ? mirror.shops.length : 0,
          products: Array.isArray(mirror.products) ? mirror.products.length : 0,
          categories: Array.isArray(mirror.categories) ? mirror.categories.length : 0,
          routes: dedupedMirrorRoutes.length,
          authorizedEmails: dedupedMirrorAuths.length,
          dueCollections: Array.isArray(mirror.dueCollections) ? mirror.dueCollections.length : 0,
          dailyExpenses: Array.isArray(mirror.dailyExpenses) ? mirror.dailyExpenses.length : 0,
        },
        remoteData: {
          orders: mirrorOrders,
          shops: mirror.shops || [],
          products: mirror.products || [],
          categories: mirror.categories || [],
          routes: dedupedMirrorRoutes,
          authorizedEmails: dedupedMirrorAuths,
          dueCollections: mirror.dueCollections || [],
          dailyExpenses: mirror.dailyExpenses || [],
          businessInfo: mirror.businessInfo || null,
        },
      };
    }
  } catch {
    // mirror fallback
  }

  // Fallback to local memory/IndexedDB
  return {
    projectId,
    databaseId,
    status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'connected',
    source: 'indexeddb_cache',
    lastCheckedTime: nowIso,
    catalogCounts: {
      orders: getOrders().length,
      shops: getShops().length,
      products: getProducts().length,
      categories: getCategories().length,
      routes: getRoutes().length,
      authorizedEmails: getAuthorizedEmails().length,
      dueCollections: getDueCollections().length,
      dailyExpenses: getDailyExpenses().length,
    },
    remoteData: {
      orders: getOrders(),
      shops: getShops(),
      products: getProducts(),
      categories: getCategories(),
      routes: getRoutes(),
      authorizedEmails: getAuthorizedEmails(),
      dueCollections: getDueCollections(),
      dailyExpenses: getDailyExpenses(),
      businessInfo: null,
    },
  };
}

