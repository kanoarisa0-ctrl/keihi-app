/* service-worker.js — オフラインキャッシュ戦略
   Cache-first: 静的アセット（JS, CSS, 画像、OCR言語データ）
   Network-first: データAPI（Supabase）
*/
const CACHE_VERSION = 'v2.1.0';
const STATIC_CACHE = CACHE_VERSION + ':static';
const DYNAMIC_CACHE = CACHE_VERSION + ':dynamic';

const STATIC_ASSETS = [
  './',
  './index.html',
  './js/core.js', './js/calc.js', './js/store.js', './js/ocr.js', './js/ui.js',
  './js/forms.js', './js/views1.js', './js/views2.js', './js/io.js', './js/main.js',
  './js/db.js', './js/auth.js', './js/sync.js', './js/fx.js',
  './vendor/jszip.min.js', './vendor/tesseract.min.js', './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js', './vendor/ocr-worker.js',
  './vendor/worker.min.js', './vendor/xlsx.full.min.js',
  './vendor/tesseract-core-lstm.wasm.js', './vendor/tesseract-core-simd-lstm.wasm.js',
  './manifest.json',
];

const LANGUAGE_DATA = [
  './vendor/jpn.traineddata.gz.b64.txt',
  './vendor/eng.traineddata.gz.b64.txt',
];

const ALL_ASSETS = [...STATIC_ASSETS, ...LANGUAGE_DATA];

/* インストール: 必要なファイルを1つでも取得できなければ install 自体を失敗させる（addAllは全成功が条件）。
   これにより「一部キャッシュできていないのにオフライン準備完了」と表示されることを防ぐ。 */
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(STATIC_CACHE)
      .then(cache => cache.addAll(ALL_ASSETS))
      .then(() => { console.log('[SW] 全', ALL_ASSETS.length, '件のキャッシュに成功'); return self.skipWaiting(); })
      .catch(err => { console.error('[SW] インストール失敗: 必要なファイルを取得できませんでした', err); throw err; })
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(names => Promise.all(names.map(name => (name !== STATIC_CACHE && name !== DYNAMIC_CACHE) ? caches.delete(name) : null)))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll())
      .then(clients => clients.forEach(c => c.postMessage({ type: 'SW_READY' })))
  );
});

self.addEventListener('fetch', e => {
  const { url, method } = e.request;
  if (method !== 'GET') return;

  const urlObj = new URL(url);
  // Supabase API・為替レートAPI・認証情報付きリクエストはキャッシュしない（独自のフォールバックを別途持つため）
  const isApi = urlObj.hostname.includes('supabase') || urlObj.hostname.includes('frankfurter.app') || urlObj.hostname.includes('ocr.space') || urlObj.pathname.startsWith('/api');
  const isVendor = url.includes('/vendor/') || url.includes('vendor%2F');
  const isLanguage = LANGUAGE_DATA.some(p => url.endsWith(p) || url.includes(p.replace(/^\.\//,'')));

  if (isApi) {
    // Network-only for authenticated API calls (never cache)
    e.respondWith(
      fetch(e.request).catch(() => offlineResponse())
    );
  } else if (isVendor || isLanguage) {
    // Cache-first for large static files (vendor, language data)
    e.respondWith(
      caches.match(url).then(res => res || fetch(e.request).then(res => {
        if (res.ok && res.status === 200) return caches.open(STATIC_CACHE).then(c => c.put(url, res.clone())).then(() => res);
        return res;
      }).catch(() => caches.match(url)))
    );
  } else {
    // Cache-first for all other static assets
    e.respondWith(
      caches.match(url).then(res => res || fetch(e.request).then(res => {
        if (res.ok && res.status === 200) return caches.open(STATIC_CACHE).then(c => c.put(url, res.clone())).then(() => res);
        return res;
      }).catch(() => caches.match(url)))
    );
  }
});

function offlineResponse() {
  return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
}

/* アプリ側から「オフライン利用の準備（＝必要なファイルがすべて端末内に保存されているか）」を
   問い合わせられるようにする。領収書OCRを含め、本当にオフラインで動くかを本人が確認できるようにするため */
self.addEventListener('message', e => {
  if (!e.data || e.data.type !== 'CHECK_CACHE') return;
  e.waitUntil ? e.waitUntil(checkCache(e)) : checkCache(e);
});
async function checkCache(e) {
  try {
    const cache = await caches.open(STATIC_CACHE);
    const missing = [];
    for (const path of ALL_ASSETS) {
      const res = await cache.match(new URL(path, self.location.href).href) || await cache.match(path);
      if (!res) missing.push(path);
    }
    const reply = { type: 'CACHE_STATUS', total: ALL_ASSETS.length, missing };
    if (e.source) e.source.postMessage(reply);
  } catch (err) {
    if (e.source) e.source.postMessage({ type: 'CACHE_STATUS', total: ALL_ASSETS.length, missing: ALL_ASSETS, error: String(err) });
  }
}
