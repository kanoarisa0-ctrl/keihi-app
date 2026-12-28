/* updater.js — 新しい版の確認と自動適用（v2.14.1〜）
   以前は「今すぐ更新」を押すか、アプリを2回起動し直さないと切り替わらなかった（ホーム画面のアプリは
   多くの場合「再開」されるだけで起動し直されないため、v2.13.0 のまま残った）。
   - 確認: 起動時・画面に戻ったとき（1分に1回まで）・通信の回復時・表示中は15分ごと。Service Worker の
     ファイルは HTTP キャッシュを使わずに確認する（updateViaCache: 'none'）
   - 適用: 新しい版の準備ができたら、操作の途中でないとき（入力画面・確認画面が開いていない、入力欄に
     カーソルがない、直前の操作から20秒、保存・同期・バックアップ・AI読み取りの途中でない）に自動で切り替える。
     アプリを離れたとき（画面が隠れたとき）・画面を切り替えたときも適用する。途中なら終わるまで待つ
   - 切り替えの前に保存中の書き込みを待つ。データ（IndexedDB・localStorage）には触れない
   - 公開中の版（version.json）と動いている版が違うのに準備できないとき（ファイルの取得の失敗など）は、理由を記録して
     設定画面に表示する。動いている版（オフラインで使える）はそのまま残し、次の確認で再試行する */
const Updater = (() => {
  const cfg = Object.assign({ checkMin: 60e3, poll: 15 * 60e3, idleMs: 20e3, tick: 30e3 }, (typeof window !== 'undefined' && window.__updCfg) || {});
  const STUCK_KEY = 'kh_upd_stuck', DONE_KEY = 'kh_updated';
  let reg = null, holds = 0, lastInput = 0, lastCheck = 0, applying = false, reloading = false, pendingReload = false, checking = null;
  const sw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null;

  /* 長い処理（バックアップ・復元・AI読み取り・明細の反映）の間は切り替えない。戻り値の関数で解除 */
  function hold() {
    holds++; let done = false;
    return () => { if (done) return; done = true; holds = Math.max(0, holds - 1); setTimeout(() => maybeApply('hold'), 0); };
  }
  function busyReason(ignoreRecent) {
    if (holds > 0) return 'hold';
    if ((typeof Sheet !== 'undefined' && Sheet.stack.length) || document.querySelector('#sheets > *')) return 'sheet';
    const a = document.activeElement;
    if (a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)) return 'input';
    if (document.querySelector('#view [data-dirty]')) return 'draft'; // 保存前の入力がある
    try { if (typeof CloudSync !== 'undefined' && CloudSync.status().busy) return 'sync'; } catch (e) { /* 判定できなければ待たない */ }
    if (!ignoreRecent && document.visibilityState === 'visible' && Date.now() - lastInput < cfg.idleMs) return 'recent';
    return null;
  }
  const waiting = () => !!(reg && reg.waiting && sw && sw.controller);

  async function reloadNow() {
    if (reloading) return; reloading = true;
    try { if (typeof Store !== 'undefined' && Store.flush) await Promise.race([Store.flush(), new Promise(r => setTimeout(r, 5000))]); } catch (e) { /* 待てなくても続行 */ }
    location.reload();
  }
  /* 新しい版に切り替える。why === 'user' は本人が「今すぐ更新」を押したとき（操作中の判定をしない） */
  async function apply(why) {
    if (applying || reloading) return false;
    if (pendingReload) { if (why === 'user' || !busyReason(why === 'hidden' || why === 'nav')) { reloadNow(); return true; } return false; }
    if (!waiting()) return false;
    if (why !== 'user' && busyReason(why === 'hidden' || why === 'nav')) return false;
    applying = true;
    try { if (typeof Store !== 'undefined' && Store.flush) await Promise.race([Store.flush(), new Promise(r => setTimeout(r, 5000))]); } catch (e) { /* 続行 */ }
    if (why !== 'user' && busyReason(why === 'hidden' || why === 'nav')) { applying = false; return false; }
    if (!reg.waiting) { applying = false; return false; }
    try { sessionStorage.setItem(DONE_KEY, JSON.stringify({ from: typeof APP_VERSION !== 'undefined' ? APP_VERSION : '', at: Date.now(), why })); } catch (e) { /* 表示だけの記録 */ }
    pendingReload = true;
    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    // controllerchange が来ない環境のための予備
    setTimeout(() => { if (!reloading) reloadNow(); }, 4000);
    return true;
  }
  function maybeApply(why) { if (pendingReload || waiting()) apply(why); }

  /* 更新の確認。新しい版が見つかればインストール（ダウンロード）が始まり、終わると installed → 自動適用へ */
  function check(force) {
    if (!reg || checking) return checking || Promise.resolve(null);
    if (!force && Date.now() - lastCheck < cfg.checkMin) return Promise.resolve(null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve(null);
    lastCheck = Date.now();
    checking = (async () => {
      let err = null;
      try { await reg.update(); } catch (e) { err = e; }
      await stuckCheck(err).catch(() => {});
      return { waiting: waiting(), installing: !!reg.installing, error: err ? String(err.message || err) : null };
    })().finally(() => { checking = null; });
    return checking;
  }

  /* 公開中の版（version.json）と動いている版が違うのに、新しい版の準備ができない状態を記録する（設定画面に表示）。
     登録の解除などはしない: 動いている版はオフラインでも使えるため、それを残したまま確認を続け、取得できた時点で自動で切り替わる */
  async function stuckCheck(err) {
    const cur = window.__swInfo && window.__swInfo.build;
    if (!cur || cur === 'dev') return;
    let pub = null;
    try { const r = await fetch('./version.json?t=' + Date.now(), { cache: 'no-store' }); if (r.ok) pub = await r.json(); } catch (e) { return; }
    if (!pub || !pub.build || pub.build === cur) { try { localStorage.removeItem(STUCK_KEY); } catch (e) { /* 無視 */ } return; }
    if (!err && reg.waiting) return; // 準備済み（自動適用を待つ）
    if (!err && reg.installing) {
      // 準備中: 終わるまで待つ（最大2分）。失敗して破棄（redundant）されたら「準備できない」として記録する
      const w = reg.installing;
      const st = await new Promise(r => {
        if (w.state !== 'installing') return r(w.state);
        const t = setTimeout(() => r('timeout'), 120e3);
        w.addEventListener('statechange', () => { if (w.state !== 'installing') { clearTimeout(t); r(w.state); } });
      });
      if (st !== 'redundant') return;
      err = new Error('新しい版のファイルを取得できませんでした');
    }
    let s = {};
    try { s = JSON.parse(localStorage.getItem(STUCK_KEY) || '{}') || {}; } catch (e) { s = {}; }
    if (s.build !== pub.build) s = { build: pub.build, version: pub.version, n: 0, first: Date.now() };
    s.n++; s.last = Date.now(); s.err = err ? String(err.message || err).slice(0, 200) : '更新が見つかりませんでした';
    try { localStorage.setItem(STUCK_KEY, JSON.stringify(s)); } catch (e) { /* 無視 */ }
    console.warn('[Updater] 公開中の版を準備できていません（今の版を使い続け、次の確認で再試行します）', s);
  }
  function stuckInfo() { try { const s = JSON.parse(localStorage.getItem(STUCK_KEY) || 'null'); return s && s.n ? s : null; } catch (e) { return null; } }

  function onInstalled() {
    if (!waiting()) return;
    window.__updateReady = () => apply('user');
    if (typeof drawBanner === 'function') drawBanner();
    // 起動直後（まだ何も操作していない）なら、すぐ切り替える
    apply(lastInput === 0 ? 'launch' : 'ready');
  }

  function init() {
    if (!sw) return;
    // 更新後の最初の表示で、切り替わったことを知らせる
    try {
      const d = JSON.parse(sessionStorage.getItem(DONE_KEY) || 'null');
      if (d) { sessionStorage.removeItem(DONE_KEY); if (Date.now() - (d.at || 0) < 10 * 60e3) setTimeout(() => { if (typeof toast === 'function') toast('最新版（v' + (typeof APP_VERSION !== 'undefined' ? APP_VERSION : '') + '）に更新しました。データはそのままです', 'ok'); }, 800); }
    } catch (e) { /* 表示だけ */ }
    let readyToastShown = !!sw.controller;
    sw.addEventListener('message', e => {
      const d = e.data || {};
      if (d.type === 'SW_READY' && !readyToastShown) { readyToastShown = true; if (typeof toast === 'function') toast('オフラインで利用できる準備が整いました', 'ok'); }
      if (d.type === 'SW_READY' || d.type === 'VERSION') window.__swInfo = { version: d.version, build: d.build };
    });
    let hadController = !!sw.controller;
    sw.addEventListener('controllerchange', () => {
      if (!hadController) { hadController = true; return; } // 初回のインストール（更新ではない）
      // 別の画面（Mac の別タブ等）で切り替わった場合も、操作の途中でなければ読み込み直す
      pendingReload = true;
      if (applying || !busyReason()) reloadNow();
      else if (typeof drawBanner === 'function') { window.__updateReady = () => apply('user'); drawBanner(); }
    });
    ['pointerdown', 'keydown', 'input'].forEach(t => document.addEventListener(t, () => { lastInput = Date.now(); }, { capture: true, passive: true }));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') maybeApply('hidden');
      else { check(false); maybeApply('visible'); }
    });
    window.addEventListener('pageshow', e => { if (e.persisted) check(true); });
    window.addEventListener('online', () => check(true));
    window.addEventListener('hashchange', () => setTimeout(() => maybeApply('nav'), 300));
    setInterval(() => {
      maybeApply('tick');
      if (document.visibilityState === 'visible' && Date.now() - lastCheck >= cfg.poll) check(true);
    }, cfg.tick);

    sw.register('./service-worker.js', { scope: './', updateViaCache: 'none' })
      .then(r => {
        reg = r;
        console.log('[App] Service Worker registered', r.scope);
        r.addEventListener('updatefound', () => {
          const w = r.installing;
          if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') onInstalled(); });
        });
        if (sw.controller) sw.controller.postMessage({ type: 'GET_VERSION' });
        onInstalled();
        // 起動のたびに確認する（ホーム画面のアプリは、登録だけでは確認が遅れることがある）
        setTimeout(() => check(true), 1500);
      })
      .catch(e => console.warn('[App] Service Worker登録に失敗しました（オフライン再読み込みは制限されます）:', e));
  }

  return { init, hold, check, apply, busyReason, stuckInfo, get waiting() { return waiting(); }, _cfg: cfg };
})();

/* 長い処理の間は更新で読み込み直さない（読み込み順に関係なく使えるように） */
function holdUpdate() { return typeof Updater !== 'undefined' ? Updater.hold() : () => {}; }

if (typeof window !== 'undefined' && typeof document !== 'undefined') Updater.init();
