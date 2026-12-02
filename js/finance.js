/* finance.js — カード確定請求額・カード明細照合・精算書テンプレート・会計ソフト向け仕訳（DOM非依存・Nodeでも単体テスト可能）
   画面は views3.js。ここでは計算と変換だけを行い、保存（Store）には触れない。 */
'use strict';
const Fin = (() => {
  const C = () => (typeof Calc !== 'undefined' ? Calc : require('./calc.js'));
  const pad = n => String(n).padStart(2, '0');
  const toNum = v => (typeof num === 'function' ? num(v) : (isFinite(+v) ? +v : 0));
  const toDate = v => (typeof normDate === 'function' ? normDate(v) : String(v || ''));

  /* ---------- 1. カード確定請求額 ---------- */
  const isCard = t => /カード|クレジット/i.test((t && t.method) || '');
  /* 外貨・カード払い・確定請求額が未入力の支出 */
  const billedTargets = txs => txs.filter(t => t && !t.del && t.kind === 'exp' && t.cur && t.cur !== 'JPY' && isCard(t) && !(t.billed > 0));
  /* 月×カード（支払い方法）ごとにまとめる */
  function groupTargets(list) {
    const m = new Map();
    for (const t of [...list].sort((a, b) => (a.date || '').localeCompare(b.date || ''))) {
      const ym = (t.date || '').slice(0, 7) || '日付なし', key = ym + '|' + (t.method || '');
      if (!m.has(key)) m.set(key, { key, ym, method: t.method || '', items: [] });
      m.get(key).items.push(t);
    }
    return [...m.values()];
  }
  /* 確定請求額で置き換えた取引（元の取引は変更しない）。外貨金額 amount はそのまま保持する */
  function withBilled(t, billed, at) {
    const b = Math.round(toNum(billed));
    if (!(b > 0)) return null;
    const o = Object.assign({}, t, { billed: b, jpy: b, rate: t.amount > 0 ? Math.round(b / t.amount * 10000) / 10000 : t.rate });
    delete o.rateMissing;
    o.fxSource = { src: 'カード確定請求額', at: at || new Date().toISOString() };
    if (t.fxSource || t.rate) o.fxSource.prev = { rate: t.rate || 0, jpy: t.jpy || 0, src: (t.fxSource && t.fxSource.src) || '' }; // 暫定レートの記録を残す
    return o;
  }

  /* ---------- 2. カード明細の取り込みと照合 ---------- */
  const STMT_TARGETS = [
    ['date', '利用日 *', /^(ご?利用日|ご?利用年月日|取引日|利用日付|日付|売上日|date|transaction date)$/i, /利用日|取引日|日付|date/i],
    ['payee', '利用店名 *', /^(ご?利用店名?.*|ご?利用先.*|加盟店名?|店名|利用先|摘要|内容|merchant|description)$/i, /利用店|利用先|店名|加盟店|摘要|merchant|description/i],
    ['amount', '利用金額（円） *', /^(ご?利用金額.*|ご?請求金額.*|支払総額|金額|円貨.*|amount.*)$/i, /金額|請求額|amount/i],
    ['foreign', '現地通貨額（任意）', /^(現地通貨額|現地利用額|外貨(金額|額)?|海外利用金額|現地金額|foreign amount)$/i, /現地|外貨|foreign/i],
    ['cur', '通貨（任意）', /^(通貨|通貨略称|通貨コード|現地通貨|currency)$/i, /通貨|currency/i],
  ];
  const EXCLUDE_AMOUNT = /現地|外貨|通貨|手数料|レート|rate|foreign/i;
  function guessStmtMap(headers) {
    const map = {}, used = new Set(), hs = headers.map(x => String(x == null ? '' : x).trim());
    for (const [key, , strict, loose] of STMT_TARGETS) {
      let i = hs.findIndex((x, j) => !used.has(j) && strict.test(x) && !(key === 'amount' && EXCLUDE_AMOUNT.test(x)) && !(key === 'cur' && /額/.test(x)));
      if (i < 0) i = hs.findIndex((x, j) => !used.has(j) && x && loose.test(x) && !(key === 'amount' && EXCLUDE_AMOUNT.test(x)) && !(key === 'cur' && /額|レート/.test(x)) && !(key === 'date' && /支払/.test(x)));
      if (i >= 0) { map[key] = i; used.add(i); }
    }
    return map;
  }
  /* 見出し行：利用日と金額の列を推定できる最初の行（カード会社のCSVは先頭に会員名などの行があるため） */
  function guessStmtHeader(rows) {
    for (let i = 0; i < Math.min(rows.length, 40); i++) { const m = guessStmtMap(rows[i] || []); if (m.date != null && m.amount != null) return i; }
    return 0;
  }
  function hash(s) { let x = 0x811c9dc5; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 0x01000193) >>> 0; } return x.toString(16).padStart(8, '0'); }
  function normP(s) {
    let x = String(s || ''); try { x = x.normalize('NFKC'); } catch (e) { /* 古い環境 */ }
    return x.toLowerCase().replace(/株式会社|有限会社|\(株\)|\(有\)|co\.?,?\s*ltd\.?|inc\.?/g, '').replace(/[\s　・\-‐－.,、。()（）\[\]［］/\\*'"＊]/g, '');
  }
  /* 明細の行 → { idx, row, date, payee, amount, foreign, cur, fp }。日付・金額が読めない行（合計行など）は除外 */
  function parseStatement(rows, headerIdx, map) {
    const out = [], seen = new Map(), get = (r, k) => (map[k] == null ? '' : r[map[k]]);
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i]; if (!r || r.every(x => String(x == null ? '' : x).trim() === '')) continue;
      const date = toDate(get(r, 'date')), amount = Math.round(toNum(get(r, 'amount')));
      if (!date || !amount) continue;
      const payee = String(get(r, 'payee') == null ? '' : get(r, 'payee')).trim();
      const foreign = map.foreign != null ? toNum(get(r, 'foreign')) : 0;
      const cur = map.cur != null ? String(get(r, 'cur') || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) : '';
      const base = date + '|' + amount + '|' + normP(payee), n = (seen.get(base) || 0) + 1; seen.set(base, n);
      out.push({ idx: out.length, row: i + 1, date, payee, amount, foreign: foreign > 0 ? foreign : 0, cur: foreign > 0 ? cur : '', fp: date + ':' + hash(base + '#' + n) }); // 同じ日・店・金額の行が複数あっても区別する
    }
    return out;
  }
  const dayNum = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN; };
  /* 支払先の類似度 0〜1（部分一致は1、それ以外は2文字単位の一致率） */
  function payeeSim(a, b) {
    const x = normP(a), y = normP(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    if (Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x))) return 1;
    const bg = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
    const A = bg(x), B = bg(y); let inter = 0, na = 0, nb = 0;
    for (const v of A.values()) na += v; for (const v of B.values()) nb += v;
    for (const [k, v] of A) inter += Math.min(v, B.get(k) || 0);
    return na + nb ? 2 * inter / (na + nb) : 0;
  }
  const DAY_WINDOW = 5, AUTO_SCORE = 70, AUTO_GAP = 15;
  /* 1行と1取引の照合スコア。条件を満たさなければ null */
  function scoreCandidate(line, t) {
    if (!t || t.del || t.kind !== 'exp' || t.cardMatched) return null;
    const dd = Math.abs(dayNum(line.date) - dayNum(t.date));
    if (!(dd <= DAY_WINDOW)) return null;
    const eff = C().eff(t);
    let how = null;
    if (Math.abs(eff - line.amount) <= 1) how = 'jpy';
    else if (line.foreign > 0 && t.cur && t.cur !== 'JPY' && Math.abs((t.amount || 0) - line.foreign) < 0.01 && (!line.cur || line.cur === t.cur)) how = 'foreign';
    else if (t.cur && t.cur !== 'JPY' && !(t.billed > 0) && t.jpy > 0 && Math.abs(t.jpy - line.amount) / line.amount <= 0.07) how = 'approx';
    if (!how) return null;
    const ps = payeeSim(line.payee, t.payee);
    const score = (how === 'approx' ? 35 : 60) + (DAY_WINDOW - dd) * 3 + Math.round(ps * 25);
    return { id: t.id, score, how, dd, ps, diff: line.amount - eff };
  }
  /* 明細全体を照合。1つの取引は1行にしか割り当てない。
     status: matched（自動で反映）/ cands（候補あり）/ none（該当なし）/ done（取り込み済み）/ refund（返金・マイナス） */
  function matchStatement(lines, txs, doneFps) {
    const done = doneFps || {}, res = lines.map(l => ({ line: l, cands: [], status: 'none', pick: null }));
    for (const r of res) {
      if (done[r.line.fp]) { r.status = 'done'; continue; }
      if (r.line.amount < 0) { r.status = 'refund'; continue; }
      r.cands = txs.map(t => scoreCandidate(r.line, t)).filter(Boolean).sort((a, b) => b.score - a.score);
    }
    const taken = new Set();
    const auto = res.filter(r => r.cands.length && r.cands[0].score >= AUTO_SCORE && (r.cands.length < 2 || r.cands[0].score - r.cands[1].score >= AUTO_GAP))
      .sort((a, b) => b.cands[0].score - a.cands[0].score);
    for (const r of auto) { const c = r.cands[0]; if (taken.has(c.id)) continue; taken.add(c.id); r.status = 'matched'; r.pick = c.id; }
    for (const r of res) {
      if (r.status !== 'none') continue;
      r.cands = r.cands.filter(c => !taken.has(c.id));
      if (r.cands.length) r.status = 'cands';
    }
    return res;
  }
  const KEEP = ['billed', 'rate', 'jpy', 'rateMissing', 'fxSource', 'cardMatched'];
  /* 反映内容を作る。sel: 行idx → 取引ID（反映）/ 'new'（支出として登録）/ null（反映しない）
     円の取引の金額は変更しない（差額は cardMatched.diff に記録し画面で知らせる） */
  function buildApply(results, sel, txById, opt) {
    const at = opt.at, updates = [], creates = [], fps = [], usedTx = new Set();
    for (const r of results) {
      const s = sel.get(r.line.idx); if (!s) continue;
      const l = r.line, lineRef = { date: l.date, payee: l.payee, amount: l.amount, foreign: l.foreign || undefined, cur: l.cur || undefined, row: l.row };
      if (s === 'new') {
        const fx = l.foreign > 0 && l.cur && l.cur !== 'JPY';
        creates.push({ id: opt.newId(creates.length), kind: 'exp', date: l.date, payee: l.payee, desc: '', amount: fx ? l.foreign : l.amount, cur: fx ? l.cur : 'JPY',
          rate: fx ? Math.round(l.amount / l.foreign * 10000) / 10000 : 1, jpy: l.amount, billed: fx ? l.amount : null, fxSource: fx ? { src: 'カード確定請求額', at } : undefined,
          cat: '', method: opt.method || 'クレジットカード', burden: 'self', tax: 'review', taxRatio: 100, memo: 'カード明細から登録', receiptIds: [], selfJpy: null, settle: null,
          src: 'card-import', importId: opt.impId, cardMatched: { at, imp: opt.impId, line: lineRef, diff: 0 } });
        fps.push(l.fp); continue;
      }
      const t = txById(s); if (!t || usedTx.has(t.id)) continue; usedTx.add(t.id);
      const before = {}; KEEP.forEach(k => { if (t[k] !== undefined) before[k] = t[k]; });
      let after = Object.assign({}, t);
      const fx = t.cur && t.cur !== 'JPY';
      if (fx && !(t.billed > 0)) after = withBilled(t, l.amount, at);
      const diff = fx && !(t.billed > 0) ? 0 : l.amount - C().eff(t);
      after.cardMatched = { at, imp: opt.impId, line: lineRef, diff };
      updates.push({ id: t.id, before, after });
      fps.push(l.fp);
    }
    return { updates, creates, fps };
  }
  /* 取り消し用：記録しておいた元の値に戻す（キーが無かったものは削除） */
  function revert(t, before) {
    const o = Object.assign({}, t);
    KEEP.forEach(k => { if (before && before[k] !== undefined) o[k] = before[k]; else delete o[k]; });
    return o;
  }

  /* ---------- 3/4. 精算書とテンプレート ---------- */
  const FIELDS = [
    ['no', 'No.'], ['date', '利用日'], ['payee', '支払先'], ['desc', '内容'], ['cat', 'カテゴリー'], ['trip', '大会・遠征'], ['proj', 'プロジェクト'],
    ['cur', '通貨', 1], ['amount', '金額（外貨）', 1], ['rate', '為替レート', 1], ['jpy', '日本円換算額', 1], ['billed', 'カード請求額', 1],
    ['claim', '精算対象額(円)'], ['method', '支払い方法'], ['burden', '負担区分'], ['status', '精算状況'], ['receipt', '領収書ファイル名'], ['receiptN', '領収書枚数'], ['memo', 'メモ'],
  ];
  const FIELD_LABEL = Object.fromEntries(FIELDS.map(f => [f[0], f[1]]));
  const FX_FIELDS = new Set(FIELDS.filter(f => f[2]).map(f => f[0]));
  const col = k => ({ key: k, label: FIELD_LABEL[k] });
  const BUILTIN_TEMPLATES = [
    { id: 'tpl_std', name: '標準', recipient: '', columns: ['no', 'date', 'payee', 'desc', 'cat', 'trip', 'cur', 'amount', 'rate', 'billed', 'claim', 'method', 'receipt', 'memo'].map(col), groupBy: 'none', dateFormat: 'YYYY-MM-DD', includeForeign: true, sheetName: '精算明細', notes: '' },
    { id: 'tpl_simple', name: '会社提出用（シンプル）', recipient: '', columns: ['no', 'date', 'payee', 'cat', 'claim', 'receipt'].map(col), groupBy: 'cat', dateFormat: 'YYYY/MM/DD', includeForeign: false, sheetName: '経費明細', notes: '' },
  ];
  const GROUP_BY = [['none', 'まとめない'], ['cat', 'カテゴリー別'], ['trip', '遠征別'], ['month', '月別']];
  const DATE_FORMATS = [['YYYY-MM-DD', '2026-11-03'], ['YYYY/MM/DD', '2026/11/03'], ['YYYY年M月D日', '2026年11月3日'], ['M/D', '11/3']];
  function templates(settings) {
    const list = settings && Array.isArray(settings.settleTemplates) && settings.settleTemplates.length ? settings.settleTemplates : BUILTIN_TEMPLATES;
    return list.map(x => Object.assign({ groupBy: 'none', dateFormat: 'YYYY-MM-DD', includeForeign: true, sheetName: '精算明細', notes: '', recipient: '' }, x, { columns: (x.columns || []).filter(c => FIELD_LABEL[c.key]) }));
  }
  function fmtDateBy(d, f) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); if (!m) return d || '';
    if (f === 'YYYY/MM/DD') return m[1] + '/' + m[2] + '/' + m[3];
    if (f === 'YYYY年M月D日') return m[1] + '年' + +m[2] + '月' + +m[3] + '日';
    if (f === 'M/D') return +m[2] + '/' + +m[3];
    return m[1] + '-' + m[2] + '-' + m[3];
  }
  const activeColumns = tpl => tpl.columns.filter(c => tpl.includeForeign || !FX_FIELDS.has(c.key));
  function cellValue(key, it, tpl, ctx) {
    const t = it.t, fx = t.cur && t.cur !== 'JPY';
    switch (key) {
      case 'no': return it.no;
      case 'date': return fmtDateBy(t.date, tpl.dateFormat);
      case 'payee': return t.payee || '';
      case 'desc': return t.desc || '';
      case 'cat': return t.cat || '';
      case 'trip': return (ctx.name && ctx.name(t.tripId)) || '';
      case 'proj': return (ctx.name && ctx.name(t.projId)) || '';
      case 'cur': return t.cur || 'JPY';
      case 'amount': return fx ? t.amount : '';
      case 'rate': return fx ? t.rate : '';
      case 'jpy': return t.jpy || 0;
      case 'billed': return t.billed || '';
      case 'claim': return C().eff(t);
      case 'method': return t.method || '';
      case 'burden': return (ctx.burdenLabel && ctx.burdenLabel[t.burden]) || '';
      case 'status': return (ctx.settleLabel && ctx.settleLabel[(t.settle && t.settle.status) || 'unfiled']) || '';
      case 'receipt': return it.files.join(' / ');
      case 'receiptN': return it.files.length;
      case 'memo': return t.memo || '';
      default: return '';
    }
  }
  function renderRows(tpl, items, ctx) {
    const cols = activeColumns(tpl), used = new Map();
    return items.map(it => {
      const row = {}; used.clear();
      for (const c of cols) { let label = c.label || FIELD_LABEL[c.key]; const n = (used.get(label) || 0) + 1; used.set(label, n); if (n > 1) label += '(' + n + ')'; row[label] = cellValue(c.key, it, tpl, ctx); }
      return row;
    });
  }
  const safe = s => String(s == null ? '' : s).replace(/[\\/:*?"<>|\n\r\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 40);
  const rcExt = rc => ((rc && rc.mime) || '').includes('pdf') ? '.pdf' : '.jpg';
  const groupKey = (t, g, ctx) => g === 'cat' ? (t.cat || '未分類') : g === 'trip' ? ((ctx.name && ctx.name(t.tripId)) || '遠征なし') : g === 'month' ? (t.date || '').slice(0, 7) : '';
  /* 精算書の中身を作る。rcsOf(t) → その取引の領収書（rc）の配列。
     返り値: sheets（シート名→行）、files（[{rc, name}] ZIP内のファイル名。明細の「領収書ファイル名」と一致） */
  function buildSettlement(opt) {
    const tpl = opt.tpl, ctx = opt.ctx || {}, g = tpl.groupBy || 'none';
    const txs = [...opt.txs].sort((a, b) => (g !== 'none' ? groupKey(a, g, ctx).localeCompare(groupKey(b, g, ctx)) : 0) || (a.date || '').localeCompare(b.date || '') || (a.created || '').localeCompare(b.created || ''));
    const digits = Math.max(2, String(txs.length).length), files = [];
    const items = txs.map((t, i) => {
      const no = i + 1, rcs = (opt.rcsOf ? opt.rcsOf(t) : []).filter(Boolean);
      const names = rcs.map((rc, k) => String(no).padStart(digits, '0') + '_' + (t.date || '') + '_' + (safe(t.payee) || '支払先未入力') + '_' + Math.round(C().eff(t)) + (rcs.length > 1 ? '-' + (k + 1) : '') + rcExt(rc));
      rcs.forEach((rc, k) => files.push({ rc, name: names[k], no }));
      return { t, no, files: names };
    });
    const total = items.reduce((s, it) => s + C().eff(it.t), 0);
    const byCat = new Map(); items.forEach(it => { const k = it.t.cat || '未分類'; const o = byCat.get(k) || { n: 0, v: 0 }; o.n++; o.v += C().eff(it.t); byCat.set(k, o); });
    const summary = [['精算書', opt.title || ''], ['提出先', tpl.recipient || ''], ['対象', opt.scopeLabel || ''], ['期間', opt.period || ''], ['テンプレート', tpl.name], ['件数', items.length], ['合計金額(円)', total], ['作成日', opt.today || '']]
      .map(([k, v]) => ({ '項目': k, '内容': v }));
    summary.push({ '項目': '', '内容': '' }, { '項目': '【カテゴリー別】', '内容': '' });
    [...byCat].sort((a, b) => b[1].v - a[1].v).forEach(([k, o]) => summary.push({ '項目': k + '（' + o.n + '件）', '内容': o.v }));
    if (g !== 'none' && g !== 'cat') {
      const by = new Map(); items.forEach(it => { const k = groupKey(it.t, g, ctx); by.set(k, (by.get(k) || 0) + C().eff(it.t)); });
      summary.push({ '項目': '', '内容': '' }, { '項目': '【' + (GROUP_BY.find(x => x[0] === g) || [])[1] + '】', '内容': '' });
      [...by].forEach(([k, v]) => summary.push({ '項目': k, '内容': v }));
    }
    if (tpl.notes) summary.push({ '項目': '', '内容': '' }, { '項目': '備考', '内容': tpl.notes });
    const sheets = { 'サマリー': summary };
    sheets[tpl.sheetName || '精算明細'] = renderRows(tpl, items, ctx);
    sheets['領収書一覧'] = files.map(f => { const t = items[f.no - 1].t; return { 'No.': f.no, '領収書ファイル名': f.name, '利用日': fmtDateBy(t.date, tpl.dateFormat), '支払先': t.payee || '', '精算対象額(円)': C().eff(t) }; });
    return { sheets, files, total, count: items.length, items };
  }
  /* 二重申請の防止：他の（未精算の）申請に含まれている・精算済みの取引は対象外にする */
  function eligibility(t, batchById, ownBatchId) {
    const s = t.settle || {}, st = s.status || 'unfiled';
    if (ownBatchId && s.batchId === ownBatchId) return { ok: true };
    if (st === 'settled') return { ok: false, reason: '精算済み' };
    if (st === 'filed' || st === 'checking') {
      const b = s.batchId && batchById(s.batchId);
      return { ok: false, reason: (b && !b.del ? '申請「' + b.title + '」に含まれています' : '申請済み') + '（' + (st === 'filed' ? '申請済み' : '確認中') + '）' };
    }
    return { ok: true };
  }

  /* ---------- 5. 確定申告・会計ソフト向け ---------- */
  const DEFAULT_ACCOUNTS = {
    exp: { '航空券': '旅費交通費', '宿泊費': '旅費交通費', '交通費': '旅費交通費', '大会参加費': '諸会費', '合宿費': '研修費', 'フェンシング用具': '消耗品費', 'ウェア': '消耗品費',
      'トレーニング費': '研修費', '指導料': '研修費', '施設利用料': '賃借料', '食費': '会議費', 'コンディショニング費': '雑費', '通信費': '通信費', '消耗品費': '消耗品費',
      'イベント運営費': '雑費', '広告・広報費': '広告宣伝費', 'その他': '雑費' },
    inc: { '賞金': '雑収入', '応援金': '雑収入', 'その他': '雑収入' },
    expDefault: '雑費', incDefault: '売上高', expCredit: '事業主借', incDebit: '事業主貸', taxClass: '',
  };
  function accounts(settings) {
    const a = (settings && settings.accountMap) || {};
    return { exp: Object.assign({}, DEFAULT_ACCOUNTS.exp, a.exp || {}), inc: Object.assign({}, DEFAULT_ACCOUNTS.inc, a.inc || {}),
      expDefault: a.expDefault || DEFAULT_ACCOUNTS.expDefault, incDefault: a.incDefault || DEFAULT_ACCOUNTS.incDefault,
      expCredit: a.expCredit || DEFAULT_ACCOUNTS.expCredit, incDebit: a.incDebit || DEFAULT_ACCOUNTS.incDebit, taxClass: a.taxClass != null ? a.taxClass : DEFAULT_ACCOUNTS.taxClass };
  }
  /* 申告対象の取引から仕訳を作る。合計は確定申告画面の「申告対象の収入」「申告対象の経費」と一致する */
  function journalRows(report, acc, fmt) {
    const rows = [], f = fmt || 'YYYY/MM/DD';
    const list = [...report.targets].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    for (const t of list) {
      if (t.kind === 'exp') {
        const v = C().taxAmt(t); if (!v) continue;
        rows.push({ '日付': fmtDateBy(t.date, f), '借方勘定科目': acc.exp[t.cat] || acc.expDefault, '借方金額': v, '貸方勘定科目': acc.expCredit, '貸方金額': v, '摘要': [t.cat, t.desc].filter(Boolean).join(' ') || '経費', '取引先': t.payee || '', '税区分': acc.taxClass });
      } else {
        if (t.incCls === 'salary' || t.incType === 'inkind') continue; // 給与・現物支援は申告対象の収入に含めない（Calc.taxReport と同じ規則）
        const v = t.jpy || 0; if (!v) continue;
        rows.push({ '日付': fmtDateBy(t.date, f), '借方勘定科目': acc.incDebit, '借方金額': v, '貸方勘定科目': acc.inc[t.cat] || acc.incDefault, '貸方金額': v, '摘要': [t.cat, t.desc].filter(Boolean).join(' ') || '収入', '取引先': t.payee || '', '税区分': acc.taxClass });
      }
    }
    return rows;
  }
  /* 確認が必要な理由（空なら問題なし） */
  function reviewReasons(t) {
    const r = [];
    if ((t.tax || 'review') === 'review') r.push('確定申告の区分が要確認');
    if (!t.cat) r.push('カテゴリー未設定');
    if (t.kind === 'exp' && !(t.receiptIds || []).length) r.push('領収書なし');
    if (t.rateMissing) r.push('為替レート未確定');
    return r;
  }

  /* ---------- 確定申告の修正履歴 ----------
     取引の保存時に、申告に関わる項目の変更（前→後）を取引自身の hist に残す（最新20件。同期・バックアップにそのまま含まれる） */
  const HIST_FIELDS = [['date', '日付'], ['amount', '金額'], ['cur', '通貨'], ['jpy', '円換算'], ['billed', '確定請求額'], ['payee', '支払先'], ['cat', 'カテゴリー'],
    ['tax', '確定申告'], ['taxRatio', '算入割合'], ['burden', '負担区分'], ['selfJpy', '自己負担額'], ['incCls', '収入区分'], ['incType', '収入の種類'], ['del', '削除']];
  const HIST_MAX = 20;
  const blank = v => v == null || v === '';
  function histDiff(prev, next) {
    if (!prev || !next) return null;
    const c = {};
    for (const [k] of HIST_FIELDS) {
      const a = prev[k], b = next[k];
      if (k === 'del') { if (!!a !== !!b) c.del = [a ? 1 : 0, b ? 1 : 0]; continue; }
      if (blank(a) && blank(b)) continue;
      if (String(a) !== String(b)) c[k] = [blank(a) ? null : a, blank(b) ? null : b];
    }
    return Object.keys(c).length ? c : null;
  }
  /* prev→next の変更があれば hist を追加した next を返す（変更がなければそのまま） */
  function withHist(prev, next, at) {
    const c = histDiff(prev, next);
    if (!c) return next;
    const base = Array.isArray(next.hist) ? next.hist : Array.isArray(prev.hist) ? prev.hist : [];
    return Object.assign({}, next, { hist: base.concat([{ at, c }]).slice(-HIST_MAX) });
  }
  function histValue(k, v) {
    if (v == null) return '（空欄）';
    if (k === 'del') return v ? '削除' : 'あり';
    if (k === 'tax' && typeof TAX_LABEL !== 'undefined') return TAX_LABEL[v] || v;
    if (k === 'burden' && typeof BURDENS !== 'undefined') return (BURDENS.find(b => b[0] === v) || [v, v])[1];
    if (k === 'incCls' && typeof INC_CLS !== 'undefined') return (INC_CLS.find(b => b[0] === v) || [v, v])[1];
    if (k === 'incType') return v === 'inkind' ? '現物支援' : '現金・振込';
    if (k === 'taxRatio') return v + '%';
    return String(v);
  }
  /* 指定年（取引の日付）の修正履歴を新しい順に。行: { at, t, label, from, to } */
  function historyRows(txs, year) {
    const out = [];
    for (const t of txs) {
      if (!Array.isArray(t.hist) || !(t.date || '').startsWith(String(year))) continue;
      for (const e of [...t.hist].reverse()) for (const [k, l] of HIST_FIELDS) if (e.c && e.c[k]) out.push({ at: e.at, t, key: k, label: l, from: histValue(k, e.c[k][0]), to: histValue(k, e.c[k][1]) });
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  return { HIST_FIELDS, histDiff, withHist, historyRows, isCard, billedTargets, groupTargets, withBilled, STMT_TARGETS, guessStmtMap, guessStmtHeader, parseStatement, payeeSim, scoreCandidate, matchStatement, buildApply, revert, hash, normP,
    FIELDS, FIELD_LABEL, BUILTIN_TEMPLATES, GROUP_BY, DATE_FORMATS, templates, activeColumns, renderRows, fmtDateBy, buildSettlement, eligibility,
    DEFAULT_ACCOUNTS, accounts, journalRows, reviewReasons, AUTO_SCORE };
})();
if (typeof module !== 'undefined') module.exports = Fin;
