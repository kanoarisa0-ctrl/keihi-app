/* service-worker.js — オフラインキャッシュ戦略
   Cache-first: 静的アセット（JS, CSS, 画像、OCR言語データ）
   Network-first: データAPI（Supabase）
*/
const CACHE_VERSION = 'v2.0.0';
const STATIC_CACHE = CACHE_VERSION + ':static';
const DYNAMIC_CACHE = CACHE_VERSION + ':dynamic';

const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/js/core.js', '/js/calc.js', '/js/store.js', '/js/ocr.js', '/js/ui.js',
  '/js/forms.js', '/js/views1.js', '/js/views2.js', '/js/io.js', '/js/main.js',
  '/js/db.js', '/js/auth.js',
  '/vendor/jszip.min.js', '/vendor/tesseract.min.js', '/vendor/pdf.min.js',
  '/vendor/pdf.worker.min.js', '/vendor/ocr-worker.js',
  '/vendor/worker.min.js',
  '/vendor/tesseract-core-lstm.wasm.js', '/vendor/tesseract-core-simd-lstm.wasm.js',
  '/manifest.json',
];

const LANGUAGE_DATA = [
  '/vendor/jpn.traineddata.gz.b64.txt',
  '/vendor/eng.traineddata.gz.b64.txt',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(STATIC_CACHE).then(cache => {
      console.log('[SW] Caching static assets');
      return Promise.allSettled(STATIC_ASSETS.map(url => cache.add(url)));
    }).then(() => caches.open(DYNAMIC_CACHE).then(cache => {
      console.log('[SW] Caching language data');
      return Promise.allSettled(LANGUAGE_DATA.map(url => cache.add(url)));
    })).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(names => {
      return Promise.all(names.map(name => {
        if (name !== STATIC_CACHE && name !== DYNAMIC_CACHE) {
          console.log('[SW] Deleting old cache:', name);
          return caches.delete(name);
        }
      }));
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const { url, method } = e.request;
  if (method !== 'GET') return;

  const urlObj = new URL(url);
  const isApi = urlObj.pathname.startsWith('/api') || url.includes('supabase');
  const isVendor = url.includes('/vendor/');
  const isLanguage = LANGUAGE_DATA.some(p => url.endsWith(p));

  if (isApi) {
    // Network-first for API calls
    e.respondWith(
      fetch(e.request).then(res => {
        if (res.ok) caches.open(DYNAMIC_CACHE).then(c => c.put(url, res.clone()));
        return res;
      }).catch(() => caches.match(url).then(res => res || offlineResponse()))
    );
  } else if (isVendor || isLanguage) {
    // Cache-first for large static files (vendor, language data)
    e.respondWith(
      caches.match(url).then(res => res || fetch(e.request).then(res => {
        if (res.ok) return caches.open(STATIC_CACHE).then(c => c.put(url, res.clone())).then(() => res);
        return res;
      }))
    );
  } else {
    // Cache-first for all other static assets
    e.respondWith(
      caches.match(url).then(res => res || fetch(e.request).then(res => {
        if (res.ok) return caches.open(STATIC_CACHE).then(c => c.put(url, res.clone())).then(() => res);
        return res;
      }))
    );
  }
});

function offlineResponse() {
  return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
}
