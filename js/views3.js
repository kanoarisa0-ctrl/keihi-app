/* views3.js — カード確定請求額の一括修正 / カード明細の取り込み・照合 / 精算書の作成 / 精算書テンプレート・勘定科目の設定
   計算・照合は finance.js（Fin）。ここは画面と保存だけ。 */
'use strict';

/* ================= カード請求額 ================= */
const CardUI = { draft: new Map(), imp: null, tab: null, tray: [] };
const cardMethods = () => { const names = new Set(Fin.cards(Store.st.settings).map(c => c.name)); const m = (Store.st.settings.methods || []).filter(x => /カード|クレジット/i.test(x) || names.has(x)); return m.length ? m : ['クレジットカード']; };
/* 取り込み途中の明細（行・選択）を端末に保存し、ChatGPT から戻ったときや再起動後も続きから照合できるようにする */
const CARD_SESSION_KEY = 'kh_card_session', CARD_AI_KEY = 'kh_card_ai_req';
const CardSession = {
  save(st) { try { localStorage.setItem(CARD_SESSION_KEY, JSON.stringify({ file: st.file, src: st.src, method: st.method, card: st.card || '', lines: st.lines || [], sel: [...(st.sel || new Map())], at: st.at || nowIso() })); } catch (e) { /* 容量不足でも取り込み自体は続けられる */ } },
  load() { try { const s = JSON.parse(localStorage.getItem(CARD_SESSION_KEY) || 'null'); return s && Array.isArray(s.lines) ? Object.assign(s, { sel: new Map(s.sel || []) }) : null; } catch (e) { return null; } },
  clear() { localStorage.removeItem(CARD_SESSION_KEY); },
};
const cardById = id => Fin.cards(Store.st.settings).find(c => c.id === id) || null;
/* 照合の条件: 取り込むカード・取引のカード・覚えた表記ゆれ・前回までに取り込んだ行（別形式の同じ明細の重複防止） */
function cardMatchOpts(cardId) {
  const prior = [];
  for (const m of Store.all('cardimp')) if (!m.undone && Array.isArray(m.lines)) prior.push(...m.lines);
  // 参考レートの補助: 端末に記録した直近の取得レートと、通貨ごとの直近の入力レート
  const S = Store.st.settings, hints = {};
  for (const cur of S.currencies || []) { const r = (typeof FX !== 'undefined' && FX.cachedRate(cur)) || (S.rates && S.rates[cur]); if (cur !== 'JPY' && r > 0) hints[cur] = r; }
  return { card: cardById(cardId), cardOf: t => (t.card ? cardById(t.card) : null), alias: S.cardAlias || {}, prior, rateHints: hints };
}

App.views.card = root => {
  const cardsBox = h('div', { class: 'stack' }), overBox = h('div', { class: 'stack', id: 'cm-over' }), billedBox = h('div', { class: 'stack' }), impBox = h('div', { class: 'stack' }), histBox = h('div');
  if (!CardUI.imp) { const s = CardSession.load(); if (s) { CardUI.imp = s; runMatch(); } } // 取り込み途中の明細を、今の登録内容で照合し直して続きから
  const refresh = () => {
    // 入力中に他の保存で再描画されて、入力途中の値やカーソル位置を失わないようにする
    if (document.activeElement && root.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    drawCards(); drawOver(); drawBilled(); drawImport(); drawHist();
  };

  /* ---- 0. カードの登録（名称と下4桁だけ。カード番号全体・セキュリティコードは保存しない） ---- */
  function drawCards() {
    clear(cardsBox);
    const list = Fin.cards(Store.st.settings);
    const name = inp('cc-name', 'text', '', { placeholder: '例: 楽天カード（遠征用）', maxlength: 30 });
    const l4 = inp('cc-last4', 'text', '', { inputmode: 'numeric', placeholder: '例: 1234', maxlength: 4, autocomplete: 'off' });
    const add = () => {
      const n = name.value.trim(), d = l4.value.trim();
      if (!n) { toast('カードの名前を入力してください', 'err'); return; }
      if (d && !/^\d{4}$/.test(d)) { toast('下4桁の数字だけを入力してください（カード番号全体は保存しません）', 'err'); return; }
      const cards = (Store.st.settings.cards || []).concat([{ id: uid('cd'), name: n, last4: d || '', at: nowIso() }]);
      const methods = Store.st.settings.methods || [];
      Store.saveSettings(Object.assign({ cards }, methods.includes(n) ? {} : { methods: methods.concat([n]) })); // 支払い方法の選択肢にも加える
      toast('カードを登録しました', 'ok'); drawCards(); drawImport();
    };
    cardsBox.append(section('カード（' + list.length + '枚）', null,
      h('p', { class: 'note', text: '名前と、必要なら下4桁だけを登録します。カード番号全体やセキュリティコードは保存しません。支払い方法の選択肢にも追加され、明細の照合で「どのカードの利用か」を見分けるのに使います。' }),
      list.length ? h('div', { class: 'tx-list', id: 'cc-list' }, list.map(c => h('div', { class: 'tx-row static', 'data-card': c.id },
        h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee wrap', text: Fin.cardLabel(c) }), h('span', { class: 'tx-sub', text: '利用 ' + Store.txs().filter(t => t.card === c.id).length + '件' })),
        h('button', { type: 'button', class: 'btn sm danger-text', text: '削除', onclick: async () => {
          if (!(await confirmDlg('「' + c.name + '」を一覧から外しますか？', { detail: '登録済みの取引はそのまま残ります。', ok: '外す' }))) return;
          Store.saveSettings({ cards: (Store.st.settings.cards || []).map(x => x.id === c.id ? Object.assign({}, x, { del: nowIso() }) : x) }); drawCards(); drawImport();
        } })))) : null,
      h('div', { class: 'grid2' }, field('カードの名前', name), field('下4桁（任意）', l4)),
      h('div', { class: 'btn-row' }, btn('カードを追加', { cls: 'sm', id: 'cc-add', onclick: add }))));
  }

  /* ---- 照合状況（照合済み・照合候補あり・領収書なし・カード明細未確定・要確認） ---- */
  function overview() {
    const txs = Store.txs().filter(t => t.kind === 'exp');
    const st = CardUI.imp, R = (st && st.results) || [];
    const lockedRev = r => { const c = r.pick || (r.cands[0] && r.cands[0].id); const t = c && Store.st.tx.get(c); return t && Fin.locked(t) && t.cur !== 'JPY' && !(t.billed > 0); };
    const pendingTx = t => t.cardMatched && (t.cardMatched.pendingBilled > 0 || (t.cardMatched.diff && !t.cardMatched.diffOk)) || t.cardRefundPending;
    return {
      matched: txs.filter(t => t.cardMatched),
      cands: R.filter(r => (r.status === 'matched' || r.status === 'cands') && !lockedRev(r)),
      noRcLines: R.filter(r => r.status === 'none'),
      noRcTx: txs.filter(t => (t.src === 'card-import' || t.cardMatched) && !(t.receiptIds || []).length),
      unbilled: Fin.billedTargets(Store.txs()),
      reviewLines: R.filter(r => r.status === 'refund' || ((r.status === 'matched' || r.status === 'cands') && lockedRev(r))),
      reviewTx: txs.filter(pendingTx),
    };
  }
  function drawOver() {
    clear(overBox);
    const o = overview();
    const counts = { matched: o.matched.length, cands: o.cands.length, norc: o.noRcLines.length + o.noRcTx.length, unbilled: o.unbilled.length, review: o.reviewLines.length + o.reviewTx.length };
    const tab = CardUI.tab || (counts.review ? 'review' : counts.cands ? 'cands' : counts.norc ? 'norc' : counts.unbilled ? 'unbilled' : 'matched');
    const tabs = seg('cm-tab', [['matched', '照合済み ' + counts.matched], ['cands', '照合候補あり ' + counts.cands], ['norc', '領収書なし ' + counts.norc], ['unbilled', 'カード明細未確定 ' + counts.unbilled], ['review', '要確認 ' + counts.review]], tab, v => { CardUI.tab = v; drawOver(); });
    const body = h('div', { class: 'stack', id: 'cm-body', 'data-tab': tab });
    const txRow = (t, extra, actions) => h('div', { class: 'tx-row static', 'data-id': t.id },
      h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: fmtDate(t.date) + ' ' + (t.payee || '（支払先未入力）') }),
        h('span', { class: 'tx-sub', text: (t.cur !== 'JPY' ? money(t.amount, t.cur) + (Calc.isMissing(t) ? '' : ' → ' + yen(Calc.eff(t))) : yen(Calc.eff(t))) + ' · ' + Fin.JPY_STATUS_LABEL[Fin.jpyStatus(t)] + (t.card && cardById(t.card) ? ' · ' + cardById(t.card).name : '') + (extra ? ' · ' + extra : '') })),
      actions || null);
    const lineRow = r => h('div', { class: 'tx-row static', 'data-line': r.line.idx }, h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: fmtDate(r.line.date) + ' ' + (r.line.payee || '（店名なし）') }), h('span', { class: 'tx-sub', text: yen(r.line.amount) + (r.line.foreign ? '（' + money(r.line.foreign, r.line.cur || '外貨') + '）' : '') })));
    // 一覧の取引をまとめて操作（取引一覧と同じメニュー。カテゴリー・負担区分・カード・遠征・為替レート・ChatGPT など）
    const bulkBtn = (txs, id) => txs.length ? h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn sm', id, text: 'この ' + txs.length + '件をまとめて操作', onclick: () => Bulk.openActions(txs.map(t => t.id), { onDone: refresh }) })) : null;
    const gotoImport = () => { const el = $('#ci-results'); if (el) el.scrollIntoView({ block: 'start' }); };
    if (tab === 'matched') {
      body.append(h('p', { class: 'note', text: 'カード明細と照合済みの支出です。外貨はカードの確定請求額（実際に支払った円）で集計・精算されます。' }));
      if (!o.matched.length) body.append(empty('照合済みの支出はまだありません', ''));
      else body.append(bulkBtn(o.matched, 'cm-bulk-matched'), h('div', { class: 'tx-list' }, o.matched.slice(0, 100).map(t => txRow(t, t.fxSource && t.fxSource.spread != null ? '実質レート ' + t.rate + '円（暫定比 ' + (t.fxSource.spread > 0 ? '+' : '') + t.fxSource.spread + '%）' : '',
        Fin.locked(t) || t.src === 'card-import' || !t.cardMatched.before ? null : h('button', { type: 'button', class: 'btn sm', 'data-unmatch': t.id, text: '照合を解除', onclick: () => unmatch(t.id) })))));
    } else if (tab === 'cands') {
      body.append(h('p', { class: 'note', text: '取り込んだ明細のうち、支出の候補が見つかった行です。確実な一致はまとめて確定でき、候補が複数ある行だけ下の照合画面で選びます。' }));
      const sure = o.cands.filter(r => r.status === 'matched');
      if (sure.length) body.append(btn('確実な一致をまとめて確定（' + sure.length + '件）', { cls: 'primary big', id: 'cm-sure', onclick: () => applyImport('sure') }));
      if (o.cands.length) body.append(h('div', { class: 'tx-list' }, o.cands.map(lineRow)), btn('照合画面で確認する', { cls: 'sm', onclick: gotoImport }));
      else body.append(empty('照合候補はありません', 'カード明細を取り込むと、ここに並びます。'));
    } else if (tab === 'norc') {
      body.append(h('p', { class: 'note', text: 'カード明細にしかない利用と、カード明細から登録して領収書がまだ無い支出です。明細だけの利用は、新規の支出としてまとめて登録できます（あとで領収書を撮影すると、自動でこの支出に紐付けます）。個人の利用など登録しない行は、照合画面で「対象外」にすると次回から出なくなります。' }));
      if (o.noRcLines.length) body.append(h('h3', { class: 'sub', text: '明細だけにある利用 ' + o.noRcLines.length + '件' }), h('div', { class: 'tx-list' }, o.noRcLines.map(lineRow)),
        btn('新規の支出としてまとめて登録（' + o.noRcLines.length + '件）', { cls: 'sm', id: 'cm-new-all', onclick: () => { o.noRcLines.forEach(r => CardUI.imp.sel.set(r.line.idx, 'new')); applyImport('new'); } }));
      if (o.noRcTx.length) body.append(h('h3', { class: 'sub', text: '領収書が無い支出 ' + o.noRcTx.length + '件' }), bulkBtn(o.noRcTx, 'cm-bulk-norc'), h('div', { class: 'tx-list' }, o.noRcTx.slice(0, 100).map(t => txRow(t, '', h('button', { type: 'button', class: 'btn sm', text: '開く', onclick: () => openTxForm('exp', t) })))));
      if (!o.noRcLines.length && !o.noRcTx.length) body.append(empty('ありません', ''));
    } else if (tab === 'unbilled') {
      body.append(h('p', { class: 'note', text: '外貨でカード払いした支出のうち、カードの確定請求額がまだ分からないものです（暫定の円換算で集計中）。帰国後にカード明細を取り込むと自動で確定します。手で入力する場合は下の「確定請求額の一括入力」へ。' }));
      body.append(o.unbilled.length ? bulkBtn(o.unbilled, 'cm-bulk-unbilled') : null, o.unbilled.length ? h('div', { class: 'tx-list' }, o.unbilled.slice(0, 100).map(t => txRow(t))) : empty('未確定の支出はありません', ''));
    } else {
      body.append(h('p', { class: 'note', text: '自動では処理しなかった行です。返金・取消、申請済み・精算済みの立替（提出した金額を勝手に変えないため）、円の金額が明細と違う支出など。内容を確かめてから反映してください。' }));
      if (o.reviewLines.length) body.append(h('div', { class: 'tx-list' }, o.reviewLines.map(r => lineRow(r))), btn('照合画面で確認する', { cls: 'sm', onclick: gotoImport }));
      for (const t of o.reviewTx) {
        const cm = t.cardMatched || {};
        if (cm.pendingBilled > 0) body.append(txRow(t, '申請済みのため未反映: 明細の請求額 ' + yen(cm.pendingBilled), btn('確定額を反映', { cls: 'sm', id: 'cm-force-' + t.id, onclick: () => forceBilled(t.id) })));
        else if (t.cardRefundPending) body.append(txRow(t, '申請済みのため未反映: 返金 ' + yen(t.cardRefundPending.jpy), btn('返金を反映', { cls: 'sm', id: 'cm-refund-' + t.id, onclick: () => forceRefund(t.id) })));
        else if (cm.diff) body.append(txRow(t, '明細との差 ' + (cm.diff > 0 ? '+' : '−') + yen(Math.abs(cm.diff)) + '（取引の金額は変えていません）', btn('確認済みにする', { cls: 'sm', id: 'cm-ok-' + t.id, onclick: () => { const x = Store.st.tx.get(t.id); Store.put('tx', Object.assign({}, x, { cardMatched: Object.assign({}, x.cardMatched, { diffOk: nowIso() }) })); drawOver(); } })));
      }
      if (!o.reviewLines.length && !o.reviewTx.length) body.append(empty('確認が必要なものはありません', ''));
    }
    overBox.append(section('照合状況', null, tabs, body));
  }
  function unmatch(id) {
    const t = Store.st.tx.get(id); if (!t || !t.cardMatched) return;
    const fp = t.cardMatched.fp;
    Store.put('tx', Fin.revert(t, t.cardMatched.before || {}));
    if (fp) { const fps = Object.assign({}, Store.st.settings.cardFps || {}); delete fps[fp]; Store.saveSettings({ cardFps: fps }); }
    toast('照合を解除しました（明細をもう一度取り込むと照合し直せます）', 'ok'); refresh();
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
        input.addEventListener('input', () => { CardUI.draft.set(t.id, input.value); showRate(); updCount(); });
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
    CardUI.imp = Object.assign({ lines, sel: new Map(), at: nowIso() }, meta);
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
      CardUI.imp = Object.assign({ wb, file: files[0].name, src: 'file', sheet: wb.SheetNames[0], sel: new Map() }, meta());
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
    impBox.append(section('カード明細の取り込みと照合', null, focusNote,
      h('p', { class: 'note', text: '取り込んだ明細は登録済みの支出・領収書と自動で照合し、外貨の支出には実際の円の請求額（手数料込み）を反映します。反映する前に、利用日・店名・金額を一覧で確認できます。同じ利用を二重に登録することはありません。明細の下4桁が登録したカードと一致すれば、そのカードの明細として扱います。' }),
      cardPick ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'どのカードの明細ですか' }), cardPick) : null,
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: cardPick ? '支払い方法（新規登録するときの区分）' : 'どのカードの明細ですか' }), methodPick),
      srcBox,
      st ? h('div', { class: 'btn-row' },
        btn('ChatGPTの回答を取り込む', { cls: 'sm', id: 'ci-json', onclick: () => openStatementAnswer(meta()) }),
        btn('やめる', { cls: 'sm', onclick: () => { CardUI.imp = null; CardSession.clear(); refresh(); } })) : null,
      st ? h('p', { class: 'note', text: '取り込み中: ' + st.file + (st.card && cardById(st.card) ? '（' + cardById(st.card).name + '）' : '') }) : null));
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
    const R = st.results || [];
    const by = k => R.filter(r => r.status === k);
    const matched = by('matched'), cands = by('cands'), none = by('none'), done = by('done'), refund = by('refund');
    const res = h('div', { class: 'stack', id: 'ci-results' });
    impBox.append(res);
    res.append(h('div', { class: 'stats', id: 'ci-stats' }, stat('一致', matched.length + '件', { tone: 'ok' }), stat('候補あり', cands.length + '件', { tone: cands.length ? 'warn' : '' }), stat('該当なし', none.length + '件'), CardUI.focus ? stat('対象外', by('outside').length + '件') : null, stat('取り込み済み', done.length + '件', { sub: '前回までに反映済み（重複しません）' })));
    const tx = id => Store.st.tx.get(id);
    const save = () => CardSession.save(st);
    /* 比較しやすい1行: 利用日 | 店名 | 金額 | 逆算レート。外貨の候補は「カード請求額 ÷ 現地金額」の逆算レートと、利用日ごろの参考レートとの差を表示 */
    const rateCell = c => {
      if (!c || !c.rate) return h('span', { class: 'cm-rate' }, '—');
      const rc = c.rc;
      return h('span', { class: 'cm-rate ' + (rc ? rc.cls : ''), title: rc ? '参考 ' + rc.ref + '円（' + (rc.src === 'data' ? '利用日ごろのレート' : rc.src === 'hint' ? '端末の直近のレート' : '目安') + '）' : '' },
        c.rate.toFixed(2) + '円', rc ? h('small', { text: '参考' + (rc.src === 'builtin' ? '≈' : ' ') + fmtRate(rc.ref) + ' ' + (rc.pct > 0 ? '+' : '') + rc.pct + '%' }) : null);
    };
    const fmtRate = v => v >= 10 ? v.toFixed(2) : v >= 1 ? v.toFixed(3) : String(v);
    const tags = (r, c, t) => {
      const out = [];
      if (c && r.best === c.id && r.status !== 'matched') out.push(pill('最有力', 'ok'));
      if (t && Fin.locked(t)) out.push(pill('申請済み: 金額は変えず要確認へ', 'warn'));
      if (c && c.how === 'payee') out.push(pill('店名と日付だけで推定', 'warn'));
      if (c && c.off) out.push(pill('レートが不自然', 'warn'));
      if (t && t.cur === 'JPY' && c && c.diff) out.push(pill('差 ' + (c.diff > 0 ? '+' : '−') + yen(Math.abs(c.diff)), 'warn'));
      return out.length ? h('span', { class: 'cm-tags' }, out) : null;
    };
    const txRowCells = (t, c, r) => [
      h('span', { class: 'cm-date', text: shortDate(t.date) }),
      h('span', { class: 'cm-store', text: t.payee || '（支払先未入力）', title: t.payee || '' }),
      h('span', { class: 'cm-amt' }, t.cur !== 'JPY' ? money(t.amount, t.cur) : yen(Calc.eff(t)), t.cur !== 'JPY' ? h('small', { text: t.billed > 0 ? '確定 ' + yen(t.billed) : t.jpy > 0 ? '暫定 ' + yen(t.jpy) : 'レート未確定' }) : null),
      rateCell(c), tags(r, c, t)];
    const lineHead = l => h('div', { class: 'ci-line cm-head' },
      h('span', { class: 'cm-date', text: shortDate(l.date) }), h('b', { class: 'cm-store', text: l.payee || '（店名なし）', title: l.payee || '' }),
      h('span', { class: 'ci-amt cm-amt', text: yen(l.amount) }),
      l.foreign || l.fee || l.post ? h('span', { class: 'cm-sub', text: [l.foreign ? money(l.foreign, l.cur || '外貨') : '', l.fee ? '手数料 ' + yen(l.fee) + ' 込み' : '', l.post ? '記載日 ' + shortDate(l.post) : ''].filter(Boolean).join(' · ') }) : null);
    const colHead = () => h('div', { class: 'cm-colh', 'aria-hidden': 'true' }, h('span'), h('span', { text: '利用日' }), h('span', { text: '店名（領収書）' }), h('span', { text: '金額' }), h('span', { text: '逆算レート' }));
    // 選んだ支出は、ほかの明細では選べないようにする（同じ領収書を複数の明細に紐付けない）
    const syncTaken = () => {
      const owner = new Map();
      for (const [k, v] of st.sel) if (v && v !== 'new' && v !== 'skip' && !String(v).startsWith('refund:')) owner.set(v, k);
      for (const el of res.querySelectorAll('input[data-tx]')) {
        const o = owner.get(el.dataset.tx), taken = o != null && String(o) !== el.dataset.line;
        el.disabled = taken; el.closest('.cm-row').classList.toggle('taken', taken);
        el.closest('.cm-row').title = taken ? 'ほかの明細で選択中' : '';
      }
    };
    const choose = (idx, v) => { st.sel.set(idx, v); save(); syncTaken(); };
    const radioRow = (r, c, name, value, idPrefix) => {
      const t = tx(c.id); if (!t) return null;
      return h('label', { class: 'cm-row' + (r.best === c.id ? ' best' : '') + (c.off ? ' off' : ''), 'data-cand': c.id },
        h('input', { type: 'radio', name, id: idPrefix + r.line.idx + '-' + c.id, 'data-tx': c.id, 'data-line': r.line.idx, checked: st.sel.get(r.line.idx) === value, onchange: () => choose(r.line.idx, value) }), ...txRowCells(t, c, r));
    };
    const optRow = (r, name, value, text, id) => h('label', { class: 'cm-row opt' }, h('input', Object.assign({ type: 'radio', name, checked: (st.sel.get(r.line.idx) || null) === value, onchange: () => choose(r.line.idx, value) }, id ? { id } : {})), h('span', { text }));

    if (matched.length) res.append(section('確実な一致 ' + matched.length + '件', null, colHead(), h('div', { class: 'stack cm-list' }, matched.map(r => {
      const c = r.cands.find(x => x.id === r.pick) || r.cands[0], t = tx(r.pick); if (!t) return null;
      if (!st.sel.has(r.line.idx)) st.sel.set(r.line.idx, r.pick);
      return h('div', { class: 'cm-line', 'data-line': r.line.idx }, lineHead(r.line),
        h('label', { class: 'cm-row' }, h('input', { type: 'checkbox', class: 'chk', id: 'ci-ok-' + r.line.idx, 'data-tx': r.pick, 'data-line': r.line.idx, checked: st.sel.get(r.line.idx) === r.pick, onchange: e => choose(r.line.idx, e.target.checked ? r.pick : null) }), ...txRowCells(t, c, r)));
    })), h('div', { class: 'btn-row' }, btn('確実な一致だけをまとめて確定（' + matched.filter(r => !Fin.locked(tx(r.pick))).length + '件）', { cls: 'sm', id: 'ci-apply-sure', onclick: () => applyImport('sure') }))));
    if (cands.length) res.append(section('確認が必要 ' + cands.length + '件', null,
      h('p', { class: 'note', text: '一致する可能性が高い順。「最有力」を選んだ状態にしてあります。レートが不自然な候補は隠しています。' }),
      // まとめて選ぶ: 全行を最有力に（ほかの明細で選んだ支出は除く）／全行をあとで決める
      h('div', { class: 'btn-row' },
        btn('すべて最有力にする', { cls: 'sm', id: 'ci-all-best', onclick: () => { const used = new Set([...st.sel.values()]); cands.forEach(r => { if (r.best && (st.sel.get(r.line.idx) === r.best || !used.has(r.best))) { st.sel.set(r.line.idx, r.best); used.add(r.best); } }); save(); drawImport(); } }),
        btn('すべてあとで決める', { cls: 'sm', id: 'ci-all-later', onclick: () => { cands.forEach(r => st.sel.set(r.line.idx, null)); save(); drawImport(); } })),
      colHead(),
      h('div', { class: 'stack cm-list' }, cands.map(r => {
        // 最有力の候補を初期選択（ほかの明細で選ばれていなければ）
        if (!st.sel.has(r.line.idx) && r.best && ![...st.sel.values()].includes(r.best)) st.sel.set(r.line.idx, r.best);
        const name = 'ci-c-' + r.line.idx;
        return h('div', { class: 'cm-line ci-card', 'data-line': r.line.idx }, lineHead(r.line),
          ...r.cands.slice(0, 5).map(c => radioRow(r, c, name, c.id, 'ci-c-')),
          r.hidden.length ? h('details', { class: 'cm-hidden' }, h('summary', { text: 'レートが合わない候補 ' + r.hidden.length + '件' }), ...r.hidden.slice(0, 5).map(c => radioRow(r, c, name, c.id, 'ci-c-'))) : null,
          optRow(r, name, null, 'あとで決める'), optRow(r, name, 'new', '別の支出として登録'), optRow(r, name, 'skip', '対象外（個人の利用など・登録しない）', 'ci-skip-' + r.line.idx));
      }))));
    if (none.length) {
      const all = h('input', { type: 'checkbox', id: 'ci-new-all', checked: none.every(r => st.sel.get(r.line.idx) === 'new'), onchange: e => { none.forEach(r => st.sel.set(r.line.idx, e.target.checked ? 'new' : null)); save(); drawImport(); } });
      res.append(section('明細だけにある利用 ' + none.length + '件', h('label', { class: 'check sm' }, all, h('span', { text: 'すべて登録' })),
        h('p', { class: 'note', text: 'チェックすると「' + st.method + '」の支出として登録します（あとで撮影した領収書は自動で紐付けます）。' }),
        h('div', { class: 'stack cm-list' }, none.map(r => h('div', { class: 'cm-line', 'data-line': r.line.idx }, h('label', { class: 'cm-row opt' }, h('input', { type: 'checkbox', class: 'chk', id: 'ci-new-' + r.line.idx, checked: st.sel.get(r.line.idx) === 'new', onchange: e => { st.sel.set(r.line.idx, e.target.checked ? 'new' : null); save(); drawImport(); } }),
          lineHead(r.line)),
          // 個人の利用など、経費として登録しない行。反映すると「処理済み」として覚え、次に同じ明細を取り込んでも出さない
          h('button', { type: 'button', class: 'btn sm' + (st.sel.get(r.line.idx) === 'skip' ? ' on' : ''), id: 'ci-skip-' + r.line.idx, 'aria-pressed': String(st.sel.get(r.line.idx) === 'skip'), text: st.sel.get(r.line.idx) === 'skip' ? '対象外にする（選択中・押すと戻す）' : '対象外（個人の利用など）', onclick: () => { st.sel.set(r.line.idx, st.sel.get(r.line.idx) === 'skip' ? null : 'skip'); save(); drawImport(); } }), r.hidden.length ? h('details', { class: 'cm-hidden' }, h('summary', { text: 'レートが合わない候補 ' + r.hidden.length + '件' }), colHead(), ...r.hidden.slice(0, 5).map(c => radioRow(r, c, 'ci-h-' + r.line.idx, c.id, 'ci-c-'))) : null)))));
    }
    if (refund.length) res.append(section('返金・取消 ' + refund.length + '件', null, h('p', { class: 'note', text: '元の支出を選ぶと、返金額を実際の支払額から差し引きます（元の金額は変えません）。' }),
      h('div', { class: 'stack cm-list' }, refund.map(r => (
        // 元の支出がはっきりしていれば（候補が1件、または金額が全額一致で次の候補より明らかに点数が高い）初期選択する。反映前の確認画面で件数を示す
        r.cands.length && (r.cands.length === 1 || (r.cands[0].full && r.cands[0].score - r.cands[1].score >= 20)) && !st.sel.has(r.line.idx) && ![...st.sel.values()].includes('refund:' + r.cands[0].id) && st.sel.set(r.line.idx, 'refund:' + r.cands[0].id),
        h('div', { class: 'cm-line ci-card', 'data-line': r.line.idx }, lineHead(r.line),
        ...r.cands.slice(0, 4).map(c => { const t = tx(c.id); return t ? h('label', { class: 'cm-row' }, h('input', { type: 'radio', name: 'ci-r-' + r.line.idx, id: 'ci-r-' + r.line.idx + '-' + c.id, checked: st.sel.get(r.line.idx) === 'refund:' + c.id, onchange: () => choose(r.line.idx, 'refund:' + c.id) }), ...txRowCells(t, null, r).slice(0, 3), h('span', { class: 'cm-rate', text: c.full ? '全額' : '一部' })) : null; }),
        optRow(r, 'ci-r-' + r.line.idx, null, r.cands.length ? '反映しない' : '元の支出が見つかりません（反映しない）')))))));
    const dups = done.filter(r => r.dupOf);
    if (dups.length) res.append(h('p', { class: 'note', id: 'ci-dups', text: '別の形式（CSV・ChatGPT など）で取り込み済みの同じ利用 ' + dups.length + '件は対象外にしました。' }));
    syncTaken();
    res.append(h('div', { class: 'btn-row' }, btn('選んだ内容を反映する', { cls: 'primary big', id: 'ci-apply', onclick: () => applyImport() })));
  }
  function loadSheet() {
    const st = CardUI.imp;
    st.rows = IO.sheetRows(st.wb, st.sheet); st.header = Fin.guessStmtHeader(st.rows); st.map = Fin.guessStmtMap((st.rows[st.header] || []).map(String));
    parseLines();
  }
  function parseLines() {
    const st = CardUI.imp; st.sel = new Map();
    st.lines = st.map.date == null || st.map.amount == null ? [] : Fin.parseStatement(st.rows, st.header, st.map);
    runMatch();
  }
  function runMatch() {
    const st = CardUI.imp; if (!st) return;
    const opts = cardMatchOpts(st.card);
    st.results = Fin.matchStatement(st.lines || [], Store.txs(), Store.st.settings.cardFps || {}, CardUI.focus ? Object.assign({}, opts, { only: CardUI.focus }) : opts);
    if (CardUI.focus) {
      // 選んだ取引に候補が無い行のうち、選んでいない取引に当たりそうな行は「対象外」にする（明細だけの利用として新規登録し、二重計上しないため）
      const full = Fin.matchStatement(st.lines || [], Store.txs(), Store.st.settings.cardFps || {}, opts);
      st.results.forEach((r, i) => { const f = full[i]; if (r.status === 'none' && f && (f.status !== 'none' || f.cands.length)) r.status = 'outside'; });
    }
    // 保存してあった選択のうち、もう使えないもの（照合済みになった取引など）は外す
    for (const [k, v] of [...st.sel]) { const r = st.results.find(x => x.line.idx === k); if (!r || r.status === 'done' || (v && v !== 'new' && v !== 'skip' && !String(v).startsWith('refund:') && !r.cands.some(c => c.id === v))) st.sel.delete(k); }
  }
  async function applyImport(only) {
    const st = CardUI.imp; if (!st) return;
    // 確実な一致の一括確定: 申請済み・精算済みの支出は対象外（要確認で本人が決める）
    if (only === 'sure') { st.sel = new Map(st.results.filter(r => r.status === 'matched' && !Fin.locked(Store.st.tx.get(r.pick))).map(r => [r.line.idx, r.pick])); }
    // 「新規の支出としてまとめて登録」は新規の行だけ（画面で選んである照合の行は反映しない）
    if (only === 'new') { st.sel = new Map([...st.sel].filter(([, v]) => v === 'new')); }
    const chosen = st.results.filter(r => st.sel.get(r.line.idx) && r.status !== 'done');
    if (!chosen.length) { toast('反映する行がありません', 'err'); return; }
    const nNew = chosen.filter(r => st.sel.get(r.line.idx) === 'new').length, nSkip = chosen.filter(r => st.sel.get(r.line.idx) === 'skip').length, nRef = chosen.filter(r => String(st.sel.get(r.line.idx)).startsWith('refund:')).length;
    if (!(await confirmDlg(chosen.length + '件を反映しますか？', { detail: '照合 ' + (chosen.length - nNew - nRef - nSkip) + '件・新規登録 ' + nNew + '件' + (nRef ? '・返金 ' + nRef + '件' : '') + (nSkip ? '・対象外 ' + nSkip + '件（登録しない）' : '') + '。あとから「取り消す」で元に戻せます。', ok: '反映する' }))) return;
    const impId = uid('m'), at = nowIso();
    const card = cardById(st.card);
    const plan = Fin.buildApply(st.results.filter(r => r.status !== 'done'), st.sel, id => Store.st.tx.get(id), { at, impId, method: st.method, card, newId: i => uid('t') + 'c' + i,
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
    const appliedLines = [...lineOf.values()].filter(l => usedFps.has(l.fp)).map(l => ({ date: l.date, payee: l.payee, amount: l.amount, foreign: l.foreign || 0, card4: l.card4 || undefined }));
    const nReview = plan.updates.filter(u => u.review).length;
    Store.put('misc', { id: impId, _t: 'cardimp', file: st.file, src: st.src || 'file', method: st.method, card: st.card || undefined, at, matched: plan.updates.length, nNew: plan.creates.length, nSkip: nSkip || undefined, changes: plan.updates.map(u => ({ id: u.id, before: u.before })), fps: plan.fps, lines: appliedLines });
    // 決めなかった行は、取り込み途中として残す（あとで続きから照合できる）
    const rest = (st.lines || []).filter(l => !usedFps.has(l.fp));
    const restOpen = st.results.filter(r => !usedFps.has(r.line.fp) && r.status !== 'done').length;
    if (restOpen) { st.lines = rest; st.sel = new Map(); st.wb = null; runMatch(); CardSession.save(st); }
    else { CardUI.imp = null; CardSession.clear(); }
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
      h('button', { type: 'button', class: 'ci-tray-del', id: 'ci-tray-del-' + i, 'aria-label': '削除', text: '×', onclick: () => { const r = CardUI.tray.splice(i, 1)[0]; if (r && r.url) URL.revokeObjectURL(r.url); drawTray(); } })))));
    const local = trayLocalLines();
    el.append(h('div', { class: 'btn-row' },
      btn('ChatGPTで読み取る', { cls: 'primary', id: 'ci-tray-send', icon: 'spark', onclick: () => openStatementAi(CardUI.tray.slice(), CardUI.meta()) }),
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
  function clearTray() { for (const x of CardUI.tray) if (x.url) URL.revokeObjectURL(x.url); CardUI.tray = []; }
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
    if (z) { z.classList.add('hint'); z.focus(); }
  }
  /* PDF: 文字のデータがあれば抜き出す（日本語の文字の対応表 cMap を使う）。無ければページを画像にする。
     画像にした場合は、文字のあるはずの場所に何も描かれていないページ（日本語の文字が欠ける）を見つける */
  const CMAP = { cMapUrl: 'vendor/pdf-cmaps/', cMapPacked: true };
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
    const body = h('div', { class: 'stack', id: 'ci-ai-send' },
      h('p', { text: '明細（' + what + '）を ChatGPT で読み取ります（依頼ID ' + id + '）。あなたの操作で ChatGPT にだけ送られます。' }),
      inkBad ? h('p', { class: 'note warn-note', id: 'ci-ai-ink', text: 'PDF を画像にすると文字が欠けるページがあります。「元のPDFをそのまま共有」を使ってください。' }) : null,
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
    const s = Sheet.open({ title: 'カード明細を ChatGPT で読み取る', body, footer });
    clearTray(); drawTray();
  }
  /* カード利用明細の回答（JSON）を取り込む。成功なら null、失敗なら理由を返す。
     領収書の回答（kind: receipts・バッチ K…）が貼り付けられたら、領収書の取り込みへ回す（どちらの画面から貼り付けても正しく処理する） */
  function importStatementText(text, m, onOk) {
    const kind = AiPrompt.classifyAnswer(text);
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
    const ta = h('textarea', { id: 'ci-ai-answer', class: 'inp', rows: 6, placeholder: 'ここに ChatGPT の回答（JSON）を貼り付け' });
    const err = h('p', { class: 'note warn-note', hidden: true, id: 'ci-ai-err' });
    const run = text => { const e = importStatementText(text, m, () => s.close()); if (e) { err.textContent = e; err.hidden = false; } };
    const body = h('div', { class: 'stack' },
      h('p', { text: 'ChatGPT の回答をコピーしてから押してください（ChatGPT 以外で作った同じ形の JSON も取り込めます。領収書の回答を貼り付けた場合は、領収書として取り込みます）。' }),
      btn('コピーした回答を取り込む', { cls: 'primary big', id: 'ci-ai-paste', icon: 'spark', onclick: async () => {
        try { const t = await navigator.clipboard.readText(); if (t && t.trim()) return run(t); } catch (e) { /* 貼り付け欄を使う */ }
        err.textContent = 'クリップボードを読めませんでした。下の欄に貼り付けて「取り込む」を押してください。'; err.hidden = false; ta.focus();
      } }),
      field('または、ここに貼り付け', ta), err);
    const footer = h('div', { class: 'btn-row' }, btn('取り込む', { cls: 'primary', id: 'ci-ai-import', onclick: () => run(ta.value) }));
    const s = Sheet.open({ title: 'カード明細（ChatGPTの回答）を取り込む', body, footer });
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

  root.append(overBox, cardsBox, impBox, billedBox, histBox);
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
  const st = { scope: init.scope || 'trip', id: init.id || '', from: '', to: '', burdens: new Set(init.burdens || ['adv_company']), tplId: S.lastSettleTpl && tpls.find(t => t.id === S.lastSettleTpl) ? S.lastSettleTpl : tpls[0].id, mark: false };
  const body = h('div', { class: 'form' }), preview = h('div', { class: 'stack', id: 'se-preview' });
  const optsFor = scope => scope === 'trip' ? Store.all('trip').sort((a, b) => (b.start || '').localeCompare(a.start || '')).map(t => [t.id, t.name + (t.start ? '（' + fmtDate(t.start) + '〜）' : '')])
    : scope === 'proj' ? Store.all('proj').map(p => [p.id, p.name]) : Store.all('batch').filter(b => b.status !== 'settled').sort((a, b) => (b.filedDate || '').localeCompare(a.filedDate || '')).map(b => [b.id, b.title + '（' + SETTLE_LABEL[b.status] + '）']);
  const compute = () => {
    const batchById = id => Store.st.misc.get(id);
    let src = [], own = null, scopeLabel = '';
    if (st.scope === 'batch') { const b = batchById(st.id); if (b) { own = b.id; src = b.txIds.map(id => Store.st.tx.get(id)).filter(t => t && !t.del); scopeLabel = '申請: ' + b.title; } }
    else { const key = st.scope === 'trip' ? 'tripId' : 'projId', m = misc(st.id); src = st.id ? Store.txs().filter(t => t[key] === st.id) : []; scopeLabel = m ? (st.scope === 'trip' ? '遠征: ' : 'プロジェクト: ') + m.name : ''; }
    const cand = src.filter(t => t.kind === 'exp' && Calc.isAdv(t) && (st.scope === 'batch' || st.burdens.has(t.burden)) && (!st.from || (t.date || '') >= st.from) && (!st.to || (t.date || '') <= st.to));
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
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: '対象の負担区分' }), chk('adv_company', '会社への立替'), chk('adv_other', 'その他団体への立替')));
    body.append(h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'テンプレート（提出先）' }), tplPick, h('span', { class: 'field-hint' }, 'テンプレートは「設定」で追加・変更できます。 ', h('a', { href: '#config', class: 'link', text: '設定を開く' }))));
    if (st.scope !== 'batch') body.append(h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'se-mark', checked: st.mark, onchange: e => { st.mark = e.target.checked; } }), h('span', { text: '出力した取引をまとめて「申請済み」にする（二重申請の防止）' })));
    body.append(preview);
    drawPreview();
  };
  const drawPreview = () => {
    clear(preview);
    const { ok, ng } = compute(), tpl = tpls.find(t => t.id === st.tplId) || tpls[0];
    preview.append(h('div', { class: 'stats' }, stat('出力する件数', ok.length + '件'), stat('合計金額', yen(sum(ok, Calc.eff))), stat('対象外', ng.length + '件', { tone: ng.length ? 'warn' : '', sub: '精算済み・他の申請に含まれる取引' })),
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
  const persist = msg => { Store.saveSettings({ settleTemplates: list }); toast(msg || 'テンプレートを保存しました', 'ok'); };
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
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'tpl-fx', checked: t.includeForeign !== false, onchange: e => { t.includeForeign = e.target.checked; } }), h('span', { text: '外貨の列（通貨・外貨金額・レート・カード請求額）を含める' })),
      field('備考（サマリーに記載）', notes));
    const cols = h('div', { class: 'list-ed', id: 'tpl-cols' });
    t.columns.forEach((c, i) => {
      const lab = h('input', { class: 'inp', type: 'text', value: c.label || Fin.FIELD_LABEL[c.key], 'aria-label': '列名', oninput: e => { c.label = e.target.value; } });
      const mv = d => { const j = i + d; if (j < 0 || j >= t.columns.length) return; [t.columns[i], t.columns[j]] = [t.columns[j], t.columns[i]]; draw(); };
      cols.append(h('div', { class: 'list-ed-row', 'data-key': c.key }, h('small', { class: 'muted tpl-key', text: Fin.FIELD_LABEL[c.key] }), lab,
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '上へ', disabled: i === 0, onclick: () => mv(-1) }, icon('inc', 18)),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '下へ', disabled: i === t.columns.length - 1, onclick: () => mv(1) }, icon('exp', 18)),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '列を削除', onclick: () => { t.columns.splice(i, 1); draw(); } }, icon('x', 18))));
    });
    const rest = Fin.FIELDS.filter(f => !t.columns.some(c => c.key === f[0]));
    const addSel = sel('tpl-add-col', rest.length ? rest.map(f => [f[0], f[1]]) : [['', '（追加できる列はありません）']], rest.length ? rest[0][0] : '');
    box.append(h('div', { class: 'field' }, h('span', { class: 'field-label', text: '列（上から順に出力）' }), cols,
      h('div', { class: 'btn-row' }, addSel, btn('列を追加', { cls: 'sm', icon: 'plus', id: 'tpl-add-col-btn', disabled: !rest.length, onclick: () => { if (!addSel.value) return; t.columns.push({ key: addSel.value, label: Fin.FIELD_LABEL[addSel.value] }); draw(); } }))));
    box.append(h('div', { class: 'btn-row' },
      btn('保存', { cls: 'sm primary', id: 'tpl-save', onclick: () => { if (!t.name.trim()) { toast('名称を入力してください', 'err'); return; } if (!t.columns.length) { toast('列を1つ以上選んでください', 'err'); return; } persist(); draw(); } }),
      btn('複製', { cls: 'sm', id: 'tpl-dup', onclick: () => { const c = JSON.parse(JSON.stringify(t)); c.id = uid('tpl'); c.name = t.name + ' のコピー'; list.push(c); cur = TplUI.cur = list.length - 1; persist('複製しました'); draw(); } }),
      btn('新規', { cls: 'sm', icon: 'plus', id: 'tpl-new', onclick: () => { const c = JSON.parse(JSON.stringify(Fin.BUILTIN_TEMPLATES[0])); c.id = uid('tpl'); c.name = '新しいテンプレート'; list.push(c); cur = TplUI.cur = list.length - 1; draw(); } }),
      btn('削除', { cls: 'sm danger-text', id: 'tpl-del', disabled: list.length < 2, onclick: async () => { if (list.length < 2) return; if (!(await confirmDlg('テンプレート「' + t.name + '」を削除しますか？', { ok: '削除', danger: true }))) return; list.splice(cur, 1); cur = TplUI.cur = 0; persist('削除しました'); draw(); } })));
  };
  draw();
  return h('details', { class: 'more', id: 'tpl-section', open: TplUI.open, ontoggle: e => { TplUI.open = e.target.open; } }, h('summary', { text: '精算書のテンプレート（提出先ごと・' + list.length + '）' }),
    h('p', { class: 'note', text: '「経費精算」「遠征」「プロジェクト」の「精算書を作成」で使う出力形式です。提出先ごとに列・順番・列名・日付の書式を変えられます。' }), box);
}

/* ================= 設定: 勘定科目（会計ソフト向け仕訳CSV） ================= */
function accountMapSection() {
  const S = Store.st.settings, acc = Fin.accounts(S), saved = S.accountMap || {};
  const expIn = S.expCats.map(c => [c.name, inp('', 'text', acc.exp[c.name] || '', { placeholder: acc.expDefault, 'aria-label': c.name + ' の勘定科目', class: 'inp acc-in', 'data-cat': c.name })]);
  const incIn = S.incCats.filter(c => c.cls !== 'salary').map(c => [c.name, inp('', 'text', acc.inc[c.name] || '', { placeholder: acc.incDefault, 'aria-label': c.name + ' の勘定科目', class: 'inp acc-in', 'data-cat': c.name })]);
  const one = (id, v, ph) => inp(id, 'text', v, { placeholder: ph });
  const expCredit = one('acc-exp-credit', acc.expCredit, '事業主借'), incDebit = one('acc-inc-debit', acc.incDebit, '事業主貸'), taxClass = one('acc-tax', acc.taxClass, '（空欄）');
  const row = ([n, i]) => h('div', { class: 'list-ed-row' }, h('span', { class: 'acc-name', text: n }), i);
  return h('details', { class: 'more', id: 'acc-section', open: TplUI.accOpen, ontoggle: e => { TplUI.accOpen = e.target.open; } }, h('summary', { text: '勘定科目の対応（会計ソフト向けの仕訳CSV）' }),
    h('p', { class: 'note', text: '確定申告画面の「仕訳CSV」で使う勘定科目です。初期値は一般的な例で、税務上の扱いをアプリが判断するものではありません。最終判断はご本人・税理士が行ってください。' }),
    h('div', { class: 'list-ed' }, h('b', { text: '支出カテゴリー → 借方の勘定科目' }), expIn.map(row), h('b', { text: '収入カテゴリー → 貸方の勘定科目' }), incIn.map(row)),
    h('div', { class: 'grid2' }, field('支出の貸方（支払元）', expCredit), field('収入の借方（入金先）', incDebit)), field('税区分（全行に出力・任意）', taxClass),
    btn('勘定科目を保存', { cls: 'sm primary', id: 'acc-save', onclick: () => {
      const exp = Object.assign({}, saved.exp || {}), inc = Object.assign({}, saved.inc || {});
      expIn.forEach(([n, i]) => { exp[n] = i.value.trim(); }); incIn.forEach(([n, i]) => { inc[n] = i.value.trim(); });
      Store.saveSettings({ accountMap: Object.assign({}, saved, { exp, inc, expCredit: expCredit.value.trim(), incDebit: incDebit.value.trim(), taxClass: taxClass.value.trim() }) });
      toast('勘定科目を保存しました', 'ok');
    } }));
}
