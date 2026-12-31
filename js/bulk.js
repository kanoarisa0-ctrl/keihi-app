/* bulk.js — 一覧画面での複数選択と一括操作（v2.9.0）
   どの一覧からでも Bulk.openActions(取引IDの配列) で同じ操作メニューを開ける（取引一覧・確定申告の要確認・経費精算）。
   BulkOps は DOM に依存しない計算だけ（Node で単体テスト）。保存は呼び出し側（Bulk）が行う。
   方針: 手入力済みの値は勝手に変えない／申請済み・精算済みの立替は負担区分・金額を変えない／カード請求額は AI や推測で確定しない */
'use strict';
const BulkOps = (() => {
  const C = () => (typeof Calc !== 'undefined' ? Calc : require('./calc.js'));
  const F = () => (typeof Fin !== 'undefined' ? Fin : require('./finance.js'));
  const KEEP = '__keep';
  const isCardMethod = (m, cards) => !!m && (/カード|クレジット/i.test(m) || (cards || []).some(c => c.name === m));
  /* 一括変更の内容を作る。op: 'cat' | 'burden' | 'method' | 'assign'
     返り値: { updates:[{ id, before:{変更した項目の元の値}, after }], skipped:[{ id, reason }] } */
  function plan(op, txs, v, ctx) {
    ctx = ctx || {};
    const updates = [], skipped = [];
    for (const t of txs) {
      if (!t || t.del) continue;
      const patch = {};
      if (op === 'cat') {
        const name = t.kind === 'inc' ? v.inc : v.exp;
        if (name == null || name === KEEP) { skipped.push({ id: t.id, reason: t.kind === 'inc' ? '収入' : '支出' }); continue; }
        if (t.cat !== name) patch.cat = name;
      } else if (op === 'burden') {
        if (t.kind !== 'exp') { skipped.push({ id: t.id, reason: '収入' }); continue; }
        if (F().locked(t)) { skipped.push({ id: t.id, reason: '申請済み・精算済み' }); continue; }
        if (t.burden !== v) {
          patch.burden = v;
          const adv = v === 'adv_company' || v === 'adv_other';
          if (adv && !(t.settle && t.settle.status)) patch.settle = { status: 'unfiled' };
          if (!adv && t.settle) patch.settle = null;
          if (v !== 'adv_other' && t.claimTo) patch.claimTo = undefined; // 精算先は「その他の立替」だけの項目
        }
      } else if (op === 'method') {
        if (t.kind !== 'exp') { skipped.push({ id: t.id, reason: '収入' }); continue; }
        if (v.method && v.method !== KEEP && t.method !== v.method) patch.method = v.method;
        const m = patch.method || t.method;
        if (!isCardMethod(m, ctx.cards)) { if (t.card) patch.card = undefined; }
        else if (v.card != null && v.card !== KEEP && (t.card || '') !== v.card) patch.card = v.card || undefined;
        else if ((v.card == null || v.card === KEEP) && patch.method && ctx.cards) { const c = ctx.cards.filter(x => x.name === patch.method || x.method === patch.method); if (c.length === 1 && t.card !== c[0].id) patch.card = c[0].id; }
      } else if (op === 'assign') {
        if (v.tripId != null && v.tripId !== KEEP && (t.tripId || '') !== v.tripId) patch.tripId = v.tripId || null;
        if (v.projId != null && v.projId !== KEEP && (t.projId || '') !== v.projId) patch.projId = v.projId || null;
      }
      if (!Object.keys(patch).length) continue;
      const before = {}; Object.keys(patch).forEach(k => { before[k] = t[k]; });
      const after = Object.assign({}, t, patch); Object.keys(patch).forEach(k => { if (patch[k] === undefined) delete after[k]; });
      updates.push({ id: t.id, before, after });
    }
    return { updates, skipped };
  }
  /* 元に戻す: 変更した項目だけを元の値に戻す（その後に別の画面で変えた項目には触れない） */
  function undo(t, before) {
    const o = Object.assign({}, t);
    for (const k of Object.keys(before)) { if (before[k] === undefined) delete o[k]; else o[k] = before[k]; }
    return o;
  }
  /* 為替レートの一括取得の対象: 外貨・カード請求額なし・申請済みでない・レート未確定か暫定（手入力のレートは変えない） */
  function fxTargets(txs) {
    const out = [], skipped = [];
    for (const t of txs) {
      if (!t || t.del || !t.cur || t.cur === 'JPY') continue;
      if (t.billed > 0) { skipped.push({ id: t.id, reason: 'カード請求額で確定済み' }); continue; }
      // 申請済みでも円換算が未確定なら取得する（金額が無いまま残さない）
      if (F().locked(t) && !C().isMissing(t)) { skipped.push({ id: t.id, reason: '申請済み・精算済み' }); continue; }
      const fs = t.fxSource || {};
      const manual = t.rate > 0 && !t.rateMissing && !fs.provisional && /手入力/.test(fs.src || '');
      const fixed = t.rate > 0 && !t.rateMissing && !fs.provisional && !manual;
      if (manual) { skipped.push({ id: t.id, reason: '手入力のレート' }); continue; }
      if (fixed) { skipped.push({ id: t.id, reason: '利用日のレートを取得済み' }); continue; }
      out.push(t);
    }
    return { targets: out, skipped };
  }
  /* 取得したレートを反映した取引。r: FX.getRate の結果 { rate, provisional, asOf } */
  function withRate(t, r, at) {
    if (!r || !(r.rate > 0)) return null;
    if (r.provisional && !t.rateMissing) return null; // 暫定レートどうしの置き換えはしない
    const o = Object.assign({}, t, { rate: r.rate, jpy: Math.round((t.amount || 0) * r.rate), fxSource: r.provisional ? { src: '端末の直近のレート', asOf: r.asOf, provisional: true, at } : { src: 'frankfurter.app (ECB)', asOf: r.asOf, at } });
    delete o.rateMissing;
    return o;
  }
  /* 選んだ取引に付いている領収書（ChatGPT で読み取る対象）。txs と rcById（ID→領収書）から */
  function receiptsOf(txs, rcById) {
    const ids = [], none = [];
    for (const t of txs) {
      if (!t || t.del) continue;
      const rcs = (t.receiptIds || []).map(rcById).filter(rc => rc && !rc.del);
      if (!rcs.length) { none.push(t.id); continue; }
      rcs.forEach(rc => { if (!ids.includes(rc.id)) ids.push(rc.id); });
    }
    return { ids, none };
  }
  /* 選択の集計: 件数・支払額（円換算が未確定のものは含めず件数を別に） */
  function summary(txs) {
    let exp = 0, inc = 0, miss = 0;
    for (const t of txs) {
      if (!t || t.del) continue;
      if (F().jpyStatus(t) === 'missing') { miss++; continue; }
      if (t.kind === 'inc') inc += t.jpy || 0; else exp += C().eff(t);
    }
    return { n: txs.filter(t => t && !t.del).length, exp, inc, miss };
  }
  return { KEEP, plan, undo, fxTargets, withRate, receiptsOf, summary, isCardMethod };
})();
if (typeof module !== 'undefined') module.exports = BulkOps;

/* ---------- 画面（ブラウザのみ） ---------- */
const Bulk = typeof window === 'undefined' ? null : (() => {
  let last = null; // 直前の一括変更（元に戻す用）: { label, items:[{ id, before }] }
  const S = () => Store.st.settings;
  const txsOf = ids => ids.map(id => Store.st.tx.get(id)).filter(t => t && !t.del);
  const listeners = new Set();
  const changed = () => listeners.forEach(f => { try { f(); } catch (e) { /* 画面が閉じられた */ } });

  /* 選択件数・合計の表示と、選択の操作ボタン（一覧の下に固定） */
  function bar(o) {
    // o: { picked:Set, visible:()=>取引の配列（絞り込み結果）, all:()=>全取引, onChange:()=>void, id }
    const el = h('div', { class: 'pick-bar bulk-bar', id: o.id || 'bulk-bar' });
    // o.summary(選んだID) と o.actions(選んだID) を渡すと、取引以外（領収書など）の一覧にも使える
    const draw = () => {
      clear(el);
      const vis = o.visible(), visIds = new Set(vis.map(t => t.id));
      const outside = [...o.picked].filter(id => !visIds.has(id)).length;
      let sumEl;
      if (o.summary) sumEl = h('div', { class: 'bulk-sum', id: 'bulk-sum' }, h('b', { text: o.picked.size + (o.unit || '件') + '選択' }), o.summary([...o.picked]), outside ? h('span', { class: 'muted', text: 'うち表示外 ' + outside + (o.unit || '件') }) : null);
      else {
        const s = BulkOps.summary(txsOf([...o.picked]));
        sumEl = h('div', { class: 'bulk-sum', id: 'bulk-sum' }, h('b', { text: s.n + '件選択' }), h('span', { text: (s.exp ? '支払額 ' + yen(s.exp) : '') + (s.inc ? (s.exp ? ' · ' : '') + '収入 ' + yen(s.inc) : '') }),
          s.miss ? h('span', { class: 'warn', text: '円換算未確定 ' + s.miss + '件' }) : null, outside ? h('span', { class: 'muted', text: 'うち表示外 ' + outside + '件' }) : null);
      }
      el.append(...[
        sumEl,
        h('div', { class: 'bulk-btns' },
          h('button', { type: 'button', class: 'btn sm', id: 'bulk-sel-visible', text: '絞り込み結果を全選択（' + vis.length + '）', onclick: () => { o.picked.clear(); vis.forEach(t => o.picked.add(t.id)); o.onChange(); } }),
          o.all ? h('button', { type: 'button', class: 'btn sm', id: 'bulk-sel-all', text: (o.allLabel || '全期間を全選択') + '（' + o.all().length + '）', onclick: () => { o.all().forEach(t => o.picked.add(t.id)); o.onChange(); } }) : null,
          h('button', { type: 'button', class: 'btn sm', id: 'bulk-clear', text: '全解除', disabled: !o.picked.size, onclick: () => { o.picked.clear(); o.onChange(); } }),
          h('button', { type: 'button', class: 'btn primary', id: 'bulk-actions', text: 'まとめて操作', disabled: !o.picked.size, onclick: () => (o.actions ? o.actions([...o.picked]) : openActions([...o.picked], { onDone: o.onChange })) })),
        last ? h('button', { type: 'button', class: 'link', id: 'bulk-undo', text: '直前の一括変更を元に戻す（' + last.label + '・' + last.items.length + '件）', onclick: () => undoLast(o.onChange) }) : null].filter(Boolean));
    };
    draw(); el.redraw = draw;
    return el;
  }

  function apply(label, p, onDone) {
    if (!p.updates.length) { toast('変更する取引はありませんでした' + (p.skipped.length ? '（対象外 ' + p.skipped.length + '件）' : ''), 'warn'); return 0; }
    p.updates.forEach(u => Store.put('tx', u.after));
    last = { label, items: p.updates.map(u => ({ id: u.id, before: u.before })) };
    toast(p.updates.length + '件の' + label + 'を変更しました' + (p.skipped.length ? '（対象外 ' + p.skipped.length + '件）' : ''), 'ok');
    if (onDone) onDone(); changed();
    return p.updates.length;
  }
  function undoLast(onDone) {
    if (!last) return;
    let n = 0;
    for (const it of last.items) { const t = Store.st.tx.get(it.id); if (t && !t.del) { Store.put('tx', BulkOps.undo(t, it.before)); n++; } }
    toast(n + '件を元に戻しました（' + last.label + '）', 'ok');
    last = null; if (onDone) onDone(); changed();
  }

  /* 一括操作のメニュー */
  function openActions(ids, opts) {
    opts = opts || {};
    const txs = txsOf(ids);
    if (!txs.length) { toast('取引を選択してください', 'err'); return; }
    const sum = BulkOps.summary(txs), rcs = BulkOps.receiptsOf(txs, id => Store.st.rc.get(id)), fx = BulkOps.fxTargets(txs);
    const nFx = txs.filter(t => t.cur && t.cur !== 'JPY').length;
    const act = (id, ic, title, sub, fn, disabled) => h('button', { type: 'button', class: 'choice-btn bulk-act', id, disabled: !!disabled, onclick: () => { s.close(); fn(); } },
      h('span', { class: 'choice-t' }, icon(ic, 18), ' ', title), h('small', { text: sub }));
    const body = h('div', { class: 'stack' },
      h('p', { class: 'note', id: 'bulk-act-sum', text: sum.n + '件（支払額 ' + yen(sum.exp) + (sum.miss ? '・円換算未確定 ' + sum.miss + '件' : '') + '）をまとめて処理します。' }),
      h('div', { class: 'bulk-acts' },
        act('bulk-gpt', 'spark', 'ChatGPTで読み取る', rcs.ids.length ? '領収書 ' + rcs.ids.length + '枚。空欄だけ補完（新しい取引は作りません）' : '領収書の画像が付いた取引がありません', () => gpt(txs, rcs), !rcs.ids.length),
        act('bulk-card', 'list', 'カード明細と照合', nFx ? '選んだ ' + txs.length + '件だけを明細と比較' : '選んだ取引を明細と比較', () => cardMatch(txs)),
        act('bulk-fx', 'cloud', '為替レートを取得', fx.targets.length ? fx.targets.length + '件（レート未確定・暫定）。カード請求額は変えません' : '対象（レート未確定・暫定の外貨）がありません', () => fetchFx(fx, opts.onDone), !fx.targets.length),
        act('bulk-cat', 'folder', 'カテゴリーを変更', '', () => openCat(txs, opts.onDone)),
        act('bulk-burden', 'chart', '負担区分を変更', '申請済み・精算済みは変えません', () => openBurden(txs, opts.onDone), !txs.some(t => t.kind === 'exp')),
        act('bulk-method', 'receipt', '支払い方法・カードを変更', '', () => openMethod(txs, opts.onDone), !txs.some(t => t.kind === 'exp')),
        act('bulk-assign', 'plane', '遠征・プロジェクトを設定', '', () => openAssign(txs, opts.onDone)),
        act('bulk-xlsx', 'down', 'Excelで出力', txs.length + '件の明細（円換算の状態の列つき）', () => IO.saveXlsx('取引_選択' + txs.length + '件_' + today() + '.xlsx', { '明細': IO.txRows([...txs].sort((a, b) => (a.date || '').localeCompare(b.date || ''))) })),
        act('bulk-zip', 'down', '領収書の画像をZIPで保存', rcs.ids.length ? rcs.ids.length + '枚' : '領収書の画像がありません', () => IO.receiptsZip(null, rcs.ids), !rcs.ids.length),
        act('bulk-trash', 'trash', 'ごみ箱へ移動', '申請済み・精算済みは移動しません。ごみ箱から元に戻せます', () => trashTx(txs, opts.onDone), !txs.some(t => !Fin.locked(t)))));
    const s = Sheet.open({ title: 'まとめて操作（' + txs.length + '件）', body });
  }

  /* 選んで反映するシート（pickGrid は label の外に置く） */
  function pickSheet(title, note, groups, onOk) {
    const body = h('div', { class: 'stack' }, note ? h('p', { class: 'note', text: note }) : null,
      ...groups.map(g => h('div', { class: 'field' }, h('span', { class: 'field-label', text: g.label }), g.el)));
    const footer = h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn primary big', id: 'bulk-ok', text: '反映する', onclick: () => { if (onOk() !== false) s.close(); } }));
    const s = Sheet.open({ title, body, footer });
  }
  const keepOpt = [[BulkOps.KEEP, '変更しない']];
  function openCat(txs, onDone) {
    const exp = txs.filter(t => t.kind === 'exp').length, inc = txs.length - exp, groups = [];
    let ge = null, gi = null;
    if (exp) { ge = pickGrid('bulk-cat-exp', keepOpt.concat(S().expCats.map(c => [c.name, c.name])), BulkOps.KEEP, { noneLabel: null, headCount: 99 }); groups.push({ label: '支出のカテゴリー（' + exp + '件）', el: ge }); }
    if (inc) { gi = pickGrid('bulk-cat-inc', keepOpt.concat(S().incCats.map(c => [c.name, c.name])), BulkOps.KEEP, { noneLabel: null, headCount: 99 }); groups.push({ label: '収入のカテゴリー（' + inc + '件）', el: gi }); }
    pickSheet('カテゴリーを変更', null, groups, () => apply('カテゴリー', BulkOps.plan('cat', txs, { exp: ge && ge.value, inc: gi && gi.value }), onDone));
  }
  function openBurden(txs, onDone) {
    const g = pickGrid('bulk-burden-v', BURDENS, '', { noneLabel: null });
    const nLock = txs.filter(t => t.kind === 'exp' && Fin.locked(t)).length;
    pickSheet('負担区分を変更', nLock ? '申請済み・精算済みの ' + nLock + '件は変更しません。' : null, [{ label: '負担区分', el: g }], () => {
      if (!g.value) { toast('負担区分を選んでください', 'err'); return false; }
      apply('負担区分', BulkOps.plan('burden', txs, g.value), onDone);
    });
  }
  function openMethod(txs, onDone) {
    const cards = Fin.cards(S());
    const gm = pickGrid('bulk-method-v', keepOpt.concat(S().methods.map(m => [m, m])), BulkOps.KEEP, { noneLabel: null });
    const groups = [{ label: '支払い方法', el: gm }];
    let gc = null;
    if (cards.length) { gc = pickGrid('bulk-card-v', keepOpt.concat([['', '指定なし']], cards.map(c => [c.id, Fin.cardLabel(c)])), BulkOps.KEEP, { noneLabel: null }); groups.push({ label: '使ったカード（カード払いのとき）', el: gc }); }
    pickSheet('支払い方法・カードを変更', null, groups, () => apply('支払い方法', BulkOps.plan('method', txs, { method: gm.value, card: gc ? gc.value : BulkOps.KEEP }, { cards }), onDone));
  }
  function openAssign(txs, onDone) {
    const trips = Store.all('trip').sort((a, b) => (b.start || '').localeCompare(a.start || '')), projs = Store.all('proj');
    const gt = pickGrid('bulk-trip-v', keepOpt.concat([['', 'なし']], trips.map(t => [t.id, t.name])), BulkOps.KEEP, { noneLabel: null, headCount: 8 });
    const gp = pickGrid('bulk-proj-v', keepOpt.concat([['', 'なし']], projs.map(t => [t.id, t.name])), BulkOps.KEEP, { noneLabel: null, headCount: 8 });
    pickSheet('遠征・プロジェクトを設定', null, [{ label: '大会・遠征', el: gt }, { label: 'プロジェクト', el: gp }], () => apply('遠征・プロジェクト', BulkOps.plan('assign', txs, { tripId: gt.value, projId: gp.value }), onDone));
  }

  /* 為替レートの一括取得（利用日のレート。オフラインなら端末の直近のレートを暫定として、レート未確定のものだけに使う） */
  async function fetchFx(fx, onDone) {
    const at = nowIso(), cache = new Map();
    let ok = 0, prov = 0, fail = 0;
    toast(fx.targets.length + '件の為替レートを取得しています…');
    const items = [];
    for (const t of fx.targets) {
      const key = t.date + ':' + t.cur;
      if (!cache.has(key)) cache.set(key, await FX.getRate(t.date, t.cur).catch(() => null));
      const o = BulkOps.withRate(Store.st.tx.get(t.id) || t, cache.get(key), at);
      if (!o) { fail++; continue; }
      items.push({ id: t.id, before: { rate: t.rate, jpy: t.jpy, fxSource: t.fxSource, rateMissing: t.rateMissing } });
      Store.put('tx', o); if (o.fxSource.provisional) prov++; else ok++;
    }
    if (items.length) last = { label: '為替レート', items };
    toast((ok ? ok + '件に利用日のレートを反映' : '') + (prov ? (ok ? '・' : '') + prov + '件は端末の直近のレート（暫定）' : '') + (fail ? (ok || prov ? '・' : '') + fail + '件は取得できませんでした（オフライン・未対応の通貨）' : ''), fail && !ok ? 'warn' : 'ok');
    if (onDone) onDone(); changed();
  }
  /* ChatGPT で読み取り: 既存の一括読み取り（バッチ分割・進捗・再開）に、取引に付いた領収書を「空欄の補完」として加える */
  async function gpt(txs, rcs) {
    if (typeof AI === 'undefined') return;
    const ok = await confirmDlg('領収書 ' + rcs.ids.length + '枚を ChatGPT で読み取りますか？', { detail: '取引 ' + (txs.length - rcs.none.length) + '件に付いた領収書の画像を、あなたの操作で ChatGPT に送ります。読み取り結果は今の取引の空欄だけを補完し、新しい取引は作りません。手入力済みの項目と違う結果は、確認画面にまとめて表示します。カード請求額は変えません。' + (rcs.none.length ? '（領収書の無い ' + rcs.none.length + '件は対象外）' : ''), ok: '読み取りへ進む' });
    const ids = ok ? await SendGuard.clear(rcs.ids) : [];
    if (ids.length) { prepReread(ids); AI.startRun(ids); }
  }
  /* 読み取り済み・補完済みの領収書も、選んだときは読み取り直せるようにする（前回の結果の「補完済み」の印だけを外す。取引は変えない） */
  function prepReread(ids) {
    for (const id of ids) {
      const rc = Store.st.rc.get(id); if (!rc || !rc.txId || !rc.ai) continue;
      if (rc.ai.filled || rc.ai.at) Store.put('rc', Object.assign({}, rc, { ai: Object.assign({}, rc.ai, { at: null, filled: null, prevAt: rc.ai.at || rc.ai.prevAt || null }) }));
    }
  }
  async function trashTx(txs, onDone) {
    const ok = txs.filter(t => !Fin.locked(t)), skip = txs.length - ok.length;
    if (!(await confirmDlg(ok.length + '件の取引をごみ箱へ移動しますか？', { detail: 'ごみ箱からいつでも元に戻せます。付いている領収書の画像は消えません。' + (skip ? '（申請済み・精算済みの ' + skip + '件は移動しません）' : ''), ok: 'ごみ箱へ移動', danger: true }))) return;
    ok.forEach(t => Store.trash('tx', t.id));
    toast(ok.length + '件をごみ箱へ移動しました', 'ok'); if (onDone) onDone(); changed();
  }
  /* 領収書の一覧で選んだものをまとめて処理（読み取り・読み直し・登録済みの取引の一括操作・ZIP・削除） */
  function rcActions(ids, opts) {
    opts = opts || {};
    const rcs = ids.map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.del);
    if (!rcs.length) { toast('領収書を選択してください', 'err'); return; }
    const reg = rcs.filter(rc => rc.txId && Store.st.tx.get(rc.txId) && !Store.st.tx.get(rc.txId).del), unreg = rcs.filter(rc => !reg.includes(rc));
    const txIds = [...new Set(reg.map(rc => rc.txId))];
    const api = typeof AI !== 'undefined' && AI.cfg().mode === 'api';
    const act = (id, ic, title, sub, fn, disabled) => h('button', { type: 'button', class: 'choice-btn bulk-act', id, disabled: !!disabled, onclick: () => { s.close(); fn(); } },
      h('span', { class: 'choice-t' }, icon(ic, 18), ' ', title), h('small', { text: sub }));
    const body = h('div', { class: 'stack' },
      h('p', { class: 'note', id: 'bulk-act-sum', text: rcs.length + '枚（未登録 ' + unreg.length + '枚・登録済み ' + reg.length + '枚）をまとめて処理します。' }),
      h('div', { class: 'bulk-acts' },
        act('rcb-gpt', 'spark', 'ChatGPTで読み取る', '未登録は読み取り後にまとめて登録、登録済みは空欄だけ補完（新しい取引は作りません）', async () => {
          if (!(await confirmDlg('領収書 ' + rcs.length + '枚を ChatGPT で読み取りますか？', { detail: 'あなたの操作で画像を ChatGPT に送ります。登録済みの領収書は、今の取引の空欄だけを補完し、手入力の値・カード請求額は変えません。', ok: '読み取りへ進む' }))) return;
          const ids = await SendGuard.clear(rcs.map(rc => rc.id)); if (!ids.length) return;
          prepReread(reg.map(rc => rc.id).filter(id => ids.includes(id))); AI.startRun(ids);
        }),
        api ? act('rcb-api', 'spark', 'AI（Claude）で読み取る', '未登録 ' + unreg.length + '枚', () => AI.readPendingWithConsent(unreg.map(rc => rc.id)), !unreg.length) : null,
        act('rcb-company', 'alert', '「会社のもの」にする', rcs.length + '枚を、外部の AI へ送れないようにします', () => { SendGuard.mark(rcs.map(rc => rc.id), 'company'); toast(rcs.length + '枚に「会社のもの」の印を付けました（外部の AI へ送りません）', 'ok'); changed(); }),
        act('rcb-tx', 'list', '登録済みの取引をまとめて操作', txIds.length ? txIds.length + '件（カテゴリー・負担区分・遠征・為替レート・カード照合など）' : '登録済みの取引がありません', () => openActions(txIds, { onDone: opts.onDone }), !txIds.length),
        // 領収書ではない画像（写真・メモなど）は「保管のみ」にして、未処理の件数・読み取りの対象から外す（画像は消さない）
        unreg.some(rc => !rc.keep) ? act('rcb-keep', 'check', '経費にしない（保管のみ）', unreg.filter(rc => !rc.keep).length + '枚を「保管のみ」にします（画像は残ります）', () => setKeep(unreg.filter(rc => !rc.keep), true))
          : act('rcb-unkeep', 'undo', '「保管のみ」をやめる', unreg.length + '枚を未処理に戻します', () => setKeep(unreg, false), !unreg.length),
        act('rcb-zip', 'down', '画像をZIPで保存', rcs.length + '枚', () => IO.receiptsZip(null, rcs.map(rc => rc.id))),
        act('rcb-trash', 'trash', '未登録の領収書を削除', unreg.length ? unreg.length + '枚をごみ箱へ（登録済みは削除しません）' : '未登録の領収書がありません', async () => {
          if (!(await confirmDlg('未登録の領収書 ' + unreg.length + '枚をごみ箱へ移動しますか？', { detail: 'ごみ箱から元に戻せます。登録済みの領収書は対象外です。', ok: '削除', danger: true }))) return;
          unreg.forEach(rc => Store.trash('rc', rc.id)); toast(unreg.length + '枚をごみ箱へ移動しました', 'ok'); if (opts.onDone) opts.onDone(); changed();
        }, !unreg.length)));
    const s = Sheet.open({ title: 'まとめて操作（領収書 ' + rcs.length + '枚）', body });
  }
  function setKeep(rcs, on) {
    rcs.forEach(rc => { const cur = Store.st.rc.get(rc.id); if (cur && !cur.del && !cur.txId) Store.put('rc', Object.assign({}, cur, { keep: on ? nowIso() : undefined })); });
    toast(rcs.length + '枚を' + (on ? '「保管のみ」にしました（領収書の一覧の「保管のみ」から戻せます）' : '未処理に戻しました'), 'ok'); changed();
  }
  /* カード明細との照合を、選んだ取引だけに絞って行う */
  function cardMatch(txs) {
    if (typeof CardUI === 'undefined') return;
    CardUI.focus = new Set(txs.map(t => t.id));
    if (location.hash.replace(/\?.*/, '') === '#card') route(true); else location.hash = 'card';
  }
  return { bar, openActions, rcActions, prepReread, onChange: f => { listeners.add(f); return () => listeners.delete(f); }, get last() { return last; } };
})();
