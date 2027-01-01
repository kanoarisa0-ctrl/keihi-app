/* io.js — Excel/CSV出力、インポート、バックアップ */
'use strict';
const IO = (() => {
  const safeName = s => String(s).replace(/[\\/:*?"<>|\n\r]/g, '_').slice(0, 120);
  async function save(filename, data) {
    try { await Store.download(safeName(filename), data); toast('保存しました: ' + filename, 'ok'); return true; }
    catch (e) { if (e && e.code === 'declined') return false; toast('保存できませんでした（' + ((e && (e.message || e.code)) || '不明') + '）', 'err'); return false; }
  }
  function txRows(txs) {
    const org = txs.some(t => t.claimTo); // 精算先（団体名）を使っているときだけ列を足す
    return txs.map(t => {
      const trip = misc(t.tripId), proj = misc(t.projId), isExp = t.kind === 'exp', miss = Calc.isMissing(t); // 円換算未確定は 0 ではなく空欄
      return Object.assign({
        '種別': isExp ? '支出' : '収入', '日付': t.date, '支払先/支払元': t.payee || '', '内容': t.desc || '', 'カテゴリー': t.cat || '',
        '通貨': t.cur, '金額': t.amount, '為替レート': t.cur === 'JPY' ? '' : t.rate, '日本円換算額': miss ? '' : t.jpy, '円換算の状態': Fin.JPY_STATUS_LABEL[Fin.jpyStatus(t)], 'カード請求額': isExp ? (t.billed || '') : '', '手数料': isExp ? (t.fee || '') : '', '返金額': isExp ? (t.refundJpy || '') : '', '実際の支払額': isExp ? (miss ? '' : Calc.eff(t)) : '',
        '支払い方法': isExp ? (t.method || '') : '', '使ったカード': isExp && t.card ? Fin.cardLabel(Fin.cards(Store.st.settings).find(c => c.id === t.card)) : '', '負担区分': isExp ? (BURDEN_LABEL[t.burden] || '') : '', '自己負担額': isExp ? (miss ? '' : Calc.selfOf(t)) : '',
        '精算状況': isExp && Calc.isAdv(t) ? SETTLE_LABEL[(t.settle && t.settle.status) || 'unfiled'] : '', '精算日': (t.settle && t.settle.date) || '', '精算金額': isExp ? (Calc.settledAmt(t) || '') : '',
        '入金状況': isExp ? '' : (t.incType === 'inkind' ? '現物支援' : t.payStatus === 'paid' ? '入金済み' : '未入金'), '入金予定日': isExp ? '' : (t.dueDate || ''), '入金日': isExp ? '' : (t.paidDate || ''),
        // 支出の支払状況（予納金・遠征後の請求書など、K-40）。payStatus が無い支出は支払済み
        '支払状況': isExp ? (t.payStatus === 'unpaid' ? '未払い' : '支払済み') : '', '支払期限': isExp ? (t.dueDate || '') : '', '支払日': isExp ? (t.paidDate || '') : '', '経費計上日': t.bookDate || '', '請求の段階': isExp && t.bill ? Billing.STAGE_LABEL[t.bill.stage] || '' : '',
        '所得区分': isExp ? '' : (INC_CLS_LABEL[t.incCls] || ''), '大会・遠征': trip ? trip.name : '', 'プロジェクト': proj ? proj.name : '', '管理区分': t.scope ? t.scope : proj ? (proj.scope || '個人') : '個人',
        '確定申告': TAX_LABEL[t.tax || 'review'], '経費算入割合(%)': isExp ? (t.taxRatio == null ? 100 : t.taxRatio) : '', '領収書枚数': (t.receiptIds || []).length, 'メモ': t.memo || '', 'ID': t.id,
      }, org ? { '精算先': t.claimTo || '' } : {});
    });
  }
  function toSheet(rows) {
    const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ '（データなし）': '' }]);
    const keys = Object.keys(rows[0] || {});
    ws['!cols'] = keys.map(k => ({ wch: Math.min(40, Math.max(k.length * 2, ...rows.slice(0, 200).map(r => String(r[k] == null ? '' : r[k]).length * 1.3)) + 2) }));
    return ws;
  }
  async function saveXlsx(filename, sheets) {
    try { await loadLib('xlsx'); } catch (e) { toast((e && e.message) || 'Excelを作成できませんでした', 'err'); return false; }
    const wb = XLSX.utils.book_new();
    for (const name in sheets) XLSX.utils.book_append_sheet(wb, toSheet(sheets[name]), name.replace(/[\\/?*[\]:]/g, '_').slice(0, 31));
    return save(filename, XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
  }
  function csvText(rows) {
    if (!rows.length) return '﻿';
    const keys = Object.keys(rows[0]);
    const esc = v => { let s = v == null ? '' : String(v); if (/^[=+\-@]/.test(s) && isNaN(Number(s))) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return '﻿' + [keys.map(esc).join(','), ...rows.map(r => keys.map(k => esc(r[k])).join(','))].join('\r\n');
  }
  const saveCsv = (filename, rows) => save(filename, csvText(rows));

  /* 年間の全データをまとめたExcel */
  function yearWorkbook(year) {
    const S = Store.st.settings, P = Store.st.misc, txs = Store.txs().filter(t => (t.date || '').startsWith(String(year))).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const all = Store.txs();
    const m = Calc.monthly(all, P, year), s = Calc.summary(all, P, S.expCats, String(year)), os = Calc.outstanding(all);
    return {
      'サマリー': [['年間収入（給与・現物除く）', s.income], ['年間支出（自己負担）', s.expense], ['年間収支', s.balance], ['支払総額', s.paid], ['競技活動費（総額）', s.sport], ['会社負担額', s.company], ['立替額', s.advance], ['給与（別集計）', s.salary], ['現物支援（別集計）', s.inkind], ['未精算金額（現在）', os.unsettled], ['未入金金額（現在）', os.unpaid], ['円換算未確定の支出（金額に含まない・件数）', s.nMissing], ['円換算未確定の収入（金額に含まない・件数）', s.nMissingInc], ['円換算が暫定の取引（件数）', s.nProvisional]].map(([k, v]) => ({ '項目': k, '金額(円)': v })),
      '支出': txRows(txs.filter(t => t.kind === 'exp')), '収入': txRows(txs.filter(t => t.kind === 'inc')),
      '月別': m.map(r => ({ '月': r.ym, '収入': r.income, '支出(自己負担)': r.expense, '支払総額': r.paid, '収支': r.balance })),
      'カテゴリー別支出': Calc.byCategory(all, 'exp', String(year)).map(c => ({ 'カテゴリー': c.name, '支払額': c.total, '自己負担額': c.self, '件数': c.n })),
      'カテゴリー別収入': Calc.byCategory(all, 'inc', String(year)).map(c => ({ 'カテゴリー': c.name, '金額': c.total, '件数': c.n })),
      '遠征別': Store.all('trip').map(tr => { const r = Calc.tripSummary(tr, all); return { '大会・合宿名': tr.name, '国': tr.country || '', '都市': tr.city || '', '開始日': tr.start || '', '終了日': tr.end || '', '総費用': r.total, '自己負担額': r.self, '会社負担額': r.company, '立替額': r.advance, '精算済み': r.settled, '未精算': r.unsettled, '円換算未確定(件)': r.nMissing || 0 }; }),
      'プロジェクト別': Store.all('proj').map(p => { const r = Calc.projectSummary(p, all); return { 'プロジェクト': p.name, '種類': p.type || '', '管理区分': p.scope || '個人', '開始日': p.start || '', '終了日': p.end || '', '収入': r.income, '支出': r.expense, '収支': r.balance, '円換算未確定(件)': r.nMissing, '入金済み': r.received, '未入金': r.unpaid, '総費用': r.total, '自己負担額': r.expense, '会社負担額': r.company, '立替額': r.advance, '精算済み': r.settled, '未精算': r.unsettled, '予算': r.budget || '', '予算の残り': r.budgetLeft == null ? '' : r.budgetLeft }; }),
    };
  }
  /* 領収書のファイル名（確定申告用Excelの「ファイル名」列と領収書ZIPの中身で同じ名前にする） */
  function rcFileName(rc, t) {
    const base = t ? safeName(t.date + '_' + (t.payee || '') + '_' + (Calc.isMissing(t) ? '円換算未確定' : Math.round(Calc.eff(t)))) : '未登録';
    return base + '_' + rc.id + ((rc.mime || '').includes('pdf') ? '.pdf' : '.jpg');
  }
  function rcNamesOf(t) { return (t.receiptIds || []).map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.del).map(rc => rcFileName(rc, t)); }
  function taxWorkbook(year) {
    const all = Store.txs(), r = Calc.taxReport(all, Store.st.misc, year), S = Store.st.settings;
    const exp = r.targets.filter(t => t.kind === 'exp'), inc = r.targets.filter(t => t.kind === 'inc');
    const withTax = list => txRows(list).map((row, i) => Object.assign(row, { '経費算入額': list[i].kind === 'exp' ? Calc.taxAmt(list[i]) : '' }));
    const yearRc = Store.rcs().map(rc => ({ rc, t: rc.txId && Store.st.tx.get(rc.txId) })).filter(x => x.t && !x.t.del && Calc.bookDateOf(x.t).startsWith(String(year)));
    const inYear = all.filter(t => Calc.bookDateOf(t).startsWith(String(year)) && Calc.isPersonal(t, Store.st.misc)).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const incCls = [];
    const incCats = Object.entries(r.incByCat).sort((a, b) => b[1] - a[1]);
    incCats.forEach(([k, v]) => incCls.push({ '収入区分': '副業・雑所得など（申告対象）', 'カテゴリー': k, '金額': v, '件数': inc.filter(t => (t.cat || '未分類') === k && t.incCls !== 'salary' && t.incType !== 'inkind').length }));
    incCls.push({ '収入区分': '副業・雑所得など（申告対象）', 'カテゴリー': '小計', '金額': r.miscIncome, '件数': '' });
    incCls.push({ '収入区分': '給与（別集計）', 'カテゴリー': '', '金額': r.salary, '件数': inc.filter(t => t.incCls === 'salary').length });
    incCls.push({ '収入区分': '現物支援（別集計）', 'カテゴリー': '', '金額': r.inkind, '件数': inc.filter(t => t.incType === 'inkind' && t.incCls !== 'salary').length });
    const expCat = new Map();
    for (const t of exp) { const k = t.cat || '未分類', o = expCat.get(k) || { 'カテゴリー': k, '勘定科目（参考）': '', '支払額': 0, '自己負担額': 0, '経費算入額（自己負担×算入割合）': 0, '件数': 0 }; o['支払額'] += Calc.eff(t); o['自己負担額'] += Calc.selfOf(t); o['経費算入額（自己負担×算入割合）'] += Calc.taxAmt(t); o['件数']++; expCat.set(k, o); }
    const acc = Fin.accounts(S);
    const expCatRows = [...expCat.values()].sort((a, b) => b['経費算入額（自己負担×算入割合）'] - a['経費算入額（自己負担×算入割合）']).map(o => Object.assign(o, { '勘定科目（参考）': acc.exp[o['カテゴリー']] || acc.expDefault }));
    const detail = inYear.map(t => { const why = Fin.reviewReasons(t); return Object.assign(txRows([t])[0], { '経費算入額': t.kind === 'exp' ? Calc.taxAmt(t) : '', '領収書ファイル名': rcNamesOf(t).join(' / '), '要確認': why.length ? '要確認' : '', '確認事項': why.join('・') }); });
    const unconfirmed = inYear.filter(t => Fin.reviewReasons(t).length).map(t => ({ '日付': t.date, '種別': t.kind === 'exp' ? '支出' : '収入', '支払先/支払元': t.payee || '', 'カテゴリー': t.cat || '', '金額(円)': t.kind === 'exp' ? Calc.eff(t) : (t.jpy || 0), '確定申告': TAX_LABEL[t.tax || 'review'], '確認事項': Fin.reviewReasons(t).join('・'), 'ID': t.id }));
    return {
      'サマリー': [['申告対象の収入（給与・現物除く）', r.miscIncome], ['申告対象の経費（算入割合適用後）', r.miscExpense], ['差引', r.net], ['給与として記録（別集計）', r.salary], ['現物支援（別集計）', r.inkind], ['個人負担分（全支出）', r.self], ['会社負担分', r.company], ['立替精算分', r.advSettled], ['要確認の件数', r.review.length], ['対象外の件数', r.excluded.length], ['申告対象のうち円換算未確定の件数（金額に含まない）', r.missing.length]].map(([k, v]) => ({ '項目': k, '値': v }))
        .concat([{ '項目': '※この資料は記録の整理であり、税務上の判断を示すものではありません。最終判断はご本人・税理士が行ってください。', '値': '' }, { '項目': '※立替経費の精算で戻ったお金は収入に含めていません。', '値': '' }]),
      '収入区分別集計': incCls, '経費カテゴリー別': expCatRows,
      '明細': detail, '未確認一覧': unconfirmed.length ? unconfirmed : [{ '日付': '', '確認事項': '未確認の取引はありません' }],
      '仕訳（会計ソフト用）': Fin.journalRows(r, acc),
      '修正履歴': (h => h.length ? h : [{ '変更日時': '', '項目': '修正履歴はありません' }])(Fin.historyRows([...Store.st.tx.values()], year).map(x => ({ '変更日時': localDate(x.at) + ' ' + localTime(x.at), '取引日': x.t.date, '支払先/支払元': x.t.payee || '', '項目': x.label, '変更前': x.from, '変更後': x.to, 'ID': x.t.id }))),
      '収入(申告対象)': withTax(inc), '経費(申告対象)': withTax(exp),
      '収入カテゴリー別': Object.entries(r.incByCat).map(([k, v]) => ({ 'カテゴリー': k, '金額': v })),
      '要確認': txRows(r.review), '申告対象外': txRows(r.excluded),
      '月別': Calc.monthly(all, Store.st.misc, year).map(x => ({ '月': x.ym, '収入': x.income, '支出(自己負担)': x.expense, '収支': x.balance })),
      '領収書一覧': yearRc.map(({ rc, t }) => ({ '日付': t.date, '支払先': t.payee || '', '金額(円)': Calc.eff(t), 'カテゴリー': t.cat || '', 'ファイル名': rcFileName(rc, t), '確定申告': TAX_LABEL[t.tax || 'review'] })),
    };
  }
  /* 会計ソフト向けの汎用仕訳CSV（日付, 借方勘定科目, 借方金額, 貸方勘定科目, 貸方金額, 摘要, 取引先, 税区分） */
  function journalCsv(year) {
    const r = Calc.taxReport(Store.txs(), Store.st.misc, year);
    const rows = Fin.journalRows(r, Fin.accounts(Store.st.settings));
    return rows.length ? csvText(rows) : csvText([{ '日付': '', '借方勘定科目': '', '借方金額': '', '貸方勘定科目': '', '貸方金額': '', '摘要': '', '取引先': '', '税区分': '' }]);
  }
  /* dateOf: 年を判定する日付（既定は取引の日付。申告の画面は経費計上日で、Excel の「領収書一覧」と同じ範囲にする） */
  async function receiptsZip(year, ids, dateOf) {
    try { await loadLib('jszip'); } catch (e) { /* 読み込み済み */ }
    const zip = new JSZip(); let n = 0, miss = 0, only = ids ? new Set(ids) : null;
    const list = Store.rcs().filter(rc => { if (only) return only.has(rc.id); if (!year) return true; const t = rc.txId && Store.st.tx.get(rc.txId); return ((t && (dateOf ? dateOf(t) : t.date)) || localDate(rc.created)).startsWith(String(year)); });
    for (const rc of list) {
      try {
        const b = await Store.imageBlob(rc); if (!b) { miss++; continue; }
        const t = rc.txId && Store.st.tx.get(rc.txId);
        zip.file(rcFileName(rc, t || null), b); n++;
      } catch (e) { miss++; }
    }
    if (!n) { toast('保存できる領収書画像がありません', 'err'); return; }
    const blob = await zip.generateAsync({ type: 'blob' });
    await save('領収書_' + (only ? '選択' + n + '枚' : (year || '全期間')) + '_' + today() + '.zip', blob);
    if (miss) toast(miss + '件の画像は取得できませんでした', 'err');
  }

  /* ---------- インポート ---------- */
  const TARGETS = [
    ['date', '日付', /^(日付|利用日|発生日|年月日|date|取引日|支払日|入金日)$/i], ['amount', '金額', /^(金額|amount|支払金額|利用金額|支出額?|合計)$/i],
    ['amountIn', '収入金額（列が分かれている場合）', /^(収入|入金|入金額|収入金額|売上)$/], ['amountOut', '支出金額（列が分かれている場合）', /^(支出|出金|出金額|支出金額|経費)$/],
    ['kind', '種別（収入/支出）', /^(種別|区分|収支|type)$/i], ['payee', '支払先/支払元', /支払先|支払元|店|取引先|相手|payee|vendor|摘要先/i], ['desc', '内容', /^(内容|摘要|品目|用途|description|備考内容|項目)$/i],
    ['cat', 'カテゴリー', /カテゴリ|科目|費目|分類|category/i], ['cur', '通貨', /^(通貨|currency|cur)$/i], ['rate', '為替レート', /レート|rate/i], ['jpy', '日本円換算額', /円換算|日本円|jpy/i],
    ['billed', 'カード請求額', /請求額/], ['method', '支払い方法', /支払い?方法|決済|method/i], ['burden', '負担区分', /負担/], ['settle', '精算状況', /精算(?!先|対象|金額|額|日)/],
    ['payStatus', '入金状況', /入金状況|入金済/], ['dueDate', '入金予定日', /入金予定/], ['trip', '大会・遠征', /遠征|大会|合宿|trip/i], ['proj', 'プロジェクト', /プロジェクト|project|案件/i], ['memo', 'メモ', /メモ|備考|memo|note/i],
  ];
  async function readFile(file) {
    await loadLib('xlsx');
    const buf = await file.arrayBuffer();
    if (/\.(csv|tsv|txt)$/i.test(file.name)) {
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { text = new TextDecoder('shift_jis').decode(buf); }
      return XLSX.read(text.replace(/^﻿/, ''), { type: 'string', raw: true });
    }
    return XLSX.read(buf, { type: 'array', cellDates: true });
  }
  function sheetRows(wb, name) { return XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '', blankrows: true }); }
  function guessHeader(rows) { for (let i = 0; i < Math.min(rows.length, 30); i++) { const c = rows[i].filter(x => String(x).trim() !== ''); if (c.length >= 3 && c.every(x => typeof x === 'string' || x instanceof String)) return i; } return 0; }
  function guessMap(headers) {
    const map = {};
    for (const [key, , re] of TARGETS) { const i = headers.findIndex((hd, idx) => re.test(String(hd).trim()) && !Object.values(map).includes(idx)); if (i >= 0) map[key] = i; }
    if (map.amountIn != null && map.amountOut != null) delete map.amount;
    return map;
  }
  const burdenOf = s => { s = String(s || ''); if (!s) return null; if (/立替/.test(s)) return /団体|協会|他/.test(s) && !/会社/.test(s) ? 'adv_other' : 'adv_company'; if (/会社/.test(s)) return 'company'; if (/自己|個人|自費|自腹/.test(s)) return 'self'; return 'other'; };
  const settleOf = s => { s = String(s || ''); if (/未/.test(s)) return 'unfiled'; if (/精算済/.test(s)) return 'settled'; if (/申請/.test(s)) return 'filed'; /* 「申請済み」を精算済みにしない（CHANGELOG 108） */ if (/済/.test(s)) return 'settled'; if (/確認/.test(s)) return 'checking'; return 'unfiled'; };
  /* 行 → 取引候補。推測で値を作らない：必須（日付・金額）が読めない行はエラーにする */
  function buildRows(rows, headerIdx, map, opt) {
    const txs = Store.txs(), out = [], seen = [];
    const get = (r, k) => map[k] == null ? '' : r[map[k]];
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.every(x => String(x).trim() === '')) continue;
      const item = { line: i + 1, errors: [], dup: false };
      const date = normDate(get(r, 'date'));
      let kind = opt.kind, amount = 0;
      const kd = String(get(r, 'kind'));
      if (map.amountIn != null || map.amountOut != null) {
        const ai = num(get(r, 'amountIn')), ao = num(get(r, 'amountOut'));
        if (ai > 0 && !(ao > 0)) { kind = 'inc'; amount = ai; } else if (ao > 0 && !(ai > 0)) { kind = 'exp'; amount = ao; } else if (ai > 0 && ao > 0) item.errors.push('収入と支出の両方に金額があります');
      }
      if (!amount && map.amount != null) { amount = num(get(r, 'amount')); if (amount < 0) { amount = -amount; if (opt.kind === 'auto') kind = 'exp'; } }
      if (/収入|入金|売上/.test(kd)) kind = 'inc'; else if (/支出|出金|経費/.test(kd)) kind = 'exp';
      if (kind === 'auto') kind = 'exp';
      if (!date) item.errors.push('日付を読み取れません（' + String(get(r, 'date')).slice(0, 20) + '）');
      if (!(amount > 0)) item.errors.push('金額を読み取れません');
      const cur = (String(get(r, 'cur')).trim().toUpperCase().replace('円', 'JPY')) || 'JPY';
      const rate = num(get(r, 'rate')), jpyIn = num(get(r, 'jpy')), billed = num(get(r, 'billed'));
      let jpy = cur === 'JPY' ? amount : (jpyIn || (rate ? Math.round(amount * rate) : billed));
      if (cur !== 'JPY' && !(jpy > 0)) item.errors.push('外貨の円換算額・レートがありません');
      const t = { id: uid('t') + i, kind, date, amount, cur, rate: cur === 'JPY' ? 1 : (rate || (jpy && amount ? Math.round(jpy / amount * 10000) / 10000 : 0)), jpy: Math.round(jpy || 0),
        payee: String(get(r, 'payee')).trim(), desc: String(get(r, 'desc')).trim(), cat: String(get(r, 'cat')).trim(), memo: String(get(r, 'memo')).trim(), tax: 'review', receiptIds: [] };
      if (kind === 'exp') {
        t.method = String(get(r, 'method')).trim() || ''; t.burden = burdenOf(get(r, 'burden')) || opt.burden || 'self'; t.billed = billed || null; t.taxRatio = 100;
        if (Calc.isAdv(t)) { t.settle = { status: settleOf(get(r, 'settle')) }; if (t.settle.status === 'settled') t.settle.date = null; }
      } else {
        const ps = String(get(r, 'payStatus')); t.payStatus = /未/.test(ps) ? 'unpaid' : (/済|paid/i.test(ps) ? 'paid' : (opt.paid ? 'paid' : 'unpaid'));
        t.dueDate = normDate(get(r, 'dueDate')) || null; t.incType = /現物/.test(ps) ? 'inkind' : 'cash'; // 現物支援を現金の収入に数えない
        const c = Store.st.settings.incCats.find(x => x.name === t.cat); t.incCls = (c && c.cls) || 'misc';
      }
      item.tripName = String(get(r, 'trip')).trim(); item.projName = String(get(r, 'proj')).trim();
      item.tx = t;
      if (!item.errors.length) {
        if (Calc.findDuplicates(t, txs).length || Calc.findDuplicates(t, seen).length) item.dup = true;
        seen.push(t);
      }
      out.push(item);
    }
    return out;
  }
  function commitImport(items, fileName, opt) {
    const impId = uid('m'), S = Store.st.settings;
    const trips = new Map(Store.all('trip').map(t => [norm(t.name), t.id])), projs = new Map(Store.all('proj').map(p => [norm(p.name), p.id]));
    const newExp = [], newInc = [];
    let n = 0;
    for (const it of items) {
      const t = Object.assign({}, it.tx, { importId: impId, src: 'import' });
      if (it.tripName) { let id = trips.get(norm(it.tripName)); if (!id && opt.createLinks) { id = uid('p') + n; Store.put('misc', { id, _t: 'trip', name: it.tripName, kind: '大会', importId: impId }); trips.set(norm(it.tripName), id); } t.tripId = id || null; if (!id) t.memo = [t.memo, '遠征: ' + it.tripName].filter(Boolean).join(' / '); }
      if (it.projName) { let id = projs.get(norm(it.projName)); if (!id && opt.createLinks) { id = uid('p') + 'j' + n; Store.put('misc', { id, _t: 'proj', name: it.projName, type: 'その他', scope: '個人', importId: impId }); projs.set(norm(it.projName), id); } t.projId = id || null; if (!id) t.memo = [t.memo, 'プロジェクト: ' + it.projName].filter(Boolean).join(' / '); }
      if (t.cat) { const list = t.kind === 'exp' ? S.expCats : S.incCats; if (!list.find(c => c.name === t.cat) && ![...newExp, ...newInc].includes(t.cat)) (t.kind === 'exp' ? newExp : newInc).push(t.cat); }
      Store.put('tx', t); n++;
    }
    if (newExp.length || newInc.length) Store.saveSettings({ expCats: [...S.expCats, ...newExp.map(name => ({ name, sport: false }))], incCats: [...S.incCats, ...newInc.map(name => ({ name, cls: 'misc' }))] });
    Store.put('misc', { id: impId, _t: 'imp', file: fileName, count: n, at: nowIso() });
    return n;
  }
  function undoImport(impId) {
    let n = 0;
    for (const t of Store.txs()) if (t.importId === impId) { Store.trash('tx', t.id); n++; }
    for (const d of [...Store.all('trip'), ...Store.all('proj')]) if (d.importId === impId) Store.trash('misc', d.id);
    const imp = Store.st.misc.get(impId); if (imp) Store.put('misc', Object.assign({}, imp, { undone: nowIso() }));
    return n;
  }
  return { save, safeName, txRows, saveXlsx, saveCsv, csvText, yearWorkbook, taxWorkbook, journalCsv, rcFileName, receiptsZip, TARGETS, readFile, sheetRows, guessHeader, guessMap, buildRows, commitImport, undoImport };
})();
