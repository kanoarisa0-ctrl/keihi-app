/* ui.js — 共通UI部品 */
'use strict';
/* ---- 表示領域・キーボード・モーダルの共通管理（v2.11.1）----
   iPhone の Safari / ホーム画面のアプリでは、キーボードが出ると「見えている領域」（visualViewport）だけが縮み、
   さらに入力欄を見せるために画面全体が上に送られる（offsetTop が増える）。position:fixed の要素は送られる前の位置に残るため、
   従来はシートの上端（見出し）が画面外に出て、下に背後の画面が見えていた（2026-12-08 実機の報告）。
   ここで見えている領域の位置と高さを CSS 変数（--vvt・--vvh）に入れ、シート・ダイアログ・通知をその中に置く。
   - モーダルを開いている間は背後の画面を固定（body を position:fixed）し、操作できないようにする（inert）
   - 入力欄にカーソルが入ったら、キーボードの上に見えるように入力シートの中だけをスクロールする
   - キーボードを閉じたら元の配置に戻す（iOS が残す画面のずれを戻す） */
const Viewport = (() => {
  const W = typeof window !== 'undefined' ? window : null, root = W ? document.documentElement : null;
  const vv = W && W.visualViewport;
  let locks = 0, savedY = 0, base = 0;
  const editable = el => !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(checkbox|radio|button|submit|file|range|color)$/.test(el.type || '')) || (!!el && el.isContentEditable);
  function update() {
    if (!root) return;
    const h = vv ? vv.height : W.innerHeight, top = vv ? Math.max(0, vv.offsetTop) : 0;
    const layoutH = root.clientHeight || W.innerHeight;
    if (!base || !editable(document.activeElement)) base = Math.max(layoutH, h);
    root.style.setProperty('--vvh', Math.round(h) + 'px');
    root.style.setProperty('--vvt', Math.round(top) + 'px');
    // キーボード表示中: 入力欄にカーソルがあり、見えている高さが大きく減っている
    const kb = editable(document.activeElement) && base - h > 120;
    root.classList.toggle('kb-open', kb);
  }
  function lock() {
    if (!W || locks++) return;
    savedY = W.scrollY || W.pageYOffset || 0;
    const b = document.body.style;
    b.position = 'fixed'; b.top = -savedY + 'px'; b.left = '0'; b.right = '0'; b.width = '100%';
    document.body.classList.add('sheet-open');
  }
  function unlock() {
    if (!W || !locks || --locks) return;
    const b = document.body.style;
    b.position = ''; b.top = ''; b.left = ''; b.right = ''; b.width = '';
    document.body.classList.remove('sheet-open');
    W.scrollTo(0, savedY);
  }
  /* いちばん上のモーダルだけ操作できるようにする（下のシート・背後の画面は inert）。#app は通常の画面 */
  function layers() {
    if (!W) return;
    const host = document.getElementById('sheets'), app = document.getElementById('app');
    const list = host ? [...host.children].filter(x => x.classList.contains('sheet-wrap') || x.classList.contains('dlg-wrap')) : [];
    list.forEach((x, i) => { const top = i === list.length - 1; x.inert = !top; if (top) x.removeAttribute('aria-hidden'); else x.setAttribute('aria-hidden', 'true'); });
    if (app) { app.inert = list.length > 0; if (list.length) app.setAttribute('aria-hidden', 'true'); else app.removeAttribute('aria-hidden'); }
  }
  /* 入力欄がキーボード・固定フッターに隠れないよう、入っているスクロール領域だけを動かす */
  function reveal(el) {
    if (!el || !el.isConnected || !editable(el)) return;
    const scroller = el.closest('.sheet-body, .dlg');
    if (!scroller) return; // 通常の画面はブラウザに任せる
    const sh = scroller.closest('.sheet');
    const foot = sh && sh.querySelector('.sheet-foot'), head = sh && sh.querySelector('.sheet-head');
    const r = el.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
    const vTop = vv ? vv.offsetTop : 0, vBottom = vTop + (vv ? vv.height : W.innerHeight);
    const top = Math.max(sr.top, head ? head.getBoundingClientRect().bottom : 0, vTop) + 8;
    const bottom = Math.min(sr.bottom, foot ? foot.getBoundingClientRect().top : Infinity, vBottom) - 12;
    const tall = r.height > bottom - top; // 長い入力欄は先頭を見せる
    if (r.bottom > bottom && !tall) scroller.scrollTop += r.bottom - bottom;
    else if (r.top < top || (tall && r.top > bottom - 40)) scroller.scrollTop -= top - r.top;
  }
  if (W) {
    if (vv) { vv.addEventListener('resize', () => { update(); later(); }); vv.addEventListener('scroll', update); }
    W.addEventListener('resize', update);
    W.addEventListener('orientationchange', () => setTimeout(update, 300));
    document.addEventListener('focusin', e => { update(); later(e.target); });
    document.addEventListener('focusout', () => setTimeout(() => {
      update();
      // キーボードを閉じたら、iOS が残した画面のずれを戻す（モーダル表示中は背後が固定なので先頭へ）
      if (!editable(document.activeElement) && locks && (W.scrollY || 0) !== 0) W.scrollTo(0, 0);
    }, 120));
    // 別のアプリから戻ったとき（キーボードが閉じた状態で戻ることがある）
    document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(update, 100); });
    update();
  }
  let laterT = [];
  function later(el) {
    laterT.forEach(clearTimeout);
    const t = el || document.activeElement;
    // iOS はキーボードの表示が終わるまで何度か大きさが変わるため、少し遅らせて数回確認する
    laterT = [60, 250, 500].map(ms => setTimeout(() => { update(); reveal(t); }, ms));
  }
  return { update, lock, unlock, layers, reveal, get locked() { return locks; } };
})();
/* 子要素に null・undefined・false を渡しても画面に "null" などと表示しない（条件付きの要素を append に直接渡す書き方が多いため、共通で防ぐ） */
if (typeof Element !== 'undefined') for (const P of [Element.prototype, DocumentFragment.prototype]) for (const m of ['append', 'prepend', 'replaceChildren']) {
  const orig = P[m]; if (!orig || orig.__safe) continue;
  const f = function (...a) { return orig.apply(this, a.filter(x => x != null && x !== false)); }; f.__safe = true; P[m] = f;
}
const ICONS = {
  home: 'M3 11.5 12 4l9 7.5M5.5 10v9.5h13V10',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  plus: 'M12 5v14M5 12h14',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6',
  menu: 'M4 7h16M4 12h16M4 17h16',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
  chev: 'M9 6l6 6-6 6', back: 'M15 6l-6 6 6 6', x: 'M6 6l12 12M18 6L6 18', check: 'M5 12.5l4.5 4.5L19 7.5',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-3.5-3.5',
  alert: 'M12 4l9 16H3zM12 10v5M12 17.5h.01',
  plane: 'M3 13l18-8-5 15-4-6zM12 14l4-4',
  folder: 'M3 6h6l2 2h10v11H3z', ticket: 'M3 8h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4zM14 8v10',
  chart: 'M4 20V10M10 20V4M16 20v-7M21 20H3', doc: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  up: 'M12 16V4M7 9l5-5 5 5M4 20h16', down: 'M12 4v12M7 11l5 5 5-5M4 20h16',
  spark: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z', gear: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13', building: 'M4 21V5h10v16M14 10h6v11M8 9h2M8 13h2M8 17h2M17 14h.01M17 18h.01',
  inc: 'M12 19V5M6 11l6-6 6 6', exp: 'M12 5v14M6 13l6 6 6-6', image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9h.01',
  copy: 'M9 3h6v3H9zM8 4.5H5V21h14V4.5h-3M8 11h8M8 15h6',
  cloud: 'M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 9a4.5 4.5 0 0 1 0 9z', card: 'M3 6h18v12H3zM3 10h18M7 15h4', undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
};
function icon(name, size) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size || 22); s.setAttribute('height', size || 22);
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', ICONS[name] || ''); s.appendChild(p);
  return s;
}

function toast(msg, tone) {
  const host = $('#toasts');
  const t = h('div', { class: 'toast ' + (tone || ''), role: 'status', text: msg });
  // 同じ通知は重ねず、古い通知は3件までにする（連続操作で画面が通知で埋まらないように）
  [...host.children].forEach(x => { if (x.textContent === msg) x.remove(); });
  while (host.children.length >= 3) host.firstChild.remove();
  host.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, tone === 'err' ? 5000 : 2600);
}

/* 画面の上に重ねる入力シート。スマホは全画面、PCは中央ダイアログ */
const Sheet = {
  stack: [],
  /* confirmClose: ×・背景のタップで閉じる前に呼ばれ、false を返すと閉じない（入力途中の内容を誤って消さないため） */
  open({ title, body, footer, wide, onClose, confirmClose }) {
    const host = $('#sheets');
    const requestClose = async () => { if (confirmClose && !(await confirmClose())) return; api.close(); };
    const closeBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': '閉じる', onclick: requestClose }, icon('x'));
    const el = h('div', { class: 'sheet-wrap' },
      h('div', { class: 'sheet-bg', onclick: requestClose }),
      h('section', { class: 'sheet' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('header', { class: 'sheet-head' }, h('h2', { text: title }), closeBtn),
        h('div', { class: 'sheet-body' }, body),
        footer ? h('footer', { class: 'sheet-foot' }, footer) : null));
    let closed = false;
    const api = { el, close() {
      if (closed) return; closed = true;
      // 閉じるシートの中の入力欄にカーソルがあれば外す（キーボードを閉じてから戻す）
      if (el.contains(document.activeElement)) document.activeElement.blur();
      el.remove(); Sheet.stack = Sheet.stack.filter(s => s !== api); Viewport.unlock(); Viewport.layers(); if (onClose) onClose();
    } };
    host.appendChild(el); Sheet.stack.push(api); Viewport.lock(); Viewport.layers();
    return api;
  },
  closeAll() { [...Sheet.stack].forEach(s => s.close()); },
};
/* ブラウザ標準の confirm() はこの環境で使えないため自前で確認する */
function confirmDlg(message, opts) {
  opts = opts || {};
  return new Promise(res => {
    let done = false;
    const fin = v => { if (done) return; done = true; el.remove(); Viewport.unlock(); Viewport.layers(); res(v); };
    const el = h('div', { class: 'dlg-wrap' }, h('div', { class: 'sheet-bg', onclick: () => fin(false) }),
      h('div', { class: 'dlg', role: 'alertdialog', 'aria-modal': 'true' },
        h('p', { class: 'dlg-msg', text: message }), opts.detail ? h('p', { class: 'dlg-detail', text: opts.detail }) : null,
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn', type: 'button', onclick: () => fin(false), text: opts.cancel || 'キャンセル' }),
          h('button', { class: 'btn ' + (opts.danger ? 'danger' : 'primary'), type: 'button', id: 'dlg-ok', onclick: () => fin(true), text: opts.ok || 'OK' }))));
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); // 確認の間はキーボードを閉じる
    $('#sheets').appendChild(el); Viewport.lock(); Viewport.layers();
    setTimeout(() => { const ok = el.querySelector('#dlg-ok'); if (ok && el.isConnected) ok.focus({ preventScroll: true }); }, 30);
  });
}

/* ChatGPT の回答を取り込む画面（領収書・カード明細で共通）。
   基本は「コピーした回答を取り込む」ボタンだけで完結し、キーボードを出さない。
   手で貼り付ける欄は、クリップボードを読めないときの予備として折りたたんでおく（自動でカーソルを入れない＝キーボードを出さない） */
function answerSheet(o) {
  const ta = h('textarea', { id: o.taId, class: 'inp', rows: 6, placeholder: 'ここに ChatGPT の回答を貼り付け', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const err = h('p', { class: 'note warn-note', hidden: true, id: o.errId });
  const showErr = t => { err.textContent = t; err.hidden = false; };
  const manual = h('details', { class: 'manual-paste', id: o.taId + '-box' }, h('summary', { text: '自動で取り込めないとき（手で貼り付ける）' }),
    h('div', { class: 'stack' }, h('p', { class: 'note', text: '下の欄を長押しして「ペースト」→「取り込む」。' }), ta,
      h('div', { class: 'btn-row' }, btn('取り込む', { cls: 'primary', id: o.importId, onclick: () => { if (!ta.value.trim()) { showErr('回答が貼り付けられていません。'); return; } ta.blur(); o.run(ta.value, showErr); } }))));
  const body = h('div', { class: 'stack' },
    h('p', { text: o.intro || 'ChatGPT の回答の「コピー」を押してから、下のボタンを押してください。' }),
    btn('コピーした回答を取り込む', { cls: 'primary big', id: o.pasteId, icon: 'spark', onclick: async () => {
      err.hidden = true;
      let t = '';
      try { t = await navigator.clipboard.readText(); } catch (e) { t = null; }
      if (t && t.trim()) return o.run(t, showErr);
      manual.open = true;
      showErr(t === null ? 'クリップボードを読めませんでした（「ペースト」を許可しなかった、またはブラウザの制限）。もう一度押して「ペースト」を選ぶか、下の欄に貼り付けてください。' : 'クリップボードが空です。ChatGPT の回答の「コピー」を押してから、もう一度押してください。');
    } }), err, manual);
  const s = Sheet.open({ title: o.title, body, footer: o.footer || null });
  return { sheet: s, ta, showErr };
}

/* パスワード入力ダイアログ。confirm:true なら確認入力欄も表示し、一致しないと進めない */
function passwordDialog(title, opts) {
  opts = opts || {};
  return new Promise(res => {
    let done = false;
    const fin = v => { if (done) return; done = true; api.close(); res(v); };
    const p1 = inp('pwd-1', 'password', '', { autocomplete: 'new-password', placeholder: 'パスワード' });
    const p2 = opts.confirm ? inp('pwd-2', 'password', '', { autocomplete: 'new-password', placeholder: 'パスワード（確認）' }) : null;
    const errEl = h('p', { class: 'note warn-note', hidden: true });
    const body = h('div', { class: 'form' },
      h('p', { class: 'note', text: opts.hint || 'このパスワードを忘れると復元できません。安全な場所に控えてください。' }),
      field('パスワード（8文字以上）', p1), p2 ? field('パスワード（確認）', p2) : null, errEl);
    const submit = () => {
      if ((p1.value || '').length < 8) { errEl.textContent = 'パスワードは8文字以上にしてください'; errEl.hidden = false; return; }
      if (p2 && p1.value !== p2.value) { errEl.textContent = 'パスワードが一致しません'; errEl.hidden = false; return; }
      fin(p1.value);
    };
    const footer = h('div', { class: 'btn-row' },
      h('button', { type: 'button', class: 'btn', text: 'キャンセル', onclick: () => fin(null) }),
      h('button', { type: 'button', class: 'btn primary', text: 'OK', onclick: submit }));
    const api = Sheet.open({ title, body, footer, onClose: () => fin(null) });
    // すでに確認欄などを触っていたら、カーソルを1つ目へ引き戻さない（引き戻すと、続きの文字が1つ目の欄に入る）
    setTimeout(() => { if (!body.contains(document.activeElement)) p1.focus(); }, 50);
    p1.addEventListener('keydown', e => { if (e.key === 'Enter' && !p2) submit(); });
    if (p2) p2.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  });
}

/* ---- フォーム部品 ---- */
/* 入力欄1つなら <label>（文字をタップで入力欄へ）。ボタンの並び（pickGrid・seg）などは <div>。
   <label> の中に複数のボタンがあると、iPhone の Safari でタップが先頭のボタン（例: JPY）に回される恐れがあるため */
function field(label, control, hint) {
  const single = control && /^(INPUT|SELECT|TEXTAREA)$/.test(control.tagName || '');
  return h(single ? 'label' : 'div', { class: 'field' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);
}
function inp(id, type, value, attrs) {
  const base = { id, type: type || 'text', class: 'inp', value: value == null ? '' : value, autocomplete: 'off' };
  // iOSのネイティブ日付ピッカーは端末のカレンダー設定が「和暦」だと和暦表示になる。
  // lang に -u-ca-gregory を指定すると西暦（グレゴリオ暦）表示に固定され、表示幅も縮むため隣の項目との重なりも防げる
  if ((type === 'date' || type === 'datetime-local') && !(attrs && 'lang' in attrs)) base.lang = 'ja-JP-u-ca-gregory';
  return h('input', Object.assign(base, attrs || {}));
}
function sel(id, options, value, attrs) {
  const s = h('select', Object.assign({ id, class: 'inp' }, attrs || {}));
  let found = false;
  for (const o of options) { const [v, l] = Array.isArray(o) ? o : [o, o]; if (v === (value == null ? '' : value)) found = true; s.appendChild(h('option', { value: v, text: l })); }
  if (!found && value) s.appendChild(h('option', { value, text: value }));
  s.value = value == null ? '' : value;
  return s;
}
function seg(id, options, value, onChange) {
  const el = h('div', { class: 'seg', id, role: 'radiogroup' });
  el.value = value;
  // タップしたボタンは作り直さず、選択の表示だけを切り替える（iPhone でタップ中のボタンが消えると操作が効かないことがあるため）
  const mark = () => { for (const b of el.children) { const on = b.dataset.v === String(el.value); b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); } };
  for (const [v, l] of options) el.appendChild(h('button', { type: 'button', role: 'radio', 'data-v': v, text: l, onclick: () => { el.value = v; mark(); if (onChange) onChange(v); } }));
  mark(); el.set = v => { el.value = v; mark(); };
  return el;
}
/* タップ選択式のボタングリッド（プルダウンの代替）。よく使う項目を優先表示し、残りは「その他」展開で選べる。
   選択中は seg() と同じ配色（濃いネイビー）。value が '' の場合はどのボタンも選択状態にならない。
   options: [[value,label], ...]  opts: { priority:[value,...], headCount, extra:[htmlEl,...], onChange, noneLabel } */
function pickGrid(id, options, value, opts) {
  opts = opts || {};
  let allOptions = options, priority = opts.priority || [], head = [], rest = [];
  function recompute() {
    const prioritySet = new Set(priority);
    const byValue = new Map(allOptions.map(o => [o[0], o]));
    const ordered = [...priority.map(v => byValue.get(v)).filter(Boolean), ...allOptions.filter(o => !prioritySet.has(o[0]))];
    const headCount = opts.headCount || (priority.length || ordered.length);
    head = ordered.slice(0, headCount); rest = ordered.slice(headCount);
  }
  recompute();
  const el = h('div', { class: 'pick-grid', id, role: 'radiogroup' });
  el.value = value == null ? '' : value;
  let expanded = !!(el.value && rest.some(o => o[0] === el.value));
  // タップしたボタンは作り直さず、選択の表示だけを切り替える（iPhone でタップ中のボタンが消えると操作が効かないことがあるため）
  const mark = () => { for (const b of el.querySelectorAll('.pick-btn[data-v]')) { const on = b.dataset.v === String(el.value); b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); } };
  const mk = ([v, l]) => h('button', { type: 'button', role: 'radio', 'data-v': v, 'aria-checked': String(v === el.value),
    class: 'pick-btn' + (v === el.value ? ' on' : ''), onclick: () => { el.value = v; mark(); if (opts.onChange) opts.onChange(v); } }, l);
  function draw() {
    clear(el);
    if (opts.noneLabel) el.appendChild(mk(['', opts.noneLabel]));
    head.forEach(o => el.appendChild(mk(o)));
    if (opts.extra) opts.extra.forEach(b => el.appendChild(b));
    if (rest.length) {
      if (!expanded) el.appendChild(h('button', { type: 'button', class: 'pick-btn more', onclick: () => { expanded = true; draw(); } }, 'その他（' + rest.length + '）'));
      else rest.forEach(o => el.appendChild(mk(o)));
    }
  }
  draw();
  el.set = v => { el.value = v; expanded = rest.some(o => o[0] === v); draw(); };
  /* 新規作成したばかりの項目をその場で選べるようにする（optionsを差し替えて選択済み状態で再描画） */
  el.addOption = (pair, selectIt) => {
    allOptions = [pair, ...allOptions]; priority = [pair[0], ...priority]; recompute();
    if (selectIt) { el.value = pair[0]; expanded = rest.some(o => o[0] === pair[0]); }
    draw();
  };
  return el;
}
function datalist(id, values) {
  const d = h('datalist', { id });
  [...new Set(values.filter(Boolean))].slice(0, 200).forEach(v => d.appendChild(h('option', { value: v })));
  return d;
}
function pill(text, tone) { return h('span', { class: 'pill ' + (tone || ''), text }); }
function btn(label, opts) {
  opts = opts || {};
  return h('button', { type: 'button', class: 'btn ' + (opts.cls || ''), id: opts.id, onclick: opts.onclick, disabled: opts.disabled },
    opts.icon ? icon(opts.icon, 18) : null, h('span', { text: label }));
}
function empty(title, sub, action) {
  return h('div', { class: 'empty' }, h('p', { class: 'empty-t', text: title }), sub ? h('p', { class: 'empty-s', text: sub }) : null, action || null);
}
/* 取引の円の金額の表示。円換算が未確定なら ¥0 ではなく「円換算未確定」（未確定の金額を0円の支出と混同しない） */
function yenOf(t, v) { return Calc.isMissing(t) ? '円換算未確定' : yen(v != null ? v : (t.kind === 'exp' ? Calc.eff(t) : t.jpy)) + (Calc.isProvisional(t) ? '*' : ''); }
/* 合計の注記: 円換算未確定の件数（金額に含まれていない） */
function missNote(n, id) { return n ? h('p', { class: 'note warn-note', id: id || null, text: '円換算未確定 ' + n + '件は金額に含まれていません（為替レートの取得・カード明細の取り込みで確定）' }) : null; }
function stat(label, value, opts) {
  opts = opts || {};
  return h(opts.onclick ? 'button' : 'div', { class: 'stat' + (opts.cls ? ' ' + opts.cls : ''), type: opts.onclick ? 'button' : null, onclick: opts.onclick },
    h('span', { class: 'stat-l', text: label }), h('span', { class: 'stat-v' + (opts.tone ? ' ' + opts.tone : '') + (/\d/.test(String(value)) ? '' : ' txt'), text: value }),
    opts.sub ? h('span', { class: 'stat-s', text: opts.sub }) : null);
}
/* 保存前の入力がある部分（設定の各欄）は、同期の受信などによる描き直しで作り直さず、画面にある要素をそのまま使う（K-48）。
   入力すると data-dirty が付き、保存したら Drafts.saved で外す。data-dirty がある間は、新しい版への自動切り替えも待つ（updater.js） */
const Drafts = {
  touch: el => el.dispatchEvent(new CustomEvent('draft-edit', { bubbles: true })),
  saved: el => el.dispatchEvent(new CustomEvent('draft-saved', { bubbles: true })),
  parts() {
    const kept = new Map();
    return (key, make) => {
      const old = kept.get(key);
      if (old && old.hasAttribute('data-dirty')) return old;
      const el = make(), edit = () => el.setAttribute('data-dirty', '1');
      // チェックボックスは押した時点で保存される欄が多いので数えない（保存ボタンが要る欄は touch を呼ぶ）
      el.addEventListener('input', e => { if (!/^(checkbox|radio)$/.test(e.target.type || '')) edit(); });
      el.addEventListener('draft-edit', edit);
      el.addEventListener('draft-saved', () => el.removeAttribute('data-dirty'));
      kept.set(key, el);
      return el;
    };
  },
  /* 開いている間にもう一方の端末の変更が届いた一覧を、古い内容で上書きしないための合わせ方。
     orig: 開いたときの内容 / mine: 画面で直した内容 / cur: 今の保存内容。mine の項目の key は開いたときの名前（無ければ新しい項目） */
  mergeList(orig, mine, cur, keyOf, fields) {
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b), byKey = l => new Map(l.map(x => [keyOf(x), x]));
    const O = byKey(orig), C = byKey(cur), used = new Set(), out = [];
    for (const m of mine) {
      const k = keyOf(m), o = O.get(k), c = C.get(k);
      const fs = fields || [...new Set([...Object.keys(m), ...Object.keys(c || {})])];
      if (o && !c && fs.every(f => eq(m[f], o[f]))) continue; // もう一方の端末で消された項目（ここでは直していない）
      const r = Object.assign({}, m);
      if (o && c) for (const f of fs) if (eq(m[f], o[f])) { if (c[f] === undefined) delete r[f]; else r[f] = c[f]; }
      used.add(k); out.push(r);
    }
    for (const c of cur) if (!O.has(keyOf(c)) && !used.has(keyOf(c))) out.push(Object.assign({}, c)); // もう一方の端末で足された項目
    return out;
  },
};
function section(title, right, ...kids) {
  return h('section', { class: 'sec' }, h('div', { class: 'sec-head' }, h('h2', { text: title }), right || null), ...kids);
}
/* 横棒グラフ（金額の大小）。単一系列なので凡例なし、値は文字色で直接表示 */
function barList(rows, opts) {
  opts = opts || {};
  const max = Math.max(1, ...rows.map(r => Math.abs(r.value)));
  return h('div', { class: 'bars', role: 'table' }, rows.map(r =>
    h(r.onclick ? 'button' : 'div', { class: 'bar-row', role: 'row', type: r.onclick ? 'button' : null, onclick: r.onclick, title: r.label + ' ' + yen(r.value) },
      h('span', { class: 'bar-l', text: r.label }),
      h('span', { class: 'bar-track' }, h('span', { class: 'bar-fill' + (opts.tone ? ' ' + opts.tone : ''), style: { width: Math.max(1.5, Math.abs(r.value) / max * 100) + '%' } })),
      h('span', { class: 'bar-v' }, yen(r.value), r.sub ? h('small', { text: r.sub.replace(/[（）]/g, '') }) : null))));
}
/* 月別（または年別など）の収入・支出（2系列の縦棒）。凡例つき、タップ/ホバーで値を表示。行に label があればそれを軸に使う */
function monthChart(rows, onPick, opts) {
  opts = opts || {};
  const narrow = window.innerWidth < 600; // iPhone の幅では縮小されて文字が読めなくなるため、幅に合わせた大きさで描く
  const W = narrow ? 380 : 720, H = narrow ? 180 : 220, L = narrow ? 36 : 58, B = 26, T = 10, innerH = H - B - T, bw = (W - L) / Math.max(rows.length, opts.minCols || 12);
  const max = Math.max(1, ...rows.map(r => Math.max(r.income, r.expense)));
  const mag = Math.pow(10, Math.floor(Math.log10(max))); const top = Math.ceil(max / mag) * mag;
  const y = v => T + innerH - (v / top) * innerH;
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (t, a, txt) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); if (txt != null) e.textContent = txt; return e; };
  const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, class: 'mchart', role: 'img', 'aria-label': opts.aria || '月別の収入と支出' });
  const lbl = r => r.label || r.m + '月';
  for (const f of [0, 0.5, 1]) {
    svg.appendChild(mk('line', { x1: L, x2: W, y1: y(top * f), y2: y(top * f), class: 'grid' }));
    svg.appendChild(mk('text', { x: L - 6, y: y(top * f) + 4, class: 'axis', 'text-anchor': 'end' }, top * f >= 1e8 ? +(top * f / 1e8).toFixed(1) + '億' : top * f >= 10000 ? +(top * f / 10000).toFixed(1) + '万' : String(Math.round(top * f))));
  }
  const tip = h('div', { class: 'chart-tip', hidden: true });
  rows.forEach((r, i) => {
    const x = L + i * bw, w = Math.min(18, bw * 0.3), cx = x + bw / 2;
    const g = mk('g', { class: 'mcol', tabindex: 0 });
    g.appendChild(mk('rect', { x, y: T, width: bw, height: innerH, class: 'hit', fill: 'transparent' }));
    if (r.income > 0) g.appendChild(mk('rect', { x: cx - w - 1, y: y(r.income), width: w, height: Math.max(1, T + innerH - y(r.income)), rx: 3, class: 's-inc' }));
    if (r.expense > 0) g.appendChild(mk('rect', { x: cx + 1, y: y(r.expense), width: w, height: Math.max(1, T + innerH - y(r.expense)), rx: 3, class: 's-exp' }));
    g.appendChild(mk('text', { x: cx, y: H - 8, class: 'axis', 'text-anchor': 'middle' }, lbl(r)));
    const show = () => { clear(tip).append(h('b', { text: lbl(r) }), h('span', { text: '収入 ' + yen(r.income) }), h('span', { text: '支出 ' + yen(r.expense) }), h('span', { text: '収支 ' + yen(r.balance) })); tip.hidden = false; };
    g.addEventListener('mouseenter', show); g.addEventListener('focus', show);
    g.addEventListener('click', () => { show(); if (onPick) onPick(r); });
    svg.appendChild(g);
  });
  svg.addEventListener('mouseleave', () => { tip.hidden = true; });
  return h('div', { class: 'chart' },
    h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'sw s-inc' }), '収入'), h('span', {}, h('i', { class: 'sw s-exp' }), '支出（自己負担）')),
    svg, tip);
}
function ymLabel(p) { return p.length === 4 ? p + '年' : p.slice(0, 4) + '年' + +p.slice(5) + '月'; }
/* 長い一覧を少しずつ描画する（最初に first 件、残りは「さらに表示」ボタンが画面に近づいたら step 件ずつ）。
   box に行を追加し、box の直後に置く「さらに表示」ボタンを返す（全件描画済みなら null） */
function lazyList(box, items, render, opts) {
  opts = Object.assign({ first: 60, step: 60, max: Infinity, id: null }, opts || {});
  const total = Math.min(items.length, opts.max);
  let n = 0, io = null;
  const more = h('button', { type: 'button', class: 'btn lazy-more', id: opts.id, onclick: () => add() });
  function add() {
    const end = Math.min(total, n + (n ? opts.step : opts.first));
    const frag = document.createDocumentFragment();
    for (; n < end; n++) frag.appendChild(render(items[n], n));
    box.appendChild(frag);
    if (n >= total) { if (io) io.disconnect(); more.remove(); return; }
    more.textContent = 'さらに表示（残り ' + (total - n) + '件）';
  }
  add();
  if (n >= total) return null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver(es => {
      if (!es.some(e => e.isIntersecting) || !more.isConnected) return;
      add();
      // 追加後もまだ画面内に見えている場合は、監視の状態が変わらず通知が来ないため続けて追加する
      requestAnimationFrame(function again() { if (more.isConnected && n < total && more.getBoundingClientRect().top < innerHeight + 300) { add(); requestAnimationFrame(again); } });
    }, { rootMargin: '300px 0px' });
    io.observe(more);
  }
  return more;
}
