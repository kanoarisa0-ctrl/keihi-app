/* main.js — 画面切り替えと起動 */
'use strict';
let currentView = null, currentHash = null, refreshFn = null, shellReady = false;
const TABS = [['home', 'ホーム', 'home'], ['tx', '取引', 'list'], ['add', '追加', 'plus'], ['receipts', '領収書', 'receipt'], ['more', 'メニュー', 'menu']];

function route(force) {
  if (!shellReady) return;
  // 「#tx?f=ratemissing」のように ? 以降を画面への指定（絞り込み等）として渡す。? が無いハッシュは従来どおり
  const raw = (location.hash || '#home').slice(1), qi = raw.indexOf('?');
  const name = qi < 0 ? raw : raw.slice(0, qi);
  const params = new URLSearchParams(qi < 0 ? '' : raw.slice(qi + 1));
  const key = App.views[name] ? name : 'home';
  if (key === currentView && raw === currentHash && !force) { if (refreshFn) refreshFn(); return; }
  const prevView = currentView;
  currentView = key; currentHash = raw;
  if (prevView !== key && typeof drawBanner === 'function') try { drawBanner(); } catch (e) { /* 起動直後 */ }
  const root = clear($('#view'));
  const nav = NAV.find(n => n[0] === key);
  $('#page-title').textContent = key === 'more' ? 'メニュー' : nav ? nav[1] : '';
  document.querySelectorAll('[data-nav]').forEach(a => {
    const on = a.dataset.nav === key || (a.dataset.nav === 'more' && !['home', 'tx', 'receipts'].includes(key) && a.closest('#tabbar'));
    a.classList.toggle('on', !!on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  refreshFn = App.views[key](root, params);
  refreshFn();
  window.scrollTo(0, 0);
}

/* データ更新による画面の描き直しは、続けて起きても 250ms に1回までにまとめる（大量データでの連続保存・読み取り中に固まらないように）。
   最初の1回はすぐ描く */
let lastRefreshAt = 0, refreshT = null;
/* 画面を押している間は描き直しを待たせる。押してから離すまでにボタンが作り直されると、そのタップが効かないため（K-48） */
const Tap = (() => {
  const waiting = new Set();
  let held = false, t = null;
  const release = () => { clearTimeout(t); held = false; const fs = [...waiting]; waiting.clear(); fs.forEach(f => { try { f(); } catch (e) { console.error(e); } }); };
  const later = ms => { clearTimeout(t); t = setTimeout(release, ms); };
  const on = (type, f) => window.addEventListener(type, f, { capture: true, passive: true });
  on('pointerdown', () => { held = true; later(5000); }); // 離したことが届かない場合の備え
  on('pointerup', () => { if (held) later(80); });        // iPhone では離した少し後に click が届く
  on('pointercancel', () => { if (held) later(0); });
  on('click', () => { if (held) later(0); });             // click の処理が終わってから描き直す
  return { wait: f => { if (!held) return false; waiting.add(f); return true; } };
})();
const runRefresh = () => { refreshT = null; if (Tap.wait(runRefresh)) return; lastRefreshAt = Date.now(); if (refreshFn) refreshFn(); };
function scheduleRefresh() {
  if (refreshT) return;
  const wait = 250 - (Date.now() - lastRefreshAt);
  if (wait <= 0) runRefresh(); else refreshT = setTimeout(runRefresh, wait);
}
const bannerSoon = () => { if (!Tap.wait(bannerSoon)) drawBanner(); };

function drawBanner() {
  const st = Store.st, b = clear($('#banner')), sync = $('#sync');
  const cs = typeof CloudSync !== 'undefined' ? CloudSync.status() : null;
  if (!cs || !cs.configured || !(cs.signedIn || cs.everSignedIn)) {
    // クラウド同期が未設定の状態は「同期済み」ではなく、実態どおり「この端末に保存」と表示する
    // 通信が無いときは、それが分かるように表示する（保存はこの端末に確実に行われる）
    const off = st.offline || (typeof navigator !== 'undefined' && navigator.onLine === false);
    sync.className = 'sync' + (off ? ' warn' : '');
    sync.textContent = off ? 'オフライン・この端末に保存' : 'この端末に保存';
  } else if (st.offline || !cs.online) { sync.className = 'sync warn'; sync.textContent = 'オフライン'; }
  else if (cs.lastError || cs.needLogin) { sync.className = 'sync warn'; sync.textContent = '同期エラー'; }
  else if (cs.pending) { sync.className = 'sync busy'; sync.textContent = '未同期 ' + cs.pending + '件'; }
  else if (cs.conflicts) { sync.className = 'sync warn'; sync.textContent = '要確認 ' + cs.conflicts + '件'; } // 送り終えていても、選んでいない食い違いがある間は「同期済み」にしない
  else { sync.className = 'sync ok'; sync.textContent = '同期済み'; }
  if (window.__updateReady) b.append(h('div', { class: 'banner info', id: 'update-banner' }, h('span', { text: '新しいバージョンがあります。操作が終わると自動で切り替わります（データはそのまま）' }),
    h('button', { type: 'button', class: 'link', id: 'update-now', text: '今すぐ更新', onclick: () => {
      // 保存中の書き込み（まとめて変更した直後など）が終わってから切り替える
      const go = () => Promise.race([Store.flush(), new Promise(r => setTimeout(r, 5000))]).then(() => { if (typeof window.__updateReady === 'function') window.__updateReady(); else location.reload(); });
      if (typeof Backup !== 'undefined' && Backup.beforeUpdate) Backup.beforeUpdate(go); else go();
    } })));
  if (typeof Preview !== 'undefined' && Preview.active) { const pb = Preview.banner(); if (pb) b.append(pb); }
  // AI読み取りの案内は、ホーム・取引・領収書の画面だけに出す（ほかの画面の作業の邪魔をしない）
  if (typeof AI !== 'undefined' && ['home', 'tx', 'receipts'].includes(currentView || 'home')) { try { AI.banners().forEach(x => b.append(x)); } catch (e) { console.warn('[AI] banner', e); } }
  if (st.error) b.append(h('div', { class: 'banner err' }, h('span', { text: st.error }), h('button', { type: 'button', class: 'link', text: '閉じる', onclick: () => { st.error = null; drawBanner(); } })));
}

/* ⌘V（Mac）で画像を貼り付けたら、ホーム・領収書の画面では領収書として保存する（カード明細の画面は views3 が受け取る） */
if (typeof Clip !== 'undefined') ['home', 'receipts'].forEach(v => Clip.on(v, d => { if (!d.images.length) return false; Receipts.savePasted(d.images); return true; }));

function buildShell() {
  const side = $('#side-nav');
  NAV.forEach(([k, l, ic]) => side.append(h('a', { href: '#' + k, 'data-nav': k, class: 'side-link' }, icon(ic, 20), h('span', { text: l }))));
  $('#side-add').addEventListener('click', openAddMenu);
  const tb = $('#tabbar');
  TABS.forEach(([k, l, ic]) => {
    if (k === 'add') tb.append(h('button', { type: 'button', class: 'tab add', id: 'tab-add', 'aria-label': '追加', onclick: openAddMenu }, h('span', { class: 'add-circle' }, icon(ic, 28))));
    else tb.append(h('a', { href: '#' + k, 'data-nav': k, class: 'tab', id: 'tab-' + k }, icon(ic, 24), h('span', { text: l })));
  });
  shellReady = true;
}

function boot() {
  Store.onChange(() => {
    const st = Store.st, splash = $('#splash');
    if (st.status === 'loading') return;
    if (st.status === 'error') {
      clear(splash).append(h('p', { class: 'splash-t', text: '開けませんでした' }), h('p', { class: 'splash-s', text: st.error || '不明なエラーが発生しました。ページを再読み込みしてください。' }),
        h('button', { type: 'button', class: 'btn primary', text: '再読み込み', onclick: () => location.reload() }));
      return;
    }
    if (!shellReady) {
      buildShell(); splash.hidden = true; $('#app').hidden = false; route(true);
      // ホーム画面アイコンの長押しメニュー（manifest の shortcuts）から開かれた場合
      const act = new URLSearchParams(location.search).get('action');
      if (act === 'receipt' || act === 'expense') {
        history.replaceState(null, '', location.pathname + (act === 'receipt' ? '#receipts' : location.hash));
        if (act === 'receipt') route(true); else openTxForm('exp');
      }
      // ChatGPT に送った後で iPhone がアプリを閉じていた場合は、一括読み取りの画面を自動で開き直す（v2.14.2）
      if (typeof AI !== 'undefined' && AI.resumeRun) setTimeout(() => { try { AI.resumeRun(); } catch (e) { console.warn('[AI] resume', e); } }, 600);
      // OCR・Excel のライブラリは起動後の空き時間に読み込んでおく（撮影・出力のときに待たせないため。起動の表示は待たせない）
      setTimeout(() => (window.requestIdleCallback || setTimeout)(() => { loadLib('tesseract').catch(() => {}); loadLib('xlsx').catch(() => {}); }), 4000);
      // 同期は端末のデータを表示した後に裏で開始する（未設定なら何もしない。失敗しても画面・保存には影響しない）
      if (typeof CloudSync !== 'undefined') {
        CloudSync.onChange(() => { if (!shellReady) return; bannerSoon(); if ((currentView === 'config' || currentView === 'home') && refreshFn && !Sheet.stack.length) scheduleRefresh(); });
        if (typeof Links !== 'undefined') Links.start(() => { if (shellReady && currentView === 'home' && refreshFn && !Sheet.stack.length) scheduleRefresh(); });
        try { CloudSync.start(); } catch (e) { console.warn('[Cloud] 開始できませんでした（この端末のデータには影響しません）', e); }
      }
    }
    else if (!Sheet.stack.length || currentView) scheduleRefresh();
    bannerSoon();
  });
  window.addEventListener('hashchange', () => { Sheet.closeAll(); route(); });
  Ocr.onProgress = m => { const el = document.getElementById('ocr-state'); if (el && m && m.status && /読み取り中/.test(el.textContent)) el.textContent = '読み取り中… ' + (m.status === 'recognizing text' ? Math.round((m.progress || 0) * 100) + '%' : '準備しています'); };
  Store.init();
}
boot();
