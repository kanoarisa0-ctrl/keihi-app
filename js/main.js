/* main.js — 画面切り替えと起動 */
'use strict';
let currentView = null, refreshFn = null, shellReady = false;
const TABS = [['home', 'ホーム', 'home'], ['tx', '取引', 'list'], ['add', '追加', 'plus'], ['receipts', '領収書', 'receipt'], ['more', 'メニュー', 'menu']];

function route(force) {
  if (!shellReady) return;
  const name = (location.hash || '#home').slice(1);
  const key = App.views[name] ? name : 'home';
  if (key === currentView && !force) { if (refreshFn) refreshFn(); return; }
  currentView = key;
  const root = clear($('#view'));
  const nav = NAV.find(n => n[0] === key);
  $('#page-title').textContent = key === 'more' ? 'メニュー' : nav ? nav[1] : '';
  document.querySelectorAll('[data-nav]').forEach(a => {
    const on = a.dataset.nav === key || (a.dataset.nav === 'more' && !['home', 'tx', 'receipts'].includes(key) && a.closest('#tabbar'));
    a.classList.toggle('on', !!on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  refreshFn = App.views[key](root);
  refreshFn();
  window.scrollTo(0, 0);
}

function drawBanner() {
  const st = Store.st, b = clear($('#banner')), sync = $('#sync');
  const cs = typeof CloudSync !== 'undefined' ? CloudSync.status() : null;
  if (!cs || !cs.configured || !(cs.signedIn || cs.everSignedIn)) {
    // クラウド同期が未設定の状態は「同期済み」ではなく、実態どおり「この端末に保存」と表示する
    sync.className = 'sync';
    sync.textContent = 'この端末に保存';
  } else if (st.offline || !cs.online) { sync.className = 'sync warn'; sync.textContent = 'オフライン'; }
  else if (cs.lastError || cs.needLogin) { sync.className = 'sync warn'; sync.textContent = '同期エラー'; }
  else if (cs.pending) { sync.className = 'sync busy'; sync.textContent = '未同期 ' + cs.pending + '件'; }
  else { sync.className = 'sync ok'; sync.textContent = '同期済み'; }
  if (window.__updateReady) b.append(h('div', { class: 'banner info', id: 'update-banner' }, h('span', { text: '新しいバージョンがあります（保存データはそのまま引き継がれます）' }),
    h('button', { type: 'button', class: 'link', id: 'update-now', text: '今すぐ更新', onclick: () => { if (typeof window.__updateReady === 'function') window.__updateReady(); else location.reload(); } })));
  if (typeof AI !== 'undefined') { try { AI.banners().forEach(x => b.append(x)); } catch (e) { console.warn('[AI] banner', e); } }
  if (st.error) b.append(h('div', { class: 'banner err' }, h('span', { text: st.error }), h('button', { type: 'button', class: 'link', text: '閉じる', onclick: () => { st.error = null; drawBanner(); } })));
}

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
      // 同期は端末のデータを表示した後に裏で開始する（未設定なら何もしない。失敗しても画面・保存には影響しない）
      if (typeof CloudSync !== 'undefined') {
        CloudSync.onChange(() => { if (!shellReady) return; drawBanner(); if ((currentView === 'config' || currentView === 'home') && refreshFn && !Sheet.stack.length) refreshFn(); });
        try { CloudSync.start(); } catch (e) { console.warn('[Cloud] 開始できませんでした（この端末のデータには影響しません）', e); }
      }
    }
    else if (!Sheet.stack.length || currentView) { if (refreshFn) refreshFn(); }
    drawBanner();
  });
  window.addEventListener('hashchange', () => { Sheet.closeAll(); route(); });
  Ocr.onProgress = m => { const el = document.getElementById('ocr-state'); if (el && m && m.status && /読み取り中/.test(el.textContent)) el.textContent = '読み取り中… ' + (m.status === 'recognizing text' ? Math.round((m.progress || 0) * 100) + '%' : '準備しています'); };
  Store.init();
}
boot();
