import React, { useEffect, useRef, useState, useMemo } from 'react';
import L from 'leaflet';
import {
  MapPin,
  Navigation as NavIcon,
  Phone,
  Store,
  DollarSign,
  Search,
  Layers,
  Compass,
  ArrowRight,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  LocateFixed,
  Radio,
  Play,
  Pause,
  Bike,
  Footprints,
  Target,
  Eye,
  Volume2,
  VolumeX,
  CornerUpLeft,
  CornerUpRight,
  MoveUp,
  List,
  X,
  Maximize2,
  Minimize2,
  HardDrive,
  RefreshCw,
} from 'lucide-react';
import { Shop, PaymentMethod, Route } from '../types';
import { parseBanglaNumber, normalizeBanglaDigits, openExternalLinkSafe } from '../lib/storage';
import {
  createCachedTileLayer,
  getCachedTileCount,
  clearTileCache,
  MAPTILER_OUTDOOR_URL,
  OSM_FALLBACK_URL,
  ESRI_SATELLITE_URL,
  ESRI_LABELS_URL,
} from '../utils/mapTileCache';

// ----------------------------------------------------------------------------
// Leaflet Safety Patch: Prevent 'Cannot read properties of undefined (reading _leaflet_pos)'
// Occurs when Leaflet updates positions/animations while a container or element is detaching
// ----------------------------------------------------------------------------
if (typeof window !== 'undefined' && L && L.DomUtil) {
  const originalGetPosition = L.DomUtil.getPosition;
  L.DomUtil.getPosition = function (el: any) {
    if (!el || typeof el !== 'object') {
      return new L.Point(0, 0);
    }
    try {
      return originalGetPosition.call(L.DomUtil, el);
    } catch {
      return new L.Point(0, 0);
    }
  };

  const originalSetPosition = L.DomUtil.setPosition;
  L.DomUtil.setPosition = function (el: any, point: any) {
    if (!el || typeof el !== 'object') return;
    try {
      originalSetPosition.call(L.DomUtil, el, point);
    } catch {
      // safe fallback
    }
  };
}

export interface NavigationTurnStep {
  id: string;
  instruction: string;
  modifier: string; // 'left' | 'right' | 'slight-left' | 'slight-right' | 'straight' | 'uturn' | 'arrive'
  distanceMeters: number;
  roadName: string;
  lat: number;
  lng: number;
}

// Escape plain text before injecting into Leaflet HTML pin template
const escapeHtml = (str: string): string =>
  str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Gentle audio chime (plays only when user explicitly unmutes voice guidance)
const playTurnChime = (isMuted = true) => {
  if (isMuted || typeof window === 'undefined') return;
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.18);
  } catch {
    // ignore audio block
  }
};

// Bengali speech synthesis for turn-by-turn guidance (muted by default; speaks when unmuted)
const speakInstruction = (text: string, isMuted = true) => {
  if (isMuted || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'bn-BD';
    utter.rate = 1.0;
    window.speechSynthesis.speak(utter);
  } catch {
    // ignore speech error
  }
};

// Maneuver Turn Arrow Icon helper
const renderManeuverIcon = (modifier: string, className = 'w-7 h-7 text-white') => {
  if (modifier === 'arrive') {
    return <CheckCircle2 className={`${className} text-emerald-300`} />;
  }
  if (modifier.includes('left')) {
    return <CornerUpLeft className={className} />;
  }
  if (modifier.includes('right')) {
    return <CornerUpRight className={className} />;
  }
  if (modifier.includes('uturn')) {
    return <CornerUpLeft className={`${className} rotate-180`} />;
  }
  return <MoveUp className={className} />;
};

interface RouteMapViewProps {
  shops: Shop[];
  routes?: Route[];
  targetShopId?: string | null;
  onClearTargetShop?: () => void;
  onSelectShopForOrder: (shopId: string) => void;
  onRecordDuePayment: (shopId: string, amount: number, method: PaymentMethod, notes?: string) => void;
  onUpdateShopCoordinates?: (shopId: string, lat: number, lng: number) => void;
}

// Known route coordinates in Gaibandha & Palashbari region for shops without exact GPS pins
const KNOWN_ROUTE_COORDS: Record<string, [number, number]> = {
  'পলাশবাড়ী': [25.2847, 89.3456],
  'পলাশবাড়ী': [25.2847, 89.3456],
  'গাইবান্ধা সদর': [25.3297, 89.5430],
  'গাইবান্ধা': [25.3297, 89.5430],
  'তুলসীঘাট': [25.3112, 89.4765],
  'তুলসীঘাট- ঠোলভাঙ্গা': [25.3112, 89.4765],
  'হাসনেরপাড়া': [25.3050, 89.4900],
  'গোবিন্দগঞ্জ': [25.1325, 89.3878],
  'সাদুল্লাপুর': [25.3833, 89.4667],
  'সুন্দরগঞ্জ': [25.5564, 89.5194],
  'ফুলছড়ি': [25.1900, 89.6200],
};

function getRouteCenterCoords(routeName?: string): [number, number] {
  if (!routeName || routeName === 'all') return [25.3050, 89.4500];
  const clean = routeName.replace(/রুট/g, '').trim();
  for (const [key, coords] of Object.entries(KNOWN_ROUTE_COORDS)) {
    if (clean.includes(key) || key.includes(clean)) {
      return coords;
    }
  }
  return [25.2847, 89.3456];
}

function parseValidCoords(lat?: number | string | null, lng?: number | string | null): [number, number] | null {
  if (lat === null || lat === undefined || lng === null || lng === undefined) return null;
  if (lat === '' || lng === '') return null;
  const parsedLat = typeof lat === 'number' ? lat : parseFloat(String(lat));
  const parsedLng = typeof lng === 'number' ? lng : parseFloat(String(lng));
  if (
    !Number.isFinite(parsedLat) ||
    !Number.isFinite(parsedLng) ||
    Math.abs(parsedLat) > 90 ||
    Math.abs(parsedLng) > 180 ||
    (parsedLat === 0 && parsedLng === 0)
  ) {
    return null;
  }
  return [parsedLat, parsedLng];
}

function hasValidCoords(lat?: number | string | null, lng?: number | string | null): boolean {
  return parseValidCoords(lat, lng) !== null;
}

function getShopCoordinates(shop: Shop, index = 0): [number, number] {
  const valid = parseValidCoords(shop.lat, shop.lng);
  if (valid) return valid;
  const [baseLat, baseLng] = getRouteCenterCoords(shop.routeArea);
  const key = shop.id || shop.name || String(index);
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  const angle = ((hash % 360) * Math.PI) / 180;
  const radius = 0.0012 * ((hash % 5) + 1);
  return [
    Number((baseLat + Math.cos(angle) * radius).toFixed(6)),
    Number((baseLng + Math.sin(angle) * radius).toFixed(6)),
  ];
}

// Calculate distance between two coordinates in km
function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Radius of the Earth in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Calculate compass bearing from point 1 to point 2 in degrees (0 = North, 90 = East)
function calculateBearingDegrees(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos((lat2 * Math.PI) / 180);
  const x =
    Math.cos((lat1 * Math.PI) / 180) * Math.sin((lat2 * Math.PI) / 180) -
    Math.sin((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.cos(dLon);
  const brng = (Math.atan2(y, x) * 180) / Math.PI;
  return (brng + 360) % 360;
}

// Convert bearing degrees to Bengali compass direction name
function getCompassDirectionName(deg: number): string {
  const directions = [
    'উত্তর (North)',
    'উত্তর-পূর্ব (NE)',
    'পূর্ব (East)',
    'দক্ষিণ-পূর্ব (SE)',
    'দক্ষিণ (South)',
    'দক্ষিণ-পশ্চিম (SW)',
    'পশ্চিম (West)',
    'উত্তর-পশ্চিম (NW)',
  ];
  const index = Math.round(deg / 45) % 8;
  return directions[index];
}

// Format ETA minutes cleanly in Bengali (hours/days instead of "549 মিনিট" or "2681 মিনিট")
function formatDurationBn(totalMinutes: number): string {
  const mins = Math.max(1, Math.round(totalMinutes));
  if (mins < 60) return `~ ${mins} মিনিট`;
  if (mins < 1440) {
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `~ ${hours} ঘণ্টা ${remMins} মি.` : `~ ${hours} ঘণ্টা`;
  }
  const days = Math.floor(mins / 1440);
  const remHours = Math.floor((mins % 1440) / 60);
  return remHours > 0 ? `~ ${days} দিন ${remHours} ঘণ্টা` : `~ ${days} দিন`;
}

export const RouteMapView: React.FC<RouteMapViewProps> = ({
  shops,
  routes: configuredRoutes = [],
  targetShopId = null,
  onClearTargetShop,
  onSelectShopForOrder,
  onRecordDuePayment,
  onUpdateShopCoordinates,
}) => {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const userMarkerRef = useRef<L.Marker | null>(null);
  const routePolylineRef = useRef<L.Polyline | null>(null);

  const [selectedRoute, setSelectedRoute] = useState<string>('all');
  const [dueFilter, setDueFilter] = useState<'ALL' | 'DUE' | 'PAID'>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedShopId, setSelectedShopId] = useState<string | null>(null);
  const selectedShop = useMemo(
    () => shops.find((s) => s.id === selectedShopId) || null,
    [shops, selectedShopId]
  );
  const [directionDistanceText, setDirectionDistanceText] = useState<string | null>(null);

  // Map layer type: MapTiler Outdoor v4 (with Tile Caching) vs Free Satellite vs Street Map
  const [mapLayerType, setMapLayerType] = useState<'outdoor' | 'satellite' | 'streets'>('outdoor');
  const [cachedTileCount, setCachedTileCount] = useState<number>(0);
  const baseTileLayerRef = useRef<L.TileLayer | null>(null);
  const labelsTileLayerRef = useRef<L.TileLayer | null>(null);
  const routeCoordinatesRef = useRef<[number, number][]>([]);
  const lastNavigatedTargetIdRef = useRef<string | null>(null);
  const pendingTargetShopRef = useRef<{ shop: Shop; activateTurnByTurn: boolean } | null>(null);
  const lastAutoFitRouteRef = useRef<string | null>(null);
  const hasInitialFitRef = useRef<boolean>(false);
  const routeRequestIdRef = useRef<number>(0);

  const findClosestCoordIndex = (coords: [number, number][], lat: number, lng: number): number => {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < coords.length; i++) {
      const dLat = coords[i][0] - lat;
      const dLng = coords[i][1] - lng;
      const dSq = dLat * dLat + dLng * dLng;
      if (dSq < bestDist) {
        bestDist = dSq;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  // 2-Second Live Navigation & Direction tracking
  const [isLiveTracking, setIsLiveTracking] = useState<boolean>(true);
  const [autoFollow, setAutoFollow] = useState<boolean>(true);
  const [liveDistanceMeters, setLiveDistanceMeters] = useState<number | null>(null);
  const [liveSpeedKmh, setLiveSpeedKmh] = useState<number>(0);
  const [liveHeadingDeg, setLiveHeadingDeg] = useState<number | null>(null);
  const liveIntervalRef = useRef<any>(null);
  const watchIdRef = useRef<number | null>(null);
  const gpsInFlightRef = useRef<boolean>(false);
  const lastPannedCoordsRef = useRef<{ lat: number; lng: number } | null>(null);

  // Turn-by-Turn GPS Navigation Mode (Driver Mode)
  const [isTurnByTurnActive, setIsTurnByTurnActive] = useState<boolean>(false);
  const [isBottomCardMinimized, setIsBottomCardMinimized] = useState<boolean>(false);
  const [isFullScreenMap, setIsFullScreenMap] = useState<boolean>(false);
  const [turnSteps, setTurnSteps] = useState<NavigationTurnStep[]>([]);
  const [currentStepIndex, setCurrentStepIndex] = useState<number>(0);
  const [isVoiceMuted, setIsVoiceMuted] = useState<boolean>(true);
  const [showStepsModal, setShowStepsModal] = useState<boolean>(false);
  const [isRoutingLoading, setIsRoutingLoading] = useState<boolean>(false);
  const hasAnnouncedArrivalRef = useRef<boolean>(false);

  // User live geolocation
  const [userLocation, setUserLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [locationSource, setLocationSource] = useState<'gps' | 'network' | 'ip' | null>(null);
  const [roadDurationSeconds, setRoadDurationSeconds] = useState<number | null>(null);
  const [isLocating, setIsLocating] = useState<boolean>(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationErrorCode, setLocationErrorCode] = useState<number | null>(null);
  const [isUpdatingGPS, setIsUpdatingGPS] = useState<boolean>(false);
  const [onlyRealGpsShops, setOnlyRealGpsShops] = useState<boolean>(false);
  const shopListScrollRef = useRef<HTMLDivElement | null>(null);

  // Due collection modal inside map
  const [isDueModalOpen, setIsDueModalOpen] = useState<boolean>(false);
  const [dueAmount, setDueAmount] = useState<string>('');
  const [dueMethod, setDueMethod] = useState<PaymentMethod>('CASH');
  const [dueNotes, setDueNotes] = useState<string>('');
  const [dueError, setDueError] = useState<string | null>(null);

  // Refs for fresh state inside asynchronous GPS callbacks & timers
  const autoFollowRef = useRef<boolean>(autoFollow);
  autoFollowRef.current = autoFollow;
  const selectedShopRef = useRef<Shop | null>(selectedShop);
  selectedShopRef.current = selectedShop;
  const userLocationRef = useRef<{ lat: number; lng: number } | null>(userLocation);
  userLocationRef.current = userLocation;
  const locationSourceRef = useRef<'gps' | 'network' | 'ip' | null>(locationSource);
  locationSourceRef.current = locationSource;
  const lastRealFixAtRef = useRef<number>(0);
  const lastFixAccuracyRef = useRef<number>(Infinity);
  const locateRequestIdRef = useRef<number>(0);
  const permissionDeniedRef = useRef<boolean>(false);
  const liveHeadingRef = useRef<number | null>(liveHeadingDeg);
  liveHeadingRef.current = liveHeadingDeg;
  const isTurnByTurnActiveRef = useRef<boolean>(isTurnByTurnActive);
  isTurnByTurnActiveRef.current = isTurnByTurnActive;
  const turnStepsRef = useRef<NavigationTurnStep[]>(turnSteps);
  turnStepsRef.current = turnSteps;
  const currentStepIndexRef = useRef<number>(currentStepIndex);
  currentStepIndexRef.current = currentStepIndex;
  const isVoiceMutedRef = useRef<boolean>(isVoiceMuted);
  isVoiceMutedRef.current = isVoiceMuted;

  // Filter routes
  const routes = useMemo(() => {
    const set = new Set<string>();
    if (configuredRoutes && configuredRoutes.length > 0) {
      configuredRoutes.forEach((r) => {
        if (r?.banglaName?.trim()) set.add(r.banglaName.trim());
      });
    }
    shops.forEach((s) => {
      if (s?.routeArea?.trim()) set.add(s.routeArea.trim());
    });
    return Array.from(set);
  }, [shops, configuredRoutes]);

  // Route + search filtered shops (with Bangla digit normalization)
  const routeAndSearchMatchedShops = useMemo(() => {
    const q = (searchQuery || '').trim().toLowerCase();
    const qNorm = normalizeBanglaDigits(q);
    const selRoute = selectedRoute.trim();
    return shops.filter((s) => {
      if (!s) return false;
      const sRoute = (s.routeArea || '').trim();
      const matchRoute = selectedRoute === 'all' || sRoute === selRoute;
      const matchSearch =
        q === '' ||
        (s.name || '').toLowerCase().includes(q) ||
        (s.ownerName || '').toLowerCase().includes(q) ||
        (s.phone || '').includes(q) ||
        normalizeBanglaDigits(s.phone || '').includes(qNorm) ||
        (s.address || '').toLowerCase().includes(q) ||
        sRoute.toLowerCase().includes(q);
      return matchRoute && matchSearch;
    });
  }, [shops, selectedRoute, searchQuery]);

  const dueFilterCounts = useMemo(() => {
    let due = 0;
    let paid = 0;
    routeAndSearchMatchedShops.forEach((s) => {
      if ((Number(s.previousDue) || 0) > 0) due += 1;
      else paid += 1;
    });
    return {
      all: routeAndSearchMatchedShops.length,
      due,
      paid,
    };
  }, [routeAndSearchMatchedShops]);

  // Filtered shops
  const filteredShops = useMemo(() => {
    return routeAndSearchMatchedShops.filter((s) => {
      const due = Number(s.previousDue) || 0;
      if (dueFilter === 'DUE') return due > 0;
      if (dueFilter === 'PAID') return due <= 0;
      return true;
    });
  }, [routeAndSearchMatchedShops, dueFilter]);

  // Consistent coordinate lookup across markers, lists, and directions
  const shopCoordsMap = useMemo(() => {
    const map = new Map<string, { coords: [number, number]; isExact: boolean }>();
    shops.forEach((s, idx) => {
      map.set(s.id, {
        coords: getShopCoordinates(s, idx),
        isExact: hasValidCoords(s.lat, s.lng),
      });
    });
    return map;
  }, [shops]);

  const resolveCoordsForShop = (shop: Shop): [number, number] => {
    return shopCoordsMap.get(shop.id)?.coords || getShopCoordinates(shop, 0);
  };

  // Nearest shops sorted strictly by REAL GPS location first (nearest -> farthest),
  // with shops missing saved GPS pins grouped cleanly at the bottom (never mixed ahead of real shops)
  const nearestShops = useMemo(() => {
    if (!userLocation) return [];
    const mapped = filteredShops.map((s) => {
      const entry = shopCoordsMap.get(s.id);
      const [resolvedLat, resolvedLng] = entry ? entry.coords : getShopCoordinates(s, 0);
      const isExactGps = entry ? entry.isExact : hasValidCoords(s.lat, s.lng);
      return {
        ...s,
        distanceKm: isExactGps
          ? calculateDistanceKm(userLocation.lat, userLocation.lng, resolvedLat, resolvedLng)
          : Infinity,
        approxDistanceKm: calculateDistanceKm(userLocation.lat, userLocation.lng, resolvedLat, resolvedLng),
        isApproxCoords: !isExactGps,
      };
    });

    const filtered = onlyRealGpsShops ? mapped.filter((s) => !s.isApproxCoords) : mapped;

    return filtered.sort((a, b) => {
      // 1. Always place real GPS shops before shops without saved GPS pins
      if (a.isApproxCoords !== b.isApproxCoords) {
        return a.isApproxCoords ? 1 : -1;
      }
      // 2. Real GPS shops sorted strictly nearest -> farthest
      if (!a.isApproxCoords && !b.isApproxCoords) {
        return a.distanceKm - b.distanceKm;
      }
      // 3. Unpinned shops sorted alphabetically by name
      return String(a.name || '').localeCompare(String(b.name || ''), 'bn');
    });
  }, [filteredShops, userLocation, shopCoordsMap, onlyRealGpsShops]);

  const realGpsCounts = useMemo(() => {
    let real = 0;
    let missing = 0;
    filteredShops.forEach((s) => {
      const isExact = shopCoordsMap.get(s.id)?.isExact ?? hasValidCoords(s.lat, s.lng);
      if (isExact) real += 1;
      else missing += 1;
    });
    return { real, missing };
  }, [filteredShops, shopCoordsMap]);

  // Initialize Map
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container) return;

    if (!mapInstanceRef.current) {
      // Default to Gaibandha-Palashbari hub center
      const map = L.map(container, {
        center: [25.3050, 89.4500],
        zoom: 12,
        zoomControl: false,
      });

      // Default MapTiler Outdoor v4 with Tile Caching enabled (saves API requests)
      const baseLayer = createCachedTileLayer(MAPTILER_OUTDOOR_URL, {
        fallbackUrl: OSM_FALLBACK_URL,
        attribution: '&copy; MapTiler &copy; OpenStreetMap contributors',
        maxZoom: 19,
        enableTileCaching: true,
      }).addTo(map);
      baseTileLayerRef.current = baseLayer;
      getCachedTileCount().then(setCachedTileCount);

      // Custom zoom control in bottom-right
      L.control.zoom({ position: 'bottomright' }).addTo(map);

      const markersGroup = L.layerGroup().addTo(map);
      markersLayerRef.current = markersGroup;
      mapInstanceRef.current = map;

      // When user manually drags the map, pause auto-follow camera
      map.on('dragstart', () => {
        setAutoFollow(false);
      });

      // When user taps on map, minimize card so the route and map are fully visible
      map.on('click', () => {
        setIsBottomCardMinimized(true);
      });
    }

    // Ensure Leaflet measures the final rendered container size cleanly on mobile/flex layouts
    const t1 = setTimeout(() => mapInstanceRef.current?.invalidateSize({ animate: false }), 100);
    const t2 = setTimeout(() => mapInstanceRef.current?.invalidateSize({ animate: false }), 350);
    const t3 = setTimeout(() => mapInstanceRef.current?.invalidateSize({ animate: false }), 900);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        mapInstanceRef.current?.invalidateSize({ animate: false });
      });
      resizeObserver.observe(container);
    }

    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
      resizeObserver?.disconnect();
      // Map cleanup on unmount: stop animations and safely purge layer refs
      const map = mapInstanceRef.current;
      if (map) {
        try {
          map.stop();
        } catch {}
        try {
          if (markersLayerRef.current) {
            markersLayerRef.current.clearLayers();
          }
          if (userMarkerRef.current) {
            userMarkerRef.current.remove();
            userMarkerRef.current = null;
          }
          if (routePolylineRef.current) {
            routePolylineRef.current.remove();
            routePolylineRef.current = null;
          }
          map.remove();
        } catch {}
        mapInstanceRef.current = null;
      }
    };
  }, []);

  // Invalidate map size whenever fullscreen, turn-by-turn, layer or card minimize state changes
  useEffect(() => {
    if (mapInstanceRef.current) {
      const timer = setTimeout(() => {
        mapInstanceRef.current?.invalidateSize({ animate: false });
      }, 200);
      return () => clearTimeout(timer);
    }
  }, [isFullScreenMap, isTurnByTurnActive, isBottomCardMinimized, mapLayerType]);

  // Switch Tile Layer between MapTiler Outdoor v4, Free Satellite and Street Map
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    // Remove existing tile layers
    if (baseTileLayerRef.current) {
      map.removeLayer(baseTileLayerRef.current);
      baseTileLayerRef.current = null;
    }
    if (labelsTileLayerRef.current) {
      map.removeLayer(labelsTileLayerRef.current);
      labelsTileLayerRef.current = null;
    }

    if (mapLayerType === 'satellite') {
      // Free Esri World Imagery Satellite Tiles - Shows real roofs, buildings, trees and houses
      const satLayer = createCachedTileLayer(ESRI_SATELLITE_URL, {
        attribution: '&copy; Esri & Earthstar Geographics',
        maxZoom: 19,
        enableTileCaching: true,
      }).addTo(map);
      baseTileLayerRef.current = satLayer;

      // Overlay road & place labels on top of satellite
      const labelLayer = createCachedTileLayer(ESRI_LABELS_URL, {
        attribution: '&copy; Esri World Labels',
        maxZoom: 19,
        enableTileCaching: true,
      }).addTo(map);
      labelsTileLayerRef.current = labelLayer;
    } else if (mapLayerType === 'streets') {
      // Free OpenStreetMap Standard
      const streetLayer = createCachedTileLayer(OSM_FALLBACK_URL, {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19,
        enableTileCaching: true,
      }).addTo(map);
      baseTileLayerRef.current = streetLayer;
    } else {
      // MapTiler Outdoor v4 with Tile Caching (Default - contours, hiking paths, clear roads)
      const outdoorLayer = createCachedTileLayer(MAPTILER_OUTDOOR_URL, {
        fallbackUrl: OSM_FALLBACK_URL,
        attribution: '&copy; MapTiler &copy; OpenStreetMap contributors',
        maxZoom: 19,
        enableTileCaching: true,
      }).addTo(map);
      baseTileLayerRef.current = outdoorLayer;
    }

    getCachedTileCount().then(setCachedTileCount);
  }, [mapLayerType]);

  // Update Markers when filteredShops change (preserve zoom unless route changed or initial load)
  useEffect(() => {
    const map = mapInstanceRef.current;
    const layer = markersLayerRef.current;
    if (!map || !layer) return;

    layer.clearLayers();

    const bounds: L.LatLngTuple[] = [];

    filteredShops.forEach((shop) => {
      const entry = shopCoordsMap.get(shop.id);
      const [lat, lng] = entry ? entry.coords : getShopCoordinates(shop, 0);
      const isExactGps = entry ? entry.isExact : hasValidCoords(shop.lat, shop.lng);

      bounds.push([lat, lng]);

      const shopDue = Number(shop.previousDue) || 0;
      const isHighDue = shopDue > 6000;
      const hasDue = shopDue > 0;
      const pinColor = isHighDue ? '#e11d48' : hasDue ? '#f59e0b' : '#059669';
      const badgeText = hasDue
        ? shopDue >= 1000
          ? `৳${(shopDue / 1000).toFixed(0)}k`
          : `৳${shopDue}`
        : '✓';
      const safeName = shop.name || 'দোকান';
      const shortName = escapeHtml(safeName.length > 14 ? `${safeName.slice(0, 14)}...` : safeName);
      const borderStyle = isExactGps ? '2px solid white' : '2px dashed rgba(255,255,255,0.92)';
      const approxPrefix = isExactGps ? '' : '<span style="opacity:0.85;margin-right:1px;">~</span>';

      const customIcon = L.divIcon({
        className: 'custom-shop-pin',
        html: `
          <div style="
            position: relative;
            transform: translate(-50%, -100%);
            display: flex;
            flex-direction: column;
            align-items: center;
            cursor: pointer;
            opacity: ${isExactGps ? '1' : '0.92'};
          ">
            <div style="
              background: ${pinColor};
              color: white;
              font-weight: 800;
              font-size: 11px;
              padding: 4px 8px;
              border-radius: 12px;
              box-shadow: 0 4px 10px rgba(0,0,0,0.3);
              border: ${borderStyle};
              white-space: nowrap;
              display: flex;
              align-items: center;
              gap: 4px;
            ">
              <span>${approxPrefix}${shortName}</span>
              <span style="background: rgba(0,0,0,0.25); padding: 1px 4px; border-radius: 6px; font-size: 10px;">${badgeText}</span>
            </div>
            <div style="
              width: 0;
              height: 0;
              border-left: 6px solid transparent;
              border-right: 6px solid transparent;
              border-top: 8px solid ${pinColor};
            "></div>
          </div>
        `,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });

      const marker = L.marker([lat, lng], { icon: customIcon });

      marker.on('click', () => {
        setSelectedShopId(shop.id);
        setIsBottomCardMinimized(false);
        const origin = userLocationRef.current;
        if (origin) {
          drawDirectionRoute({ ...shop, lat, lng }, false, origin);
        } else {
          // Clear stale polyline from previous shop while waiting for GPS
          if (routePolylineRef.current && mapInstanceRef.current) {
            mapInstanceRef.current.removeLayer(routePolylineRef.current);
            routePolylineRef.current = null;
          }
          routeCoordinatesRef.current = [];
          setTurnSteps([]);
          setCurrentStepIndex(0);
          setIsTurnByTurnActive(false);
          setDirectionDistanceText(null);
          setLiveDistanceMeters(null);
          map.panTo([lat, lng], { animate: true });
          pendingTargetShopRef.current = { shop: { ...shop, lat, lng }, activateTurnByTurn: false };
          handleLocateMe();
        }
      });

      marker.addTo(layer);
    });

    const routeChanged = lastAutoFitRouteRef.current !== selectedRoute;
    const shouldAutoFit = (!hasInitialFitRef.current || routeChanged) && !selectedShopRef.current;

    if (shouldAutoFit) {
      if (bounds.length > 0) {
        map.fitBounds(bounds, { padding: [50, 50], maxZoom: 15 });
        hasInitialFitRef.current = true;
      } else if (selectedRoute !== 'all') {
        const routeCoords = getRouteCenterCoords(selectedRoute);
        map.setView(routeCoords, 14, { animate: true });
      }
      lastAutoFitRouteRef.current = selectedRoute;
    }
  }, [filteredShops, selectedRoute, shopCoordsMap]);

  const applyUserLocationOnMap = (
    latitude: number,
    longitude: number,
    speedKm = 0,
    shouldCenter = false,
    source: 'gps' | 'network' | 'ip' = 'gps',
    accuracyMeters?: number
  ) => {
    const valid = parseValidCoords(latitude, longitude);
    if (!valid) return;
    const [safeLat, safeLng] = valid;
    latitude = safeLat;
    longitude = safeLng;

    const prevSource = locationSourceRef.current;
    // Never overwrite a real GPS/network fix with a rough IP fallback
    if (source === 'ip' && (prevSource === 'gps' || prevSource === 'network')) {
      return;
    }

    // Prevent a coarse network/cell-tower reading (>150m) from overwriting a recent accurate GPS fix (<=50m)
    const incomingAcc = typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters)
      ? accuracyMeters
      : source === 'gps' ? 25 : source === 'network' ? 300 : 5000;
    const fixAgeMs = Date.now() - lastRealFixAtRef.current;
    if (
      !shouldCenter &&
      source === 'network' &&
      prevSource === 'gps' &&
      fixAgeMs < 30000 &&
      lastFixAccuracyRef.current <= 50 &&
      incomingAcc > 150
    ) {
      return;
    }

    const upgradedFromIp = prevSource === 'ip' && (source === 'gps' || source === 'network');
    if (source === 'gps' || source === 'network') {
      lastRealFixAtRef.current = Date.now();
      lastFixAccuracyRef.current = incomingAcc;
      permissionDeniedRef.current = false;
      setLocationError(null);
      setLocationErrorCode(null);
    }

    const nextOrigin = { lat: latitude, lng: longitude };
    locationSourceRef.current = source;
    setLocationSource(source);
    userLocationRef.current = nextOrigin;
    setUserLocation(nextOrigin);
    setLiveSpeedKmh(source === 'ip' ? 0 : speedKm);

    const map = mapInstanceRef.current;
    if (map && mapContainerRef.current) {
      try {
        const headingRotation = typeof liveHeadingRef.current === 'number' ? liveHeadingRef.current : 0;
        const pinBg = source === 'ip' ? '#d97706' : '#059669';
        const ringColor = source === 'ip' ? '#f59e0b' : '#10b981';
        const popupLabel =
          source === 'ip'
            ? '<b>আনুমানিক নেটওয়ার্ক অবস্থান (IP)</b><br/>সঠিক রুটের জন্য ব্রাউজার লোকেশন অনুমতি দিন।'
            : source === 'network'
            ? '<b>আপনার অবস্থান (Wi-Fi/মোবাইল নেটওয়ার্ক)</b>'
            : '<b>আপনার বর্তমান অবস্থান (Live GPS)</b>';

        if (userMarkerRef.current) {
          userMarkerRef.current.setLatLng([latitude, longitude]);
          userMarkerRef.current.setPopupContent(popupLabel);
          const markerEl = userMarkerRef.current.getElement();
          if (markerEl) {
            const rotator = markerEl.querySelector('.user-arrow-rotator') as HTMLElement | null;
            if (rotator) {
              rotator.style.transform = `rotate(${headingRotation}deg)`;
              rotator.style.background = pinBg;
            }
            const pingRing = markerEl.querySelector('.user-ping-ring') as HTMLElement | null;
            if (pingRing) {
              pingRing.style.borderColor = ringColor;
            }
            const speedPill = markerEl.querySelector('.user-speed-pill') as HTMLElement | null;
            if (speedPill) {
              if (source !== 'ip' && speedKm > 2) {
                speedPill.textContent = `${speedKm} km/h`;
                speedPill.style.display = 'block';
              } else {
                speedPill.style.display = 'none';
              }
            }
          }
        } else {
          const userIcon = L.divIcon({
            className: 'user-live-pin',
            html: `
              <div style="
                position: relative;
                width: 38px;
                height: 38px;
                display: flex;
                align-items: center;
                justify-content: center;
              ">
                <div class="user-ping-ring" style="
                  position: absolute;
                  inset: -4px;
                  border-radius: 50%;
                  border: 2px solid ${ringColor};
                  animation: ping 1.8s cubic-bezier(0, 0, 0.2, 1) infinite;
                "></div>
                <div class="user-arrow-rotator" style="
                  width: 32px;
                  height: 32px;
                  background: ${pinBg};
                  border: 2.5px solid white;
                  border-radius: 50%;
                  box-shadow: 0 4px 14px rgba(5, 150, 105, 0.55);
                  display: flex;
                  align-items: center;
                  justify-content: center;
                  transform: rotate(${headingRotation}deg);
                  transition: transform 0.4s ease;
                ">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="white" stroke="white" stroke-width="1.5">
                    <path d="M12 2L19 21L12 17L5 21L12 2Z" />
                  </svg>
                </div>
                <div class="user-speed-pill" style="display: ${source !== 'ip' && speedKm > 2 ? 'block' : 'none'}; position: absolute; bottom: -12px; background: #111827; color: #34d399; font-size: 9px; font-weight: 800; padding: 1px 4px; border-radius: 4px; white-space: nowrap; border: 1px solid #059669;">${speedKm} km/h</div>
              </div>
            `,
            iconSize: [38, 38],
            iconAnchor: [19, 19],
          });

          const marker = L.marker([latitude, longitude], { icon: userIcon }).addTo(map);
          marker.bindPopup(popupLabel);
          userMarkerRef.current = marker;
        }

        const prevPan = lastPannedCoordsRef.current;
        const movedMeters = prevPan
          ? calculateDistanceKm(prevPan.lat, prevPan.lng, latitude, longitude) * 1000
          : 999;

        if (shouldCenter || upgradedFromIp) {
          const activeShop = selectedShopRef.current;
          if (activeShop && !pendingTargetShopRef.current) {
            const [sLat, sLng] = resolveCoordsForShop(activeShop);
            const bounds = L.latLngBounds([
              [latitude, longitude],
              [sLat, sLng],
            ]);
            map.fitBounds(bounds, {
              paddingTopLeft: [40, 100],
              paddingBottomRight: [40, 60],
              maxZoom: 16,
              animate: true,
            });
          } else if (!activeShop) {
            map.setView([latitude, longitude], Math.max(map.getZoom(), source === 'ip' ? 11 : 15), {
              animate: true,
            });
          }
          lastPannedCoordsRef.current = nextOrigin;
        } else if (
          autoFollowRef.current &&
          selectedShopRef.current &&
          movedMeters >= 8 &&
          !pendingTargetShopRef.current &&
          source !== 'ip'
        ) {
          map.panTo([latitude, longitude], { animate: true });
          lastPannedCoordsRef.current = nextOrigin;
        }
      } catch {
        // Silently skip if map is currently detaching
      }
    }

    // Auto-launch navigation as soon as pending shop receives first fix
    if (pendingTargetShopRef.current) {
      const pending = pendingTargetShopRef.current;
      pendingTargetShopRef.current = null;
      const [fLat, fLng] = resolveCoordsForShop(pending.shop);
      drawDirectionRoute({ ...pending.shop, lat: fLat, lng: fLng }, pending.activateTurnByTurn, nextOrigin);
      return;
    }

    // If real GPS replaced a rough IP fallback while a shop is selected, immediately re-route from real GPS
    if (upgradedFromIp && selectedShopRef.current) {
      const activeShop = selectedShopRef.current;
      const [fLat, fLng] = resolveCoordsForShop(activeShop);
      drawDirectionRoute({ ...activeShop, lat: fLat, lng: fLng }, isTurnByTurnActiveRef.current, nextOrigin);
      return;
    }

    // Auto-update live distance and direction polyline if a shop is currently active
    const currentSelectedShop = selectedShopRef.current;
    if (currentSelectedShop) {
      const [sLat, sLng] = resolveCoordsForShop(currentSelectedShop);
      const distKm = calculateDistanceKm(latitude, longitude, sLat, sLng);
      const meters = Math.round(distKm * 1000);
      setLiveDistanceMeters(meters);
      const text = meters < 1000 ? `${meters} মিটার` : `${distKm.toFixed(2)} কিমি`;
      setDirectionDistanceText(text);

      const bearing = calculateBearingDegrees(latitude, longitude, sLat, sLng);
      liveHeadingRef.current = bearing;
      setLiveHeadingDeg(bearing);

      // Update arrow rotation immediately with fresh bearing
      const markerEl = userMarkerRef.current?.getElement();
      const rotator = markerEl?.querySelector('.user-arrow-rotator') as HTMLElement | null;
      if (rotator) {
        rotator.style.transform = `rotate(${bearing}deg)`;
      }

      // Turn-by-Turn Maneuver Step Progress & Speech Guidance (only for real GPS/network fixes)
      if (source !== 'ip') {
        const activeSteps = turnStepsRef.current;
        const activeStepIdx = currentStepIndexRef.current;
        if (isTurnByTurnActiveRef.current && activeSteps.length > 0) {
          const activeStep = activeSteps[activeStepIdx];
          if (activeStep) {
            const stepDistM = Math.round(
              calculateDistanceKm(latitude, longitude, activeStep.lat, activeStep.lng) * 1000
            );
            if (stepDistM <= 40 && activeStepIdx < activeSteps.length - 1) {
              const nextIdx = activeStepIdx + 1;
              setCurrentStepIndex(nextIdx);
              playTurnChime(isVoiceMutedRef.current);
              speakInstruction(activeSteps[nextIdx].instruction, isVoiceMutedRef.current);
            }
          }
        }

        // Arrival Announcement (< 35 meters)
        if (meters <= 35 && !hasAnnouncedArrivalRef.current) {
          hasAnnouncedArrivalRef.current = true;
          playTurnChime(isVoiceMutedRef.current);
          speakInstruction(`অভিনন্দন! আপনি ${currentSelectedShop.name}-এ পৌঁছে গেছেন।`, isVoiceMutedRef.current);
        }
      }

      // Smoothly update live polyline from device's live location to destination using nearest road vertex
      if (routePolylineRef.current && mapInstanceRef.current) {
        try {
          const fullCoords = routeCoordinatesRef.current;
          if (fullCoords && fullCoords.length > 2) {
            const nearestIdx = findClosestCoordIndex(fullCoords, latitude, longitude);
            const upcoming = fullCoords.slice(nearestIdx);
            routePolylineRef.current.setLatLngs([[latitude, longitude], ...upcoming]);
          } else {
            routePolylineRef.current.setLatLngs([
              [latitude, longitude],
              [sLat, sLng],
            ]);
          }
        } catch {}
      }
    }
  };

  // Build accurate, honest Bengali error messages for each geolocation error code
  const buildGeolocationErrorMessage = (code: number, usedIpFallback: boolean): string => {
    const suffix = usedIpFallback ? ' তাই আনুমানিক নেটওয়ার্ক অবস্থান দেখানো হচ্ছে।' : '';
    if (code === 1) {
      return `ব্রাউজার বা সাইটে লোকেশন অনুমতি (Permission) বন্ধ আছে—ফোনের GPS চালু থাকলেও Chrome-এর অ্যাড্রেস বারের 🔒 আইকন বা Site Settings থেকে Location "Allow" করুন।${suffix}`;
    }
    if (code === 2) {
      return `ফোনের লোকেশন সিগন্যাল পাওয়া যাচ্ছে না। ঘরের ভেতর থাকলে খোলা জায়গায় গিয়ে অথবা High Accuracy মোড অন করে আবার চেষ্টা করুন।${suffix}`;
    }
    if (code === 3) {
      return `GPS সিগন্যাল পেতে বেশি সময় লেগেছে (টাইমআউট)। নেটওয়ার্ক/খোলা জায়গায় গিয়ে "পুনরায় GPS খুঁজুন" চাপুন।${suffix}`;
    }
    return `সঠিক GPS অবস্থান পাওয়া যায়নি।${suffix}`;
  };

  // Live Navigation & Direction GPS Update Engine (watchPosition + gentle fallback poll)
  useEffect(() => {
    if (!isLiveTracking) {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      if (liveIntervalRef.current) {
        clearInterval(liveIntervalRef.current);
        liveIntervalRef.current = null;
      }
      gpsInFlightRef.current = false;
      return;
    }

    const fetchGpsFallbackPoll = () => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) return;
      if (permissionDeniedRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // Skip polling if watchPosition already delivered a fresh real fix in the last 5 seconds
      if (Date.now() - lastRealFixAtRef.current < 5000) return;
      if (gpsInFlightRef.current) return;

      gpsInFlightRef.current = true;
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          gpsInFlightRef.current = false;
          const spd = pos.coords.speed ? Math.round(pos.coords.speed * 3.6) : 0;
          const acc = typeof pos.coords.accuracy === 'number' ? pos.coords.accuracy : undefined;
          const src = acc !== undefined && acc <= 100 ? 'gps' : 'network';
          applyUserLocationOnMap(pos.coords.latitude, pos.coords.longitude, spd, false, src, acc);
        },
        (err) => {
          if (err.code === 1) {
            gpsInFlightRef.current = false;
            permissionDeniedRef.current = true;
            setLocationErrorCode(1);
            setLocationError(
              buildGeolocationErrorMessage(1, locationSourceRef.current === 'ip')
            );
            return;
          }
          // Network-based retry on timeout/signal unavailable
          navigator.geolocation?.getCurrentPosition(
            (pos2) => {
              gpsInFlightRef.current = false;
              const acc2 = typeof pos2.coords.accuracy === 'number' ? pos2.coords.accuracy : undefined;
              applyUserLocationOnMap(pos2.coords.latitude, pos2.coords.longitude, 0, false, 'network', acc2);
            },
            () => {
              gpsInFlightRef.current = false;
            },
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
          );
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
      );
    };

    // Watch position for smooth OS-level movement updates (low battery contention)
    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      try {
        watchIdRef.current = navigator.geolocation.watchPosition(
          (pos) => {
            const spd = pos.coords.speed ? Math.round(pos.coords.speed * 3.6) : 0;
            const acc = typeof pos.coords.accuracy === 'number' ? pos.coords.accuracy : undefined;
            const src = acc !== undefined && acc <= 100 ? 'gps' : 'network';
            applyUserLocationOnMap(pos.coords.latitude, pos.coords.longitude, spd, false, src, acc);
          },
          (err) => {
            if (err.code === 1) {
              permissionDeniedRef.current = true;
              setLocationErrorCode(1);
              setLocationError(
                buildGeolocationErrorMessage(1, locationSourceRef.current === 'ip')
              );
            }
          },
          { enableHighAccuracy: true, timeout: 12000, maximumAge: 3000 }
        );
      } catch {
        // ignore
      }
    }

    // Immediate initial poll if no recent fix exists
    fetchGpsFallbackPoll();

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        permissionDeniedRef.current = false;
        fetchGpsFallbackPoll();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    // Gentle 5s fallback poll (only runs if watchPosition stops delivering updates)
    liveIntervalRef.current = setInterval(() => {
      fetchGpsFallbackPoll();
    }, 5000);

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      if (liveIntervalRef.current) {
        clearInterval(liveIntervalRef.current);
        liveIntervalRef.current = null;
      }
      gpsInFlightRef.current = false;
    };
  }, [isLiveTracking]);

  // Locate User with request-ID race guard, multi-stage fallback & IP fallback protection
  const handleLocateMe = (centerCamera = true) => {
    const reqId = ++locateRequestIdRef.current;
    setIsLocating(true);
    setLocationError(null);
    setLocationErrorCode(null);
    permissionDeniedRef.current = false;

    const tryIPFallback = async (geoErrorCode: number) => {
      if (reqId !== locateRequestIdRef.current) return;
      const hasRealFix = () =>
        locationSourceRef.current === 'gps' || locationSourceRef.current === 'network';
      // Never replace an already-known real GPS/network location with a rough IP estimate
      if (hasRealFix()) {
        setIsLocating(false);
        setLocationErrorCode(geoErrorCode);
        setLocationError(buildGeolocationErrorMessage(geoErrorCode, false));
        return;
      }

      try {
        const res = await fetch('https://get.geojs.io/v1/ip/geo.json', {
          signal: AbortSignal.timeout(6000),
        });
        // Re-check after async network fetch in case a real GPS fix arrived in the meantime
        if (reqId !== locateRequestIdRef.current || hasRealFix()) {
          setIsLocating(false);
          return;
        }
        if (res.ok) {
          const data = await res.json();
          const validIp = parseValidCoords(data.latitude, data.longitude);
          if (validIp) {
            const [ipLat, ipLng] = validIp;
            setIsLocating(false);
            setLocationErrorCode(geoErrorCode);
            setLocationError(buildGeolocationErrorMessage(geoErrorCode, true));
            applyUserLocationOnMap(ipLat, ipLng, 0, centerCamera, 'ip', 5000);
            return;
          }
        }
      } catch {
        // ignore
      }
      if (reqId !== locateRequestIdRef.current || hasRealFix()) {
        setIsLocating(false);
        return;
      }
      setIsLocating(false);
      setLocationErrorCode(geoErrorCode);
      setLocationError(buildGeolocationErrorMessage(geoErrorCode, false));
    };

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      tryIPFallback(2);
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (reqId !== locateRequestIdRef.current) return;
        setIsLocating(false);
        setLocationError(null);
        setLocationErrorCode(null);
        const acc = typeof pos.coords.accuracy === 'number' ? pos.coords.accuracy : undefined;
        const src = acc !== undefined && acc <= 100 ? 'gps' : 'network';
        applyUserLocationOnMap(pos.coords.latitude, pos.coords.longitude, 0, centerCamera, src, acc);
        if (centerCamera) {
          shopListScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        }
      },
      (err1) => {
        if (reqId !== locateRequestIdRef.current) return;
        if (err1.code === 1) {
          permissionDeniedRef.current = true;
          tryIPFallback(1);
          return;
        }
        navigator.geolocation.getCurrentPosition(
          (pos2) => {
            if (reqId !== locateRequestIdRef.current) return;
            setIsLocating(false);
            setLocationError(null);
            setLocationErrorCode(null);
            const acc2 = typeof pos2.coords.accuracy === 'number' ? pos2.coords.accuracy : undefined;
            applyUserLocationOnMap(pos2.coords.latitude, pos2.coords.longitude, 0, centerCamera, 'network', acc2);
            if (centerCamera) {
              shopListScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
            }
          },
          (err2) => {
            tryIPFallback(err2.code || err1.code || 3);
          },
          { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
        );
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  };

  // High Accuracy Shop GPS Position Updater with validation and low-accuracy warning
  const handleUpdateShopGPS = (shopId: string) => {
    setLocationError(null);
    setLocationErrorCode(null);
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocationError('আপনার ডিভাইসে জিপিএস সাপোর্ট নেই');
      return;
    }

    const applyShopGPS = (latitude: number, longitude: number, accuracyMeters?: number) => {
      setIsUpdatingGPS(false);
      const valid = parseValidCoords(latitude, longitude);
      if (!valid) {
        setLocationError('সঠিক GPS স্থানাঙ্ক পাওয়া যায়নি। আবার চেষ্টা করুন।');
        return;
      }
      const preciseLat = Number(valid[0].toFixed(6));
      const preciseLng = Number(valid[1].toFixed(6));
      const src: 'gps' | 'network' =
        typeof accuracyMeters === 'number' && accuracyMeters <= 100 ? 'gps' : 'network';

      if (onUpdateShopCoordinates) {
        onUpdateShopCoordinates(shopId, preciseLat, preciseLng);
        setSelectedShopId(shopId);
        applyUserLocationOnMap(preciseLat, preciseLng, 0, true, src, accuracyMeters);
        if (mapInstanceRef.current) {
          mapInstanceRef.current.setView([preciseLat, preciseLng], 17);
        }
        if (typeof accuracyMeters === 'number' && accuracyMeters > 250) {
          setLocationError(
            `পিন সেভ হয়েছে, তবে সিগন্যাল দুর্বল ছিল (নির্ভুলতা: ±${Math.round(accuracyMeters)} মি.)। খোলা জায়গায় দাঁড়িয়ে আবার "জিপিএস পিন" চাপলে আরও সঠিক হবে।`
          );
        }
      }
    };

    setIsUpdatingGPS(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        applyShopGPS(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
      },
      (err1) => {
        if (err1.code === 1) {
          setIsUpdatingGPS(false);
          permissionDeniedRef.current = true;
          setLocationErrorCode(1);
          setLocationError(buildGeolocationErrorMessage(1, false));
          return;
        }
        navigator.geolocation.getCurrentPosition(
          (pos2) => {
            applyShopGPS(pos2.coords.latitude, pos2.coords.longitude, pos2.coords.accuracy);
          },
          (err) => {
            setIsUpdatingGPS(false);
            setLocationErrorCode(err.code || 2);
            setLocationError(buildGeolocationErrorMessage(err.code || 2, false));
          },
          { enableHighAccuracy: false, timeout: 10000, maximumAge: 0 }
        );
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  };

  // Automatically focus shop and draw turn-by-turn route if targetShopId is provided
  useEffect(() => {
    if (targetShopId) {
      if (lastNavigatedTargetIdRef.current === targetShopId) return;

      const found = shops.find((s) => s.id === targetShopId);
      if (found) {
        lastNavigatedTargetIdRef.current = targetShopId;
        if (selectedRoute !== 'all' && found.routeArea !== selectedRoute) {
          setSelectedRoute('all');
        }
        setSelectedShopId(found.id);
        setIsBottomCardMinimized(true);
        const [fLat, fLng] = resolveCoordsForShop(found);

        if (mapInstanceRef.current) {
          mapInstanceRef.current.setView([fLat, fLng], 16, { animate: true });
        }

        const currentOrigin = userLocationRef.current;
        if (currentOrigin) {
          const dist = calculateDistanceKm(currentOrigin.lat, currentOrigin.lng, fLat, fLng);
          const text = dist < 1 ? `${Math.round(dist * 1000)} মিটার` : `${dist.toFixed(2)} কিমি`;
          setDirectionDistanceText(text);
          drawDirectionRoute({ ...found, lat: fLat, lng: fLng }, true, currentOrigin);
        } else {
          pendingTargetShopRef.current = { shop: found, activateTurnByTurn: true };
          handleLocateMe();
        }
      }
    } else {
      lastNavigatedTargetIdRef.current = null;
    }
  }, [targetShopId, shops]);

  // Fetch real road route & turn-by-turn steps from free OSRM service or intelligent fallback
  const fetchRoadRouteAndSteps = async (
    startLat: number,
    startLng: number,
    destLat: number,
    destLng: number,
    shopName: string
  ): Promise<{
    coordinates: [number, number][];
    steps: NavigationTurnStep[];
    distanceMeters: number | null;
    durationSeconds: number | null;
  }> => {
    setIsRoutingLoading(true);
    try {
      const url = `https://router.project-osrm.org/route/v1/driving/${startLng},${startLat};${destLng},${destLat}?overview=full&geometries=geojson&steps=true`;
      const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
      if (!res.ok) throw new Error('OSRM API status ' + res.status);
      const data = await res.json();
      if (data.routes && data.routes.length > 0) {
        const route = data.routes[0];
        const coordinates: [number, number][] = route.geometry.coordinates.map(
          (c: [number, number]) => [c[1], c[0]]
        );
        const rawSteps = route.legs?.[0]?.steps || [];
        const steps: NavigationTurnStep[] = rawSteps.map((st: any, i: number) => {
          const type = st.maneuver?.type || 'turn';
          const modifier = st.maneuver?.modifier || 'straight';
          const road = st.name || '';
          let instruction = '';

          if (type === 'depart') {
            instruction = road ? `${road}-এ যাত্রা শুরু করুন` : 'যাত্রা শুরু করে সোজা এগোন';
          } else if (type === 'arrive') {
            instruction = `গন্তব্যে পৌঁছে গেছেন (${shopName})`;
          } else if (modifier.includes('left')) {
            instruction = modifier.includes('slight') ? 'হালকা বামে মোড় নিন' : 'বামে মোড় নিন';
            if (road) instruction += ` (${road})`;
          } else if (modifier.includes('right')) {
            instruction = modifier.includes('slight') ? 'হালকা ডানে মোড় নিন' : 'ডানে মোড় নিন';
            if (road) instruction += ` (${road})`;
          } else if (modifier === 'uturn') {
            instruction = 'ইউ-টার্ন নিয়ে ঘুরে যান';
          } else {
            instruction = road ? `${road}-এ সোজা চলুন` : 'সোজা এগিয়ে যান';
          }

          return {
            id: `step-${i}`,
            instruction,
            modifier: type === 'arrive' ? 'arrive' : modifier,
            distanceMeters: Math.round(st.distance || 0),
            roadName: road || 'প্রধান সড়ক',
            lat: st.maneuver?.location?.[1] || startLat,
            lng: st.maneuver?.location?.[0] || startLng,
          };
        });

        return {
          coordinates,
          steps,
          distanceMeters: typeof route.distance === 'number' ? Math.round(route.distance) : null,
          durationSeconds: typeof route.duration === 'number' ? Math.round(route.duration) : null,
        };
      }
    } catch (e) {
      console.warn('OSRM routing fallback used:', e);
    } finally {
      setIsRoutingLoading(false);
    }

    // Direct fallback steps if OSRM is slow or offline
    const distM = Math.round(calculateDistanceKm(startLat, startLng, destLat, destLng) * 1000);
    const bearing = calculateBearingDegrees(startLat, startLng, destLat, destLng);
    const dir = getCompassDirectionName(bearing);
    const fallbackSteps: NavigationTurnStep[] = [
      {
        id: 'step-0',
        instruction: `${dir} অভিমুখে যাত্রা শুরু করুন`,
        modifier: 'straight',
        distanceMeters: Math.max(50, Math.round(distM * 0.4)),
        roadName: 'প্রধান সংযোগ সড়ক',
        lat: startLat,
        lng: startLng,
      },
      {
        id: 'step-1',
        instruction: `দোকানের সংযোগ সড়কে অগ্রসর হোন (${dir})`,
        modifier: 'straight',
        distanceMeters: Math.max(50, Math.round(distM * 0.4)),
        roadName: 'বাজার সড়ক',
        lat: Number(((startLat + destLat) / 2).toFixed(6)),
        lng: Number(((startLng + destLng) / 2).toFixed(6)),
      },
      {
        id: 'step-2',
        instruction: `গন্তব্য (${shopName}) সামনেই অবস্থান করছে`,
        modifier: 'arrive',
        distanceMeters: Math.max(20, Math.round(distM * 0.2)),
        roadName: shopName,
        lat: destLat,
        lng: destLng,
      },
    ];

    return {
      coordinates: [
        [startLat, startLng],
        [destLat, destLng],
      ],
      steps: fallbackSteps,
      distanceMeters: null,
      durationSeconds: null,
    };
  };

  // Draw visual navigation polyline on map and start Turn-by-Turn GPS navigation
  const drawDirectionRoute = async (
    shop: Shop,
    activateTurnByTurn = true,
    coordsOverride?: { lat: number; lng: number }
  ) => {
    if (!mapInstanceRef.current) return;
    const map = mapInstanceRef.current;

    setIsLiveTracking(true);
    setAutoFollow(true);
    hasAnnouncedArrivalRef.current = false;

    const [sLat, sLng] = resolveCoordsForShop(shop);

    // Clear previous polyline
    if (routePolylineRef.current) {
      map.removeLayer(routePolylineRef.current);
      routePolylineRef.current = null;
    }

    const origin = coordsOverride || userLocationRef.current;
    if (!origin) {
      pendingTargetShopRef.current = { shop, activateTurnByTurn };
      handleLocateMe();
      return;
    }

    const requestId = ++routeRequestIdRef.current;

    const { coordinates, steps, distanceMeters: roadDistM, durationSeconds } = await fetchRoadRouteAndSteps(
      origin.lat,
      origin.lng,
      sLat,
      sLng,
      shop.name
    );

    // Ignore stale response if user switched to another shop while fetching
    if (requestId !== routeRequestIdRef.current) return;

    routeCoordinatesRef.current = coordinates;
    setRoadDurationSeconds(durationSeconds);

    if (!mapInstanceRef.current || !mapContainerRef.current) return;
    const currentMap = mapInstanceRef.current;

    try {
      if (routePolylineRef.current) {
        currentMap.removeLayer(routePolylineRef.current);
        routePolylineRef.current = null;
      }

      const polyline = L.polyline(coordinates, {
        color: locationSourceRef.current === 'ip' ? '#d97706' : '#059669',
        weight: 6,
        opacity: 0.9,
        dashArray: locationSourceRef.current === 'ip' ? '8, 8' : undefined,
        lineCap: 'round',
        lineJoin: 'round',
      });

      polyline.addTo(currentMap);
      routePolylineRef.current = polyline;

      // Remember this origin so the next GPS update does not immediately wipe out fitBounds
      lastPannedCoordsRef.current = origin;

      currentMap.fitBounds(polyline.getBounds(), {
        paddingTopLeft: [40, 100],
        paddingBottomRight: [40, 50],
        maxZoom: 17,
      });
    } catch {}

    setTurnSteps(steps);
    setCurrentStepIndex(0);

    if (activateTurnByTurn) {
      setIsTurnByTurnActive(true);
      setIsBottomCardMinimized(true);
      playTurnChime(isVoiceMutedRef.current);
      if (steps.length > 0) {
        speakInstruction(`যাত্রা শুরু করুন। ${steps[0].instruction}`, isVoiceMutedRef.current);
      }
      setTimeout(() => {
        map.invalidateSize();
      }, 150);
    }

    const straightDist = calculateDistanceKm(origin.lat, origin.lng, sLat, sLng);
    const meters = roadDistM !== null && roadDistM > 0 ? roadDistM : Math.round(straightDist * 1000);
    setLiveDistanceMeters(meters);
    const text = meters < 1000 ? `${meters} মিটার` : `${(meters / 1000).toFixed(2)} কিমি`;
    setDirectionDistanceText(text);

    const bearing = calculateBearingDegrees(origin.lat, origin.lng, sLat, sLng);
    liveHeadingRef.current = bearing;
    setLiveHeadingDeg(bearing);
  };

  // Close selected shop drawer and clear polyline
  const handleCloseSelectedShop = () => {
    pendingTargetShopRef.current = null;
    lastNavigatedTargetIdRef.current = null;
    routeCoordinatesRef.current = [];
    liveHeadingRef.current = null;
    setSelectedShopId(null);
    setDirectionDistanceText(null);
    setLiveDistanceMeters(null);
    setRoadDurationSeconds(null);
    setLiveHeadingDeg(null);
    setIsTurnByTurnActive(false);
    setIsBottomCardMinimized(false);
    setTurnSteps([]);
    setCurrentStepIndex(0);
    setShowStepsModal(false);
    hasAnnouncedArrivalRef.current = false;
    if (onClearTargetShop) onClearTargetShop();
    if (mapInstanceRef.current && routePolylineRef.current) {
      mapInstanceRef.current.removeLayer(routePolylineRef.current);
      routePolylineRef.current = null;
    }
  };

  // Focus a specific shop on the map & show route from current GPS location
  const handleFocusShop = (shop: Shop) => {
    setSelectedShopId(shop.id);
    setIsBottomCardMinimized(false);
    const [sLat, sLng] = resolveCoordsForShop(shop);
    const origin = userLocationRef.current;
    if (origin) {
      const dist = calculateDistanceKm(origin.lat, origin.lng, sLat, sLng);
      const text = dist < 1 ? `${Math.round(dist * 1000)} মিটার` : `${dist.toFixed(2)} কিমি`;
      setDirectionDistanceText(text);
      drawDirectionRoute({ ...shop, lat: sLat, lng: sLng }, false, origin);
      // If currently using rough IP location, gently retry getting real GPS
      if (locationSourceRef.current === 'ip' && !permissionDeniedRef.current) {
        handleLocateMe(false);
      }
    } else {
      // Clear stale polyline from any previously selected shop and fetch GPS
      if (routePolylineRef.current && mapInstanceRef.current) {
        mapInstanceRef.current.removeLayer(routePolylineRef.current);
        routePolylineRef.current = null;
      }
      routeCoordinatesRef.current = [];
      setRoadDurationSeconds(null);
      setTurnSteps([]);
      setCurrentStepIndex(0);
      setIsTurnByTurnActive(false);
      setDirectionDistanceText(null);
      setLiveDistanceMeters(null);
      if (mapInstanceRef.current) {
        mapInstanceRef.current.setView([sLat, sLng], 16, { animate: true });
      }
      pendingTargetShopRef.current = { shop: { ...shop, lat: sLat, lng: sLng }, activateTurnByTurn: false };
      handleLocateMe(true);
    }
  };

  // Get Safe Google Maps Turn-by-Turn GPS Navigation URL (omit origin if using rough IP fallback so Google Maps uses device GPS)
  const getDirectionsUrl = (shop: Shop) => {
    const [sLat, sLng] = resolveCoordsForShop(shop);
    const freshOrigin = userLocationRef.current || userLocation;
    const isRealOrigin =
      freshOrigin && (locationSourceRef.current === 'gps' || locationSourceRef.current === 'network');
    const originParam = isRealOrigin ? `&origin=${freshOrigin.lat},${freshOrigin.lng}` : '';
    return `https://www.google.com/maps/dir/?api=1&destination=${sLat},${sLng}${originParam}&dir_action=navigate`;
  };

  // Due Collection Submit (validates positive amount and guards against overpayment)
  const handleDueSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedShop) return;
    const maxDue = Math.max(0, Number(selectedShop.previousDue) || 0);
    if (maxDue <= 0) {
      setDueError('এই দোকানের কোনো বকেয়া নেই');
      return;
    }
    const amount = parseBanglaNumber(dueAmount, NaN);
    if (isNaN(amount) || amount <= 0) {
      setDueError('সঠিক টাকার অংক লিখুন');
      return;
    }
    if (amount > maxDue) {
      setDueError(`সর্বোচ্চ বকেয়া ৳${maxDue.toLocaleString()} এর বেশি আদায় করা যাবে না`);
      return;
    }
    setDueError(null);
    onRecordDuePayment(selectedShop.id, amount, dueMethod, dueNotes.trim() || undefined);
    setIsDueModalOpen(false);
    setDueAmount('');
    setDueNotes('');
  };

  return (
    <div className="space-y-3">
      {/* Top Header & Metrics Bar */}
      <div className="bg-white rounded-2xl p-3 sm:p-4 border border-neutral-200/90 shadow-xs flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center font-bold">
              <Compass className="w-5 h-5 text-emerald-700" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold text-neutral-900 leading-tight">
                ফিল্ড রুট ম্যাপ (Free Interactive Map)
              </h2>
              <p className="text-xs text-neutral-500">
                ওপেন-স্ট্রিট ম্যাপ দিয়ে দোকানের অবস্থান, বকেয়া ট্র্যাকিং ও দ্রুত নেভিগেশন
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
          {/* Live GPS Locate button */}
          <button
            type="button"
            onClick={() => handleLocateMe(true)}
            disabled={isLocating}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold shadow-xs transition-all disabled:opacity-50 cursor-pointer"
          >
            <LocateFixed className={`w-4 h-4 ${isLocating ? 'animate-spin' : ''}`} />
            <span>{isLocating ? 'লোকেশন ট্র্যাকিং...' : 'আমার অবস্থান (GPS)'}</span>
          </button>

          {/* Quick Stats */}
          <div className="flex items-center gap-1.5 text-xs font-semibold bg-neutral-100 px-2.5 py-1.5 rounded-xl border border-neutral-200">
            <span className="text-neutral-600">দোকান: {filteredShops.length}টি</span>
            <span className="text-neutral-300">|</span>
            <span className="text-rose-600">
              বকেয়া: ৳
              {filteredShops
                .reduce((sum, s) => sum + (Number(s.previousDue) || 0), 0)
                .toLocaleString()}
            </span>
          </div>
        </div>
      </div>

      {locationError && (
        <div
          className={`text-xs px-3 py-2.5 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 border ${
            locationErrorCode === 1
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              className={`w-4 h-4 shrink-0 mt-0.5 ${
                locationErrorCode === 1 ? 'text-rose-600' : 'text-amber-600'
              }`}
            />
            <span className="leading-snug">{locationError}</span>
          </div>
          <button
            type="button"
            onClick={() => handleLocateMe(true)}
            disabled={isLocating}
            className="self-start sm:self-center shrink-0 px-2.5 py-1 rounded-lg bg-white border border-current/25 text-[11px] font-bold hover:bg-neutral-50 cursor-pointer disabled:opacity-50"
          >
            {isLocating ? 'খুঁজছে...' : 'পুনরায় GPS খুঁজুন'}
          </button>
        </div>
      )}

      {/* Filter Toolbar */}
      <div className="bg-white rounded-2xl p-2.5 sm:p-3 border border-neutral-200/90 shadow-xs flex flex-wrap items-center gap-2">
        {/* Search */}
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-neutral-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="ম্যাপে দোকান বা ফোন খুঁজুন..."
            className="w-full text-xs pl-8 pr-3 py-1.5 rounded-xl border border-neutral-300 text-neutral-900 focus:outline-hidden focus:ring-2 focus:ring-emerald-600"
          />
        </div>

        {/* Route Selector */}
        <select
          value={selectedRoute}
          onChange={(e) => setSelectedRoute(e.target.value)}
          className="text-xs bg-neutral-100 border border-neutral-300 rounded-xl px-2.5 py-1.5 text-neutral-800 font-medium focus:outline-hidden"
        >
          <option value="all">সকল রুট ({shops.length})</option>
          {routes.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>

        {/* Due filter chips */}
        <div className="flex items-center gap-1 text-xs">
          <button
            onClick={() => setDueFilter('ALL')}
            className={`px-2.5 py-1 rounded-lg font-semibold transition-colors ${
              dueFilter === 'ALL'
                ? 'bg-neutral-800 text-white'
                : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200'
            }`}
          >
            সব ({dueFilterCounts.all})
          </button>
          <button
            onClick={() => setDueFilter('DUE')}
            className={`px-2.5 py-1 rounded-lg font-semibold transition-colors ${
              dueFilter === 'DUE'
                ? 'bg-rose-600 text-white'
                : 'bg-rose-50 text-rose-700 hover:bg-rose-100'
            }`}
          >
            বকেয়া দোকান ({dueFilterCounts.due})
          </button>
          <button
            onClick={() => setDueFilter('PAID')}
            className={`px-2.5 py-1 rounded-lg font-semibold transition-colors ${
              dueFilter === 'PAID'
                ? 'bg-emerald-600 text-white'
                : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
            }`}
          >
            পরিশোধিত ({dueFilterCounts.paid})
          </button>
        </div>
      </div>

      {/* Main Map & Side List Container */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        {/* Map Column: Controls bar above + unobstructed Map + Shop Details cleanly below (or overlay in fullscreen only) */}
        <div className="lg:col-span-8 xl:col-span-9 space-y-2.5">
          {/* Compact Non-Overlapping Map Layer & Cache Bar (always cleanly above the map canvas) */}
          {!isFullScreenMap && (
            <div className="bg-white rounded-2xl p-2 border border-neutral-200/90 shadow-xs flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 text-[11px] font-bold overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setMapLayerType('outdoor')}
                  className={`px-2.5 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer ${
                    mapLayerType === 'outdoor'
                      ? 'bg-emerald-700 text-white shadow-xs'
                      : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
                  }`}
                >
                  আউটডোর
                </button>
                <button
                  type="button"
                  onClick={() => setMapLayerType('satellite')}
                  className={`px-2.5 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer ${
                    mapLayerType === 'satellite'
                      ? 'bg-emerald-700 text-white shadow-xs'
                      : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
                  }`}
                >
                  স্যাটেলাইট
                </button>
                <button
                  type="button"
                  onClick={() => setMapLayerType('streets')}
                  className={`px-2.5 py-1.5 rounded-lg transition-all flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                    mapLayerType === 'streets'
                      ? 'bg-neutral-900 text-white shadow-xs'
                      : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
                  }`}
                >
                  <Layers className="w-3 h-3" />
                  <span>রোড ম্যাপ</span>
                </button>
              </div>

              <div className="flex items-center gap-1.5 text-[10px] font-bold">
                <div className="bg-emerald-950 text-emerald-200 px-2 py-1.5 rounded-lg flex items-center gap-1.5">
                  <HardDrive className="w-3 h-3 text-emerald-400 shrink-0" />
                  <span>ক্যাশ: {cachedTileCount}</span>
                  {cachedTileCount > 0 && (
                    <button
                      type="button"
                      onClick={async () => {
                        await clearTileCache();
                        setCachedTileCount(0);
                      }}
                      className="text-emerald-400 hover:text-rose-300 cursor-pointer"
                      title="ম্যাপ টাইল ক্যাশ পরিষ্কার করুন"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setIsFullScreenMap(true)}
                  className="bg-neutral-100 hover:bg-neutral-200 text-neutral-800 px-2 py-1.5 rounded-lg border border-neutral-200 flex items-center gap-1 cursor-pointer transition-colors"
                  title="ম্যাপ বড় করে দেখুন (ফুলস্ক্রিন)"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">ফুলস্ক্রিন</span>
                </button>
              </div>
            </div>
          )}

          {/* Map Canvas */}
          <div
            className={`transition-all duration-300 ${
              isFullScreenMap
                ? 'fixed inset-0 z-[60] w-screen h-screen rounded-none border-0 bg-neutral-200'
                : `relative bg-neutral-200 rounded-3xl overflow-hidden border border-neutral-300 shadow-sm ${
                    isTurnByTurnActive ? 'h-[420px] sm:h-[520px]' : 'h-[360px] sm:h-[460px]'
                  }`
            }`}
          >
            <div ref={mapContainerRef} className="w-full h-full z-0" />

            {/* Fullscreen-only compact top-right layer switcher & exit button */}
            {isFullScreenMap && (
              <div className="absolute top-3 right-3 z-[450] flex items-center gap-1.5 pointer-events-auto">
                <div className="bg-white/95 backdrop-blur-xs p-1 rounded-xl border border-neutral-200 shadow-md flex items-center gap-1 text-[10px] font-bold">
                  <button
                    type="button"
                    onClick={() => setMapLayerType('outdoor')}
                    className={`px-2 py-1 rounded-lg cursor-pointer ${
                      mapLayerType === 'outdoor' ? 'bg-emerald-700 text-white' : 'text-neutral-700'
                    }`}
                  >
                    আউটডোর
                  </button>
                  <button
                    type="button"
                    onClick={() => setMapLayerType('satellite')}
                    className={`px-2 py-1 rounded-lg cursor-pointer ${
                      mapLayerType === 'satellite' ? 'bg-emerald-700 text-white' : 'text-neutral-700'
                    }`}
                  >
                    স্যাটেলাইট
                  </button>
                  <button
                    type="button"
                    onClick={() => setMapLayerType('streets')}
                    className={`px-2 py-1 rounded-lg cursor-pointer ${
                      mapLayerType === 'streets' ? 'bg-neutral-900 text-white' : 'text-neutral-700'
                    }`}
                  >
                    রোড
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setIsFullScreenMap(false)}
                  className="bg-white/95 hover:bg-neutral-100 text-neutral-900 p-2 rounded-xl border border-neutral-200 shadow-md cursor-pointer"
                  title="ফুলস্ক্রিন বন্ধ করুন"
                >
                  <Minimize2 className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Turn-by-Turn Driver Navigation HUD (Top-Left when active) */}
            {selectedShop && isTurnByTurnActive && (
              <div
                className={`absolute left-3 z-[450] animate-in fade-in slide-in-from-top duration-200 ${
                  isFullScreenMap ? 'top-14 sm:top-3 max-w-[calc(100%-24px)] sm:max-w-sm' : 'top-3 right-3 sm:right-auto sm:max-w-sm'
                }`}
              >
                <div className="bg-neutral-900/95 backdrop-blur-md text-white rounded-2xl border border-emerald-500/50 shadow-2xl overflow-hidden">
                  <div className="p-2.5 sm:p-3 bg-gradient-to-r from-emerald-800 to-teal-800 flex items-center gap-2.5">
                    <div className="w-9 h-9 rounded-xl bg-white/15 border border-white/25 flex items-center justify-center shrink-0">
                      {renderManeuverIcon(turnSteps[currentStepIndex]?.modifier || 'straight', 'w-5 h-5 text-white')}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs sm:text-sm font-black text-white leading-snug line-clamp-2">
                        {isRoutingLoading
                          ? 'সড়ক রুট নির্ণয় হচ্ছে...'
                          : turnSteps[currentStepIndex]?.instruction || `${selectedShop.name}-এর দিকে এগোন`}
                      </div>
                      <div className="text-[10px] text-emerald-200 font-semibold flex items-center gap-1.5 mt-0.5 truncate">
                        <span>
                          {turnSteps[currentStepIndex]?.distanceMeters
                            ? `পরবর্তী ধাপ: ${turnSteps[currentStepIndex].distanceMeters} মি.`
                            : locationSource === 'ip'
                            ? 'আনুমানিক অবস্থান'
                            : 'লাইভ নির্দেশনা'}
                        </span>
                        {turnSteps[currentStepIndex]?.roadName && (
                          <>
                            <span>•</span>
                            <span className="truncate">{turnSteps[currentStepIndex].roadName}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="px-2.5 py-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-bold bg-neutral-950/90">
                    <div className="flex items-center gap-1.5 text-emerald-400 font-mono">
                      <span>
                        মোট:{' '}
                        {liveDistanceMeters !== null
                          ? liveDistanceMeters < 1000
                            ? `${liveDistanceMeters} মি.`
                            : `${(liveDistanceMeters / 1000).toFixed(2)} কিমি`
                          : directionDistanceText || '...'}
                      </span>
                      {liveSpeedKmh > 2 && (
                        <span className="text-neutral-400">• {liveSpeedKmh} km/h</span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setIsVoiceMuted((prev) => !prev)}
                        className={`px-2 py-1 rounded-lg flex items-center gap-1 cursor-pointer transition-colors ${
                          !isVoiceMuted
                            ? 'bg-emerald-700 text-white'
                            : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700'
                        }`}
                        title={isVoiceMuted ? 'আওয়াজ চালু করুন' : 'আওয়াজ বন্ধ করুন'}
                      >
                        {isVoiceMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                        <span>{isVoiceMuted ? 'মিউট' : 'আওয়াজ'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          const next = !autoFollow;
                          setAutoFollow(next);
                          if (next && mapInstanceRef.current && userLocation) {
                            mapInstanceRef.current.setView([userLocation.lat, userLocation.lng], 16, { animate: true });
                          }
                        }}
                        className={`px-2 py-1 rounded-lg flex items-center gap-1 cursor-pointer transition-colors ${
                          autoFollow
                            ? 'bg-emerald-600 text-white'
                            : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700'
                        }`}
                        title="ক্যামেরা অটো-ফলো চালু/বন্ধ"
                      >
                        <Target className="w-3 h-3" />
                        <span>{autoFollow ? 'অটো-লক' : 'লক'}</span>
                      </button>

                      {turnSteps.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowStepsModal(true)}
                          className="px-2 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-1 cursor-pointer transition-colors"
                          title="সবগুলো মোড় ও নির্দেশনা তালিকা দেখুন"
                        >
                          <List className="w-3 h-3" />
                          <span>ধাপ ({turnSteps.length})</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Standard Compact Compass Top Banner if Turn-by-Turn is NOT active */}
            {selectedShop && userLocation && !isTurnByTurnActive && (
              <div
                className={`absolute left-3 z-[450] animate-in fade-in slide-in-from-top duration-200 ${
                  isFullScreenMap ? 'top-14 sm:top-3 max-w-[calc(100%-24px)] sm:max-w-xs' : 'top-3 right-3 sm:right-auto sm:max-w-xs'
                }`}
              >
                <div className="bg-neutral-900/92 backdrop-blur-md text-white p-2.5 rounded-2xl border border-neutral-700/80 shadow-xl">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <div
                        className={`w-7 h-7 rounded-full border flex items-center justify-center shrink-0 transition-transform duration-500 ${
                          locationSource === 'ip'
                            ? 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                            : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                        }`}
                        style={{
                          transform: `rotate(${liveHeadingDeg || 0}deg)`,
                        }}
                        title="দোকানের দিকে কম্পাস অভিমুখ"
                      >
                        <NavIcon className="w-3.5 h-3.5 fill-current" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[11px] font-black text-white leading-tight truncate">
                          {locationSource === 'ip'
                            ? 'আনুমানিক নেটওয়ার্ক অবস্থান'
                            : liveDistanceMeters !== null && liveDistanceMeters <= 35
                            ? 'দোকানের সামনে আছেন'
                            : liveHeadingDeg !== null
                            ? getCompassDirectionName(liveHeadingDeg)
                            : 'অগ্রসর হোন'}
                        </div>
                        <div
                          className={`text-[10px] font-bold font-mono truncate ${
                            locationSource === 'ip' ? 'text-amber-300' : 'text-emerald-400'
                          }`}
                        >
                          {liveDistanceMeters !== null
                            ? liveDistanceMeters < 1000
                              ? `${locationSource === 'ip' ? '~' : ''}${liveDistanceMeters} মি. বাকি`
                              : `${locationSource === 'ip' ? '~' : ''}${(liveDistanceMeters / 1000).toFixed(2)} কিমি বাকি`
                            : ''}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        if (locationSource === 'ip') {
                          handleLocateMe(true);
                          return;
                        }
                        setAutoFollow(true);
                        if (mapInstanceRef.current && userLocation) {
                          mapInstanceRef.current.setView([userLocation.lat, userLocation.lng], 16, { animate: true });
                        }
                      }}
                      className={`shrink-0 px-2 py-1 rounded-xl text-[10px] font-extrabold flex items-center gap-1 cursor-pointer transition-all active:scale-95 ${
                        locationSource === 'ip'
                          ? 'bg-amber-500 hover:bg-amber-400 text-neutral-950'
                          : autoFollow
                          ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs'
                          : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300 border border-neutral-600'
                      }`}
                    >
                      <LocateFixed className="w-3 h-3" />
                      <span>{locationSource === 'ip' ? 'GPS রিফ্রেশ' : autoFollow ? 'অটো-লক' : 'লক করুন'}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Compact Map Legend Pill (bottom-left above Leaflet attribution bar, clear of zoom controls) */}
            {(!isFullScreenMap || !selectedShop || isBottomCardMinimized) && (
              <div className="absolute bottom-7 left-2 z-[400] bg-white/95 backdrop-blur-xs px-2.5 py-1 rounded-xl border border-neutral-200 shadow-xs text-[10px] font-bold flex items-center gap-2 pointer-events-auto">
                <span className="flex items-center gap-1 text-rose-600">
                  <span className="w-2 h-2 rounded-full bg-rose-600" />
                  বকেয়া
                </span>
                <span className="flex items-center gap-1 text-emerald-600">
                  <span className="w-2 h-2 rounded-full bg-emerald-600" />
                  পরিশোধিত
                </span>
                <span className="text-neutral-500" title="যেসব দোকানে GPS সেট করা হয়নি সেগুলোতে ~ চিহ্ন থাকে">
                  ~ আনুমানিক
                </span>
                {userLocation && (
                  <span
                    className={`flex items-center gap-1 ${
                      locationSource === 'ip' ? 'text-amber-600' : 'text-blue-600'
                    }`}
                  >
                    <span
                      className={`w-2 h-2 rounded-full ${
                        locationSource === 'ip' ? 'bg-amber-500' : 'bg-blue-600 animate-pulse'
                      }`}
                    />
                    {locationSource === 'ip' ? 'IP' : 'আমি'}
                  </span>
                )}
              </div>
            )}

            {/* Fullscreen-only Floating Minimize/Show controls */}
            {isFullScreenMap && selectedShop && isBottomCardMinimized && (
              <div className="absolute bottom-11 left-3 z-[450] flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCloseSelectedShop}
                  className="px-2.5 py-1.5 bg-neutral-900/90 hover:bg-rose-900 text-white rounded-xl text-xs font-bold shadow-md border border-neutral-700 flex items-center gap-1 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5 text-rose-400" />
                  <span>বন্ধ</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsBottomCardMinimized(false)}
                  className="px-2.5 py-1.5 bg-white/95 text-neutral-800 rounded-xl text-xs font-bold shadow-md border border-neutral-300 flex items-center gap-1 cursor-pointer"
                >
                  <Store className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="truncate max-w-[140px]">{selectedShop.name}</span>
                </button>
              </div>
            )}
          </div>

          {/* SELECTED SHOP CARD: Placed cleanly BELOW map in normal mode (zero overlap!) or bottom sheet in fullscreen */}
          {selectedShop && (!isFullScreenMap || !isBottomCardMinimized) && (
            <div
              className={
                isFullScreenMap
                  ? 'fixed bottom-3 left-3 right-3 z-[65] bg-white/98 backdrop-blur-md rounded-2xl p-3 border border-neutral-200 shadow-2xl max-w-xl mx-auto max-h-[42vh] overflow-y-auto'
                  : 'bg-white rounded-2xl p-3 sm:p-3.5 border border-neutral-200/90 shadow-xs'
              }
            >
              {/* Live Tracking / Approximate Location Status Banner */}
              <div
                className={`mb-2.5 p-2.5 rounded-xl border ${
                  locationSource === 'ip'
                    ? 'bg-amber-50 border-amber-200'
                    : 'bg-gradient-to-r from-emerald-50 via-teal-50 to-blue-50 border-emerald-200/90'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="relative flex h-2.5 w-2.5 shrink-0">
                      {isLiveTracking && locationSource !== 'ip' && (
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                      )}
                      <span
                        className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                          locationSource === 'ip'
                            ? 'bg-amber-500'
                            : isLiveTracking
                            ? 'bg-emerald-600'
                            : 'bg-neutral-400'
                        }`}
                      ></span>
                    </span>
                    <span
                      className={`text-[11px] font-black flex items-center gap-1 truncate ${
                        locationSource === 'ip' ? 'text-amber-900' : 'text-emerald-950'
                      }`}
                    >
                      <Radio
                        className={`w-3.5 h-3.5 shrink-0 ${
                          locationSource === 'ip' ? 'text-amber-600' : 'text-emerald-700'
                        }`}
                      />
                      {locationSource === 'ip'
                        ? 'আনুমানিক IP অবস্থান — সঠিক দূরত্বের জন্য GPS অনুমতি দিন'
                        : isLiveTracking
                        ? 'লাইভ ডিরেকশন সক্রিয় (রিয়েল-টাইম GPS)'
                        : 'লাইভ ট্র্যাকিং স্থগিত'}
                    </span>
                  </div>

                  {locationSource === 'ip' ? (
                    <button
                      type="button"
                      onClick={() => handleLocateMe(true)}
                      disabled={isLocating}
                      className="shrink-0 px-2 py-0.5 rounded-lg text-[10px] font-extrabold border bg-white hover:bg-amber-100 text-amber-900 border-amber-300 cursor-pointer disabled:opacity-50"
                    >
                      {isLocating ? 'খুঁজছে...' : 'GPS রিফ্রেশ'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setIsLiveTracking((prev) => !prev)}
                      className="shrink-0 px-2 py-0.5 rounded-lg text-[10px] font-extrabold border bg-white hover:bg-neutral-50 text-neutral-800 border-neutral-300 flex items-center gap-1 cursor-pointer active:scale-95 transition-all"
                    >
                      {isLiveTracking ? (
                        <>
                          <Pause className="w-3 h-3 text-neutral-600" />
                          <span>পজ</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3 h-3 text-emerald-600" />
                          <span>চালু</span>
                        </>
                      )}
                    </button>
                  )}
                </div>

                {/* Distance & Readable Real-Time Direction Details */}
                <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-center">
                  <div className="bg-white/90 p-1.5 rounded-lg border border-neutral-200/70">
                    <span className="text-[9px] text-neutral-500 font-bold block">
                      {locationSource === 'ip' ? 'আনুমানিক দূরত্ব' : 'দোকানের দূরত্ব'}
                    </span>
                    <span
                      className={`text-xs sm:text-sm font-black font-mono ${
                        locationSource === 'ip' ? 'text-amber-700' : 'text-emerald-700'
                      }`}
                    >
                      {liveDistanceMeters !== null
                        ? liveDistanceMeters < 1000
                          ? `${liveDistanceMeters} মিটার`
                          : `${(liveDistanceMeters / 1000).toFixed(2)} কিমি`
                        : directionDistanceText || 'নির্ণয় হচ্ছে...'}
                    </span>
                  </div>

                  <div className="bg-white/90 p-1.5 rounded-lg border border-neutral-200/70">
                    <span className="text-[9px] text-neutral-500 font-bold flex items-center justify-center gap-0.5">
                      <Bike className="w-2.5 h-2.5 text-blue-600" />
                      বাইকে আনুমানিক
                    </span>
                    <span className="text-xs font-black text-blue-700">
                      {roadDurationSeconds !== null && roadDurationSeconds > 0
                        ? formatDurationBn(roadDurationSeconds / 60)
                        : liveDistanceMeters !== null
                        ? formatDurationBn((liveDistanceMeters / 1000 / 22) * 60)
                        : '...'}
                    </span>
                  </div>

                  <div className="bg-white/90 p-1.5 rounded-lg border border-neutral-200/70">
                    <span className="text-[9px] text-neutral-500 font-bold flex items-center justify-center gap-0.5">
                      <Footprints className="w-2.5 h-2.5 text-amber-600" />
                      হেঁটে আনুমানিক
                    </span>
                    <span className="text-xs font-black text-amber-700">
                      {liveDistanceMeters !== null
                        ? formatDurationBn((liveDistanceMeters / 1000 / 4.5) * 60)
                        : '...'}
                    </span>
                  </div>

                  <div className="bg-white/90 p-1.5 rounded-lg border border-neutral-200/70">
                    <span className="text-[9px] text-neutral-500 font-bold flex items-center justify-center gap-0.5">
                      <Compass className="w-2.5 h-2.5 text-purple-600" />
                      অভিমুখ (দিক)
                    </span>
                    <span className="text-[11px] font-black text-purple-800 truncate block">
                      {liveHeadingDeg !== null ? getCompassDirectionName(liveHeadingDeg) : 'সোজা'}
                    </span>
                  </div>
                </div>

                {locationSource !== 'ip' && liveDistanceMeters !== null && liveDistanceMeters <= 35 && (
                  <div className="mt-1.5 px-2 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-extrabold flex items-center justify-center gap-1 animate-pulse">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>🎉 আপনি দোকানে পৌঁছেছেন! বকেয়া আদায় বা অর্ডার সংগ্রহ করুন।</span>
                  </div>
                )}
              </div>

              {/* Shop Header & Info */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-extrabold text-sm sm:text-base text-neutral-900">
                      {selectedShop.name}
                    </h3>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        (Number(selectedShop.previousDue) || 0) > 0
                          ? 'bg-rose-100 text-rose-800'
                          : 'bg-emerald-100 text-emerald-800'
                      }`}
                    >
                      {(Number(selectedShop.previousDue) || 0) > 0
                        ? `বকেয়া: ৳${(Number(selectedShop.previousDue) || 0).toLocaleString()}`
                        : 'পরিশোধিত'}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-500 mt-0.5">
                    মালিক: {selectedShop.ownerName} | {selectedShop.routeArea}
                  </p>
                  <p className="text-xs text-neutral-600 mt-0.5 flex items-center gap-1 truncate">
                    <MapPin className="w-3 h-3 text-neutral-400 shrink-0" />
                    {selectedShop.address}
                  </p>
                  {!hasValidCoords(selectedShop.lat, selectedShop.lng) && (
                    <p className="text-[10.5px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1 mt-1 inline-flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                      <span>আনুমানিক লোকেশন দেখানো হচ্ছে—দোকানে দাঁড়িয়ে নিচের "জিপিএস পিন" চাপুন।</span>
                    </p>
                  )}
                </div>

                {/* Card Header Actions */}
                <div className="flex items-center gap-1.5 shrink-0">
                  {isFullScreenMap && isTurnByTurnActive && (
                    <button
                      type="button"
                      onClick={() => setIsBottomCardMinimized(true)}
                      className="px-2.5 py-1 rounded-xl bg-emerald-100 hover:bg-emerald-200 text-emerald-900 text-xs font-black flex items-center gap-1 cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5 text-emerald-700" />
                      <span>ম্যাপ</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      if (isFullScreenMap && isTurnByTurnActive) {
                        setIsBottomCardMinimized(true);
                      } else {
                        handleCloseSelectedShop();
                      }
                    }}
                    className="w-7 h-7 rounded-full bg-neutral-100 text-neutral-600 hover:bg-neutral-200 flex items-center justify-center text-xs font-bold cursor-pointer transition-colors"
                    title="বন্ধ করুন"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3 pt-2.5 border-t border-neutral-100">
                <button
                  type="button"
                  onClick={() => {
                    if (isTurnByTurnActive) {
                      if (isFullScreenMap) setIsBottomCardMinimized(true);
                    } else {
                      drawDirectionRoute(selectedShop, true);
                      if (isFullScreenMap) setIsBottomCardMinimized(true);
                    }
                  }}
                  className={`col-span-2 sm:col-span-4 flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl text-xs font-black shadow-sm transition-all cursor-pointer active:scale-95 ${
                    isTurnByTurnActive
                      ? 'bg-neutral-900 text-emerald-400 border border-emerald-500'
                      : 'bg-gradient-to-r from-emerald-700 to-teal-700 hover:from-emerald-600 hover:to-teal-600 text-white shadow-emerald-900/20'
                  }`}
                >
                  <NavIcon className={`w-4 h-4 ${isTurnByTurnActive ? 'text-emerald-400' : 'text-white'}`} />
                  <span>
                    {isTurnByTurnActive
                      ? 'টার্ন-বাই-টার্ন লাইভ নেভিগেশন চলছে'
                      : 'টার্ন-বাই-টার্ন লাইভ জিপিএস নেভিগেশন শুরু করুন'}
                  </span>
                  {turnSteps.length > 0 && !isTurnByTurnActive && (
                    <span className="text-[10px] bg-white/20 px-1.5 py-0.5 rounded-full font-mono">
                      {turnSteps.length}টি মোড়
                    </span>
                  )}
                </button>

                {isTurnByTurnActive && (
                  <button
                    type="button"
                    onClick={handleCloseSelectedShop}
                    className="col-span-2 sm:col-span-4 flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-xl text-xs font-bold bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 transition-colors cursor-pointer active:scale-95"
                  >
                    <X className="w-3.5 h-3.5 text-rose-600" />
                    <span>নেভিগেশন সমাপ্ত করুন</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onSelectShopForOrder(selectedShop.id)}
                  className="flex items-center justify-center gap-1 py-2 px-1 bg-emerald-700 hover:bg-emerald-600 text-white font-bold rounded-xl text-[11px] shadow-xs transition-colors cursor-pointer active:scale-95"
                >
                  <Store className="w-3.5 h-3.5 shrink-0" />
                  <span>অর্ডার</span>
                </button>

                <button
                  type="button"
                  onClick={() => setIsDueModalOpen(true)}
                  className="flex items-center justify-center gap-1 py-2 px-1 bg-amber-500 hover:bg-amber-400 text-neutral-950 font-bold rounded-xl text-[11px] shadow-xs transition-colors cursor-pointer active:scale-95"
                >
                  <DollarSign className="w-3.5 h-3.5 shrink-0" />
                  <span>বকেয়া আদায়</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    drawDirectionRoute(selectedShop, false);
                    openExternalLinkSafe(getDirectionsUrl(selectedShop));
                  }}
                  className="flex items-center justify-center gap-1 py-2 px-1 bg-neutral-900 hover:bg-neutral-800 text-white font-bold rounded-xl text-[11px] shadow-xs transition-colors cursor-pointer active:scale-95"
                  title="গুগল ম্যাপে লাইভ টার্ন-বাই-টার্ন নেভিগেশন খুলুন"
                >
                  <NavIcon className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                  <span>গুগল নেভিগেশন</span>
                </button>

                {onUpdateShopCoordinates && (
                  <button
                    type="button"
                    onClick={() => handleUpdateShopGPS(selectedShop.id)}
                    disabled={isUpdatingGPS}
                    className="flex items-center justify-center gap-1 py-2 px-1 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-xl text-[11px] shadow-xs transition-colors disabled:opacity-50 cursor-pointer active:scale-95"
                    title="দোকানের সামনে দাঁড়িয়ে লাইভ জিপিএস লোকেশন আপডেট করুন"
                  >
                    <LocateFixed className={`w-3.5 h-3.5 text-blue-200 shrink-0 ${isUpdatingGPS ? 'animate-spin' : ''}`} />
                    <span>{isUpdatingGPS ? 'সেট হচ্ছে...' : 'জিপিএস পিন'}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right: Route Shops List & Nearest Shops */}
        <div className="lg:col-span-4 xl:col-span-3 space-y-2.5">
          <div className="bg-white rounded-2xl p-3 border border-neutral-200/90 shadow-xs">
            <div className="flex items-start justify-between gap-2 mb-2">
              <div className="min-w-0">
                <h4 className="text-xs font-bold text-neutral-800 leading-tight">
                  {userLocation
                    ? locationSource === 'ip'
                      ? 'দোকানসমূহ (আনুমানিক অবস্থান)'
                      : 'নিকটবর্তী দোকান (রিয়েল দূরত্ব অনুযায়ী)'
                    : 'রুটের দোকান তালিকা'}
                </h4>
                {userLocation && (
                  <p className="text-[10px] text-neutral-500 font-semibold mt-0.5">
                    রিয়েল GPS: <strong className="text-emerald-700">{realGpsCounts.real}টি</strong>
                    {realGpsCounts.missing > 0 && (
                      <>
                        {' '}• পিন নেই: <strong className="text-amber-700">{realGpsCounts.missing}টি</strong>
                      </>
                    )}
                  </p>
                )}
              </div>
              <span className="text-[11px] text-neutral-500 font-bold shrink-0">
                ({(userLocation ? nearestShops : filteredShops).length})
              </span>
            </div>

            {userLocation && realGpsCounts.missing > 0 && (
              <div className="flex items-center gap-1.5 mb-2 text-[10px] font-bold">
                <button
                  type="button"
                  onClick={() => setOnlyRealGpsShops(false)}
                  className={`px-2 py-1 rounded-lg cursor-pointer transition-colors ${
                    !onlyRealGpsShops
                      ? 'bg-neutral-900 text-white'
                      : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200'
                  }`}
                >
                  সব ({filteredShops.length})
                </button>
                <button
                  type="button"
                  onClick={() => setOnlyRealGpsShops(true)}
                  className={`px-2 py-1 rounded-lg cursor-pointer transition-colors ${
                    onlyRealGpsShops
                      ? 'bg-emerald-700 text-white'
                      : 'bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                  }`}
                >
                  শুধু রিয়েল GPS ({realGpsCounts.real})
                </button>
              </div>
            )}

            <div ref={shopListScrollRef} className="space-y-2 max-h-[440px] overflow-y-auto pr-1">
              {(userLocation ? nearestShops : filteredShops).map((shop, idx, arr) => {
                const isSelected = selectedShop?.id === shop.id;
                const shopDue = Number(shop.previousDue) || 0;
                const isUnpinned = Boolean((shop as any).isApproxCoords);
                const isIpSource = locationSource === 'ip';
                const prevUnpinned = idx > 0 ? Boolean((arr[idx - 1] as any).isApproxCoords) : false;
                const showUnpinnedDivider =
                  Boolean(userLocation) && !onlyRealGpsShops && isUnpinned && !prevUnpinned && realGpsCounts.real > 0;
                const distanceText =
                  !isUnpinned && 'distanceKm' in shop && Number.isFinite((shop as any).distanceKm)
                    ? (shop as any).distanceKm < 1
                      ? `${Math.round((shop as any).distanceKm * 1000)} মি.`
                      : `${(shop as any).distanceKm.toFixed(2)} কি.মি.`
                    : null;

                return (
                  <React.Fragment key={shop.id}>
                    {showUnpinnedDivider && (
                      <div className="pt-2 pb-1 flex items-center gap-2 text-[10px] font-bold text-amber-800">
                        <span className="h-px flex-1 bg-amber-200" />
                        <span>GPS পিন যুক্ত করা হয়নি ({realGpsCounts.missing}টি)</span>
                        <span className="h-px flex-1 bg-amber-200" />
                      </div>
                    )}
                    <div
                      onClick={() => handleFocusShop(shop)}
                      className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                        isSelected
                          ? 'border-emerald-600 bg-emerald-50/70 shadow-xs'
                          : isUnpinned && userLocation
                          ? 'border-amber-200/80 hover:border-amber-300 bg-amber-50/30'
                          : 'border-neutral-200 hover:border-neutral-300 bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <div className="min-w-0">
                          <h5 className="font-bold text-xs text-neutral-900 truncate">
                            {shop.name}
                          </h5>
                          <p className="text-[11px] text-neutral-500 truncate">{shop.routeArea || 'রুট নেই'}</p>
                        </div>

                        <div className="text-right shrink-0">
                          <span
                            className={`text-[10px] font-extrabold px-1.5 py-0.5 rounded ${
                              shopDue > 0
                                ? 'bg-rose-100 text-rose-700'
                                : 'bg-emerald-100 text-emerald-700'
                            }`}
                          >
                            {shopDue > 0 ? `৳${shopDue.toLocaleString()}` : 'পরিশোধিত'}
                          </span>
                          {distanceText ? (
                            <p
                              className={`text-[10px] font-bold mt-0.5 ${
                                isIpSource ? 'text-amber-600' : 'text-blue-700'
                              }`}
                            >
                              {isIpSource ? `~${distanceText}` : distanceText}
                            </p>
                          ) : (
                            isUnpinned &&
                            userLocation && (
                              <p className="text-[9.5px] font-bold mt-0.5 text-amber-700">
                                GPS পিন নেই
                              </p>
                            )
                          )}
                        </div>
                      </div>

                      <div className="mt-2 pt-1.5 border-t border-neutral-100 flex items-center justify-between text-[11px]">
                        {shop.phone ? (
                          <a
                            href={`tel:${shop.phone}`}
                            onClick={(e) => e.stopPropagation()}
                            className="text-neutral-600 hover:text-emerald-700 flex items-center gap-1"
                          >
                            <Phone className="w-3 h-3 text-neutral-400" />
                            <span>{shop.phone}</span>
                          </a>
                        ) : (
                          <span className="text-neutral-400 flex items-center gap-1">
                            <Phone className="w-3 h-3 text-neutral-300" />
                            <span>নম্বর নেই</span>
                          </span>
                        )}

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              drawDirectionRoute(shop, false);
                              openExternalLinkSafe(getDirectionsUrl(shop));
                            }}
                            className="font-bold text-blue-600 hover:text-blue-800 flex items-center gap-0.5 cursor-pointer"
                            title="গুগল ম্যাপে দিকনির্দেশনা দেখুন"
                          >
                            <NavIcon className="w-2.5 h-2.5" />
                            <span>ডিরেকশন</span>
                          </button>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectShopForOrder(shop.id);
                            }}
                            className="font-bold text-emerald-700 hover:text-emerald-900 flex items-center gap-0.5"
                          >
                            <span>অর্ডার</span>
                            <ArrowRight className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Due Collection Quick Modal */}
      {isDueModalOpen && selectedShop && (
        <div className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-5 max-w-sm w-full shadow-2xl border border-neutral-200 animate-in fade-in zoom-in-95 duration-150">
            <h3 className="font-extrabold text-base text-neutral-900 flex items-center gap-2">
              <DollarSign className="w-5 h-5 text-amber-600" />
              বকেয়া টাকা আদায়
            </h3>
            <p className="text-xs text-neutral-500 mt-1">
              দোকান: <span className="font-bold text-neutral-800">{selectedShop.name}</span>
            </p>
            <p className="text-xs text-rose-600 font-bold mt-0.5">
              বর্তমান মোট বকেয়া: ৳{(Number(selectedShop.previousDue) || 0).toLocaleString()}
            </p>

            <form onSubmit={handleDueSubmit} className="mt-4 space-y-3">
              {dueError && (
                <div className="p-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
                  {dueError}
                </div>
              )}
              <div>
                <label className="block text-xs font-bold text-neutral-700 mb-1">
                  আদায়কৃত টাকার পরিমাণ (৳)
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  required
                  value={dueAmount}
                  onChange={(e) => {
                    setDueAmount(e.target.value);
                    if (dueError) setDueError(null);
                  }}
                  placeholder="যেমন: ২০০০"
                  className="w-full text-base font-black px-3 py-2 border border-neutral-300 rounded-xl focus:ring-2 focus:ring-emerald-600"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-neutral-700 mb-1">
                  পেমেন্ট মেথড
                </label>
                <select
                  value={dueMethod}
                  onChange={(e) => setDueMethod(e.target.value as PaymentMethod)}
                  className="w-full text-xs font-semibold px-3 py-2 border border-neutral-300 rounded-xl bg-neutral-50"
                >
                  <option value="CASH">নগদ ক্যাশ (CASH)</option>
                  <option value="BKASH">বিকাশ (bKash)</option>
                  <option value="NAGAD">নগদ (Nagad)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-neutral-700 mb-1">
                  মন্তব্য / নোট (ঐচ্ছিক)
                </label>
                <input
                  type="text"
                  value={dueNotes}
                  onChange={(e) => setDueNotes(e.target.value)}
                  placeholder="যেমন: দোকানে উপস্থিত থেকে নেওয়া হয়েছে"
                  className="w-full text-xs px-3 py-2 border border-neutral-300 rounded-xl focus:ring-2 focus:ring-emerald-600"
                />
              </div>

              <div className="flex items-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsDueModalOpen(false);
                    setDueError(null);
                    setDueNotes('');
                  }}
                  className="flex-1 py-2 rounded-xl text-xs font-bold text-neutral-600 bg-neutral-100 hover:bg-neutral-200"
                >
                  বাতিল
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl text-xs font-bold text-neutral-950 bg-amber-500 hover:bg-amber-400 shadow"
                >
                  নিশ্চিত করুন
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Turn-by-Turn Route Steps List Modal */}
      {showStepsModal && (
        <div className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-md w-full shadow-2xl border border-neutral-200 overflow-hidden flex flex-col max-h-[85vh]">
            <div className="p-4 bg-neutral-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                  <List className="w-4 h-4 text-emerald-400" />
                </div>
                <div>
                  <h3 className="font-extrabold text-sm leading-tight">টার্ন-বাই-টার্ন রুট নির্দেশিকা</h3>
                  <p className="text-[11px] text-neutral-400">
                    গন্তব্য: {selectedShop?.name || 'দোকান'} ({turnSteps.length}টি মোড়)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowStepsModal(false)}
                className="w-7 h-7 rounded-full bg-neutral-800 hover:bg-neutral-700 flex items-center justify-center text-xs font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="p-3 overflow-y-auto space-y-2 flex-1 divide-y divide-neutral-100">
              {turnSteps.map((step, idx) => {
                const isCurrent = idx === currentStepIndex;
                const isPassed = idx < currentStepIndex;
                return (
                  <div
                    key={step.id}
                    className={`pt-2 first:pt-0 p-2 rounded-2xl flex items-center gap-3 transition-colors ${
                      isCurrent
                        ? 'bg-emerald-50/90 border border-emerald-400 shadow-2xs'
                        : isPassed
                        ? 'opacity-50'
                        : 'hover:bg-neutral-50'
                    }`}
                  >
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                        isCurrent
                          ? 'bg-emerald-600 text-white shadow-xs'
                          : isPassed
                          ? 'bg-neutral-200 text-neutral-500'
                          : 'bg-neutral-800 text-neutral-200'
                      }`}
                    >
                      {renderManeuverIcon(step.modifier, 'w-5 h-5')}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-extrabold text-neutral-900 leading-snug">
                        {step.instruction}
                      </div>
                      <div className="text-[11px] text-neutral-500 flex items-center gap-2 mt-0.5">
                        <span className="font-mono font-bold text-emerald-700">
                          {step.distanceMeters > 0 ? `${step.distanceMeters} মিটার` : 'গন্তব্য'}
                        </span>
                        <span>•</span>
                        <span className="truncate">{step.roadName}</span>
                      </div>
                    </div>

                    {isCurrent && (
                      <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-600 text-white shrink-0 shadow-2xs">
                        বর্তমান
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="p-3 bg-neutral-50 border-t border-neutral-200 flex items-center justify-end">
              <button
                type="button"
                onClick={() => setShowStepsModal(false)}
                className="px-4 py-2 bg-neutral-900 hover:bg-neutral-800 text-white text-xs font-bold rounded-xl shadow-xs cursor-pointer"
              >
                বন্ধ করুন
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
