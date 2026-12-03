/* views3.js — カード確定請求額の一括修正 / カード明細の取り込み・照合 / 精算書の作成 / 精算書テンプレート・勘定科目の設定
   計算・照合は finance.js（Fin）。ここは画面と保存だけ。 */
'use strict';

/* ================= カード請求額 ================= */
const CardUI = { draft: new Map(), imp: null };
const cardMethods = () => { const m = (Store.st.settings.methods || []).filter(x => /カード|クレジット/i.test(x)); return m.length ? m : ['クレジットカード']; };

App.views.card = root => {
  const billedBox = h('div', { class: 'stack' }), impBox = h('div', { class: 'stack' }), histBox = h('div');
  const refresh = () => {
    // 入力中に他の保存で再描画されて、入力途中の値やカーソル位置を失わないようにする
    if (document.activeElement && root.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    drawBilled(); drawImport(); drawHist();
  };

  /* ---- 1. 確定請求額の一括入力 ---- */
  function drawBilled() {
    clear(billedBox);
    const list = Fin.billedTargets(Store.txs());
    const sec = section('確定請求額の一括入力（' + list.length + '件）', null,
      h('p', { class: 'note', text: '外貨でカード払いした支出のうち、カード会社の確定請求額（円）が未入力のものです。利用明細を見ながら金額を入力して「まとめて保存」を押すと、日本円換算額と為替レートが確定額に置き換わります（外貨の金額はそのまま残ります）。' }));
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
    drawBilled();
  }

  /* ---- 2. カード明細の取り込み・照合 ---- */
  function drawImport() {
    clear(impBox);
    const st = CardUI.imp;
    const methods = cardMethods();
    const methodPick = pickGrid('ci-method', methods.map(m => [m, m]), (st && st.method) || methods[0], { onChange: v => { if (CardUI.imp) CardUI.imp.method = v; else CardUI.method = v; } });
    if (!st && CardUI.method) methodPick.set(CardUI.method);
    impBox.append(section('カード明細（CSV・Excel）の取り込みと照合', null,
      h('p', { class: 'note', text: 'カード会社のサイトから保存した利用明細（CSV・Excel。Shift_JIS も可）を読み込み、登録済みの支出と照合します。外貨の支出には確定請求額を反映し、円の支出は「照合済み」の印を付けます（円の金額は変更しません）。明細にしかない利用は、選んで支出として登録できます。ファイルが外部に送信されることはありません。' }),
      field('どのカードの明細ですか', methodPick),
      h('div', { class: 'btn-row' }, btn('明細ファイルを選択（.csv / .xlsx）', { icon: 'up', cls: 'primary', id: 'ci-pick', onclick: async () => {
        const files = await pickFile('.csv,.tsv,.txt,.xlsx,.xls'); if (!files.length) return;
        let wb; try { wb = await IO.readFile(files[0]); } catch (e) { toast('ファイルを読み込めませんでした', 'err'); return; }
        CardUI.imp = { wb, file: files[0].name, sheet: wb.SheetNames[0], method: methodPick.value || methods[0], sel: new Map() };
        loadSheet(); drawImport();
      } }), st ? btn('やめる', { cls: 'sm', onclick: () => { CardUI.imp = null; drawImport(); } }) : null),
      st ? h('p', { class: 'note', text: '選択中: ' + st.file }) : null));
    if (!st) return;
    const headers = (st.rows[st.header] || []).map(x => String(x));
    const colOpts = [['', '（使わない）'], ...headers.map((hd, i) => [String(i), (hd || '列' + (i + 1)) + '　例: ' + String((st.rows[st.header + 1] || [])[i] ?? '').slice(0, 14)])];
    const sheetSel = sel('ci-sheet', st.wb.SheetNames, st.sheet); sheetSel.addEventListener('change', () => { st.sheet = sheetSel.value; loadSheet(); drawImport(); });
    const hdr = inp('ci-header', 'number', st.header + 1, { min: 1, max: st.rows.length }); hdr.addEventListener('change', () => { st.header = Math.max(0, Math.round(num(hdr.value)) - 1); st.map = Fin.guessStmtMap((st.rows[st.header] || []).map(String)); runMatch(); drawImport(); });
    impBox.append(h('details', { class: 'more', open: st.map.date == null || st.map.amount == null || st.map.payee == null }, h('summary', { text: '列の対応付け（自動で推定済み。違っていれば選び直してください）' }),
      h('div', { class: 'grid2' }, field('シート', sheetSel), field('見出しがある行番号', hdr)),
      h('div', { class: 'filter-grid' }, Fin.STMT_TARGETS.map(([key, label]) => { const s = sel('ci-map-' + key, colOpts, st.map[key] != null ? String(st.map[key]) : ''); s.addEventListener('change', () => { if (s.value === '') delete st.map[key]; else st.map[key] = +s.value; runMatch(); drawImport(); }); return field(label, s); }))));
    if (st.map.date == null || st.map.amount == null) { impBox.append(h('p', { class: 'note warn-note', text: '利用日と利用金額の列を指定してください。' })); return; }
    const R = st.results || [];
    const by = k => R.filter(r => r.status === k);
    const matched = by('matched'), cands = by('cands'), none = by('none'), done = by('done'), refund = by('refund');
    impBox.append(h('div', { class: 'stats', id: 'ci-stats' }, stat('一致', matched.length + '件', { tone: 'ok' }), stat('候補あり', cands.length + '件', { tone: cands.length ? 'warn' : '' }), stat('該当なし', none.length + '件'), stat('取り込み済み', done.length + '件', { sub: '前回までに反映済み（重複しません）' })));
    const tx = id => Store.st.tx.get(id);
    const txLabel = t => fmtDate(t.date) + ' ' + (t.payee || '（支払先未入力）') + ' ' + (t.cur !== 'JPY' ? money(t.amount, t.cur) + '（暫定 ' + yen(t.jpy) + '）' : yen(Calc.eff(t)));
    const lineHead = l => h('div', { class: 'ci-line' }, h('b', { text: fmtDate(l.date) + ' ' + (l.payee || '（店名なし）') }), h('span', { class: 'ci-amt', text: yen(l.amount) + (l.foreign ? '（' + money(l.foreign, l.cur || '外貨') + '）' : '') }));
    const diffNote = (r, c) => { const t = tx(c.id); if (!t) return null; const fx = t.cur !== 'JPY' && !(t.billed > 0); if (fx) return h('small', { class: 'muted', text: '確定請求額 ' + yen(r.line.amount) + ' を反映（暫定 ' + yen(t.jpy) + '）' }); return c.diff ? pill('金額差 ' + (c.diff > 0 ? '+' : '−') + yen(Math.abs(c.diff)) + '（取引の金額は変更しません）', 'warn') : null; };
    if (matched.length) impBox.append(section('一致（自動で反映）', null, h('div', { class: 'tx-list' }, matched.map(r => {
      const c = r.cands[0], t = tx(r.pick); if (!t) return null;
      if (!st.sel.has(r.line.idx)) st.sel.set(r.line.idx, r.pick);
      return h('label', { class: 'ci-row', 'data-line': r.line.idx }, h('input', { type: 'checkbox', class: 'chk', id: 'ci-ok-' + r.line.idx, checked: st.sel.get(r.line.idx) === r.pick, onchange: e => { st.sel.set(r.line.idx, e.target.checked ? r.pick : null); } }),
        h('span', { class: 'ci-body' }, lineHead(r.line), h('small', { class: 'muted', text: '→ ' + txLabel(t) }), diffNote(r, c)));
    }))));
    if (cands.length) impBox.append(section('候補あり（選んで反映）', null, h('div', { class: 'stack' }, cands.map(r => h('div', { class: 'card ci-card', 'data-line': r.line.idx }, lineHead(r.line),
      h('div', { class: 'ci-cands', role: 'radiogroup' }, [...r.cands.slice(0, 4).map(c => { const t = tx(c.id); return t ? h('label', { class: 'check ci-cand' }, h('input', { type: 'radio', name: 'ci-c-' + r.line.idx, id: 'ci-c-' + r.line.idx + '-' + c.id, checked: st.sel.get(r.line.idx) === c.id, onchange: () => st.sel.set(r.line.idx, c.id) }), h('span', {}, txLabel(t), ' ', diffNote(r, c))) : null; }),
        h('label', { class: 'check ci-cand' }, h('input', { type: 'radio', name: 'ci-c-' + r.line.idx, checked: !st.sel.get(r.line.idx), onchange: () => st.sel.set(r.line.idx, null) }), h('span', { text: '反映しない' })),
        h('label', { class: 'check ci-cand' }, h('input', { type: 'radio', name: 'ci-c-' + r.line.idx, checked: st.sel.get(r.line.idx) === 'new', onchange: () => st.sel.set(r.line.idx, 'new') }), h('span', { text: '別の支出として登録' }))]))))));
    if (none.length) {
      const all = h('input', { type: 'checkbox', id: 'ci-new-all', checked: none.every(r => st.sel.get(r.line.idx) === 'new'), onchange: e => { none.forEach(r => st.sel.set(r.line.idx, e.target.checked ? 'new' : null)); drawImport(); } });
      impBox.append(section('該当なし（新規登録できます）', h('label', { class: 'check sm' }, all, h('span', { text: 'すべて登録' })),
        h('p', { class: 'note', text: '登録すると、支払い方法「' + st.method + '」・カテゴリー未設定・確定申告「要確認」の支出として追加されます（領収書は後から紐付けできます）。' }),
        h('div', { class: 'tx-list' }, none.map(r => h('label', { class: 'ci-row', 'data-line': r.line.idx }, h('input', { type: 'checkbox', class: 'chk', id: 'ci-new-' + r.line.idx, checked: st.sel.get(r.line.idx) === 'new', onchange: e => st.sel.set(r.line.idx, e.target.checked ? 'new' : null) }),
          h('span', { class: 'ci-body' }, lineHead(r.line), h('small', { class: 'muted', text: '支出として登録' })))))));
    }
    if (refund.length) impBox.append(h('p', { class: 'note', text: '返金・調整（マイナス金額）の行 ' + refund.length + '件は対象外です。必要に応じて手動で修正してください。' }));
    impBox.append(h('div', { class: 'btn-row' }, btn('選んだ内容を反映する', { cls: 'primary big', id: 'ci-apply', onclick: applyImport })));
  }
  function loadSheet() {
    const st = CardUI.imp;
    st.rows = IO.sheetRows(st.wb, st.sheet); st.header = Fin.guessStmtHeader(st.rows); st.map = Fin.guessStmtMap((st.rows[st.header] || []).map(String));
    runMatch();
  }
  function runMatch() {
    const st = CardUI.imp; st.sel = new Map();
    if (st.map.date == null || st.map.amount == null) { st.results = []; st.lines = []; return; }
    st.lines = Fin.parseStatement(st.rows, st.header, st.map);
    st.results = Fin.matchStatement(st.lines, Store.txs(), Store.st.settings.cardFps || {});
  }
  async function applyImport() {
    const st = CardUI.imp; if (!st) return;
    const chosen = st.results.filter(r => st.sel.get(r.line.idx));
    if (!chosen.length) { toast('反映する行がありません', 'err'); return; }
    const nNew = chosen.filter(r => st.sel.get(r.line.idx) === 'new').length;
    if (!(await confirmDlg(chosen.length + '件を反映しますか？', { detail: '照合 ' + (chosen.length - nNew) + '件・新規登録 ' + nNew + '件。あとから「取り消す」で元に戻せます。', ok: '反映する' }))) return;
    const impId = uid('m'), at = nowIso();
    const plan = Fin.buildApply(st.results, st.sel, id => Store.st.tx.get(id), { at, impId, method: st.method, newId: i => uid('t') + 'c' + i });
    plan.updates.forEach(u => Store.put('tx', u.after));
    plan.creates.forEach(t => Store.put('tx', t));
    const fps = Object.assign({}, Store.st.settings.cardFps || {}); plan.fps.forEach(fp => { fps[fp] = impId; });
    Store.saveSettings({ cardFps: fps });
    Store.put('misc', { id: impId, _t: 'cardimp', file: st.file, method: st.method, at, matched: plan.updates.length, nNew: plan.creates.length, changes: plan.updates.map(u => ({ id: u.id, before: u.before })), fps: plan.fps });
    CardUI.imp = null;
    toast('反映しました（照合 ' + plan.updates.length + '件・新規 ' + plan.creates.length + '件）', 'ok');
    drawBilled(); drawImport(); drawHist();
  }
  /* 新規登録した件数。旧版は created に件数を入れていた（0件のときは保存時に日時で上書きされていた）ため、数値のときだけ使う */
  const cardImpNew = m => m.nNew != null ? m.nNew : typeof m.created === 'number' ? m.created : 0;
  function drawHist() {
    clear(histBox);
    const imps = Store.all('cardimp').sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    if (!imps.length) return;
    histBox.append(section('カード明細の取り込み履歴', null, h('div', { class: 'tx-list' }, imps.slice(0, 30).map(m => h('div', { class: 'tx-row static' },
      h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: m.file + '（' + (m.method || '') + '）' }), h('span', { class: 'tx-sub', text: fmtDate(localDate(m.at)) + ' · 照合 ' + m.matched + '件・新規 ' + cardImpNew(m) + '件' + (m.undone ? ' · 取り消し済み' : '') })),
      m.undone ? null : h('button', { type: 'button', class: 'btn sm danger-text', 'data-imp': m.id, text: '取り消す', onclick: () => undoCardImport(m) }))))));
  }
  async function undoCardImport(m) {
    if (!(await confirmDlg('この取り込みを取り消しますか？', { detail: '新規登録した ' + cardImpNew(m) + '件をごみ箱に移動し、照合で変更した ' + m.matched + '件を元の値に戻します。', ok: '取り消す', danger: true }))) return;
    let n = 0;
    for (const t of Store.txs()) if (t.importId === m.id && t.src === 'card-import') { Store.trash('tx', t.id); n++; }
    for (const c of m.changes || []) { const t = Store.st.tx.get(c.id); if (t && t.cardMatched && t.cardMatched.imp === m.id) { Store.put('tx', Fin.revert(t, c.before)); n++; } }
    const fps = Object.assign({}, Store.st.settings.cardFps || {}); (m.fps || []).forEach(fp => { if (fps[fp] === m.id) delete fps[fp]; });
    Store.saveSettings({ cardFps: fps });
    Store.put('misc', Object.assign({}, m, { undone: nowIso() }));
    toast(n + '件を取り消しました', 'ok');
  }

  root.append(billedBox, impBox, histBox);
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
