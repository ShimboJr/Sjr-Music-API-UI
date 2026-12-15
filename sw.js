/* =====================================================
   SJrMusic – sw.js  (Service Worker)

   ── HOW TO UPDATE ─────────────────────────────────
   When deploying a new version of SJrMusic, increment
   CACHE_VERSION (e.g. v2 → v3) AND update
   SJR_BUILD_VERSION to match.

   The activate handler automatically purges all older
   sjrmusic-* caches. Users receive the update without
   any manual cache clearing.

   ── CACHE STRATEGIES ──────────────────────────────
   Updatable app shell (HTML/JS/CSS) → Network First
     Try network; if offline, fall back to cache.
     Ensures users always get fresh files after deploy.

   Static assets (icons)             → Cache First
     Rarely change; long-lived cache is fine.

   CDN assets (Bootstrap)            → Cache First
     Versioned URLs — safe to cache indefinitely.

   Google Fonts CSS                  → Stale While Revalidate
   Google Fonts files                → Cache First

   GET /music catalogue              → Network First → Cache fallback
   POST /music/:id/play              → NEVER cached — always network
   Audio stream URLs                 → NEVER cached — passthrough
   CORS proxy URLs                   → NEVER cached — passthrough

   ── SECURITY ──────────────────────────────────────
   • No backend credentials cached
   • No Supabase secret keys
   • POST requests always bypass cache
   • Audio/media streams bypass cache completely
   ===================================================== */

/* ── Build identity — change both on every deploy ── */
const SJR_BUILD_VERSION = '2026-12-15-v8-playback-stability';
console.log('[SW] SJrMusic Build:', SJR_BUILD_VERSION);

/* ── Cache version — INCREMENT this on every deploy ── */
const CACHE_VERSION = 'v8';
const CACHE_NAME = `sjrmusic-${CACHE_VERSION}`;
const API_CACHE_NAME = `sjrmusic-api-${CACHE_VERSION}`;
const IMAGE_CACHE_NAME = `sjrmusic-img-${CACHE_VERSION}`;

/* ── Offline Favourites audio cache ────────────────────────────────────────
   This cache is INTENTIONALLY version-independent — it persists across
   deploys so users don't lose their offline songs after an update.
   It is only cleared when the user explicitly removes a song from Favourites.
   ─────────────────────────────────────────────────────────────────────────── */
const OFFLINE_FAVS_CACHE = 'sjrmusic-offline-favs';

/* Fast synchronous lookup set of URLs cached in OFFLINE_FAVS_CACHE.
   Lets non-cached audio streams bypass the SW completely (no event.respondWith),
   preventing Android Chrome from dropping long MP3 streams if the SW sleeps. */
const offlineFavUrls = new Set();
let offlineFavUrlsReady = false;

async function hydrateOfflineFavIndex() {
  try {
    const cache = await caches.open(OFFLINE_FAVS_CACHE);
    const keys = await cache.keys();
    offlineFavUrls.clear();
    for (const req of keys) {
      if (req?.url) offlineFavUrls.add(req.url);
    }
    offlineFavUrlsReady = true;
  } catch (err) {
    console.warn('[SW] Could not hydrate offline-fav index:', err?.message || err);
  }
}

/* Hydrate immediately when SW script evaluates (including after idle wake) */
hydrateOfflineFavIndex();

/**
 * Serves a cached audio Response with full HTTP Range (206 Partial Content)
 * support so seeking and mid-track resume work cleanly on Android & iOS.
 */
async function serveCachedAudioWithRange(request, cachedResponse) {
  const rangeHeader = request.headers.get('range');
  if (!rangeHeader) return cachedResponse;

  try {
    const buf = await cachedResponse.arrayBuffer();
    const total = buf.byteLength;
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match || total === 0) return cachedResponse;

    let start = match[1] === '' ? 0 : parseInt(match[1], 10);
    let end = match[2] === '' ? total - 1 : parseInt(match[2], 10);

    if (match[1] === '' && match[2] !== '') {
      /* Suffix range: bytes=-N (last N bytes) */
      const suffix = parseInt(match[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }

    if (isNaN(start) || isNaN(end) || start > end || start >= total) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}` },
      });
    }

    end = Math.min(end, total - 1);
    const chunk = buf.slice(start, end + 1);
    const headers = new Headers(cachedResponse.headers);
    headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
    headers.set('Content-Length', String(chunk.byteLength));
    headers.set('Accept-Ranges', 'bytes');
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'audio/mpeg');

    return new Response(chunk, {
      status: 206,
      statusText: 'Partial Content',
      headers,
    });
  } catch (err) {
    console.warn('[SW] Range slice failed, returning full cached audio:', err?.message || err);
    return cachedResponse;
  }
}

/* ── Updatable app shell files ────────────────────────
   These use Network-First so they are always refreshed
   on deploy. Served from cache only when offline.      */
const APP_SHELL_UPDATABLE = new Set([
  '/',
  '/index.html',
  '/app.js',
  '/idb.js',
  '/offline.html',
  '/manifest.json',
  '/style.css',
  /* Icons — moved here (Network-First) so new brand assets are always fetched fresh */
  '/icons/sjr-logo-icon.svg',
  '/icons/sjr-logo-maskable.svg',
  '/icons/sjr-logo-mark.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/crown-note-logo.svg',
  '/icons/crown-note-header.svg',
]);

/* ── Static app shell — pre-cached at install time ────────────────────────────────────────────────
   Icons have been moved to APP_SHELL_UPDATABLE (Network-First) so they are
   always refreshed on each deploy. This list is intentionally empty for now.
   ────────────────────────────────────────────────────────────────────── */
const APP_SHELL_STATIC = [
  /* intentionally empty — icons now in APP_SHELL_UPDATABLE */
];

/* ── CDN assets — pre-cached at install time ─── */
const CDN_ASSETS = [
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.min.css',
];

/* ── Maximum number of cover art images to keep ── */
const IMAGE_CACHE_MAX = 200;

/* ── Patterns that MUST always bypass the cache ─ */
const BYPASS_PATTERNS = [
  /* Audio/media streams — any URL ending in audio extensions */
  /\.(mp3|mp4|ogg|wav|flac|aac|m4a|webm)(\?.*)?$/i,
  /* Cloudinary video/audio uploads */
  /cloudinary\.com\/.*\/video\//i,
  /cloudinary\.com\/.*\/audio\//i,
  /* CORS proxies */
  /corsproxy\.io/i,
  /allorigins\.win/i,
  /* Play-count POST endpoint is handled separately, but belt-and-suspenders */
  /\/music\/[^/]+\/play/i,
];

/* ── API origin ── */
const API_ORIGIN = 'sjr-music-api-gold.vercel.app';

/* ── Safe cache prefix — only delete OUR caches ── */
const SJR_CACHE_PREFIX = 'sjrmusic-';

/* ─────────────────────────────────────────────────────
   INSTALL — pre-cache the application shell
   ───────────────────────────────────────────────────── */
self.addEventListener('install', (event) => {
  console.info('[SW] Installing — cache:', CACHE_NAME, '| build:', SJR_BUILD_VERSION);

  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      /* Pre-cache updatable app shell files.
         We fetch them network-first at install so the cache is
         pre-populated with the latest version from this deploy. */
      const allShellFiles = [
        ...APP_SHELL_UPDATABLE,
        ...APP_SHELL_STATIC,
      ];

      try {
        await cache.addAll(allShellFiles);
        console.info('[SW] App shell cached successfully.');
      } catch (err) {
        console.error('[SW] App shell cache failed:', err);
        /* Non-fatal — SW proceeds even if one asset fails */
      }

      /* Cache CDN assets (best-effort — don't block install if CDN is down) */
      for (const url of CDN_ASSETS) {
        try {
          await cache.add(url);
        } catch (err) {
          console.warn('[SW] CDN asset cache failed (non-fatal):', url, err.message);
        }
      }

      /* skipWaiting — new SW takes control immediately on install.
         Combined with clients.claim() in activate, this ensures
         users get fresh files as soon as the SW is installed.    */
      await self.skipWaiting();
      console.info('[SW] Install complete — skipWaiting done.');
    })()
  );
});

/* ─────────────────────────────────────────────────────
   ACTIVATE — delete old SJrMusic cache versions only
   ───────────────────────────────────────────────────── */
self.addEventListener('activate', (event) => {
  console.info('[SW] Activating…', CACHE_NAME);

  event.waitUntil(
    (async () => {
      /* OFFLINE_FAVS_CACHE is always preserved — never auto-deleted on version change */
      const validCaches = new Set([CACHE_NAME, API_CACHE_NAME, IMAGE_CACHE_NAME, OFFLINE_FAVS_CACHE]);
      const existingKeys = await caches.keys();

      /* IMPORTANT: Only delete caches that belong to SJrMusic
         (prefix: 'sjrmusic-'). Never touch caches owned by
         other applications on the same origin.               */
      const toDelete = existingKeys.filter(key =>
        key.startsWith(SJR_CACHE_PREFIX) && !validCaches.has(key)
      );

      if (toDelete.length > 0) {
        console.info('[SW] Deleting obsolete SJrMusic caches:', toDelete);
        await Promise.all(toDelete.map(key => caches.delete(key)));
      } else {
        console.info('[SW] No obsolete caches to delete.');
      }

      /* Take control of all open clients immediately */
      await hydrateOfflineFavIndex();
      await self.clients.claim();
      console.info('[SW] Activated — controlling all clients. Build:', SJR_BUILD_VERSION);

      /* Notify all open clients that the SW has updated */
      const clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(client => {
        client.postMessage({
          type: 'SW_ACTIVATED',
          cacheName: CACHE_NAME,
          buildVersion: SJR_BUILD_VERSION,
        });
      });
    })()
  );
});

/* ─────────────────────────────────────────────────────
   FETCH — request interception & routing
   ───────────────────────────────────────────────────── */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  /* ── Non-GET requests always go to the network ── */
  if (request.method !== 'GET') {
    /* POST /music/:id/play and all other non-GET requests pass through */
    return; /* browser default behaviour */
  }

  /* ── Audio & Bypass Patterns ──────────────────────────────────────────────
     CRITICAL FOR ANDROID STREAMING STABILITY:
     If this audio URL is NOT saved in OFFLINE_FAVS_CACHE, return immediately
     WITHOUT calling event.respondWith(). Routing live MP3 byte-range streams
     through the SW causes Android Chrome to drop streams mid-song if the SW
     idles/restarts in the background.
     Only intercept when the URL is genuinely cached for offline playback (or
     briefly while the index is hydrating on a cold SW wake).                */
  if (BYPASS_PATTERNS.some(pattern => pattern.test(request.url))) {
    if (offlineFavUrlsReady && !offlineFavUrls.has(request.url)) {
      return; /* 100% native browser streaming — zero SW overhead */
    }

    event.respondWith(
      (async () => {
        try {
          const cache = await caches.open(OFFLINE_FAVS_CACHE);
          const cached = await cache.match(request.url);
          if (cached) {
            offlineFavUrls.add(request.url);
            console.info('[SW] Serving offline-fav audio from cache:', request.url);
            return await serveCachedAudioWithRange(request, cached);
          }
        } catch (err) {
          console.warn('[SW] Offline-fav lookup error:', err?.message || err);
        }
        return fetch(request);
      })()
    );
    return;
  }

  /* ── Google Fonts CSS → Stale While Revalidate ── */
  if (url.hostname === 'fonts.googleapis.com') {
    event.respondWith(staleWhileRevalidate(request, CACHE_NAME));
    return;
  }

  /* ── Google Fonts files → Cache First ── */
  if (url.hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(request, CACHE_NAME));
    return;
  }

  /* ── Bootstrap CDN / jsDelivr → Cache First ── */
  if (url.hostname === 'cdn.jsdelivr.net') {
    event.respondWith(cacheFirst(request, CACHE_NAME));
    return;
  }

  /* ── Music API (GET /music) → Network First → Cache fallback ── */
  if (url.hostname === API_ORIGIN) {
    event.respondWith(networkFirstApi(request));
    return;
  }

  /* ── Song cover art (Cloudinary images, not audio) → Cache First ── */
  if (
    url.hostname.includes('cloudinary.com') &&
    !BYPASS_PATTERNS.some(p => p.test(request.url))
  ) {
    event.respondWith(cacheFirstImage(request));
    return;
  }

  /* ── Same-origin requests ── */
  if (url.origin === self.location.origin) {
    const pathname = url.pathname;

    /* Updatable app shell files → Network First
       These are HTML, JS, CSS, manifest — must always
       be refreshed when online so users get new deploys. */
    if (APP_SHELL_UPDATABLE.has(pathname)) {
      event.respondWith(networkFirstAppShell(request));
      return;
    }

    /* Static assets (icons, images) → Cache First */
    event.respondWith(cacheFirstWithOfflineFallback(request));
    return;
  }

  /* ── Everything else → Network only ── */
  /* (External resources we don't control) */
});

/* ─────────────────────────────────────────────────────
   STRATEGY: Network First (App Shell)
   Used for HTML, JS, CSS, manifest.json.
   Tries network first to always get the latest version.
   Falls back to cache when offline.
   Stores successful responses in the app shell cache.
   ───────────────────────────────────────────────────── */
async function networkFirstAppShell(request) {
  const cache = await caches.open(CACHE_NAME);

  try {
    /* Always fetch from network — no-cache pragma prevents
       the browser's HTTP cache from serving a stale response */
    const response = await fetch(request, { cache: 'no-cache' });

    if (response.ok) {
      /* Update the SW cache with the fresh response */
      cache.put(request, response.clone());
      return response;
    }

    /* Server error — fall back to cache */
    throw new Error(`Server returned ${response.status}`);

  } catch (err) {
    /* Network unavailable — serve cached version */
    const cached = await cache.match(request);
    if (cached) {
      console.info('[SW] App shell offline fallback:', request.url);
      return cached;
    }

    /* No cache and no network — serve offline page for navigations */
    if (request.mode === 'navigate') {
      const offlinePage = await cache.match('/offline.html');
      if (offlinePage) return offlinePage;
    }

    /* Ultimate fallback */
    return new Response(
      '<html><body><h1>Offline</h1><p>Please check your connection and try again.</p></body></html>',
      { headers: { 'Content-Type': 'text/html' } }
    );
  }
}

/* ─────────────────────────────────────────────────────
   STRATEGY: Cache First
   Returns cached response if available, else fetches
   and stores the response.
   ───────────────────────────────────────────────────── */
async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response.ok) {
      /* Clone before consuming — fetch responses are single-use */
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    console.warn('[SW] cacheFirst fetch failed:', request.url, err.message);
    throw err;
  }
}

/* ─────────────────────────────────────────────────────
   STRATEGY: Cache First with Offline Fallback
   For same-origin static assets (icons/images).
   If both cache and network fail, serve offline.html.
   ───────────────────────────────────────────────────── */
async function cacheFirstWithOfflineFallback(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    /* Network failed and not in cache — serve offline fallback */
    const offlinePage = await cache.match('/offline.html');
    if (offlinePage) return offlinePage;

    /* Ultimate fallback — minimal offline response */
    return new Response(
      '<html><body><h1>Offline</h1><p>Please check your connection and try again.</p></body></html>',
      { headers: { 'Content-Type': 'text/html' } }
    );
  }
}

/* ─────────────────────────────────────────────────────
   STRATEGY: Stale While Revalidate
   Serves cached version immediately while fetching an
   update in the background.
   ───────────────────────────────────────────────────── */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  /* Kick off the network fetch in the background */
  const fetchPromise = fetch(request).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(err => {
    console.warn('[SW] SWR background fetch failed:', request.url, err.message);
  });

  /* Return cached immediately, or wait for network if no cache */
  return cached || fetchPromise;
}

/* ─────────────────────────────────────────────────────
   STRATEGY: Network First → Cache fallback (API)
   Used for GET /music catalogue requests.
   Tries network first to get fresh data; falls back to
   cached data when offline.
   Stores successful responses in the API cache.
   ───────────────────────────────────────────────────── */
async function networkFirstApi(request) {
  const cache = await caches.open(API_CACHE_NAME);

  try {
    const response = await fetch(request.clone(), { cache: 'no-store' });

    if (response.ok) {
      /* Store a fresh copy for offline fallback */
      cache.put(request, response.clone());
      return response;
    }

    /* Server returned an error status — try cache */
    throw new Error(`API returned ${response.status}`);

  } catch (err) {
    console.warn('[SW] API network fetch failed, trying cache:', err.message);

    const cached = await cache.match(request);
    if (cached) {
      console.info('[SW] Serving API response from cache (offline fallback).');
      return cached;
    }

    /* No cache and no network — return a structured offline error */
    return new Response(
      JSON.stringify({ offline: true, error: 'Network unavailable and no cached data.' }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}

/* ─────────────────────────────────────────────────────
   STRATEGY: Cache First (Images) with LRU eviction
   Caches cover art images up to IMAGE_CACHE_MAX entries.
   Older entries are pruned when the limit is reached.
   ───────────────────────────────────────────────────── */
async function cacheFirstImage(request) {
  const cache = await caches.open(IMAGE_CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (!response.ok) return response;

    /* Prune oldest entries if over limit before adding new one */
    const keys = await cache.keys();
    if (keys.length >= IMAGE_CACHE_MAX) {
      /* Delete the oldest IMAGE_CACHE_MAX / 4 entries */
      const deleteCount = Math.ceil(IMAGE_CACHE_MAX / 4);
      await Promise.all(keys.slice(0, deleteCount).map(k => cache.delete(k)));
      console.info(`[SW] Image cache pruned — removed ${deleteCount} oldest entries.`);
    }

    cache.put(request, response.clone());
    return response;
  } catch (err) {
    console.warn('[SW] Image fetch failed:', request.url, err.message);
    /* Return a transparent 1×1 pixel PNG as placeholder */
    return new Response(
      new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
        0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 11, 73, 68, 65, 84,
        8, 215, 99, 96, 96, 96, 96, 0, 0, 0, 5, 0, 1, 90, 197, 74, 89, 0, 0, 0, 0, 73,
        69, 78, 68, 174, 66, 96, 130
      ]),
      { headers: { 'Content-Type': 'image/png' } }
    );
  }
}

/* ─────────────────────────────────────────────────────
   MESSAGE HANDLER
   Allows the main app to communicate with the SW.
   Supports:
     • { type: 'SKIP_WAITING' }  — force update (from toast Reload button)
     • { type: 'GET_VERSION' }   — returns cache name + build version
   ───────────────────────────────────────────────────── */
self.addEventListener('message', (event) => {
  if (!event.data) return;

  switch (event.data.type) {
    case 'SKIP_WAITING':
      console.info('[SW] SKIP_WAITING received — activating immediately.');
      self.skipWaiting();
      break;

    case 'GET_VERSION':
      event.source?.postMessage({
        type: 'SW_VERSION',
        cacheName: CACHE_NAME,
        apiCacheName: API_CACHE_NAME,
        buildVersion: SJR_BUILD_VERSION,
        cacheVersion: CACHE_VERSION,
      });
      break;

    /* ── Cache a favourite song's audio for offline playback ────────────────
       Payload: { type: 'CACHE_FAV_AUDIO', url: string }
       The SW fetches the audio URL, stores the full response blob in
       OFFLINE_FAVS_CACHE, and replies with { type: 'FAV_AUDIO_CACHED', url, ok }.

       IMPORTANT: `break` is ILLEGAL inside a nested function/arrow function.
       Use `return` to early-exit from the async IIFE instead.
       ─────────────────────────────────────────────────────────────────────── */
    case 'CACHE_FAV_AUDIO': {
      const audioUrl = event.data.url;
      if (!audioUrl) break;

      /* event.waitUntil keeps the SW alive for the full async operation */
      event.waitUntil((async () => {
        try {
          const cache = await caches.open(OFFLINE_FAVS_CACHE);

          /* Check if already cached — avoids a redundant network fetch */
          const existing = await cache.match(audioUrl);
          if (existing) {
            offlineFavUrls.add(audioUrl);
            console.info('[SW] CACHE_FAV_AUDIO — already cached:', audioUrl);
            event.source?.postMessage({ type: 'FAV_AUDIO_CACHED', url: audioUrl, ok: true, alreadyCached: true });
            return; /* ← return, NOT break — break is illegal inside a function */
          }

          console.info('[SW] CACHE_FAV_AUDIO — fetching for offline storage:', audioUrl);
          const response = await fetch(audioUrl);

          if (!response.ok) throw new Error(`HTTP ${response.status}`);

          /* Store the full audio response in the dedicated offline-favs cache */
          await cache.put(audioUrl, response.clone());
          offlineFavUrls.add(audioUrl);

          console.info('[SW] CACHE_FAV_AUDIO — stored successfully:', audioUrl);
          event.source?.postMessage({ type: 'FAV_AUDIO_CACHED', url: audioUrl, ok: true });

        } catch (err) {
          console.error('[SW] CACHE_FAV_AUDIO — failed:', audioUrl, err.message);
          event.source?.postMessage({ type: 'FAV_AUDIO_CACHED', url: audioUrl, ok: false, error: err.message });
        }
      })());
      break;
    }

    /* ── Remove a favourite song's cached audio (song removed from favs) ────
       Payload: { type: 'REMOVE_FAV_AUDIO', url: string }
       ─────────────────────────────────────────────────────────────────────── */
    case 'REMOVE_FAV_AUDIO': {
      const audioUrl = event.data.url;
      if (!audioUrl) break;

      event.waitUntil((async () => {
        try {
          const cache = await caches.open(OFFLINE_FAVS_CACHE);
          const deleted = await cache.delete(audioUrl);
          offlineFavUrls.delete(audioUrl);
          console.info('[SW] REMOVE_FAV_AUDIO —', deleted ? 'deleted' : 'not found (already gone):', audioUrl);
          event.source?.postMessage({ type: 'FAV_AUDIO_REMOVED', url: audioUrl, ok: true });
        } catch (err) {
          console.error('[SW] REMOVE_FAV_AUDIO — failed:', audioUrl, err.message);
          event.source?.postMessage({ type: 'FAV_AUDIO_REMOVED', url: audioUrl, ok: false, error: err.message });
        }
      })());
      break;
    }

    /* ── Check if a URL is cached for offline playback ──────────────────────
       Payload: { type: 'CHECK_FAV_AUDIO', url: string }
       Reply:   { type: 'FAV_AUDIO_STATUS', url, cached: boolean }
       ─────────────────────────────────────────────────────────────────────── */
    case 'CHECK_FAV_AUDIO': {
      const audioUrl = event.data.url;
      if (!audioUrl) break;

      event.waitUntil((async () => {
        try {
          const cache = await caches.open(OFFLINE_FAVS_CACHE);
          const match = await cache.match(audioUrl);
          event.source?.postMessage({ type: 'FAV_AUDIO_STATUS', url: audioUrl, cached: !!match });
        } catch {
          event.source?.postMessage({ type: 'FAV_AUDIO_STATUS', url: audioUrl, cached: false });
        }
      })());
      break;
    }

    default:
    /* Unknown message — ignore */
  }
});
