/* service-worker.js — オフラインキャッシュと更新管理
   - アプリ本体（HTML/JS/manifest）: APP_CACHE（ビルドごとに別名）。版が変わると丸ごと取り直し、古い版は activate で削除
   - 同梱ライブラリ・OCR言語データ（約17MB）: VENDOR_CACHE（固定名）。アプリ更新のたびに再ダウンロードしない
     （海外ローミング中の通信量対策）。vendor/ のファイルは「不変」扱い：中身を変えるときはファイル名を変えること
   - Cache Storage 以外（IndexedDB・localStorage＝利用者のデータ）には一切触れない
   - BUILD_ID は GitHub Actions のデプロイ時にアプリ本体のハッシュへ置換される（.github/workflows/deploy.yml）。
     そのため、アプリのファイルが変わればこのファイルのバイト列も変わり、ブラウザが自動で更新を検知する */
const APP_VERSION = '2.20.0';
const BUILD_ID = 'dev';
const APP_CACHE = 'keihi-app-' + APP_VERSION + '-' + BUILD_ID;
const VENDOR_CACHE = 'keihi-vendor-v1';
const DYNAMIC_CACHE = 'keihi-dynamic-v1';
// v2.2.0 以前のキャッシュ名（'v2.1.0:static' 等）。移行時に言語データを再ダウンロードせず引き継ぐために参照する
const LEGACY_CACHE_RE = /^v\d+\.\d+\.\d+:(static|dynamic)$/;
const OWN_CACHE_RE = /^keihi-(app|vendor|dynamic)-/;
// v2.14.0 以前（自動適用の仕組みが無い画面）のアプリ本体のキャッシュ名か
function isOldPageCache(n) {
  const m = /^keihi-app-(\d+)\.(\d+)\.(\d+)-/.exec(n);
  if (!m) return false;
  const v = [+m[1], +m[2], +m[3]];
  return v[0] < 2 || (v[0] === 2 && (v[1] < 14 || (v[1] === 14 && v[2] < 1)));
}

const APP_ASSETS = [
  './',
  './index.html',
  './js/core.js', './js/calc.js', './js/billing.js', './js/store.js', './js/ocr.js', './js/ui.js',
  './js/forms.js', './js/views1.js', './js/views2.js', './js/io.js', './js/main.js',
  './js/db.js', './js/fx.js', './js/ai-prompt.js', './js/sendguard.js', './js/ai.js',
  './js/backup.js',
  './js/finance.js',
  './js/views3.js',
  './js/bulk.js',
  './js/shotcore.js',
  './js/shots.js',
  './js/studio.js',
  './js/fencing.js',
  './js/links.js',
  './js/gptq.js',
  './js/clip.js',
  './js/merge.js',
  './js/conflict.js',
  './js/todo.js',
  './js/cloud.js',
  './js/preview.js',
  './js/updater.js',
  './vendor/ocr-worker.js',   // 自作の薄いラッパーのためアプリ本体扱い
  './manifest.json',
  './icons/icon.svg', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png',
  './icons/icon-512-maskable.png', './icons/favicon-32.png',
];

const VENDOR_ASSETS = [
  './vendor/jszip.min.js', './vendor/tesseract.min.js', './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js', './vendor/worker.min.js', './vendor/xlsx.full.min.js',
  './vendor/tesseract-core-lstm.wasm.js', './vendor/tesseract-core-simd-lstm.wasm.js',
  './vendor/jpn.traineddata.gz.b64.txt',
  './vendor/eng.traineddata.gz.b64.txt',
  // PDF.js の日本語の文字の対応表（cMap）。これが無いと日本語の PDF の文字が消える（罫線だけになる）。v2.11.0
  './vendor/pdf-cmaps/83pv-RKSJ-H.bcmap',
  './vendor/pdf-cmaps/90ms-RKSJ-H.bcmap',
  './vendor/pdf-cmaps/90ms-RKSJ-V.bcmap',
  './vendor/pdf-cmaps/90msp-RKSJ-H.bcmap',
  './vendor/pdf-cmaps/90msp-RKSJ-V.bcmap',
  './vendor/pdf-cmaps/90pv-RKSJ-H.bcmap',
  './vendor/pdf-cmaps/90pv-RKSJ-V.bcmap',
  './vendor/pdf-cmaps/Add-H.bcmap',
  './vendor/pdf-cmaps/Add-RKSJ-H.bcmap',
  './vendor/pdf-cmaps/Add-RKSJ-V.bcmap',
  './vendor/pdf-cmaps/Add-V.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-0.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-1.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-2.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-3.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-4.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-5.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-6.bcmap',
  './vendor/pdf-cmaps/Adobe-Japan1-UCS2.bcmap',
  './vendor/pdf-cmaps/EUC-H.bcmap',
  './vendor/pdf-cmaps/EUC-V.bcmap',
  './vendor/pdf-cmaps/Ext-H.bcmap',
  './vendor/pdf-cmaps/Ext-RKSJ-H.bcmap',
  './vendor/pdf-cmaps/Ext-RKSJ-V.bcmap',
  './vendor/pdf-cmaps/Ext-V.bcmap',
  './vendor/pdf-cmaps/H.bcmap',
  './vendor/pdf-cmaps/Hankaku.bcmap',
  './vendor/pdf-cmaps/Hiragana.bcmap',
  './vendor/pdf-cmaps/Katakana.bcmap',
  './vendor/pdf-cmaps/LICENSE',
  './vendor/THIRD_PARTY_LICENSES.txt',
  './vendor/pdf-cmaps/NWP-H.bcmap',
  './vendor/pdf-cmaps/NWP-V.bcmap',
  './vendor/pdf-cmaps/RKSJ-H.bcmap',
  './vendor/pdf-cmaps/RKSJ-V.bcmap',
  './vendor/pdf-cmaps/Roman.bcmap',
  './vendor/pdf-cmaps/UniJIS-UCS2-H.bcmap',
  './vendor/pdf-cmaps/UniJIS-UCS2-HW-H.bcmap',
  './vendor/pdf-cmaps/UniJIS-UCS2-HW-V.bcmap',
  './vendor/pdf-cmaps/UniJIS-UCS2-V.bcmap',
  './vendor/pdf-cmaps/UniJIS-UTF16-H.bcmap',
  './vendor/pdf-cmaps/UniJIS-UTF16-V.bcmap',
  './vendor/pdf-cmaps/UniJIS-UTF32-H.bcmap',
  './vendor/pdf-cmaps/UniJIS-UTF32-V.bcmap',
  './vendor/pdf-cmaps/UniJIS-UTF8-H.bcmap',
  './vendor/pdf-cmaps/UniJIS-UTF8-V.bcmap',
  './vendor/pdf-cmaps/UniJIS2004-UTF16-H.bcmap',
  './vendor/pdf-cmaps/UniJIS2004-UTF16-V.bcmap',
  './vendor/pdf-cmaps/UniJIS2004-UTF32-H.bcmap',
  './vendor/pdf-cmaps/UniJIS2004-UTF32-V.bcmap',
  './vendor/pdf-cmaps/UniJIS2004-UTF8-H.bcmap',
  './vendor/pdf-cmaps/UniJIS2004-UTF8-V.bcmap',
  './vendor/pdf-cmaps/UniJISPro-UCS2-HW-V.bcmap',
  './vendor/pdf-cmaps/UniJISPro-UCS2-V.bcmap',
  './vendor/pdf-cmaps/UniJISPro-UTF8-V.bcmap',
  './vendor/pdf-cmaps/UniJISX0213-UTF32-H.bcmap',
  './vendor/pdf-cmaps/UniJISX0213-UTF32-V.bcmap',
  './vendor/pdf-cmaps/UniJISX02132004-UTF32-H.bcmap',
  './vendor/pdf-cmaps/UniJISX02132004-UTF32-V.bcmap',
  './vendor/pdf-cmaps/V.bcmap',
  './vendor/pdf-cmaps/WP-Symbol.bcmap',
];

const ALL_ASSETS = [...APP_ASSETS, ...VENDOR_ASSETS];
const abs = p => new URL(p, self.location.href).href;
const APP_URLS = new Set(APP_ASSETS.map(abs));
const VENDOR_URLS = new Set(VENDOR_ASSETS.map(abs));

/* インストール: 必要なファイルを1つでも取得できなければ install 自体を失敗させる。
   失敗した場合は旧版の Service Worker とキャッシュがそのまま使われ続ける（アプリが壊れない）。
   cache:'reload' で HTTP キャッシュを経由せず取得し、新旧のファイルが混在しないようにする。 */
self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const app = await caches.open(APP_CACHE);
    await app.addAll(APP_ASSETS.map(p => new Request(abs(p), { cache: 'reload' })));

    const vendor = await caches.open(VENDOR_CACHE);
    const legacy = (await caches.keys()).filter(n => LEGACY_CACHE_RE.test(n));
    for (const p of VENDOR_ASSETS) {
      const url = abs(p);
      if (await vendor.match(url)) continue;
      let res = null;
      for (const n of legacy) { res = await (await caches.open(n)).match(url); if (res) break; }
      if (!res) {
        res = await fetch(new Request(url, { cache: 'reload' }));
        if (!res.ok) throw new Error('取得失敗 ' + url + ' ' + res.status);
      }
      await vendor.put(url, res);
    }
    console.log('[SW] install 完了', APP_CACHE);
    // 初回インストール時はすぐ有効にする。更新時は、入力途中の画面を壊さないよう本人の「今すぐ更新」（SKIP_WAITING）か次回起動まで待つ。
    // 例外: v2.2.0 以前（旧形式のキャッシュだけがある）からの更新。旧版の画面には更新ボタンが無く、iPhone ではアプリが
    // 完全に終了されないと切り替わらないため、すぐ有効にする（開いている旧版の画面はそのまま動き、次に開いたときに最新版になる）
    const keys = await caches.keys();
    const fromLegacy = keys.some(n => LEGACY_CACHE_RE.test(n)) && !keys.some(n => n !== APP_CACHE && /^keihi-app-/.test(n));
    // 例外2: v2.14.0 以前の画面からの更新。旧版の画面は「今すぐ更新」を押すか2回起動し直さないと切り替わらず、
    // ホーム画面のアプリは再開されるだけのことが多いため、すぐ有効にして画面を読み込み直す（activate）。v2.14.1〜 の画面は自分で適用する
    const fromOldPage = !!self.registration.active && keys.some(n => n !== APP_CACHE && isOldPageCache(n));
    if (fromOldPage) self.__fromOldPage = true;
    if (!self.registration.active || fromLegacy || fromOldPage) await self.skipWaiting();
  })().catch(err => { console.error('[SW] インストール失敗（旧版を継続使用）', err); throw err; }));
});

self.addEventListener('activate', e => {
  const done = (async () => {
    const keep = new Set([APP_CACHE, VENDOR_CACHE, DYNAMIC_CACHE]);
    // このアプリ自身のキャッシュだけを削除対象にする（同じオリジンの他アプリのキャッシュには触れない）
    for (const n of await caches.keys()) {
      if (!keep.has(n) && (OWN_CACHE_RE.test(n) || LEGACY_CACHE_RE.test(n))) { await caches.delete(n); console.log('[SW] 旧キャッシュを削除', n); }
    }
    await self.clients.claim();
    for (const c of await self.clients.matchAll()) c.postMessage({ type: 'SW_READY', version: APP_VERSION, build: BUILD_ID });
  })();
  e.waitUntil(done);
  // v2.14.0 以前の画面は新しい版を自分で読み込めないため、読み込み直す（データには触れない。入力途中の取引は下書きから復元できる）。
  // 画面の読み込み直し（navigate）は有効化の完了後でないとできない（activate の中で待つと互いに待ち合って止まる）ため、完了後に行う
  if (self.__fromOldPage) done.then(() => new Promise(r => setTimeout(r, 50))).then(reloadOldPages).catch(() => {});
});
async function reloadOldPages() {
  self.__fromOldPage = false;
  for (const c of await self.clients.matchAll({ type: 'window' })) {
    try { if (c.navigate) await c.navigate(c.url); } catch (err) { console.warn('[SW] 画面の読み込み直しに失敗（次の起動で新しい版になる）', err); }
  }
}

async function fromCache(url) {
  // 検索順を固定する（caches.match は作成順に検索するため、古い名前のキャッシュが優先されるのを防ぐ）。
  // caches.open() は存在しないキャッシュを作成してしまう（削除済みの旧版キャッシュが復活する）ため cacheName 指定で検索する
  for (const n of [APP_CACHE, VENDOR_CACHE, DYNAMIC_CACHE]) {
    const r = await caches.match(url, { cacheName: n });
    if (r) return r;
  }
  return null;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const urlObj = new URL(req.url);
  // Supabase（同期）・為替API・OCR/AIサービス等の外部APIはキャッシュしない（独自のフォールバックを別途持つため）
  if (urlObj.origin !== self.location.origin) return;
  if (urlObj.pathname.startsWith('/api')) return;
  // 公開中の版の確認用（js/updater.js）。常に通信で取得し、キャッシュしない
  if (urlObj.pathname.endsWith('/version.json')) return;

  // ページ遷移（ホーム画面からの起動・#receipts 等）は常にキャッシュ済みの index.html を返す
  const key = req.mode === 'navigate' ? abs('./index.html') : urlObj.origin + urlObj.pathname;
  e.respondWith((async () => {
    const hit = await fromCache(key);
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok && res.status === 200) {
        const name = VENDOR_URLS.has(key) ? VENDOR_CACHE : APP_URLS.has(key) ? APP_CACHE : DYNAMIC_CACHE;
        // 新しい版に置き換わった後の旧版 Service Worker が、削除済みの自分のキャッシュを作り直さないようにする
        if (name === DYNAMIC_CACHE || await caches.has(name)) await (await caches.open(name)).put(key, res.clone());
      }
      return res;
    } catch (err) {
      return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
    }
  })());
});

/* アプリ側からの問い合わせ:
   - CHECK_CACHE: オフライン利用の準備（必要なファイルがすべて端末内にあるか）
   - GET_VERSION: 現在動作中の版 */
self.addEventListener('message', e => {
  if (!e.data) return;
  if (e.data.type === 'CHECK_CACHE') { const p = checkCache(e); if (e.waitUntil) e.waitUntil(p); }
  if (e.data.type === 'SKIP_WAITING') { self.skipWaiting(); return; }
  if (e.data.type === 'GET_VERSION' && e.source) e.source.postMessage({ type: 'VERSION', version: APP_VERSION, build: BUILD_ID });
});
async function checkCache(e) {
  try {
    const missing = [];
    for (const p of ALL_ASSETS) if (!(await fromCache(abs(p)))) missing.push(p);
    if (e.source) e.source.postMessage({ type: 'CACHE_STATUS', total: ALL_ASSETS.length, missing });
  } catch (err) {
    if (e.source) e.source.postMessage({ type: 'CACHE_STATUS', total: ALL_ASSETS.length, missing: ALL_ASSETS, error: String(err) });
  }
}
