/* views3.js — カード確定請求額の一括修正 / カード明細の取り込み・照合 / 精算書の作成 / 精算書テンプレート・勘定科目の設定
   計算・照合は finance.js（Fin）。ここは画面と保存だけ。 */
'use strict';

/* ================= カード請求額 ================= */
const CardUI = { draft: new Map(), newCard: {}, imp: null, tab: null, tray: [] };
const cardMethods = () => { const names = new Set(Fin.cards(Store.st.settings).map(c => c.name)); const m = (Store.st.settings.methods || []).filter(x => /カード|クレジット/i.test(x) || names.has(x)); return m.length ? m : ['クレジットカード']; };
/* 取り込み途中の明細（行・選択）を端末に保存し、ChatGPT から戻ったときや再起動後も続きから照合できるようにする */
const CARD_SESSION_KEY = 'kh_card_session', CARD_AI_KEY = 'kh_card_ai_req';
const CardSession = {
  save(st) { try { st.saved = nowIso(); localStorage.setItem(CARD_SESSION_KEY, JSON.stringify({ file: st.file, src: st.src, method: st.method, card: st.card || '', lines: st.lines || [], sel: [...(st.sel || new Map())], hold: [...(st.hold || [])], at: st.at || nowIso(), saved: st.saved })); } catch (e) { /* 容量不足でも取り込み自体は続けられる */ } },
  // 保留（hold）は v2.12.0 から。以前の途中保存には無い
  load() { try { const s = JSON.parse(localStorage.getItem(CARD_SESSION_KEY) || 'null'); return s && Array.isArray(s.lines) ? Object.assign(s, { sel: new Map(s.sel || []), hold: new Set(s.hold || []) }) : null; } catch (e) { return null; } },
  clear() { localStorage.removeItem(CARD_SESSION_KEY); },
};
const cardById = id => Fin.cards(Store.st.settings).find(c => c.id === id) || null;
/* 選択の値 → 支出IDの配列（'multi:a,b'＝1件の決済に複数の支出（v2.13.0）、'refund:x'＝返金の元の支出、'new'・'skip'＝なし） */
const selIds = v => !v || /^(new|skip)$/.test(v) ? [] : String(v).startsWith('multi:') ? (Fin.multiIds(v) || []) : [String(v).replace(/^refund:/, '')];
/* カード明細の取り込み画面を開く（ホームの「カード明細取り込み」・＋・カードごとの「明細を取り込む」から。v2.13.0）
   cardId を渡すと、そのカードの明細として取り込む（取り込み途中の明細があるときは、その続き＝照合状況を開く） */
function openCardImport(cardId) {
  if (cardId) { CardUI.card = cardId; const c = cardById(cardId); if (c && cardMethods().includes(c.name)) CardUI.method = c.name; }
  CardUI.goImport = true;
  const cur = (location.hash || '').slice(1).split('?')[0];
  if (cur && cur !== 'card') CardUI.from = cur;
  if (cur === 'card' && typeof refreshFn === 'function' && refreshFn) refreshFn(); else location.hash = 'card';
}
/* 照合の条件: 取り込むカード・取引のカード・覚えた表記ゆれ・前回までに取り込んだ行（別形式の同じ明細の重複防止） */
function cardMatchOpts(cardId) {
  const prior = [];
  for (const m of Store.all('cardimp')) if (!m.undone && Array.isArray(m.lines)) prior.push(...m.lines.filter(l => !l.unskip && !l.released)); // 対象外を戻した行・照合を解除した行は除く
  // 参考レートの補助: 端末に記録した直近の取得レートと、通貨ごとの直近の入力レート
  const S = Store.st.settings, hints = {};
  for (const cur of S.currencies || []) { const r = (typeof FX !== 'undefined' && FX.cachedRate(cur)) || (S.rates && S.rates[cur]); if (cur !== 'JPY' && r > 0) hints[cur] = r; }
  return { card: cardById(cardId), cardOf: t => (t.card ? cardById(t.card) : null), alias: S.cardAlias || {}, prior, rateHints: hints, cardNames: new Set(Fin.cards(S).map(c => c.name)) };
}

App.views.card = root => {
  const topBox = h('div', { class: 'cm-top', id: 'cm-top' }), dockBox = h('div', { class: 'cm-dock', id: 'cm-dock' });
  const cardsBox = h('div', { class: 'stack' }), overBox = h('div', { class: 'stack', id: 'cm-over' }), billedBox = h('div', { class: 'stack' }), impBox = h('div', { class: 'stack' }), histBox = h('div');
  if (!CardUI.imp) { const s = CardSession.load(); if (s) { CardUI.imp = s; runMatch(); } } // 取り込み途中の明細を、今の登録内容で照合し直して続きから
  const refresh = () => {
    // 入力中に他の保存で再描画されて、入力途中の値やカーソル位置を失わないようにする
    if (document.activeElement && root.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    drawTop(); drawCards(); drawOver(); drawBilled(); drawImport(); drawHist();
    // ホームの「カード明細取り込み」などから開いたとき: 取り込みの方法へ（取り込み途中なら照合状況へ）
    if (CardUI.goImport) { CardUI.goImport = false; goTo(CardUI.imp ? '#cm-over' : '#ci-start'); }
  };

  /* カードごとの状況（利用件数・照合済み・請求額未確定・取り込み途中・最後に取り込んだ日） */
  function cardStats(c) {
    const txs = Store.txs().filter(t => t.kind === 'exp' && t.card === c.id);
    const imps = Store.all('cardimp').filter(m => !m.undone && m.card === c.id).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    const st = CardUI.imp, open = st && st.card === c.id ? (st.results || []).filter(r => r.status !== 'done' && r.status !== 'outside').length : 0;
    return { n: txs.length, matched: txs.filter(t => t.cardMatched).length, unbilled: Fin.billedTargets(Store.txs()).filter(t => t.card === c.id).length, open, last: imps[0] && imps[0].at };
  }
  const goTo = sel => setTimeout(() => { const el = $(sel); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 30);
  /* ---- 0. カードの登録（名称と下4桁だけ。カード番号全体・セキュリティコードは保存しない） ---- */
  function drawCards() {
    clear(cardsBox);
    const list = Fin.cards(Store.st.settings);
    const nc = CardUI.newCard, keep = (el, k) => { const f = () => { nc[k] = el.value; el.toggleAttribute('data-dirty', !!el.value); }; el.addEventListener('input', f); f(); }; // 保存前の入力は、描き直しても残す
    const name = inp('cc-name', 'text', nc.name || '', { placeholder: '例: 楽天カード（遠征用）', maxlength: 30 });
    const l4 = inp('cc-last4', 'text', nc.last4 || '', { inputmode: 'numeric', placeholder: '例: 1234', maxlength: 4, autocomplete: 'off' });
    keep(name, 'name'); keep(l4, 'last4');
    const add = () => {
      const n = name.value.trim(), d = l4.value.trim();
      if (!n) { toast('カードの名前を入力してください', 'err'); return; }
      if (d && !/^\d{4}$/.test(d)) { toast('下4桁の数字だけを入力してください（カード番号全体は保存しません）', 'err'); return; }
      const cards = (Store.st.settings.cards || []).concat([{ id: uid('cd'), name: n, last4: d || '', at: nowIso() }]);
      const methods = Store.st.settings.methods || [];
      Store.saveSettings(Object.assign({ cards }, methods.includes(n) ? {} : { methods: methods.concat([n]) })); // 支払い方法の選択肢にも加える
      CardUI.newCard = {};
      toast('カードを登録しました', 'ok'); drawCards(); drawImport();
    };
    cardsBox.append(section('カード（' + list.length + '枚）', null,
      h('p', { class: 'note', text: '名前と、必要なら下4桁だけを登録します。カード番号全体やセキュリティコードは保存しません。支払い方法の選択肢にも追加され、明細の照合で「どのカードの利用か」を見分けるのに使います。' }),
      list.length ? h('div', { class: 'tx-list', id: 'cc-list' }, list.map(c => { const k = cardStats(c);
        return h('div', { class: 'tx-row static cc-row', 'data-card': c.id },
        h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee wrap', text: Fin.cardLabel(c) }),
          h('span', { class: 'tx-sub', id: 'cc-stat-' + c.id, text: '利用 ' + k.n + '件 · 照合済み ' + k.matched + '件' + (k.unbilled ? ' · 請求額未確定 ' + k.unbilled + '件' : '') + (k.open ? ' · 取り込み途中 ' + k.open + '行' : '') + ' · ' + (k.last ? '最終取り込み ' + fmtDate(localDate(k.last)) : '明細の取り込みなし') })),
        h('span', { class: 'row-acts' },
          btn('明細を取り込む', { cls: 'sm primary', id: 'cc-imp-' + c.id, onclick: () => { if (CardUI.imp) { CardUI.f = { card: c.id }; CardUI.tab = null; CardUI.tabFixed = false; drawOver(); goTo('#cm-over'); toast('取り込み途中の明細があります。先に照合を済ませるか、「やめる」を押してから取り込んでください', 'warn'); return; } openCardImport(c.id); } }),
          btn('照合状況', { cls: 'sm', id: 'cc-over-' + c.id, onclick: () => { CardUI.f = { card: c.id }; CardUI.tab = null; CardUI.tabFixed = false; if (CardUI.picked) CardUI.picked.clear(); drawOver(); goTo('#cm-over'); } }),
          btn(c.send === 'company' ? '会社のカード ✓' : '会社のカードにする', { cls: 'sm', id: 'cc-company-' + c.id, onclick: () => { const on = c.send !== 'company'; Store.saveSettings({ cards: (Store.st.settings.cards || []).map(x => x.id === c.id ? Object.assign({}, x, { send: on ? 'company' : undefined }) : x) }); toast(on ? '会社のカードにしました。明細を外部の AI へ送りません' : '会社のカードの印を外しました', 'ok'); drawCards(); } }),
          h('button', { type: 'button', class: 'btn sm danger-text', text: '削除', onclick: async () => {
          if (!(await confirmDlg('「' + c.name + '」を一覧から外しますか？', { detail: '登録済みの取引はそのまま残ります。', ok: '外す' }))) return;
          Store.saveSettings({ cards: (Store.st.settings.cards || []).map(x => x.id === c.id ? Object.assign({}, x, { del: nowIso() }) : x) }); drawCards(); drawImport();
        } }))); })) : null,
      h('div', { class: 'grid2' }, field('カードの名前', name), field('下4桁（任意）', l4)),
      h('div', { class: 'btn-row' }, btn('カードを追加', { cls: 'sm', id: 'cc-add', onclick: add }))));
  }

  /* ---- 照合状況（v2.12.0、K-31）: 分類と件数・カード/遠征/月の絞り込み・明細の行と支出を1つの一覧に・まとめて操作 ----
     明細の行（取り込み途中）: 確定候補（確実な一致）／要確認（候補が複数・返金・申請済み）／領収書なし（候補なし）／保留
     支出: 照合済み／領収書なし／カード明細未確定／要確認（申請済みで未反映・金額の差）。対象外: 本人が対象外にした明細の行 */
  const CATS = [['sure', '確定候補'], ['review', '要確認'], ['norc', '領収書なし'], ['unbilled', 'カード明細未確定'], ['matched', '照合済み'], ['skip', '私的利用・対象外'], ['hold', '保留']];
  const lockedRev = r => { const c = r.pick || r.best || (r.cands[0] && r.cands[0].id); const t = c && Store.st.tx.get(c); return !!(t && Fin.locked(t) && t.cur !== 'JPY' && !(t.billed > 0)); };
  const lineCat = (st, r) => {
    if (r.status === 'done' || r.status === 'outside') return null;
    if (st.hold && st.hold.has(r.line.idx)) return 'hold';
    if (r.status === 'matched') return lockedRev(r) ? 'review' : 'sure';
    if (r.status === 'cands' || r.status === 'refund') return 'review';
    return 'norc';
  };
  // 返金の元の支出がはっきりしていれば（候補が1件、または全額一致で次点より明らかに高い）それを初期の選択にする
  const refundDefault = r => r.cands.length && (r.cands.length === 1 || (r.cands[0].full && r.cands[0].score - r.cands[1].score >= 20)) ? 'refund:' + r.cands[0].id : null;
  /* 各行で選ばれているもの（v2.14.0）: 本人が選んだもの、または確実な一致（確定候補）だけ。最有力の候補は「候補（未選択）」として見せるだけで、
     選んだことにはしない（間違った候補をまとめて反映しないため）。st.sel の値 '' は「選択解除」（候補も出さない）。保留中の行は確定しない */
  function choices(st) {
    const R = (st.results || []).filter(r => r.status !== 'done' && r.status !== 'outside'), out = new Map(), owner = new Map(), sugg = new Map();
    for (const r of R) { const v = st.sel.get(r.line.idx); if (v != null) { out.set(r.line.idx, v || null); selIds(v).forEach(id => owner.set(id, r.line.idx)); } }
    for (const r of R) {
      if (out.has(r.line.idx)) continue;
      const d = lineCat(st, r) === 'sure' ? r.pick : null, ids = selIds(d);
      if (d && !ids.some(id => owner.has(id))) { out.set(r.line.idx, d); ids.forEach(id => owner.set(id, r.line.idx)); } else out.set(r.line.idx, null);
    }
    for (const r of R) {
      if (out.get(r.line.idx) || st.sel.get(r.line.idx) === '') continue;
      const d = r.status === 'cands' ? r.best : r.status === 'refund' ? refundDefault(r) : r.status === 'matched' ? r.pick : null, ids = selIds(d);
      if (d && !ids.some(id => owner.has(id))) sugg.set(r.line.idx, d);
    }
    return { get: idx => out.has(idx) ? out.get(idx) : null, sugg: idx => sugg.get(idx) || null, owner };
  }
  const tripName = id => { const tr = id && Store.all('trip').find(x => x.id === id); return tr ? tr.name : ''; };
  const lineMeta = (st, r, ch) => {
    const c4 = r.line.card4 && Fin.cards(Store.st.settings).find(c => c.last4 === r.line.card4);
    const v = ch && ch.get(r.line.idx), ids = selIds(v), t = ids.length ? Store.st.tx.get(ids[0]) : null;
    const tr = t && t.tripId ? t.tripId : ((typeof tripActiveOn === 'function' && tripActiveOn(Store.all('trip'), r.line.date)) || {}).id;
    return { card: st.card || (c4 ? c4.id : ''), trip: tr || '', month: String(r.line.date || '').slice(0, 7) };
  };
  const txMeta = t => ({ card: t.card || '', trip: t.tripId || '', month: String(t.date || '').slice(0, 7) });
  const passF = m => { const f = CardUI.f || {}; return (!f.card || m.card === f.card) && (!f.trip || (f.trip === '-' ? !m.trip : m.trip === f.trip)) && (!f.month || m.month === f.month); };
  /* 対象外にした明細の行（取り込みの記録から。v2.12.0 以降に対象外にしたもの） */
  const skippedLines = () => {
    const out = [];
    for (const m of Store.all('cardimp')) if (!m.undone) (m.lines || []).forEach((l, i) => { if (l.skip && !l.unskip) out.push({ m, l, i }); });
    return out.sort((a, b) => String(b.l.date).localeCompare(String(a.l.date)));
  };
  function overview() {
    const txs = Store.txs().filter(t => t.kind === 'exp');
    const st = CardUI.imp, R = (st && st.results) || [], ch = st ? choices(st) : null;
    const pendingTx = t => t.cardMatched && (t.cardMatched.pendingBilled > 0 || (t.cardMatched.diff && !t.cardMatched.diffOk)) || t.cardRefundPending;
    const lines = {}, tx = {};
    CATS.forEach(([k]) => { lines[k] = []; tx[k] = []; });
    for (const r of R) { const k = lineCat(st, r); if (k && passF(lineMeta(st, r, ch))) lines[k].push(r); }
    const add = (k, list) => { tx[k] = list.filter(t => passF(txMeta(t))); };
    add('matched', txs.filter(t => t.cardMatched));
    add('norc', txs.filter(t => (t.src === 'card-import' || t.cardMatched) && !(t.receiptIds || []).length));
    add('unbilled', Fin.billedTargets(Store.txs()));
    add('review', txs.filter(pendingTx));
    const skip = skippedLines().filter(x => passF({ card: x.m.card || '', trip: ((typeof tripActiveOn === 'function' && tripActiveOn(Store.all('trip'), x.l.date)) || {}).id || '', month: String(x.l.date || '').slice(0, 7) }));
    const count = k => lines[k].length + tx[k].length + (k === 'skip' ? skip.length : 0);
    return { st, ch, lines, tx, skip, count };
  }
  function filterBox() {
    const f = CardUI.f = CardUI.f || {};
    const cards = Fin.cards(Store.st.settings), trips = Store.all('trip').filter(x => !x.del).sort((a, b) => String(b.start || '').localeCompare(String(a.start || '')));
    const months = new Set();
    Store.txs().forEach(t => { if (t.kind === 'exp' && (t.cardMatched || Fin.isCard(t))) months.add(String(t.date || '').slice(0, 7)); });
    ((CardUI.imp && CardUI.imp.lines) || []).forEach(l => months.add(String(l.date || '').slice(0, 7)));
    const ms = [...months].filter(m => /^\d{4}-\d{2}$/.test(m)).sort().reverse();
    const set = (k, v) => { f[k] = v; drawOver(); };
    const label = [f.card && cardById(f.card) ? cardById(f.card).name : '', f.trip ? (f.trip === '-' ? '遠征なし' : tripName(f.trip)) : '', f.month ? ymLabel(f.month) : ''].filter(Boolean);
    const d = h('details', { class: 'cm-filters', id: 'cm-filters', open: !!CardUI.fOpen },
      h('summary', {}, h('span', { text: '絞り込み' }), h('b', { id: 'cm-f-now', text: label.length ? label.join('・') : 'すべて' })),
      cards.length ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'カード' }), pickGrid('cm-f-card', [['', 'すべて']].concat(cards.map(c => [c.id, c.name])), f.card || '', { onChange: v => set('card', v) })) : null,
      trips.length ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: '遠征' }), pickGrid('cm-f-trip', [['', 'すべて'], ['-', '遠征なし']].concat(trips.map(x => [x.id, x.name])), f.trip || '', { onChange: v => set('trip', v) })) : null,
      ms.length ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: '月' }), pickGrid('cm-f-month', [['', 'すべて']].concat(ms.map(m => [m, ymLabel(m)])), f.month || '', { onChange: v => set('month', v) })) : null,
      label.length ? btn('絞り込みを解除', { cls: 'sm', id: 'cm-f-clear', onclick: () => { CardUI.f = {}; CardUI.picked.clear(); drawOver(); } }) : null);
    d.addEventListener('toggle', () => { CardUI.fOpen = d.open; });
    return d;
  }
  /* 支出（照合の相手）の短い表示: 領収書の画像・日付・店名・金額 */
  const rcButton = t => {
    const rc = (t.receiptIds || []).map(id => Store.st.rc.get(id)).find(x => x && !x.del);
    if (!rc) return h('span', { class: 'cm-norc', title: '領収書なし', text: '領収書なし' });
    return h('button', { type: 'button', class: 'cm-rcbtn', 'data-rc': rc.id, 'aria-label': '領収書を表示', onclick: e => { e.preventDefault(); e.stopPropagation(); Receipts.view(rc); } }, Receipts.thumb(rc));
  };
  const hm = iso => { const d = new Date(iso); return isNaN(d) ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  const fmtRate = v => v >= 10 ? v.toFixed(2) : v >= 1 ? v.toFixed(3) : String(v);
  const rateCell = c => {
    if (!c || !c.rate) return h('span', { class: 'cm-rate muted' }, '—');
    const rc = c.rc;
    return h('span', { class: 'cm-rate ' + (rc ? rc.cls : ''), title: rc ? '参考 ' + rc.ref + '円（' + (rc.src === 'data' ? '利用日ごろのレート' : rc.src === 'hint' ? '端末の直近のレート' : '目安') + '）' : '' },
      c.rate.toFixed(2) + '円', rc ? h('small', { text: '参考比 ' + (rc.pct > 0 ? '+' : '') + rc.pct + '%' }) : null);
  };
  const txAmt = t => t.cur !== 'JPY' ? money(t.amount, t.cur) : yen(Calc.eff(t));
  const candTags = (r, c, t) => {
    const out = [];
    if (c && (r.best === c.id || r.pick === c.id)) out.push(pill(r.status === 'matched' ? '確実' : '有力', 'ok'));
    if (t && Fin.locked(t)) out.push(pill('申請済み', 'warn'));
    if (c && c.how === 'payee') out.push(pill('店名と日付だけ', 'warn'));
    if (c && c.off) out.push(pill('レートが不自然', 'warn'));
    if (c && c.nonCard) out.push(pill('カード以外の支払い', 'warn'));
    else if (c && c.weak) out.push(pill('店名・日付が離れている', 'warn'));
    if (t && t.cur === 'JPY' && c && c.diff) out.push(pill('差 ' + (c.diff > 0 ? '+' : '−') + yen(Math.abs(c.diff)), 'warn'));
    return out.length ? h('span', { class: 'cm-tags' }, out) : null;
  };
  // 候補の1行（領収書・日付・店名・金額・逆算レート・印）
  const candCells = (r, c, t) => [rcButton(t),
    h('span', { class: 'cm-cdate', text: shortDate(t.date) }),
    h('span', { class: 'cm-cstore', text: t.payee || '（支払先未入力）' }),
    h('span', { class: 'cm-camt', text: txAmt(t) }),
    rateCell(c), candTags(r, c, t)];
  /* 1件の決済に複数の支出（v2.13.0）: 領収書・日付・店名（＋でつなぐ）・合計・逆算レート */
  const multiSum = ts => { const curs = new Set(ts.map(t => t.cur || 'JPY')); if (curs.size === 1 && !curs.has('JPY')) return money(Math.round(ts.reduce((n, t) => n + (t.amount || 0), 0) * 100) / 100, [...curs][0]); return yen(ts.reduce((n, t) => n + (Calc.isMissing(t) ? 0 : Calc.eff(t)), 0)) + (ts.some(t => Calc.isMissing(t)) ? '＋未換算' : ''); };
  const multiCells = (r, m, ts) => { if (!(m && m.rate) && r.line.foreign > 0 && r.line.amount > 0 && ts.every(t => t.cur === r.line.cur)) m = Object.assign({}, m || {}, { rate: Math.round((r.line.amount - (r.line.fee > 0 ? r.line.fee : 0)) / r.line.foreign * 100) / 100 }); return [rcButton(ts.find(t => (t.receiptIds || []).length) || ts[0]),
    h('span', { class: 'cm-cdate', text: [...new Set(ts.map(t => shortDate(t.date)))].join('・') }),
    h('span', { class: 'cm-cstore', text: ts.map(t => t.payee || '（支払先未入力）').join(' ＋ ') }),
    h('span', { class: 'cm-camt', text: ts.length + '件の合計 ' + multiSum(ts) }),
    rateCell(m), h('span', { class: 'cm-tags' }, pill(m && m.by === 'group' ? '請求の内訳の合計（1回の支払い）' : '複数の領収書を1件の決済に', 'ok'), m && m.id && r.status === 'matched' && r.pick === m.id ? pill('確実', 'ok') : m && m.id && r.best === m.id ? pill('最有力', 'ok') : null)]; };
  const ST_LABEL = { sure: '確定候補', review: '要確認', norc: '領収書なし', hold: '保留' };
  const ST_TONE = { sure: 'ok', review: 'warn', norc: '', hold: '' };
  /* 明細の1行（iPhone はカード型、Mac は表の1行） */
  function lineItem(st, r, ch, cat) {
    const l = r.line, idx = l.idx, chosen = ch.get(idx), sug = chosen ? null : ch.sugg(idx), v = chosen || sug, isRf = r.status === 'refund', isMulti = !!v && String(v).startsWith('multi:');
    const held = !!(st.hold && st.hold.has(idx));
    const vid = v && !/^(new|skip)$/.test(v) && !isMulti ? String(v).replace(/^refund:/, '') : null, t = vid ? Store.st.tx.get(vid) : null;
    const c = t ? (r.cands.find(x => x.id === vid) || r.hidden.find(x => x.id === vid)) : null;
    const mts = isMulti ? selIds(v).map(id => Store.st.tx.get(id)).filter(Boolean) : [], mc = isMulti ? (r.multi || []).find(x => x.id === v) || null : null;
    // 本人が選ぶと確定の対象にチェックが入る（確定は下の「確定」ボタン）。保留は外れる
    const choose = val => { st.sel.set(idx, val); st.hold.delete(idx); CardUI.picked.add(idx); CardSession.save(st); drawOver(); };
    const cls = chosen ? ' chosen' : sug ? ' sugg' : '';
    const head = sug ? h('div', { class: 'cm-mhead' }, pill('候補（未選択）', ''), btn('この領収書にする', { cls: 'sm primary', id: 'ci-use-' + idx, onclick: () => choose(sug) }))
      : chosen && (t || mts.length) ? h('div', { class: 'cm-mhead' }, pill(isRf ? '返金の元に選択中' : '選択中', 'ok')) : null;
    const match = mts.length ? h('div', { class: 'cm-match multi' + cls, 'data-cand': v }, head, ...multiCells(r, mc, mts))
      : t ? h('div', { class: 'cm-match' + cls, 'data-cand': t.id }, head, ...candCells(r, c, t))
      : h('div', { class: 'cm-match none' + (chosen ? ' chosen' : '') }, h('span', { class: chosen ? '' : 'muted', text: chosen === 'new' ? '選択中：該当なし（領収書なしで新規登録）' : chosen === 'skip' ? '選択中：私的利用・経費対象外' : held ? '保留中（あとで確認）' : st.sel.get(idx) === '' ? '未選択（下から選んでください）' : isRf ? (r.cands.length ? '元の支出を選んでください' : '元の支出が見つかりません') : r.cands.length ? '確かな候補なし（「領収書を選ぶ」から選べます）' : '領収書の候補なし' }));
    // ほかの候補・選択肢（一致度の高い順。レートが不自然な候補は奥に）
    const name = 'ci-c-' + idx;
    // 行は <label> にしない（中の領収書ボタンをタップしたとき、iPhone の Safari で選択に回されないように）。行のどこを押しても選べる
    const radio = (val, kids, attrs) => {
      const inp = h('input', { type: 'radio', name, id: attrs && attrs.rid, checked: chosen === val, disabled: !!(attrs && attrs.taken), 'aria-label': '選ぶ', onchange: () => choose(val) });
      const a = Object.assign({ class: 'cm-row' }, attrs || {}); delete a.rid; delete a.taken;
      return h('div', Object.assign(a, { onclick: e => { if (e.target === inp || e.target.closest('.cm-rcbtn') || inp.disabled) return; inp.click(); } }), inp, ...kids);
    };
    const owner = ch.owner;
    const candRow = (x, pre) => { const tt = Store.st.tx.get(x.id); if (!tt) return null; const val = (pre || '') + x.id, o = owner.get(x.id), taken = o != null && o !== idx;
      return radio(val, candCells(r, x, tt), { 'data-cand': x.id, rid: (pre ? 'ci-r-' : 'ci-c-') + idx + '-' + x.id, taken, class: 'cm-row' + (x.id === r.best || x.id === r.pick ? ' best' : '') + (x.off ? ' off' : '') + (taken ? ' taken' : ''), title: taken ? 'ほかの明細で選択中' : '' }); };
    const multiList = (r.multi || []).slice();
    if (isMulti && mts.length && !multiList.some(m => m.id === v)) multiList.push({ id: v, ids: selIds(v) });
    const multiRow = (m, k) => { const ts = m.ids.map(id => Store.st.tx.get(id)).filter(Boolean); if (ts.length < 2) return null; const taken = m.ids.some(id => { const o = owner.get(id); return o != null && o !== idx; });
      return radio(m.id, multiCells(r, m.score != null ? m : null, ts), { 'data-cand': m.id, rid: 'ci-m-' + idx + '-' + k, taken, class: 'cm-row cm-multi' + (m.id === r.best ? ' best' : '') + (taken ? ' taken' : ''), title: taken ? 'ほかの明細で選択中の支出を含む' : '' }); };
    const nC = r.cands.length + r.hidden.length + multiList.length;
    const more = h('details', { class: 'cm-more', open: CardUI.open.has(idx) },
      h('summary', { id: 'ci-choose-' + idx, text: (isRf ? '元の支出を選ぶ' : '領収書を選ぶ') + '（候補 ' + r.cands.length + '件' + (multiList.length ? '・組み合わせ ' + multiList.length + '件' : '') + (r.hidden.length ? '・レートが合わない ' + r.hidden.length + '件' : '') + '）' }),
      nC ? null : h('p', { class: 'note cm-nocand', text: '候補がありません。' }),
      ...r.cands.slice(0, 8).map(x => candRow(x, isRf ? 'refund:' : '')),
      r.hidden.length ? h('details', { class: 'cm-hidden' }, h('summary', { text: 'レートが合わない候補 ' + r.hidden.length + '件（参考レートから大きく外れる）' }), ...r.hidden.slice(0, 5).map(x => candRow(x))) : null,
      ...multiList.map((m, k) => multiRow(m, k)),
      isRf || !(l.amount > 0) ? null : h('div', { class: 'cm-row opt cm-combine' }, h('span'), btn('複数の支出（領収書）をまとめて1件の決済にする', { cls: 'sm', id: 'ci-combine-' + idx, onclick: () => openCombine(st, r) })),
      null);
    more.addEventListener('toggle', () => { if (more.open) CardUI.open.add(idx); else CardUI.open.delete(idx); });
    // この明細の選択肢（ボタン）: 該当なし（領収書なし）・保留・私的利用・選択解除。選んでいるものは濃く表示
    const act = (id, label, on, f, dis) => h('button', { type: 'button', class: 'cm-act' + (on ? ' on' : ''), id: id + idx, 'aria-pressed': String(!!on), disabled: !!dis, text: label, onclick: f });
    const acts = h('div', { class: 'cm-acts', role: 'group', 'aria-label': 'この明細の処理' },
      isRf ? null : act('ci-norc-', '該当なし（領収書なし）', chosen === 'new', () => choose('new'), !(l.amount > 0)),
      act('ci-hold-', held ? '保留を解除' : '保留', held, () => { if (held) st.hold.delete(idx); else { st.hold.add(idx); CardUI.picked.delete(idx); } CardSession.save(st); drawOver(); }),
      isRf ? null : act('ci-skip-', '私的利用・対象外', chosen === 'skip', () => choose('skip')),
      act('ci-clear-', '選択解除', false, () => { st.sel.set(idx, ''); CardUI.picked.delete(idx); CardSession.save(st); toast('選択を解除しました（反映していません）', 'ok'); drawOver(); }, !chosen && st.sel.get(idx) !== '' && !sug));
    const pk = h('input', { type: 'checkbox', class: 'chk cm-pick', id: 'ci-pick-' + idx, 'aria-label': '選択', checked: CardUI.picked.has(idx), onchange: e => { const was = CardUI.picked.size; if (e.target.checked) CardUI.picked.add(idx); else CardUI.picked.delete(idx); e.target.closest('.cm-line').classList.toggle('on', e.target.checked); if (CardUI.barEl) CardUI.barEl.redraw(); drawDock(); } });
    return h('div', { class: 'cm-line' + (CardUI.picked.has(idx) ? ' on' : ''), 'data-line': idx, 'data-cat': cat },
      h('label', { class: 'cm-pk' }, pk),
      h('span', { class: 'cm-date', text: shortDate(l.date) }),
      h('b', { class: 'cm-store', text: l.payee || '（店名なし）' }),
      h('span', { class: 'cm-fx' }, l.foreign ? h('span', { text: money(l.foreign, l.cur || '外貨') }) : null, l.foreign > 0 && l.amount > 0 ? h('small', { class: 'cm-lrate', text: '@' + fmtRate(Math.round((l.amount - (l.fee > 0 ? l.fee : 0)) / l.foreign * 100) / 100) + '円' }) : null),
      h('span', { class: 'cm-jpy' }, h('span', { text: (l.amount < 0 ? '−' : '') + yen(Math.abs(l.amount)) }), l.fee > 0 ? h('small', { class: 'cm-fee', text: 'うち手数料 ' + yen(l.fee) }) : null),
      h('span', { class: 'cm-st' }, pill(isRf ? '返金' : ST_LABEL[cat] || '', isRf ? 'warn' : ST_TONE[cat]), h('button', { type: 'button', class: 'btn sm cm-edit', id: 'ci-edit-' + idx, text: '修正', 'aria-label': '明細の行を修正', onclick: () => editLine(st, l) })),
      match, more, acts);
  }
  /* 支出の1行（照合済み・領収書なし・未確定・要確認） */
  const txRow = (t, extra, actions) => h('div', { class: 'tx-row static cm-tx', 'data-id': t.id },
    rcButton(t),
    h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee wrap', text: t.payee || '（支払先未入力）' }),
      h('span', { class: 'tx-sub', text: shortDate(t.date) + ' · ' + (t.cur !== 'JPY' ? money(t.amount, t.cur) + (Calc.isMissing(t) ? '' : ' → ' + yen(Calc.eff(t))) : yen(Calc.eff(t))) + (t.card && cardById(t.card) ? ' · ' + cardById(t.card).name : '') }),
      extra ? h('span', { class: 'tx-sub cm-extra', text: extra }) : null),
    actions || null);
  /* 明細の行を修正する（反映する前。読み取りの誤りを直す）。行の識別（fp）は変えない＝同じ明細を取り込み直しても二重になりません */
  function editLine(st, l) {
    const curs = [''].concat((Store.st.settings.currencies || []).filter(c => c !== 'JPY'));
    if (l.cur && !curs.includes(l.cur)) curs.push(l.cur);
    const d = inp('ce-date', 'date', l.date || ''), p = inp('ce-payee', 'text', l.payee || '', { maxlength: 80 });
    const a = inp('ce-amount', 'text', String(l.amount != null ? l.amount : ''), { inputmode: 'numeric' });
    const fo = inp('ce-foreign', 'text', l.foreign ? String(l.foreign) : '', { inputmode: 'decimal', placeholder: '外貨でなければ空欄' });
    const cu = sel('ce-cur', curs.map(c => [c, c || '（なし）']), l.cur || '');
    const fe = inp('ce-fee', 'text', l.fee ? String(l.fee) : '', { inputmode: 'numeric', placeholder: '0' });
    const save = () => {
      const date = d.value, amount = Math.round(num(a.value)), foreign = num(fo.value), fee = Math.round(num(fe.value));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('利用日を入力してください', 'err'); return; }
      if (!amount) { toast('円の請求額を入力してください（返金はマイナス）', 'err'); return; }
      if (foreign > 0 && !cu.value) { toast('外貨の通貨を選んでください', 'err'); return; }
      Object.assign(l, { date, payee: p.value.trim(), amount, edited: nowIso() });
      if (foreign > 0) { l.foreign = foreign; l.cur = cu.value; } else { delete l.foreign; delete l.cur; }
      if (fee > 0) l.fee = fee; else delete l.fee;
      st.sel.delete(l.idx);
      s.close(); runMatch(); CardSession.save(st); toast('明細の行を修正しました。照合し直しました', 'ok'); refresh();
    };
    const s = Sheet.open({ title: '明細の行を修正', body: h('div', { class: 'stack' },
      h('p', { class: 'note', text: 'カード明細の読み取りの誤りを直します（反映する前の明細だけ。保存済みの支出は変わりません）。円の請求額は海外事務手数料を含めた実際の請求額です。' }),
      h('div', { class: 'grid2' }, field('利用日', d), field('円の請求額（手数料込み）', a)),
      field('利用店名（明細の表記）', p),
      h('div', { class: 'grid2' }, field('外貨の金額', fo), field('通貨', cu)),
      field('うち海外事務手数料（円）', fe),
      h('div', { class: 'btn-row' }, btn('保存して照合し直す', { cls: 'primary', id: 'ce-save', onclick: save }), btn('キャンセル', { onclick: () => s.close() }))) });
  }
  /* 複数の支出（別々の領収書）を1件のカード決済にまとめる（v2.13.0）。利用日の前後7日の未照合の支出から選ぶ */
  function openCombine(st, r) {
    const l = r.line, ch = choices(st), cur0 = st.sel.get(l.idx) || ch.get(l.idx);
    const picked = new Set(String(cur0 || '').startsWith('multi:') ? selIds(cur0) : []);
    const dn = x => Math.round(Date.parse(x + 'T00:00:00Z') / 864e5);
    const card = cardById(st.card);
    const list = Store.txs().filter(t => t.kind === 'exp' && !t.del && !t.cardMatched && Math.abs(dn(t.date) - dn(l.date)) <= 7 && !(card && t.card && t.card !== card.id))
      .filter(t => { const o = ch.owner.get(t.id); return o == null || o === l.idx; })
      .map(t => ({ t, s: Fin.payeeSim(l.payee || '', t.payee || ''), d: Math.abs(dn(t.date) - dn(l.date)) }))
      .sort((a, b) => (picked.has(b.t.id) - picked.has(a.t.id)) || (b.s - a.s) || (a.d - b.d)).slice(0, 40).map(x => x.t);
    const sumEl = h('p', { class: 'note cmb-sum', id: 'cmb-sum' });
    const target = (l.foreign ? money(l.foreign, l.cur || '外貨') + ' → ' : '') + yen(l.amount);
    const upd = () => {
      const ts = list.filter(t => picked.has(t.id));
      const curs = new Set(ts.map(t => t.cur || 'JPY'));
      let ok = false;
      if (ts.length) {
        if (curs.size === 1 && !curs.has('JPY') && l.foreign && l.cur === [...curs][0]) ok = Math.abs(ts.reduce((n, t) => n + t.amount, 0) - l.foreign) <= 0.01;
        else if (curs.size === 1 && curs.has('JPY')) ok = Math.abs(ts.reduce((n, t) => n + Calc.eff(t), 0) - l.amount) <= 1;
      }
      sumEl.textContent = '選んだ ' + ts.length + '件の合計: ' + (ts.length ? multiSum(ts) : '—') + '　／　明細: ' + target + (ts.length ? (ok ? '　一致しています' : '　（合計が明細と一致していません。確認してください）') : '');
      sumEl.className = 'note cmb-sum' + (ts.length ? ok ? ' ok' : ' warn-note' : '');
      okBtn.disabled = !ts.length;
    };
    const rows = list.map(t => { const c = h('input', { type: 'checkbox', class: 'chk', id: 'cmb-' + t.id, checked: picked.has(t.id), 'aria-label': '選ぶ', onchange: e => { if (e.target.checked) picked.add(t.id); else picked.delete(t.id); upd(); } });
      return h('div', { class: 'cm-row cmb-row', 'data-id': t.id, onclick: e => { if (e.target === c || e.target.closest('.cm-rcbtn')) return; c.click(); } }, c, rcButton(t),
        h('span', { class: 'cm-cdate', text: shortDate(t.date) + (t.card && cardById(t.card) ? ' · ' + cardById(t.card).name : '') }), h('span', { class: 'cm-cstore', text: t.payee || '（支払先未入力）' }), h('span', { class: 'cm-camt', text: txAmt(t) })); });
    const okBtn = btn('この組み合わせにする', { cls: 'primary', id: 'cmb-ok', onclick: () => {
      const ids = list.filter(t => picked.has(t.id)).map(t => t.id); if (!ids.length) return;
      st.sel.set(l.idx, ids.length === 1 ? ids[0] : 'multi:' + ids.join(',')); st.hold && st.hold.delete(l.idx); CardUI.picked && CardUI.picked.add(l.idx);
      CardSession.save(st); s.close(); toast(ids.length > 1 ? ids.length + '件の支出を1件の決済として選びました。「確定」で反映します' : '支出を選びました', 'ok'); drawOver();
    } });
    const s = Sheet.open({ title: '1件の決済にまとめる支出を選ぶ', body: h('div', { class: 'stack' },
      h('p', { class: 'note', text: '明細: ' + shortDate(l.date) + ' ' + (l.payee || '') + '　' + target + '。同じ決済に含まれる支出（領収書）をすべて選んでください。円の請求額は、それぞれの金額の割合で分けて反映します。' }),
      list.length ? h('div', { class: 'cmb-list' }, rows) : empty('まとめられる支出がありません', '利用日の前後7日に、未照合の支出がありません。'),
      sumEl, h('div', { class: 'btn-row' }, okBtn, btn('キャンセル', { onclick: () => s.close() }))) });
    upd();
  }
  /* まとめて操作（選んだ明細の行） */
  function lineActions(ids) {
    const st = CardUI.imp; if (!st) return;
    const ch = choices(st), R = st.results.filter(r => ids.includes(r.line.idx));
    const withC = R.filter(r => ch.get(r.line.idx) && !st.hold.has(r.line.idx)), canNew = R.filter(r => r.line.amount > 0 && r.status !== 'refund');
    const held = R.filter(r => st.hold.has(r.line.idx));
    const s = Sheet.open({ title: ids.length + '件の明細をまとめて処理', body: h('div', { class: 'stack' },
      h('p', { class: 'note', text: '確定するのは、選択中の明細だけです（候補（未選択）・保留は確定しません）。' }),
      btn('選択中の内容で確定（' + withC.length + '件）', { cls: 'primary big', id: 'cm-do-apply', disabled: !withC.length, onclick: () => { s.close(); applyLines(withC.map(r => [r.line.idx, ch.get(r.line.idx)]), '確定'); } }),
      btn('新規の支出として登録（' + canNew.length + '件）', { cls: 'big', id: 'cm-do-new', disabled: !canNew.length, onclick: () => { s.close(); applyLines(canNew.map(r => [r.line.idx, 'new']), '新規登録'); } }),
      btn('私的利用・対象外にする（' + R.length + '件・経費にしない）', { cls: 'big', id: 'cm-do-skip', onclick: () => { s.close(); applyLines(R.map(r => [r.line.idx, 'skip']), '私的利用・対象外'); } }),
      held.length === R.length ? btn('保留を解除（' + R.length + '件）', { cls: 'big', id: 'cm-do-unhold', onclick: () => { R.forEach(r => st.hold.delete(r.line.idx)); CardSession.save(st); CardUI.picked.clear(); s.close(); toast('保留を解除しました', 'ok'); drawOver(); } })
        : btn('保留にする（' + R.length + '件）', { cls: 'big', id: 'cm-do-hold', onclick: () => { R.forEach(r => st.hold.add(r.line.idx)); CardSession.save(st); CardUI.picked.clear(); s.close(); toast(R.length + '件を保留にしました（「保留」から再開できます）', 'ok'); drawOver(); } }),
      btn('選択解除（' + R.length + '件・反映しない）', { cls: 'big', id: 'cm-do-clear', onclick: () => { R.forEach(r => st.sel.set(r.line.idx, '')); CardSession.save(st); CardUI.picked.clear(); s.close(); toast('選択を解除しました（反映していません）', 'ok'); drawOver(); } })) });
  }
  /* 決めた内容で反映する（同じ支出を2つの行に紐付けない） */
  function applyLines(pairs, label, extra) {
    const used = new Set(), sel = new Map(); let dup = 0;
    for (const [idx, v] of pairs) {
      const ids = String(v).startsWith('refund:') ? [] : selIds(v);
      if (ids.some(id => used.has(id))) { dup++; continue; }
      ids.forEach(id => used.add(id));
      sel.set(idx, v);
    }
    CardUI.picked.clear();
    return applyImport(sel, Object.assign({ label, dup }, extra || {}));
  }
  /* 確定の対象（v2.14.0）: チェックした明細のうち、選択中（本人が選んだ・確実な一致）で保留でないものだけ */
  function confirmTargets() {
    const st = CardUI.imp; if (!st || !st.results || !CardUI.picked) return { ok: [], skip: 0, ch: null };
    const ch = choices(st), R = [...CardUI.picked].map(i => st.results.find(r => r.line.idx === i)).filter(r => r && r.status !== 'done' && r.status !== 'outside');
    const ok = R.filter(r => ch.get(r.line.idx) && !st.hold.has(r.line.idx));
    return { ok, ch, skip: R.length - ok.length };
  }
  function confirmPicked() {
    const t = confirmTargets();
    if (!t.ok.length) { toast('確定できる明細がありません。明細で領収書・該当なし・私的利用のどれかを選んでください', 'warn'); return; }
    return applyLines(t.ok.map(r => [r.line.idx, t.ch.get(r.line.idx)]), '確定', { excluded: t.skip });
  }
  /* 戻る（選んだ内容は自動保存のまま）／反映せず戻る（選んだ内容を取り消す）。どちらも経費のデータは変えず、取り込んだ明細と保留は残す */
  async function goBack(discard) {
    const st = CardUI.imp;
    if (discard && st) {
      if (!(await confirmDlg('反映せずに戻りますか？', { detail: '選んだ内容を取り消します。経費のデータは変わりません。取り込んだ明細と保留は残ります。', ok: '反映せず戻る' }))) return;
      st.sel = new Map(); CardSession.save(st);
    }
    if (CardUI.picked) CardUI.picked.clear();
    const to = CardUI.from && CardUI.from !== 'card' ? CardUI.from : 'home'; CardUI.from = null;
    location.hash = to;
  }
  function drawTop() {
    clear(topBox);
    const open = CardUI.imp && (CardUI.imp.results || []).some(r => r.status !== 'done' && r.status !== 'outside');
    topBox.append(btn('← 戻る', { cls: 'sm', id: 'cm-top-back', onclick: () => goBack(false) }), open ? btn('反映せず戻る', { cls: 'sm', id: 'cm-top-discard', onclick: () => goBack(true) }) : null);
  }
  /* 画面の下に固定する操作の欄（スクロール中も使える）: 戻る・保留・確定 */
  function drawDock() {
    clear(dockBox);
    const st = CardUI.imp, open = st && (st.results || []).some(r => r.status !== 'done' && r.status !== 'outside');
    dockBox.hidden = !open; if (!open) return;
    const t = confirmTargets(), np = CardUI.picked ? CardUI.picked.size : 0;
    dockBox.append(h('div', { class: 'cm-dock-in' },
      h('span', { class: 'cm-dock-n', id: 'cm-dock-n', text: '確定対象 ' + t.ok.length + '件' + (t.skip ? '（未選択・保留 ' + t.skip + '件は除く）' : '') }),
      h('div', { class: 'cm-dock-btns' },
        btn('戻る', { cls: 'sm', id: 'cm-back', onclick: () => goBack(false) }),
        btn('保留', { cls: 'sm', id: 'cm-hold-sel', disabled: !np, onclick: () => { [...CardUI.picked].forEach(i => st.hold.add(i)); toast(np + '件を保留にしました（「保留」から再開できます）', 'ok'); CardUI.picked.clear(); CardSession.save(st); drawOver(); } }),
        btn('確定（' + t.ok.length + '件）', { cls: 'primary', id: 'cm-confirm', disabled: !t.ok.length, onclick: () => confirmPicked() }))));
  }
  function drawOver() {
    clear(overBox);
    if (!CardUI.picked) CardUI.picked = new Set();
    if (!CardUI.open) CardUI.open = new Set();
    const o = overview(), st = o.st;
    const n = {}; CATS.forEach(([k]) => { n[k] = o.count(k); });
    let tab = CardUI.tab;
    if (!tab || !n[tab] && !CardUI.tabFixed) tab = ['sure', 'review', 'norc', 'hold', 'unbilled', 'matched', 'skip'].find(k => n[k]) || 'matched';
    const tabs = h('div', { class: 'cm-cats', id: 'cm-tab', role: 'tablist' }, CATS.map(([k, label]) => h('button', { type: 'button', role: 'tab', class: 'cm-cat' + (k === tab ? ' on' : '') + (n[k] ? '' : ' zero'), 'data-v': k, 'aria-selected': String(k === tab),
      onclick: () => { CardUI.tab = k; CardUI.tabFixed = true; drawOver(); const el = $('#cm-body'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); } },
      h('span', { class: 'cm-cat-n', text: String(n[k]) }), h('span', { class: 'cm-cat-l', text: label }))));
    const body = h('div', { class: 'stack', id: 'cm-body', 'data-tab': tab });
    const lines = o.lines[tab] || [], txs = o.tx[tab] || [];
    const bulkTx = (list, id) => list.length ? h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn sm', id, text: 'この ' + list.length + '件をまとめて操作', onclick: () => Bulk.openActions(list.map(t => t.id), { onDone: refresh }) })) : null;
    if (st && lines.length) {
      const ch = o.ch;
      const quick = h('div', { class: 'btn-row cm-quick' });
      // 確実な一致も、チェックを入れて下の「確定」で反映する（候補が出ているだけでは反映しない）
      if (tab === 'sure') { const b = lines.filter(r => ch.get(r.line.idx)); if (b.length) quick.append(btn('確実な一致をすべてチェック（' + b.length + '件）', { cls: 'primary', id: 'cm-sure', onclick: () => { b.forEach(r => CardUI.picked.add(r.line.idx)); drawOver(); } })); }
      if (tab === 'norc') { const b = lines.filter(r => r.line.amount > 0); if (b.length) quick.append(btn('領収書がない明細をまとめて登録（' + b.length + '件）', { cls: 'primary', id: 'cm-new-all', onclick: () => applyLines(b.map(r => [r.line.idx, 'new']), '新規登録') })); }
      const vis = () => lines.map(r => ({ id: r.line.idx }));
      const bar = CardUI.barEl = Bulk.bar({ id: 'cm-bar', picked: CardUI.picked, visible: vis, unit: '件', summary: ids => h('span', { class: 'muted', text: '明細の行' }), actions: ids => lineActions(ids), onChange: () => drawOver() });
      body.append(quick.children.length ? quick : null, h('div', { class: 'cm-bar-idle' }, bar),
        h('div', { class: 'cm-colh', 'aria-hidden': 'true' }, h('span'), h('span', { text: '利用日' }), h('span', { text: '店名（明細）' }), h('span', { text: '現地通貨' }), h('span', { text: '円の請求額' }), h('span', { text: '状態' }), h('span', { text: '照合先（領収書・日付・店名・金額・逆算レート）' })),
        h('div', { class: 'cm-list', id: 'ci-results' }, lines.slice(0, CardUI.more || 150).map(r => lineItem(st, r, ch, tab))),
        lines.length > (CardUI.more || 150) ? btn('さらに表示（残り ' + (lines.length - (CardUI.more || 150)) + '件）', { cls: 'sm', onclick: () => { CardUI.more = (CardUI.more || 150) + 150; drawOver(); } }) : null); // 戻る・保留・確定は画面下の固定の欄（drawDock）
    }
    if (tab === 'matched') {
      if (txs.length) body.append(bulkTx(txs, 'cm-bulk-matched'), h('div', { class: 'tx-list' }, txs.slice(0, 200).map(t => txRow(t, t.fxSource && t.fxSource.spread != null ? '実質レート ' + t.rate + '円（暫定比 ' + (t.fxSource.spread > 0 ? '+' : '') + t.fxSource.spread + '%）' : '',
        Fin.locked(t) || t.src === 'card-import' || !t.cardMatched.before ? null : h('button', { type: 'button', class: 'btn sm', 'data-unmatch': t.id, text: '照合を解除', onclick: () => unmatch(t.id) })))));
    } else if (tab === 'norc' && txs.length) {
      body.append(h('h3', { class: 'sub', text: '領収書が無い支出 ' + txs.length + '件' }), bulkTx(txs, 'cm-bulk-norc'), h('div', { class: 'tx-list' }, txs.slice(0, 200).map(t => txRow(t, '', h('button', { type: 'button', class: 'btn sm', text: '開く', onclick: () => openTxForm('exp', t) })))));
    } else if (tab === 'unbilled' && txs.length) {
      body.append(h('p', { class: 'note', text: '確定請求額が未入力の外貨のカード払い。明細を取り込むと自動で確定します（手入力は下の「確定請求額の一括入力」）。' }), bulkTx(txs, 'cm-bulk-unbilled'), h('div', { class: 'tx-list' }, txs.slice(0, 200).map(t => txRow(t))));
    } else if (tab === 'review' && txs.length) {
      body.append(h('h3', { class: 'sub', text: '反映していない支出 ' + txs.length + '件' }));
      for (const t of txs) {
        const cm = t.cardMatched || {};
        if (cm.pendingBilled > 0) body.append(txRow(t, '申請済みのため未反映: 請求額 ' + yen(cm.pendingBilled), btn('反映', { cls: 'sm', id: 'cm-force-' + t.id, onclick: () => forceBilled(t.id) })));
        else if (t.cardRefundPending) body.append(txRow(t, '申請済みのため未反映: 返金 ' + yen(t.cardRefundPending.jpy), btn('反映', { cls: 'sm', id: 'cm-refund-' + t.id, onclick: () => forceRefund(t.id) })));
        else if (cm.diff) body.append(txRow(t, '明細との差 ' + (cm.diff > 0 ? '+' : '−') + yen(Math.abs(cm.diff)), btn('確認済み', { cls: 'sm', id: 'cm-ok-' + t.id, onclick: () => { const x = Store.st.tx.get(t.id); Store.put('tx', Object.assign({}, x, { cardMatched: Object.assign({}, x.cardMatched, { diffOk: nowIso() }) })); drawOver(); } })));
      }
    } else if (tab === 'skip' && o.skip.length) {
      body.append(h('div', { class: 'tx-list' }, o.skip.slice(0, 200).map(x => h('div', { class: 'tx-row static', 'data-skip': x.l.fp || '' },
        h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee wrap', text: x.l.payee || '（店名なし）' }), h('span', { class: 'tx-sub', text: shortDate(x.l.date) + ' · ' + yen(x.l.amount) + (x.l.foreign ? '（' + money(x.l.foreign, x.l.cur || '外貨') + '）' : '') })),
        h('button', { type: 'button', class: 'btn sm', 'data-unskip': x.l.fp || '', text: '戻す', onclick: () => unskip(x) })))));
    }
    if (!lines.length && !txs.length && !(tab === 'skip' && o.skip.length)) body.append(empty(CATS.find(x => x[0] === tab)[1] + 'はありません', tab === 'sure' || tab === 'review' ? 'カード明細を取り込むと、ここに並びます。' : ''));
    const f = CardUI.f || {};
    overBox.append(section('照合状況', null,
      st ? h('p', { class: 'note cm-session', id: 'cm-session', text: '取り込み途中: ' + st.file + '（自動保存 ' + (st.saved ? hm(st.saved) : '') + '）' }) : null,
      tabs, filterBox(), (f.card || f.trip || f.month) ? h('p', { class: 'note', id: 'cm-f-note', text: '絞り込み中の件数です。' }) : null, body));
    drawDock();
  }
  /* 対象外にした行を戻す: 処理済みの印を外し、取り込み途中の明細に戻して照合し直す */
  function unskip(x) {
    const fps = Object.assign({}, Store.st.settings.cardFps || {}); if (x.l.fp) delete fps[x.l.fp]; Store.saveSettings({ cardFps: fps });
    const rec = Store.all('cardimp').find(r => r.id === x.m.id);
    if (rec) Store.put('misc', Object.assign({}, rec, { lines: rec.lines.map((l, i) => i === x.i ? Object.assign({}, l, { unskip: nowIso() }) : l) }));
    const line = Object.assign({}, x.l); delete line.skip;
    if (!line.fp) line.fp = Fin.hash([line.date, line.payee, line.amount, line.foreign || 0].join('|'));
    if (CardUI.imp) { line.idx = Math.max(-1, ...CardUI.imp.lines.map(l => l.idx)) + 1; CardUI.imp.lines.push(line); runMatch(); CardSession.save(CardUI.imp); }
    else { line.idx = 0; CardUI.imp = { lines: [line], sel: new Map(), hold: new Set(), file: '対象外から戻した行', src: 'unskip', method: x.m.method || cardMethods()[0], card: x.m.card || '', at: nowIso() }; runMatch(); CardSession.save(CardUI.imp); }
    toast('対象外を解除しました。照合し直せます', 'ok'); CardUI.tab = null; CardUI.tabFixed = false; refresh();
  }
  function unmatch(id) {
    const t = Store.st.tx.get(id); if (!t || !t.cardMatched) return;
    const cm = t.cardMatched, fp = cm.fp;
    // 複数の支出をまとめた決済は、同じ明細の行に紐付けた支出をまとめて戻す
    const group = cm.group ? cm.group.map(x => Store.st.tx.get(x)).filter(x => x && x.cardMatched && x.cardMatched.imp === cm.imp && x.cardMatched.fp === fp) : [t];
    if (!group.some(x => x.id === t.id)) group.push(t);
    group.forEach(x => Store.put('tx', Fin.revert(x, x.cardMatched.before || {})));
    if (fp) { const fps = Object.assign({}, Store.st.settings.cardFps || {}); delete fps[fp]; Store.saveSettings({ cardFps: fps }); }
    // 取り込みの記録の行にも解除の印を付ける（同じ明細をもう一度取り込んだとき「取り込み済み」にせず照合し直せるように。v2.13.0）
    const rec = fp && cm.imp && Store.all('cardimp').find(m => m.id === cm.imp);
    if (rec && (rec.lines || []).some(l => l.fp === fp)) Store.put('misc', Object.assign({}, rec, { lines: rec.lines.map(l => l.fp === fp ? Object.assign({}, l, { released: nowIso() }) : l) }));
    toast('照合を解除しました' + (group.length > 1 ? '（まとめた ' + group.length + '件）' : '') + '（明細をもう一度取り込むと照合し直せます）', 'ok'); refresh();
  }
  async function forceBilled(id) {
    const t = Store.st.tx.get(id), b = t && t.cardMatched && t.cardMatched.pendingBilled; if (!b) return;
    if (!(await confirmDlg('申請済み・精算済みの支出の円換算額を、カードの確定請求額 ' + yen(b) + ' に変えますか？', { detail: '提出済みの精算書の金額（' + yen(Calc.eff(t)) + '）と違う金額になります。変更は修正履歴に残ります。', ok: '反映する' }))) return;
    const o = Fin.withBilled(t, b, nowIso()); const cm = Object.assign({}, t.cardMatched); delete cm.pendingBilled;
    Store.put('tx', Object.assign(o, { cardMatched: cm })); refresh();
  }
  async function forceRefund(id) {
    const t = Store.st.tx.get(id), rf = t && t.cardRefundPending; if (!rf) return;
    if (!(await confirmDlg('申請済み・精算済みの支出に返金 ' + yen(rf.jpy) + ' を反映しますか？', { detail: '実際の支払額が減ります。提出済みの精算書と違う金額になります。', ok: '反映する' }))) return;
    const refunds = (t.refunds || []).concat([rf]); const o = Object.assign({}, t, { refunds, refundJpy: refunds.reduce((n, x) => n + x.jpy, 0) }); delete o.cardRefundPending;
    Store.put('tx', o); refresh();
  }

  /* ---- 1. 確定請求額の一括入力 ---- */
  function drawBilled() {
    clear(billedBox);
    const list = Fin.billedTargets(Store.txs());
    const sec = section('確定請求額の一括入力（' + list.length + '件）', null,
      h('p', { class: 'note', text: '外貨でカード払いした支出のうち、カード会社の確定請求額（円）が未入力のものです。明細を取り込めない場合に、利用明細を見ながら金額を入力して「まとめて保存」を押すと、日本円換算額と為替レートが確定額に置き換わります（外貨の金額はそのまま残ります）。' }));
    billedBox.append(sec);
    if (!list.length) { sec.append(empty('確定請求額が未入力の取引はありません', '外貨のカード払いを登録すると、ここに並びます。')); return; }
    const inputs = [];
    const countEl = h('span', { class: 'pick-sum', id: 'card-filled' });
    const updCount = () => { const n = inputs.filter(i => num(i.value) > 0).length; countEl.textContent = n + '件 入力済み'; };
    for (const g of Fin.groupTargets(list)) {
      const rows = g.items.map(t => {
        const input = inp('cb-' + t.id, 'text', CardUI.draft.get(t.id) || '', { inputmode: 'numeric', enterkeyhint: 'next', class: 'inp card-in', placeholder: '確定額（円）', 'aria-label': (t.payee || '支払先未入力') + ' の確定請求額（円）' });
        const rateEl = h('span', { class: 'card-rate' });
        const showRate = () => { const b = num(input.value); rateEl.textContent = b > 0 && t.amount > 0 ? '1 ' + t.cur + ' = ' + (Math.round(b / t.amount * 10000) / 10000) + '円' : ''; };
        const mark = () => input.toggleAttribute('data-dirty', !!input.value); mark();
        input.addEventListener('input', () => { CardUI.draft.set(t.id, input.value); mark(); showRate(); updCount(); });
        input.addEventListener('keydown', e => {
          if (e.key !== 'Enter' || e.isComposing) return;
          e.preventDefault();
          const i = inputs.indexOf(input), next = inputs[i + 1];
          if (next) { next.focus(); next.select(); } else { const s = $('#card-save-all'); if (s) s.focus(); }
        });
        inputs.push(input); showRate();
        return h('tr', { 'data-id': t.id },
          h('td', { class: 'c-date', 'data-label': '利用日', text: fmtDate(t.date) }),
          h('td', { class: 'c-payee', 'data-label': '支払先', text: t.payee || '（支払先未入力）', title: t.payee || '' }),
          h('td', { class: 'num c-fx', 'data-label': '外貨金額', text: money(t.amount, t.cur) }),
          h('td', { class: 'num c-prov', 'data-label': '暫定の円換算' }, t.jpy > 0 ? yen(t.jpy) : h('span', { class: 'warn', text: 'レート未確定' })),
          h('td', { class: 'c-in', 'data-label': '確定請求額（円）' }, input, rateEl));
      });
      billedBox.append(h('div', { class: 'card-group' },
        h('h3', { class: 'card-group-h', text: (g.ym.length === 7 ? ymLabel(g.ym) : g.ym) + ' · ' + (g.method || 'カード') + '（' + g.items.length + '件）' }),
        h('div', { class: 'table-wrap card-wrap' }, h('table', { class: 'table card-table' },
          h('thead', {}, h('tr', {}, ['利用日', '支払先', '外貨金額', '暫定の円換算', '確定請求額（円）'].map((x, i) => h('th', { class: i === 2 || i === 3 ? 'num' : '', text: x })))),
          h('tbody', {}, rows)))));
    }
    updCount();
    billedBox.append(h('div', { class: 'pick-bar card-bar' }, countEl,
      h('button', { type: 'button', class: 'btn primary', id: 'card-save-all', text: 'まとめて保存', onclick: () => saveBilled(list, inputs) })));
  }
  async function saveBilled(list, inputs) {
    const at = nowIso(), plan = [];
    for (const input of inputs) {
      const id = input.id.slice(3), t = Store.st.tx.get(id), b = num(input.value);
      if (!t || t.del || !(b > 0)) continue;
      plan.push({ t, o: Fin.withBilled(t, b, at) });
    }
    if (!plan.length) { toast('確定請求額を入力してください', 'err'); return; }
    // 入力ミス（桁違いなど）の防止：暫定額と30%以上違う場合は確認する
    const odd = plan.filter(p => p.t.jpy > 0 && Math.abs(p.o.billed - p.t.jpy) / p.t.jpy > 0.3);
    if (odd.length && !(await confirmDlg('暫定の円換算額と大きく違う金額があります。このまま保存しますか？', { detail: odd.slice(0, 5).map(p => (p.t.payee || '') + ' 暫定 ' + yen(p.t.jpy) + ' → 確定 ' + yen(p.o.billed)).join(' / '), ok: '保存する' }))) return;
    if (document.activeElement) document.activeElement.blur();
    plan.forEach(p => { Store.put('tx', p.o); CardUI.draft.delete(p.t.id); });
    toast(plan.length + '件の確定請求額を保存しました', 'ok');
    drawBilled(); drawOver();
  }

  /* ---- 2. カード明細の取り込み・照合（CSV・Excel は直接、PDF・スクリーンショットは ChatGPT で読み取り、回答の JSON を取り込む） ---- */
  const startSession = (lines, meta) => {
    CardUI.imp = Object.assign({ lines, sel: new Map(), at: nowIso() }, meta); CardUI.tab = null; CardUI.tabFixed = false; if (CardUI.picked) CardUI.picked.clear();
    runMatch(); CardSession.save(CardUI.imp); refresh();
    const el = $('#ci-results'); if (el) el.scrollIntoView({ block: 'start' });
  };
  function drawImport() {
    clear(impBox);
    const st = CardUI.imp;
    const methods = cardMethods(), cards = Fin.cards(Store.st.settings);
    const methodPick = pickGrid('ci-method', methods.map(m => [m, m]), (st && st.method) || CardUI.method || methods[0], { onChange: v => { if (CardUI.imp) { CardUI.imp.method = v; CardSession.save(CardUI.imp); } else CardUI.method = v; } });
    const curCard = (st ? st.card : CardUI.card) || '';
    const cardPick = cards.length ? pickGrid('ci-card', [['', '指定しない']].concat(cards.map(c => [c.id, Fin.cardLabel(c)])), curCard, { onChange: v => {
      const c = cardById(v);
      if (CardUI.imp) { CardUI.imp.card = v; if (c && methods.includes(c.name)) CardUI.imp.method = c.name; runMatch(); CardSession.save(CardUI.imp); drawImport(); drawOver(); }
      else { CardUI.card = v; if (c && methods.includes(c.name)) { CardUI.method = c.name; methodPick.set(c.name); } }
    } }) : null;
    const meta = () => ({ method: methodPick.value || methods[0], card: (cardPick && cardPick.value) || '' });
    const focus = CardUI.focus ? [...CardUI.focus].map(id => Store.st.tx.get(id)).filter(t => t && !t.del) : null;
    const focusNote = focus ? h('div', { class: 'banner', id: 'ci-focus' },
      h('b', { text: '一覧で選んだ ' + focus.length + '件の取引だけと照合しています' }),
      h('p', { class: 'note', text: (st ? 'ほかの取引に当たる明細の行は「対象外」として扱い、新規登録しません。' : '下からカード明細を取り込んでください。') + '円の確定請求額はカード明細の金額だけを使い、AI の推測では確定しません。' +
        (focus.filter(t => Fin.jpyStatus(t) === 'missing').length ? '（円換算未確定 ' + focus.filter(t => Fin.jpyStatus(t) === 'missing').length + '件を含む）' : '') }),
      btn('すべての取引と照合する', { cls: 'sm', id: 'ci-focus-clear', onclick: () => { CardUI.focus = null; runMatch(); refresh(); } })) : null;
    const pickCsv = async () => {
      const files = await pickFile('.csv,.tsv,.txt,.xlsx,.xls'); if (!files.length) return;
      let wb; try { wb = await IO.readFile(files[0]); } catch (e) { toast('ファイルを読み込めませんでした', 'err'); return; }
      CardUI.imp = Object.assign({ wb, file: files[0].name, src: 'file', sheet: wb.SheetNames[0], sel: new Map() }, meta()); CardUI.tab = null; CardUI.tabFixed = false;
      loadSheet(); CardSession.save(CardUI.imp); refresh();
    };
    CardUI.meta = meta;
    const method = (n, title, sub, icn, id, onclick, primary) => h('button', { type: 'button', class: 'ci-src-item' + (primary ? ' primary' : ''), id, onclick },
      h('span', { class: 'ci-src-n', text: String(n) }), icon(icn, 22), h('span', { class: 'ci-src-body' }, h('b', { text: title }), h('small', { text: sub })));
    const srcBox = st ? null : h('div', { class: 'stack', id: 'ci-src' },
      h('div', { class: 'ci-src-list' },
        method(1, 'コピーした明細を貼り付け（画像・テキスト）', 'カード会社のサイト・アプリでコピーしたスクリーンショットや明細の文字。Mac は ' + Clip.keyHint() + ' でも貼り付けられます', 'copy', 'ci-paste', () => pasteToTray(), true),
        method(2, '写真・スクリーンショットを選択', '複数選べます。あとから追加・削除できます', 'image', 'ci-photo', async () => { const f = await pickFile('image/*', true); if (f.length) trayAdd({ images: f, text: '' }); }),
        method(3, 'PDFを選択', '文字のデータがあればそのまま読み取ります（画像にしない）。元のPDFをそのまま ChatGPT に共有することもできます', 'doc', 'ci-pdf', async () => { const f = await pickFile('application/pdf,.pdf', true); if (f.length) trayAdd({ images: [], text: '', pdfs: f }); }),
        method(4, 'CSV・Excelを選択', 'この端末の中で直接読み込みます（外部に送りません）', 'up', 'ci-pick', pickCsv),
        method(5, 'ChatGPTの回答を取り込む', '回答をコピーして押してください（領収書の回答なら領収書として取り込みます）', 'spark', 'ci-json', () => openStatementAnswer(meta()))),
      Clip.zone('ci-paste-zone', d => trayAdd(d)),
      drawTray());
    impBox.append(h('div', { id: 'ci-start', class: 'ci-start' }), section(st ? 'カード明細の取り込み（取り込み途中）' : 'カード明細の取り込み', null, focusNote,
      h('p', { class: 'note', text: '取り込んだ明細は、登録済みの経費・領収書と自動で照合します。反映するのは、あなたが選んで「確定」したものだけです。' }),
      cardPick ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'どのカードの明細ですか' }), cardPick) : null,
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: cardPick ? '支払い方法（新規登録するときの区分）' : 'どのカードの明細ですか' }), methodPick),
      srcBox,
      st ? h('div', { class: 'btn-row' },
        btn('ChatGPTの回答を取り込む', { cls: 'sm', id: 'ci-json', onclick: () => openStatementAnswer(meta()) }),
        btn('やめる', { cls: 'sm', onclick: () => { CardUI.imp = null; CardSession.clear(); refresh(); } })) : null,
      null));
    if (!st) return;
    if (st.wb) {
      const headers = (st.rows[st.header] || []).map(x => String(x));
      const colOpts = [['', '（使わない）'], ...headers.map((hd, i) => [String(i), (hd || '列' + (i + 1)) + '　例: ' + String((st.rows[st.header + 1] || [])[i] ?? '').slice(0, 14)])];
      const sheetSel = sel('ci-sheet', st.wb.SheetNames, st.sheet); sheetSel.addEventListener('change', () => { st.sheet = sheetSel.value; loadSheet(); CardSession.save(st); drawImport(); drawOver(); });
      const hdr = inp('ci-header', 'number', st.header + 1, { min: 1, max: st.rows.length }); hdr.addEventListener('change', () => { st.header = Math.max(0, Math.round(num(hdr.value)) - 1); st.map = Fin.guessStmtMap((st.rows[st.header] || []).map(String)); parseLines(); CardSession.save(st); drawImport(); drawOver(); });
      impBox.append(h('details', { class: 'more', open: st.map.date == null || st.map.amount == null || st.map.payee == null }, h('summary', { text: '列の対応付け（自動で推定済み。違っていれば選び直してください）' }),
        h('div', { class: 'grid2' }, field('シート', sheetSel), field('見出しがある行番号', hdr)),
        h('div', { class: 'filter-grid' }, Fin.STMT_TARGETS.map(([key, label]) => { const s = sel('ci-map-' + key, colOpts, st.map[key] != null ? String(st.map[key]) : ''); s.addEventListener('change', () => { if (s.value === '') delete st.map[key]; else st.map[key] = +s.value; st.map.amountInclFee = st.map.amount != null && /総額|請求|合計/.test(headers[st.map.amount] || ''); parseLines(); CardSession.save(st); drawImport(); drawOver(); }); return field(label, s); }))));
      if (st.map.date == null || st.map.amount == null) { impBox.append(h('p', { class: 'note warn-note', text: '利用日と利用金額の列を指定してください。' })); return; }
    }
    const R = st.results || [], nDone = R.filter(r => r.status === 'done').length, nOut = R.filter(r => r.status === 'outside').length, dups = R.filter(r => r.status === 'done' && r.dupOf).length;
    impBox.append(h('p', { class: 'note', id: 'ci-sum', text: '明細 ' + R.length + '行' + (nDone ? '・取り込み済み ' + nDone + '行（重複しません）' : '') + (nOut ? '・選んだ取引以外 ' + nOut + '行（対象外）' : '') + '。照合は下の「照合状況」で行います。' }),
      dups ? h('p', { class: 'note', id: 'ci-dups', text: '別の形式（CSV・ChatGPT など）で取り込み済みの同じ利用 ' + dups + '件は対象外にしました。' }) : null,
      btn('照合状況を見る', { cls: 'sm', id: 'ci-goto', onclick: () => { const el = $('#cm-over'); if (el) el.scrollIntoView({ block: 'start' }); } }));
  }
  function loadSheet() {
    const st = CardUI.imp;
    st.rows = IO.sheetRows(st.wb, st.sheet); st.header = Fin.guessStmtHeader(st.rows); st.map = Fin.guessStmtMap((st.rows[st.header] || []).map(String));
    parseLines();
  }
  function parseLines() {
    const st = CardUI.imp; st.sel = new Map(); st.hold = new Set();
    st.lines = st.map.date == null || st.map.amount == null ? [] : Fin.parseStatement(st.rows, st.header, st.map);
    runMatch();
  }
  function runMatch() {
    const st = CardUI.imp; if (!st) return;
    if (!(st.sel instanceof Map)) st.sel = new Map(st.sel || []);
    if (!(st.hold instanceof Set)) st.hold = new Set(st.hold || []);
    const opts = cardMatchOpts(st.card);
    st.results = Fin.matchStatement(st.lines || [], Store.txs(), Store.st.settings.cardFps || {}, CardUI.focus ? Object.assign({}, opts, { only: CardUI.focus }) : opts);
    if (CardUI.focus) {
      // 選んだ取引に候補が無い行のうち、選んでいない取引に当たりそうな行は「対象外」にする（明細だけの利用として新規登録し、二重計上しないため）
      const full = Fin.matchStatement(st.lines || [], Store.txs(), Store.st.settings.cardFps || {}, opts);
      st.results.forEach((r, i) => { const f = full[i]; if (r.status === 'none' && f && (f.status !== 'none' || f.cands.length)) r.status = 'outside'; });
    }
    // 保存してあった選択のうち、もう使えないもの（照合済みになった取引など）は外す
    const okMulti = v => { const ids = Fin.multiIds(v) || []; return ids.length >= 2 && ids.every(id => { const t = Store.st.tx.get(id); return t && !t.del && !t.cardMatched; }); };
    for (const [k, v] of [...st.sel]) { const r = st.results.find(x => x.line.idx === k); if (!r || r.status === 'done' || (v && v !== 'new' && v !== 'skip' && !String(v).startsWith('refund:') && !(String(v).startsWith('multi:') ? okMulti(v) : r.cands.some(c => c.id === v)))) st.sel.delete(k); }
  }
  /* sel: 行番号 → 支出ID／'new'／'skip'／'refund:支出ID'。opts: { label, dup: 同じ支出を選んだため外した行の数 } */
  async function applyImport(sel, opts) { const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {}; try { return await applyImport0(sel, opts); } finally { rel(); } } /* 処理中は更新で読み込み直さない */
  async function applyImport0(sel, opts) {
    const st = CardUI.imp; if (!st) return;
    opts = opts || {};
    const chosen = st.results.filter(r => sel.get(r.line.idx) && r.status !== 'done');
    if (!chosen.length) { toast('反映する行がありません', 'err'); return; }
    const nNew = chosen.filter(r => sel.get(r.line.idx) === 'new').length, nSkip = chosen.filter(r => sel.get(r.line.idx) === 'skip').length, nRef = chosen.filter(r => String(sel.get(r.line.idx)).startsWith('refund:')).length;
    const nLock = chosen.filter(r => selIds(sel.get(r.line.idx)).some(id => { const t = Store.st.tx.get(id); return t && Fin.locked(t); })).length;
    const nMulti = chosen.filter(r => String(sel.get(r.line.idx)).startsWith('multi:')).length;
    if (!(await confirmDlg((opts.label ? opts.label + ': ' : '') + chosen.length + '件を反映しますか？', { detail: '照合 ' + (chosen.length - nNew - nRef - nSkip) + '件・新規登録 ' + nNew + '件' + (nRef ? '・返金 ' + nRef + '件' : '') + (nMulti ? '（うち複数の支出をまとめた決済 ' + nMulti + '件・請求額は金額の割合で分けます）' : '') + (nSkip ? '・私的利用・対象外 ' + nSkip + '件（経費に登録しない。「私的利用・対象外」から戻せます）' : '') + '。' + (nLock ? '申請済み・精算済みの ' + nLock + '件は金額を変えず「要確認」に入れます。' : '') + (opts.dup ? '同じ支出を選んだ ' + opts.dup + '件は外しました（1つの支出は1つの明細だけ）。' : '') + (opts.excluded ? '未選択・保留の ' + opts.excluded + '件は反映しません。' : '') + 'あとから取り込み履歴の「取り消す」で元に戻せます。', ok: '反映する' }))) return;
    const impId = uid('m'), at = nowIso();
    const card = cardById(st.card);
    const plan = Fin.buildApply(st.results.filter(r => r.status !== 'done'), sel, id => Store.st.tx.get(id), { at, impId, method: st.method, card, newId: i => uid('t') + 'c' + i,
      // 手入力と同じく、利用日に開催中の遠征を自動で設定する（負担区分は推測しない）
      tripFor: d => { const tr = typeof tripActiveOn === 'function' ? tripActiveOn(Store.all('trip'), d) : null; return tr ? tr.id : null; } });
    const lineOf = new Map(st.results.map(r => [r.line.idx, r.line]));
    const alias = Object.assign({}, Store.st.settings.cardAlias || {});
    for (const u of plan.updates) {
      const l = u.after.cardMatched && u.after.cardMatched.line;
      // 本人が選んだ照合から、店名の表記ゆれを覚える（次回から同じ表記は自動で一致）
      if (l && l.payee && u.after.payee && Fin.payeeSim(l.payee, u.after.payee) < 1) alias[Fin.normP(l.payee)] = Fin.normP(u.after.payee);
      Store.put('tx', u.after);
    }
    plan.creates.forEach(t => Store.put('tx', t));
    const fps = Object.assign({}, Store.st.settings.cardFps || {}); plan.fps.forEach(fp => { fps[fp] = impId; });
    const keys = Object.keys(alias); if (keys.length > 500) keys.slice(0, keys.length - 500).forEach(k => delete alias[k]);
    Store.saveSettings({ cardFps: fps, cardAlias: alias });
    const usedFps = new Set(plan.fps);
    const skipFps = new Set(chosen.filter(r => sel.get(r.line.idx) === 'skip').map(r => r.line.fp));
    const appliedLines = [...lineOf.values()].filter(l => usedFps.has(l.fp)).map(l => ({ date: l.date, payee: l.payee, amount: l.amount, foreign: l.foreign || 0, cur: l.cur || undefined, card4: l.card4 || undefined, fp: l.fp, skip: skipFps.has(l.fp) || undefined }));
    const nReview = plan.updates.filter(u => u.review).length;
    Store.put('misc', { id: impId, _t: 'cardimp', file: st.file, src: st.src || 'file', method: st.method, card: st.card || undefined, at, matched: plan.updates.length, nNew: plan.creates.length, nSkip: nSkip || undefined, changes: plan.updates.map(u => ({ id: u.id, before: u.before })), fps: plan.fps, lines: appliedLines });
    // 決めなかった行は、取り込み途中として残す（あとで続きから照合できる）
    const rest = (st.lines || []).filter(l => !usedFps.has(l.fp));
    const restOpen = st.results.filter(r => !usedFps.has(r.line.fp) && r.status !== 'done').length;
    if (restOpen) { st.lines = rest; st.wb = null; for (const k of [...st.sel.keys()]) if (!rest.some(l => l.idx === k)) st.sel.delete(k); for (const k of [...st.hold]) if (!rest.some(l => l.idx === k)) st.hold.delete(k); runMatch(); CardSession.save(st); }
    else { CardUI.imp = null; CardSession.clear(); }
    CardUI.tabFixed = false; // 処理して空になった分類からは、次に件数のある分類へ移る
    toast('反映しました（照合 ' + (plan.updates.length - nRef) + '件・新規 ' + plan.creates.length + '件' + (nRef ? '・返金 ' + nRef + '件' : '') + '）' + (nReview ? '。' + nReview + '件は「要確認」に入れました' : '') + (restOpen ? '。残り ' + restOpen + '件はあとで照合できます' : ''), nReview ? 'warn' : 'ok');
    refresh();
  }

  /* ---- ChatGPT でカード明細（PDF・スクリーンショット）を読み取る ---- */
  /* ---- 取り込む明細（画像・テキスト・PDF）の一時置き場（この画面を開いている間だけ。端末には保存しない） ---- */
  function drawTray() {
    const el = h('div', { class: 'ci-tray', id: 'ci-tray' });
    const tray = CardUI.tray;
    if (CardUI.trayEl && CardUI.trayEl.isConnected) CardUI.trayEl.replaceWith(el); CardUI.trayEl = el;
    if (!tray.length) return el;
    const nImg = tray.filter(x => x.kind === 'image').length, nTxt = tray.filter(x => x.kind === 'text').length, nPdf = tray.filter(x => x.kind === 'pdf').length;
    el.append(h('p', { class: 'ci-tray-head', text: '読み取る明細: ' + [nImg ? '画像 ' + nImg + '枚' : '', nTxt ? 'テキスト ' + nTxt + '件' : '', nPdf ? 'PDF ' + nPdf + '件' : ''].filter(Boolean).join('・') }));
    el.append(h('div', { class: 'ci-tray-list' }, tray.map((x, i) => h('div', { class: 'ci-tray-item ' + x.kind, id: 'ci-tray-' + i },
      x.kind === 'image' ? h('img', { src: x.url, alt: x.name }) : h('div', { class: 'ci-tray-text' }, h('b', { text: x.kind === 'pdf' ? 'PDF ' + x.pages + 'ページ' : 'テキスト' }),
        h('small', { text: x.kind === 'pdf' ? (x.text ? '文字のデータあり（' + x.text.length + '文字）' : '文字のデータなし → 画像にして送ります') + (x.inkOk === false ? '・画像では文字が欠けるため元のPDFの共有をおすすめします' : '') : x.text.split('\n').length + '行' }),
        h('span', { class: 'ci-tray-snip', text: (x.kind === 'pdf' ? x.name + '\n' : '') + (x.text || '').slice(0, 120) })),
      h('button', { type: 'button', class: 'ci-tray-del', id: 'ci-tray-del-' + i, 'aria-label': '削除', text: '×', onclick: () => { const r = CardUI.tray.splice(i, 1)[0]; if (r && r.url) revokeLater(r.url); drawTray(); } })))));
    const local = trayLocalLines();
    el.append(h('div', { class: 'btn-row' },
      btn(typeof AI !== 'undefined' && AI.apiConfigured() ? 'AIで読み取る' : 'ChatGPTで読み取る', { cls: 'primary', id: 'ci-tray-send', icon: 'spark', onclick: () => openStatementAi(CardUI.tray.slice(), CardUI.meta()) }),
      local.length ? btn('この端末で読み取る（' + local.length + '件・確認してから反映）', { cls: 'sm', id: 'ci-tray-local', onclick: () => {
        const p = Fin.parseAiStatement({ lines: local, card_last4: Fin.textLast4(trayText()) });
        if (!p.ok || !p.lines.length) { toast('明細の行を読み取れませんでした。ChatGPT で読み取ってください', 'warn'); return; }
        const m = CardUI.meta(), all = Fin.cards(Store.st.settings), l4 = (p.lines.find(l => l.card4) || {}).card4, c = l4 && all.find(x => x.last4 === l4);
        const meta = Object.assign({}, m, c ? { card: c.id } : {}, c && cardMethods().includes(c.name) ? { method: c.name } : {});
        clearTray();
        startSession(p.lines, Object.assign({ file: 'コピーした明細（この端末で読み取り） ' + p.lines.length + '件', src: 'text' }, meta));
        toast(p.lines.length + '件の明細を読み取りました。内容を確認してから反映してください', 'ok');
      } }) : null,
      btn('追加で貼り付け', { cls: 'sm', id: 'ci-tray-paste', onclick: () => pasteToTray() }),
      btn('写真を追加', { cls: 'sm', id: 'ci-tray-photo', onclick: async () => { const f = await pickFile('image/*', true); if (f.length) trayAdd({ images: f, text: '' }); } }),
      btn('すべて削除', { cls: 'sm', id: 'ci-tray-clear', onclick: () => { clearTray(); drawTray(); } })));
    return el;
  }
  // 画面から外れた後に解放する（表示中・読み込み中に解放すると Safari が読み込みの失敗を出す）
  const revokeLater = u => setTimeout(() => URL.revokeObjectURL(u), 5000);
  function clearTray() { for (const x of CardUI.tray) if (x.url) revokeLater(x.url); CardUI.tray = []; }
  const trayText = () => CardUI.tray.filter(x => x.text).map(x => x.text).join('\n');
  // この端末での読み取り（テキストがあるときだけ。読めた行は反映前に一覧で確認する）
  function trayLocalLines() { const t = CardUI.tray.filter(x => x.kind !== 'image' && x.text); return t.length && t.length === CardUI.tray.filter(x => x.kind !== 'image').length ? Fin.parseTextStatement(trayText()) : []; }
  async function trayAdd(d) {
    if (!d) return;
    // ChatGPT の回答（JSON）が貼り付けられたら、明細・領収書の回答として取り込む
    if (d.text && !d.images.length && AiPrompt.classifyAnswer(d.text).type !== 'unknown') { const e = importStatementText(d.text, CardUI.meta ? CardUI.meta() : null); if (e) toast(e, 'err'); return; }
    let n = 0;
    for (const f of d.images || []) { CardUI.tray.push({ kind: 'image', file: f, name: f.name, url: URL.createObjectURL(f) }); n++; }
    if (d.text && d.text.length >= 8) { CardUI.tray.push({ kind: 'text', text: d.text.slice(0, 60000), name: 'テキスト' }); n++; }
    for (const f of d.pdfs || []) {
      toast('PDF を読み込んでいます…');
      try { CardUI.tray.push(Object.assign({ kind: 'pdf', file: f, name: f.name }, await readPdf(f))); n++; }
      catch (e) { toast('PDF を読み込めませんでした（' + e.message + '）', 'err'); }
    }
    if (!n) { toast('貼り付けられる画像・テキストがありませんでした', 'warn'); return; }
    toast(n + '件を追加しました。まとめて読み取れます', 'ok');
    drawTray();
    const el = $('#ci-tray'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }
  async function pasteToTray() {
    const r = await Clip.read();
    if (r.images.length || r.text) return trayAdd(r);
    // 読めない環境: 貼り付け欄・写真の選択を案内する
    const z = $('#ci-paste-zone');
    toast(r.error ? Clip.helpText('明細') : 'クリップボードが空です。明細の画像や文字をコピーしてから押してください', r.error ? 'warn' : 'warn');
    if (z) { z.classList.add('hint'); z.scrollIntoView({ block: 'center' }); } // カーソルは入れない（iPhone でキーボードが勝手に出ないように。長押しで貼り付ける）
  }
  /* PDF: 文字のデータがあれば抜き出す（日本語の文字の対応表 cMap を使う）。無ければページを画像にする。
     画像にした場合は、文字のあるはずの場所に何も描かれていないページ（日本語の文字が欠ける）を見つける */
  const CMAP = { cMapUrl: 'vendor/pdf-cmaps/', cMapPacked: true, isEvalSupported: false };
  async function pdfDoc(f) { await loadLib('pdf'); pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js'; return pdfjsLib.getDocument(Object.assign({ data: await f.arrayBuffer() }, CMAP)).promise; }
  async function readPdf(f) {
    const doc = await pdfDoc(f), pages = Math.min(doc.numPages, 12), out = [];
    for (let p = 1; p <= pages; p++) {
      const tc = await (await doc.getPage(p)).getTextContent();
      out.push(Fin.pdfTextLines(tc.items.map(it => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height }))).join('\n'));
    }
    const text = out.join('\n').trim();
    return { pages, text: text.replace(/\s/g, '').length >= 30 ? text : '' };
  }
  async function pdfImages(f) {
    const doc = await pdfDoc(f), imgs = []; let blank = 0, checked = 0;
    for (let p = 1; p <= Math.min(doc.numPages, 12); p++) {
      const page = await doc.getPage(p), vp = page.getViewport({ scale: 2 });
      const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      // 文字の欠落の確認: 文字のある位置（最大40か所）に、白以外の点があるか
      const items = (await page.getTextContent()).items.filter(it => it.str && it.str.trim()).slice(0, 40);
      for (const it of items) {
        const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
        const w = Math.max(4, Math.min(200, it.width * 2)), hh = Math.max(6, Math.min(60, (it.height || 10) * 2));
        const d = ctx.getImageData(Math.max(0, Math.floor(x)), Math.max(0, Math.floor(y - hh)), Math.max(1, Math.floor(w)), Math.max(1, Math.floor(hh))).data;
        let ink = 0; for (let k = 0; k < d.length; k += 4) if (d[k] < 160 || d[k + 1] < 160 || d[k + 2] < 160) { ink++; if (ink > 3) break; }
        checked++; if (ink <= 3) blank++;
      }
      imgs.push(new File([await new Promise(res => c.toBlob(res, 'image/jpeg', 0.92))], 'statement_p' + p + '.jpg', { type: 'image/jpeg' }));
    }
    return { imgs, inkOk: !checked || blank / checked < 0.3 };
  }
  // 明細の読み取り依頼の記録は GptQueue（js/gptq.js）が管理する（ホームの「ChatGPT回答待ち」と共通）
  async function openStatementAi(items, m) {
    if (!items.length) { toast('読み取る明細がありません', 'warn'); return; }
    if (!(await SendGuard.statement(m.card))) return;
    toast('明細を準備しています…');
    const imgs = items.filter(x => x.kind === 'image').map(x => x.file), texts = items.filter(x => x.kind === 'text').map(x => x.text), pdfs = items.filter(x => x.kind === 'pdf');
    let inkBad = false;
    for (const x of pdfs) {
      if (x.text) { texts.push('【' + x.name + '】\n' + x.text); continue; }
      try { const r = await pdfImages(x.file); imgs.push(...r.imgs); x.inkOk = r.inkOk; if (!r.inkOk) inkBad = true; } catch (e) { toast('PDF を画像にできませんでした（' + e.message + '）', 'err'); }
    }
    const id = 'S' + today().replace(/-/g, '').slice(2) + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    const c = cardById(m.card);
    const text = texts.join('\n\n');
    const prompt = AiPrompt.statementPrompt({ batchId: id, card: c ? Fin.cardLabel(c) : m.method, pages: imgs.length, text });
    const pdfPrompt = AiPrompt.statementPrompt({ batchId: id, card: c ? Fin.cardLabel(c) : m.method, pdf: pdfs.length });
    GptQueue.addReq({ id, at: nowIso(), method: m.method, card: m.card, pages: imgs.length || pdfs.length, text: !!text || undefined, src: pdfs.length ? 'pdf' : text ? 'text' : 'image',
      file: items.map(x => x.kind === 'text' ? 'コピーしたテキスト（' + x.text.split('\n').length + '行）' : x.name).join(', ') });
    const copy = t => navigator.clipboard ? navigator.clipboard.writeText(t || prompt).catch(() => {}) : null;
    const can = files => typeof navigator !== 'undefined' && navigator.canShare && (() => { try { return navigator.canShare({ files }); } catch (e) { return false; } })();
    const canShare = imgs.length && can(imgs), pdfFiles = pdfs.map(x => x.file), canPdf = pdfFiles.length && can(pdfFiles);
    const what = [imgs.length ? '画像 ' + imgs.length + '枚' : '', text ? '明細のテキスト' : '', pdfs.length && !text && !imgs.length ? 'PDF' : ''].filter(Boolean).join('と');
    // Claude API（自動）が使えるときは、ChatGPT とやり取りせずにその場で読み取る（2026-12-16〜。画像・PDF のページ・明細のテキスト）
    const cardName = c ? Fin.cardLabel(c) : m.method;
    const apiBox = typeof AI !== 'undefined' && AI.apiConfigured() && (imgs.length || text) ? h('div', { class: 'stack', id: 'ci-api' },
      btn('AI（Claude）で自動で読み取る', { cls: 'primary big', id: 'ci-api-read', icon: 'spark', onclick: async ev => {
        const b = ev.currentTarget; // await の後は currentTarget が空になるため先に取る
        if (typeof navigator !== 'undefined' && navigator.onLine === false) { toast('オフラインです。通信が回復してから読み取れます', 'warn'); return; }
        if (!AI.loggedIn() && !(await AI.openLogin())) return;
        const units = imgs.length + (text ? Math.ceil(text.length / 30000) : 0);
        if (!(await confirmDlg('カード明細を AI（Claude）で読み取りますか？', { detail: '明細（' + what + '）を中継サーバー経由で Anthropic へ送信します。費用の目安: 約' + Math.max(1, Math.round(units * 0.3)) + '円（月の上限を超える場合は自動で止まります）。読み取った行は、反映する前に確認できます。', ok: '読み取る' }))) return;
        b.disabled = true;
        try {
          const r = await AI.readStatement({ cleared: true, images: imgs, text, card: cardName, onProgress: (i, n) => toast('明細を読み取り中… ' + (i + 1) + ' / ' + n) });
          if (!r.ok) { toast('読み取れませんでした: ' + (r.error || '不明なエラー') + '（ChatGPT でも読み取れます）', 'err'); return; }
          if (!r.lines.length) { toast('明細の行が見つかりませんでした（ChatGPT でも読み取れます）', 'warn'); return; }
          const e = importStatementText(JSON.stringify({ batch: id, kind: 'card_statement', card_last4: r.card_last4, lines: r.lines }), m, () => s.close());
          if (e) { toast(e, 'err'); return; }
          if (AI.spentNote(r)) setTimeout(() => toast('明細の読み取りの費用 約' + Math.max(0.01, r.costUsd * 150).toFixed(2) + '円' + AI.spentNote(r)), 1600);
          if (r.overlap) setTimeout(() => toast('ページの重なりで2回写っていた ' + r.overlap + '行を1回分にしました（内容を確認してください）', 'warn'), 3200);
        } finally { b.disabled = false; }
      } }),
      h('p', { class: 'note', text: '下の ChatGPT の方法も使えます（追加費用なし）。' })) : null;
    const body = h('div', { class: 'stack', id: 'ci-ai-send' },
      h('p', { text: '明細（' + what + '）を ChatGPT で読み取ります（依頼ID ' + id + '）。あなたの操作で ChatGPT にだけ送られます。' }),
      inkBad ? h('p', { class: 'note warn-note', id: 'ci-ai-ink', text: 'PDF を画像にすると文字が欠けるページがあります。「元のPDFをそのまま共有」を使ってください。' }) : null,
      apiBox,
      h('ol', { class: 'steps' }, h('li', { text: imgs.length ? '「ChatGPTに送る」（または写真に保存して ChatGPT で添付）。指示文は自動でコピーされます' : '「指示文をコピーしてChatGPTを開く」→ ChatGPT の入力欄に貼り付けて送信（明細のテキストは指示文に入っています）' }), h('li', { text: 'ChatGPT の回答の「コピー」を押してこのアプリに戻る' }), h('li', { text: '「コピーした回答を取り込む」→ 内容を確認して反映（自動で照合します）' })),
      canShare ? btn('ChatGPTに送る（' + imgs.length + '枚）', { cls: 'primary big', id: 'ci-ai-share', icon: 'spark', onclick: async () => { copy(); try { await navigator.share({ files: imgs, text: prompt }); toast('回答をコピーしたら、このアプリに戻って取り込んでください', 'ok'); } catch (e) { /* キャンセル */ } } }) : null,
      !imgs.length && text ? btn('指示文（明細のテキスト入り）をコピーしてChatGPTを開く', { cls: 'primary big', id: 'ci-ai-text', icon: 'spark', onclick: () => { copy(); window.open('https://chatgpt.com/', '_blank', 'noopener'); toast('ChatGPT の入力欄に貼り付けて送信してください', 'ok'); } }) : null,
      pdfs.length ? h('div', { class: 'stack', id: 'ci-ai-pdf' },
        h('p', { class: 'note', text: '元のPDFをそのまま ChatGPT に添付する方法もあります（文字が欠けず、もっとも確実です）。' }),
        canPdf ? btn('元のPDFをそのまま共有（' + pdfFiles.length + '件）', { cls: inkBad ? 'primary' : 'sm', id: 'ci-ai-share-pdf', onclick: async () => { copy(pdfPrompt); try { await navigator.share({ files: pdfFiles, text: pdfPrompt }); toast('回答をコピーしたら、このアプリに戻って取り込んでください', 'ok'); } catch (e) { /* キャンセル */ } } })
          : btn('PDF用の指示文をコピーしてChatGPTを開く（PDFは ChatGPT で添付）', { cls: 'sm', id: 'ci-ai-pdf-open', onclick: () => { copy(pdfPrompt); window.open('https://chatgpt.com/', '_blank', 'noopener'); } })) : null,
      h('div', { class: 'btn-row' },
        imgs.length ? (canShare ? btn('写真に保存', { cls: 'sm', id: 'ci-ai-save', onclick: async () => { try { await navigator.share({ files: imgs }); } catch (e) { /* キャンセル */ } } }) : btn('画像を保存', { cls: 'sm', id: 'ci-ai-download', onclick: () => imgs.forEach((f, i) => setTimeout(() => { const a = h('a', { href: URL.createObjectURL(f), download: id + '_' + f.name }); document.body.appendChild(a); a.click(); a.remove(); }, i * 300)) })) : null,
        imgs.length || !text ? btn('指示文をコピーしてChatGPTを開く', { cls: 'sm', id: 'ci-ai-open', onclick: () => { copy(); window.open('https://chatgpt.com/', '_blank', 'noopener'); } }) : null),
      h('details', {}, h('summary', { text: '指示文を表示' }), h('pre', { class: 'prompt-text', id: 'ci-ai-prompt', text: prompt })));
    const footer = h('div', { class: 'btn-row' }, btn('コピーした回答を取り込む', { cls: 'primary', id: 'ci-ai-goto', onclick: () => { s.close(); openStatementAnswer(m); } }));
    const s = Sheet.open({ title: apiBox ? 'カード明細を AI で読み取る' : 'カード明細を ChatGPT で読み取る', body, footer });
    clearTray(); drawTray();
  }
  /* カード利用明細の回答（JSON）を取り込む。成功なら null、失敗なら理由を返す。
     領収書の回答（kind: receipts・バッチ K…）が貼り付けられたら、領収書の取り込みへ回す（どちらの画面から貼り付けても正しく処理する） */
  function importStatementText(text, m, onOk) {
    const kind = AiPrompt.classifyAnswer(text);
    if (kind.type === 'shots') { if (onOk) onOk(); return typeof Shots !== 'undefined' ? Shots.importAnswer(text) : '読み取れませんでした'; }
    if (kind.type === 'receipt') {
      if (onOk) onOk();
      toast('領収書の読み取り結果です（バッチ ' + (kind.batch || '番号なし') + '）。領収書として取り込みます', 'ok');
      if (typeof AI !== 'undefined') AI.openImport(text);
      return null;
    }
    const obj = kind.obj || AiPrompt.extractAny(text);
    if (!obj) return '回答から明細（JSON）を読み取れませんでした。ChatGPT の回答全体をコピーしてください。';
    // 依頼の記録はバッチ番号で探す（回答待ちの依頼がいくつあっても、番号が一致するものだけを使う）
    const req = obj.batch ? GptQueue.reqs().find(r => r.id === obj.batch) : null;
    const p = Fin.parseAiStatement(obj);
    if (!p.ok) return p.error;
    if (onOk) onOk();
    m = m || { method: CardUI.method || cardMethods()[0], card: CardUI.card || '' };
    if (req) GptQueue.markImported(req.id);
    if (req && req.imported) setTimeout(() => toast('この明細（' + req.id + '）は前にも取り込みました。反映済みの行は二重に反映しません', 'warn'), 1600);
    const meta = Object.assign({}, m, req ? { method: req.method || m.method, card: req.card || m.card } : {});
    // カードを選んでいなくても、明細の下4桁が登録したカードと一致すればそのカードの明細として扱う
    // 別のカードを選んでいても、明細の下4桁が別の登録カードと一致すればそちらに切り替える（選び直しの手間と、別カードとの誤照合を防ぐ）
    { const l4 = (p.lines.find(l => l.card4) || {}).card4, all = Fin.cards(Store.st.settings), c = l4 && all.find(x => x.last4 === l4), cur = meta.card && all.find(x => x.id === meta.card);
      if (c && (!cur || cur.id !== c.id)) { Object.assign(meta, { card: c.id }, cardMethods().includes(c.name) ? { method: c.name } : {}); if (cur) setTimeout(() => toast('明細の下4桁（' + l4 + '）から「' + c.name + '」の明細として取り込みました', 'warn'), 1600); } }
    startSession(p.lines, Object.assign({ file: 'ChatGPTの読み取り' + (obj.batch ? '（' + obj.batch + '）' : '') + ' ' + p.lines.length + '件', src: 'chatgpt' }, meta));
    toast(p.lines.length + '件の明細を取り込みました' + (p.bad.length ? '（' + p.bad.length + '行は日付・金額が読めず除外）' : ''), p.bad.length ? 'warn' : 'ok');
    return null;
  }
  function openStatementAnswer(m) {
    let s;
    const run = (text, showErr) => { const e = importStatementText(text, m, () => s.close()); if (e) showErr(e); };
    s = answerSheet({ title: 'カード明細（ChatGPTの回答）を取り込む', taId: 'ci-ai-answer', errId: 'ci-ai-err', pasteId: 'ci-ai-paste', importId: 'ci-ai-import', run,
      intro: 'ChatGPT の回答の「コピー」を押してから、下のボタンを押してください（領収書の回答なら領収書として取り込みます）。' }).sheet;
  }


  /* 新規登録した件数。旧版は created に件数を入れていた（0件のときは保存時に日時で上書きされていた）ため、数値のときだけ使う */
  const cardImpNew = m => m.nNew != null ? m.nNew : typeof m.created === 'number' ? m.created : 0;
  function drawHist() {
    clear(histBox);
    const imps = Store.all('cardimp').sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    if (!imps.length) return;
    histBox.append(section('カード明細の取り込み履歴', null, h('div', { class: 'tx-list' }, imps.slice(0, 30).map(m => h('div', { class: 'tx-row static' },
      h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: m.file + '（' + (m.method || '') + '）' }), h('span', { class: 'tx-sub', text: fmtDate(localDate(m.at)) + ' · 照合 ' + m.matched + '件・新規 ' + cardImpNew(m) + '件' + (m.nSkip ? '・対象外 ' + m.nSkip + '件' : '') + (m.undone ? ' · 取り消し済み' : '') })),
      m.undone ? null : h('button', { type: 'button', class: 'btn sm danger-text', 'data-imp': m.id, text: '取り消す', onclick: () => undoCardImport(m) }))))));
  }
  async function undoCardImport(m) {
    if (!(await confirmDlg('この取り込みを取り消しますか？', { detail: '新規登録した ' + cardImpNew(m) + '件をごみ箱に移動し、照合で変更した ' + m.matched + '件を元の値に戻します。', ok: '取り消す', danger: true }))) return;
    let n = 0;
    for (const t of Store.txs()) if (t.importId === m.id && t.src === 'card-import') { Store.trash('tx', t.id); n++; }
    for (const c of m.changes || []) {
      const t = Store.st.tx.get(c.id);
      // 照合・返金の反映を元に戻す（返金は、この取り込みで加えたものだけを外す）
      if (t && ((t.cardMatched && t.cardMatched.imp === m.id) || (t.refunds || []).some(r => r.imp === m.id) || (t.cardRefundPending && t.cardRefundPending.imp === m.id))) {
        const o = Fin.revert(t, c.before); if (t.cardRefundPending && t.cardRefundPending.imp === m.id) delete o.cardRefundPending;
        Store.put('tx', o); n++;
      }
    }
    const fps = Object.assign({}, Store.st.settings.cardFps || {}); (m.fps || []).forEach(fp => { if (fps[fp] === m.id) delete fps[fp]; });
    Store.saveSettings({ cardFps: fps });
    Store.put('misc', Object.assign({}, m, { undone: nowIso() }));
    toast(n + '件を取り消しました', 'ok');
  }

  root.append(topBox, impBox, overBox, cardsBox, billedBox, histBox, dockBox); // 取り込み → 照合状況 → カードごとの管理（v2.13.0）
  // ⌘V（Mac）・貼り付けで、画像・テキストを読み取る明細に追加する（取り込み中は回答の JSON だけ受け付ける）
  Clip.on('card', d => { if (CardUI.imp && !(d.text && AiPrompt.classifyAnswer(d.text).type !== 'unknown')) return false; trayAdd(d); return true; });
  // 領収書の取り込み画面に貼り付けられたカード利用明細の回答を、ここで取り込む
  if (CardUI.pendingAnswer) { const t = CardUI.pendingAnswer; CardUI.pendingAnswer = null; setTimeout(() => { const e = importStatementText(t, null); if (e) toast(e, 'err'); }, 0); }
  return refresh;
};

/* ================= 精算書の作成（遠征別・プロジェクト別・申請別） ================= */
function openSettleExport(init) {
  init = init || {};
  const S = Store.st.settings, tpls = Fin.templates(S);
  const st = { scope: init.scope || 'trip', id: init.id || '', from: '', to: '', burdens: new Set(init.burdens || ['adv_company']), tplId: S.lastSettleTpl && tpls.find(t => t.id === S.lastSettleTpl) ? S.lastSettleTpl : tpls[0].id, org: init.org || '', mark: false };
  const orgs = Calc.claimOrgs(Store.txs());
  const body = h('div', { class: 'form' }), preview = h('div', { class: 'stack', id: 'se-preview' });
  const optsFor = scope => scope === 'trip' ? Store.all('trip').sort((a, b) => (b.start || '').localeCompare(a.start || '')).map(t => [t.id, t.name + (t.start ? '（' + fmtDate(t.start) + '〜）' : '')])
    : scope === 'proj' ? Store.all('proj').map(p => [p.id, p.name]) : Store.all('batch').filter(b => b.status !== 'settled').sort((a, b) => (b.filedDate || '').localeCompare(a.filedDate || '')).map(b => [b.id, b.title + '（' + SETTLE_LABEL[b.status] + '）']);
  const compute = () => {
    const batchById = id => Store.st.misc.get(id);
    let src = [], own = null, scopeLabel = '';
    if (st.scope === 'batch') { const b = batchById(st.id); if (b) { own = b.id; src = b.txIds.map(id => Store.st.tx.get(id)).filter(t => t && !t.del); scopeLabel = '申請: ' + b.title; } }
    else { const key = st.scope === 'trip' ? 'tripId' : 'projId', m = misc(st.id); src = st.id ? Store.txs().filter(t => t[key] === st.id) : []; scopeLabel = m ? (st.scope === 'trip' ? '遠征: ' : 'プロジェクト: ') + m.name : ''; }
    const cand = src.filter(t => t.kind === 'exp' && Calc.isAdv(t) && (st.scope === 'batch' || st.burdens.has(t.burden)) && (st.scope === 'batch' || !st.org || t.burden !== 'adv_other' || t.claimTo === st.org) && (!st.from || (t.date || '') >= st.from) && (!st.to || (t.date || '') <= st.to));
    const ok = [], ng = [];
    for (const t of cand) { const e = Fin.eligibility(t, batchById, own); if (e.ok) ok.push(t); else ng.push({ t, reason: e.reason }); }
    return { ok, ng, scopeLabel, own };
  };
  const draw = () => {
    clear(body);
    const scopeSeg = seg('se-scope', [['trip', '遠征別'], ['proj', 'プロジェクト別'], ['batch', '申請別']], st.scope, v => { st.scope = v; st.id = ''; draw(); });
    const opts = optsFor(st.scope);
    if (!st.id && opts.length) st.id = opts[0][0];
    const target = sel('se-target', opts.length ? opts : [['', '（対象がありません）']], st.id); target.addEventListener('change', () => { st.id = target.value; drawPreview(); });
    const from = inp('se-from', 'date', st.from), to = inp('se-to', 'date', st.to);
    from.addEventListener('change', () => { st.from = from.value; drawPreview(); }); to.addEventListener('change', () => { st.to = to.value; drawPreview(); });
    const chk = (k, l) => h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'se-b-' + k, checked: st.burdens.has(k), onchange: e => { if (e.target.checked) st.burdens.add(k); else st.burdens.delete(k); drawPreview(); } }), h('span', { text: l }));
    const tplPick = pickGrid('se-tpl', tpls.map(t => [t.id, t.name]), st.tplId, { onChange: v => { st.tplId = v; drawPreview(); } });
    body.append(field('まとめ方', scopeSeg), field(st.scope === 'trip' ? '遠征・大会' : st.scope === 'proj' ? 'プロジェクト' : '精算申請', target));
    if (st.scope !== 'batch') body.append(h('div', { class: 'grid2' }, field('期間（開始・任意）', from), field('期間（終了・任意）', to)),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: '対象の負担区分' }), chk('adv_company', '会社への立替'), chk('adv_other', 'その他団体への立替')),
      orgs.length ? field('その他団体の精算先', (o => { o.addEventListener('change', () => { st.org = o.value; drawPreview(); }); return o; })(sel('se-org', [['', 'すべて'], ...orgs.map(o => [o, o])], st.org)), '提出先の団体の分だけを出すときに選びます') : null);
    body.append(h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'テンプレート（提出先）' }), tplPick, h('span', { class: 'field-hint' }, 'テンプレートは「設定」で追加・変更できます。 ', h('a', { href: '#config', class: 'link', text: '設定を開く' }))));
    if (st.scope !== 'batch') body.append(h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'se-mark', checked: st.mark, onchange: e => { st.mark = e.target.checked; } }), h('span', { text: '出力した取引をまとめて「申請済み」にする（二重申請の防止）' })));
    body.append(preview);
    drawPreview();
  };
  const drawPreview = () => {
    clear(preview);
    const { ok, ng } = compute(), tpl = tpls.find(t => t.id === st.tplId) || tpls[0];
    preview.append(h('div', { class: 'stats' }, stat('出力する件数', ok.length + '件'), stat('合計金額', yen(sum(ok, Calc.claimOf))), stat('対象外', ng.length + '件', { tone: ng.length ? 'warn' : '', sub: '精算済み・他の申請に含まれる取引' })),
      h('p', { class: 'note', text: '出力: Excel（サマリー・' + (tpl.sheetName || '精算明細') + '・領収書一覧）と、領収書の画像・PDFをまとめたZIP。ZIP内のファイル名はExcelの「領収書ファイル名」と同じです。' + (tpl.recipient ? '提出先: ' + tpl.recipient : '') }));
    const nProv = ok.filter(t => Fin.jpyStatus(t) === 'provisional').length, nMiss = ok.filter(t => Fin.jpyStatus(t) === 'missing').length;
    if (nProv || nMiss) preview.append(h('p', { class: 'note warn-note', id: 'se-fx-warn', text: '外貨の支出のうち ' + (nProv ? nProv + '件は為替レートによる暫定額' : '') + (nProv && nMiss ? '、' : '') + (nMiss ? nMiss + '件は為替レート未確定（0円）' : '') + 'です。カード明細を取り込むと実際の円の請求額で確定します。テンプレートに「円換算の状態」列を加えると、明細に確定・暫定が表示されます。' }));
    if (ng.length) preview.append(h('details', { class: 'more' }, h('summary', { text: '対象外の取引（' + ng.length + '件・二重申請防止のため除外）' }),
      h('div', { class: 'tx-list' }, ng.map(x => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: fmtDate(x.t.date) + ' ' + (x.t.payee || '') + ' ' + yen(Calc.eff(x.t)) }), h('span', { class: 'tx-sub', text: x.reason })))))));
  };
  const run = async () => {
    const { ok, scopeLabel, own } = compute(), tpl = tpls.find(t => t.id === st.tplId) || tpls[0];
    if (!ok.length) { toast('出力できる取引がありません', 'err'); return; }
    const runBtn = $('#se-run'); if (runBtn) runBtn.disabled = true;
    try {
      const nameOf = id => { const m = misc(id); return m ? m.name : ''; };
      const title = scopeLabel.replace(/^[^:]+: /, '') + (st.from || st.to ? '（' + (st.from || '') + '〜' + (st.to || '') + '）' : '');
      const r = Fin.buildSettlement({ txs: ok, tpl, title, scopeLabel, period: st.from || st.to ? (st.from || '') + ' 〜 ' + (st.to || '') : '', today: today(),
        rcsOf: t => (t.receiptIds || []).map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.del), ctx: { name: nameOf, burdenLabel: BURDEN_LABEL, settleLabel: SETTLE_LABEL } });
      const base = IO.safeName('精算書_' + title + '_' + tpl.name + '_' + today());
      await IO.saveXlsx(base + '.xlsx', r.sheets);
      if (r.files.length) {
        const zip = new JSZip(); let n = 0, miss = 0;
        for (const f of r.files) { try { const b = await Store.imageBlob(f.rc); if (b) { zip.file(f.name, b); n++; } else miss++; } catch (e) { miss++; } }
        if (n) await IO.save(base + '_領収書.zip', await zip.generateAsync({ type: 'blob' }));
        if (miss) toast(miss + '件の領収書画像を取得できませんでした', 'err');
      } else toast('領収書が紐付いた取引がないため、ZIPは作成しませんでした');
      Store.saveSettings({ lastSettleTpl: tpl.id });
      if (st.mark && st.scope !== 'batch') {
        const unfiled = ok.filter(t => !t.settle || !t.settle.status || t.settle.status === 'unfiled');
        const targets = [...new Set(unfiled.map(t => t.burden))];
        for (const tg of targets) applyBatch({ id: uid('b'), _t: 'batch', title: title + (targets.length > 1 ? '（' + BURDEN_LABEL[tg] + '）' : ''), target: tg, txIds: unfiled.filter(t => t.burden === tg).map(t => t.id), filedDate: today() }, { status: 'filed' });
        if (unfiled.length) toast(unfiled.length + '件を申請済みにしました', 'ok');
      }
      drawPreview();
      return { own, r };
    } finally { if (runBtn) runBtn.disabled = false; }
  };
  draw();
  Sheet.open({ title: '精算書を作成', body, wide: true, footer: [
    h('button', { type: 'button', class: 'btn', id: 'se-mail', text: 'メール文面', onclick: () => { const { ok, scopeLabel } = compute(); if (!ok.length) { toast('対象の取引がありません', 'err'); return; } Assist.mail('settle', { batch: { title: scopeLabel.replace(/^[^:]+: /, '') }, txs: ok }); } }),
    h('button', { type: 'button', class: 'btn primary big', id: 'se-run', text: 'Excel＋領収書ZIPを出力', onclick: run })] });
}

/* ================= 設定: 精算書テンプレート ================= */
const TplUI = { open: false, accOpen: false, cur: 0 };
function settleTplSection() {
  let list = Fin.templates(Store.st.settings).map(t => JSON.parse(JSON.stringify(t))), cur = Math.min(TplUI.cur, Fin.templates(Store.st.settings).length - 1);
  const box = h('div', { class: 'stack tpl-ed', id: 'tpl-ed' });
  const copy = l => JSON.parse(JSON.stringify(l));
  let orig = copy(list);
  // 開いた後にもう一方の端末から届いたテンプレートの変更と合わせてから保存する
  const persist = msg => { const id = list[cur] && list[cur].id; list = Drafts.mergeList(orig, list, Fin.templates(Store.st.settings), t => t.id); if (!list.length) list = copy(orig); cur = TplUI.cur = Math.max(0, list.findIndex(t => t.id === id)); orig = copy(list); Drafts.saved(box); Store.saveSettings({ settleTemplates: copy(list) }); toast(msg || 'テンプレートを保存しました', 'ok'); };
  const draw = () => {
    clear(box);
    const t = list[cur];
    box.append(h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'テンプレート' }), seg('tpl-pick', list.map((x, i) => [String(i), x.name || '（名称なし）']), String(cur), v => { cur = TplUI.cur = +v; draw(); })));
    const name = inp('tpl-name', 'text', t.name), rec = inp('tpl-recipient', 'text', t.recipient || '', { placeholder: '例: ○○株式会社 総務部' }), sheet = inp('tpl-sheet', 'text', t.sheetName || '', { placeholder: '精算明細' });
    name.addEventListener('input', () => { t.name = name.value; }); rec.addEventListener('input', () => { t.recipient = rec.value; }); sheet.addEventListener('input', () => { t.sheetName = sheet.value; });
    const df = sel('tpl-date', Fin.DATE_FORMATS.map(([v, l]) => [v, l]), t.dateFormat); df.addEventListener('change', () => { t.dateFormat = df.value; });
    const gb = sel('tpl-group', Fin.GROUP_BY, t.groupBy || 'none'); gb.addEventListener('change', () => { t.groupBy = gb.value; });
    const notes = h('textarea', { id: 'tpl-notes', class: 'inp', rows: 2 }); notes.value = t.notes || ''; notes.addEventListener('input', () => { t.notes = notes.value; });
    box.append(h('div', { class: 'grid2' }, field('名称', name), field('提出先', rec)), h('div', { class: 'grid2' }, field('明細のシート名', sheet), field('日付の書式', df)), field('並べ方・小計', gb),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'tpl-fx', checked: t.includeForeign !== false, onchange: e => { t.includeForeign = e.target.checked; Drafts.touch(box); } }), h('span', { text: '外貨の列（通貨・外貨金額・レート・カード請求額）を含める' })),
      field('備考（サマリーに記載）', notes));
    const cols = h('div', { class: 'list-ed', id: 'tpl-cols' });
    t.columns.forEach((c, i) => {
      const lab = h('input', { class: 'inp', type: 'text', value: c.label || Fin.FIELD_LABEL[c.key], 'aria-label': '列名', oninput: e => { c.label = e.target.value; } });
      const mv = d => { const j = i + d; if (j < 0 || j >= t.columns.length) return; [t.columns[i], t.columns[j]] = [t.columns[j], t.columns[i]]; draw(); Drafts.touch(box); };
      cols.append(h('div', { class: 'list-ed-row', 'data-key': c.key }, h('small', { class: 'muted tpl-key', text: Fin.FIELD_LABEL[c.key] }), lab,
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '上へ', disabled: i === 0, onclick: () => mv(-1) }, icon('inc', 18)),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '下へ', disabled: i === t.columns.length - 1, onclick: () => mv(1) }, icon('exp', 18)),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '列を削除', onclick: () => { t.columns.splice(i, 1); draw(); Drafts.touch(box); } }, icon('x', 18))));
    });
    const rest = Fin.FIELDS.filter(f => !t.columns.some(c => c.key === f[0]));
    const addSel = sel('tpl-add-col', rest.length ? rest.map(f => [f[0], f[1]]) : [['', '（追加できる列はありません）']], rest.length ? rest[0][0] : '');
    box.append(h('div', { class: 'field' }, h('span', { class: 'field-label', text: '列（上から順に出力）' }), cols,
      h('div', { class: 'btn-row' }, addSel, btn('列を追加', { cls: 'sm', icon: 'plus', id: 'tpl-add-col-btn', disabled: !rest.length, onclick: () => { if (!addSel.value) return; t.columns.push({ key: addSel.value, label: Fin.FIELD_LABEL[addSel.value] }); draw(); Drafts.touch(box); } }))));
    box.append(h('div', { class: 'btn-row' },
      btn('保存', { cls: 'sm primary', id: 'tpl-save', onclick: () => { if (!t.name.trim()) { toast('名称を入力してください', 'err'); return; } if (!t.columns.length) { toast('列を1つ以上選んでください', 'err'); return; } persist(); draw(); } }),
      btn('複製', { cls: 'sm', id: 'tpl-dup', onclick: () => { const c = JSON.parse(JSON.stringify(t)); c.id = uid('tpl'); c.name = t.name + ' のコピー'; list.push(c); cur = TplUI.cur = list.length - 1; persist('複製しました'); draw(); } }),
      btn('新規', { cls: 'sm', icon: 'plus', id: 'tpl-new', onclick: () => { const c = JSON.parse(JSON.stringify(Fin.BUILTIN_TEMPLATES[0])); c.id = uid('tpl'); c.name = '新しいテンプレート'; list.push(c); cur = TplUI.cur = list.length - 1; draw(); Drafts.touch(box); } }),
      btn('削除', { cls: 'sm danger-text', id: 'tpl-del', disabled: list.length < 2, onclick: async () => { if (list.length < 2) return; if (!(await confirmDlg('テンプレート「' + t.name + '」を削除しますか？', { ok: '削除', danger: true }))) return; list.splice(cur, 1); cur = TplUI.cur = 0; persist('削除しました'); draw(); } })));
  };
  draw();
  return h('details', { class: 'more', id: 'tpl-section', open: TplUI.open, ontoggle: e => { TplUI.open = e.target.open; } }, h('summary', { text: '精算書のテンプレート（提出先ごと・' + list.length + '）' }),
    h('p', { class: 'note', text: '「経費精算」「遠征」「プロジェクト」の「精算書を作成」で使う出力形式です。提出先ごとに列・順番・列名・日付の書式を変えられます。' }), box);
}

/* ================= 設定: 勘定科目（会計ソフト向け仕訳CSV） ================= */
function accountMapSection() {
  const S = Store.st.settings, acc = Fin.accounts(S);
  const expIn = S.expCats.map(c => [c.name, inp('', 'text', acc.exp[c.name] || '', { placeholder: acc.expDefault, 'aria-label': c.name + ' の勘定科目', class: 'inp acc-in', 'data-cat': c.name })]);
  const incIn = S.incCats.filter(c => c.cls !== 'salary').map(c => [c.name, inp('', 'text', acc.inc[c.name] || '', { placeholder: acc.incDefault, 'aria-label': c.name + ' の勘定科目', class: 'inp acc-in', 'data-cat': c.name })]);
  const one = (id, v, ph) => inp(id, 'text', v, { placeholder: ph });
  const expCredit = one('acc-exp-credit', acc.expCredit, '事業主借'), incDebit = one('acc-inc-debit', acc.incDebit, '事業主貸'), taxClass = one('acc-tax', acc.taxClass, '（空欄）');
  const from = new Map([...expIn.map(x => x[1]), ...incIn.map(x => x[1]), expCredit, incDebit, taxClass].map(i => [i, i.value]));
  const row = ([n, i]) => h('div', { class: 'list-ed-row' }, h('span', { class: 'acc-name', text: n }), i);
  return h('details', { class: 'more', id: 'acc-section', open: TplUI.accOpen, ontoggle: e => { TplUI.accOpen = e.target.open; } }, h('summary', { text: '勘定科目の対応（会計ソフト向けの仕訳CSV）' }),
    h('p', { class: 'note', text: '確定申告画面の「仕訳CSV」で使う勘定科目です。初期値は一般的な例で、税務上の扱いをアプリが判断するものではありません。最終判断はご本人・税理士が行ってください。' }),
    h('div', { class: 'list-ed' }, h('b', { text: '支出カテゴリー → 借方の勘定科目' }), expIn.map(row), h('b', { text: '収入カテゴリー → 貸方の勘定科目' }), incIn.map(row)),
    h('div', { class: 'grid2' }, field('支出の貸方（支払元）', expCredit), field('収入の借方（入金先）', incDebit)), field('税区分（全行に出力・任意）', taxClass),
    btn('勘定科目を保存', { cls: 'sm primary', id: 'acc-save', onclick: () => {
      const now = Store.st.settings.accountMap || {}, exp = Object.assign({}, now.exp || {}), inc = Object.assign({}, now.inc || {}), top = {};
      // 直した欄は画面の値、直していない欄は今の保存内容（もう一方の端末の変更を含む）を使う
      const put = (o, k, i) => { if (i.value !== from.get(i) || o[k] === undefined) o[k] = i.value.trim(); from.set(i, i.value); };
      expIn.forEach(([n, i]) => put(exp, n, i)); incIn.forEach(([n, i]) => put(inc, n, i));
      ['expCredit', 'incDebit', 'taxClass'].forEach(k => { if (now[k] !== undefined) top[k] = now[k]; });
      put(top, 'expCredit', expCredit); put(top, 'incDebit', incDebit); put(top, 'taxClass', taxClass);
      Drafts.saved(taxClass); Store.saveSettings({ accountMap: Object.assign({}, now, { exp, inc }, top) });
      toast('勘定科目を保存しました', 'ok');
    } }));
}
