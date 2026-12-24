import L from 'leaflet';

export const OSM_TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
export const CACHE_NAME = 'app-osm-tile-cache-v1';
const LEGACY_CACHE_NAMES = ['app-maptiler-tile-cache-v1'];

export interface CachedTileLayerOptions extends L.TileLayerOptions {
  fallbackUrl?: string;
  enableTileCaching?: boolean;
}

/**
 * Creates a cached OpenStreetMap Leaflet TileLayer using the browser CacheStorage API.
 * 1. Serves cached tiles instantly from local storage.
 * 2. Downloads and caches unseen tiles transparently for offline/weak-signal field use.
 * 3. Falls back safely to direct <img> loading if CORS or CacheStorage is unavailable.
 */
export function createCachedTileLayer(
  urlTemplate: string = OSM_TILE_URL,
  options: CachedTileLayerOptions = {}
): L.TileLayer {
  const { fallbackUrl, enableTileCaching = true, ...layerOptions } = options;

  const CachedTileLayerClass = (L.TileLayer as any).extend({
    createTile(coords: L.Coords, done: (error?: any, tile?: HTMLImageElement) => void) {
      const tile = document.createElement('img');
      tile.setAttribute('role', 'presentation');
      tile.setAttribute('crossOrigin', 'anonymous');

      const url = this.getTileUrl(coords);

      const buildFallbackUrl = () => {
        if (!fallbackUrl) return null;
        const sub = ['a', 'b', 'c'][Math.abs(coords.x + coords.y) % 3];
        return fallbackUrl
          .replace('{z}', String(coords.z))
          .replace('{x}', String(coords.x))
          .replace('{y}', String(coords.y))
          .replace('{s}', sub);
      };

      const handleImageLoad = (src: string, isObjectUrl = false, isDirectRetry = false) => {
        if (isDirectRetry && !isObjectUrl) {
          tile.removeAttribute('crossOrigin');
        } else {
          tile.setAttribute('crossOrigin', 'anonymous');
        }
        tile.onload = () => {
          if (isObjectUrl) {
            URL.revokeObjectURL(src);
          }
          done(undefined, tile);
        };
        tile.onerror = () => {
          if (isObjectUrl) {
            URL.revokeObjectURL(src);
          }
          if (!isDirectRetry) {
            const retryUrl = buildFallbackUrl() || url;
            handleImageLoad(retryUrl, false, true);
          } else {
            done(new Error('Tile load error'), tile);
          }
        };
        tile.src = src;
      };

      if (!enableTileCaching || typeof window === 'undefined' || !('caches' in window)) {
        handleImageLoad(url, false, true);
        return tile;
      }

      caches
        .open(CACHE_NAME)
        .then((cache) => {
          return cache.match(url).then((cachedResponse) => {
            if (cachedResponse) {
              return cachedResponse
                .blob()
                .then((blob) => {
                  const objectUrl = URL.createObjectURL(blob);
                  handleImageLoad(objectUrl, true);
                })
                .catch(() => {
                  handleImageLoad(url, false, true);
                });
            }

            return fetch(url, { mode: 'cors' })
              .then((res) => {
                if (!res.ok) {
                  throw new Error(`Tile fetch returned HTTP ${res.status}`);
                }
                const clone = res.clone();
                cache.put(url, clone).catch(() => {});
                return res.blob();
              })
              .then((blob) => {
                const objectUrl = URL.createObjectURL(blob);
                handleImageLoad(objectUrl, true);
              })
              .catch(() => {
                handleImageLoad(buildFallbackUrl() || url, false, true);
              });
          });
        })
        .catch(() => {
          handleImageLoad(url, false, true);
        });

      return tile;
    },
  });

  return new CachedTileLayerClass(urlTemplate, layerOptions);
}

/**
 * Returns current count of cached OpenStreetMap tiles in CacheStorage.
 */
export async function getCachedTileCount(): Promise<number> {
  if (typeof window === 'undefined' || !('caches' in window)) return 0;
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    return keys.length;
  } catch {
    return 0;
  }
}

/**
 * Clears OpenStreetMap tile cache (and removes any legacy tile caches).
 */
export async function clearTileCache(): Promise<boolean> {
  if (typeof window === 'undefined' || !('caches' in window)) return false;
  try {
    await Promise.all(LEGACY_CACHE_NAMES.map((name) => caches.delete(name).catch(() => false)));
    return await caches.delete(CACHE_NAME);
  } catch {
    return false;
  }
}
