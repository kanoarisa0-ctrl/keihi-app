/* calc.js — 集計ロジック（DOM非依存・Nodeでも単体テスト可能） */
'use strict';
const Calc = (() => {
  const isAdv = t => t.burden === 'adv_company' || t.burden === 'adv_other';
  /* 円での支払額：カード請求額があればそれを優先、なければ保存時の円換算額 */
  // 実際の支払額（円）: カード確定請求額があればそれ、なければ円換算額。カード明細の返金・取消（refundJpy）は差し引く
  const eff = t => Math.max(0, (t.billed > 0 ? t.billed : (t.jpy || 0)) - (t.refundJpy > 0 ? t.refundJpy : 0));
  /* 精算された金額 */
  /* 円換算が未確定（外貨でレートもカード請求額も無い）。金額は 0 として扱わず、集計では件数を別に数える（Fin.jpyStatus の 'missing' と同じ定義） */
  /* 未払いの請求（予納金・遠征後の請求書など、K-40）。payStatus が無い支出は支払済み（既存の支出は変わらない） */
  const isUnpaidExp = t => !!t && t.kind === 'exp' && t.payStatus === 'unpaid';
  /* 経費計上日（確定申告の年の判定）。本人・税理士が決めた日（bookDate）が無ければ利用日 */
  const bookDateOf = t => (t && t.bookDate) || (t && t.date) || '';
  const isMissing = t => !!t && !!t.cur && t.cur !== 'JPY' && !(t.billed > 0) && !(t.jpy > 0);
  /* 円換算が暫定（あとで変わりうる）: カード払いで請求額が未確定、または取得できなかったので端末の直近のレートを使ったもの。
     現金などで利用日のレートを取得済みなら、その円換算で確定（カード明細で変わることはない） */
  const isCardPay = t => !!t.card || /カード|クレジット/i.test(String(t.method || ''));
  const isProvisional = t => !!t && !!t.cur && t.cur !== 'JPY' && !(t.billed > 0) && t.jpy > 0 && (t.kind === 'exp' && isCardPay(t) || !!(t.fxSource && t.fxSource.provisional) || !(t.rate > 0));
  /* 一部だけ受け取った立替（申請済み・確認中。未申請に戻したら数えない）。settle.got は受け取った合計（受け取りごとの記録は申請の batch.got） */
  const gotOf = t => (isAdv(t) && t.settle && ['filed', 'checking'].includes(t.settle.status) && t.settle.got > 0) ? t.settle.got : 0;
  /* 立替で申請する額。最終的な自己負担額（selfJpy）は会社などに請求しないので除く。
     settle.net の無い申請済み・精算済み（この扱いより前の申請）は、提出した額を変えないため支払額のまま */
  const isNet = t => !t.settle || !t.settle.status || t.settle.status === 'unfiled' || t.settle.net === true;
  const claimOf = t => isAdv(t) && isNet(t) && t.selfJpy > 0 ? Math.max(0, eff(t) - t.selfJpy) : eff(t);
  /* その他団体への立替の精算先（団体名、claimTo）。使った名前を、新しく使った順に */
  const claimOrgs = txs => [...new Set(txs.filter(t => t.kind === 'exp' && t.burden === 'adv_other' && t.claimTo).sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).map(t => t.claimTo))];
  /* 申請のときに settle.net を付けるか。自己負担額を 0円と入れた立替も付ける（後で差額を自己負担にしたとき、0円のままにしない） */
  const isNetClaim = t => isAdv(t) && isNet(t) && t.selfJpy != null && t.selfJpy !== '';
  const settledAmt = t => (isAdv(t) && t.settle && t.settle.status === 'settled')
    ? (t.settle.amount != null ? t.settle.amount : claimOf(t)) : gotOf(t);
  /* 最終的な自己負担額。selfJpy が明示されていればそれを優先 */
  function selfOf(t) {
    if (t.kind !== 'exp') return 0;
    if (t.selfJpy != null && t.selfJpy !== '') {
      // 返金で実際の支払額が自己負担額より少なくなったら、支払額まで（全額返金された支出を、自己負担や申告の経費に残さない。CHANGELOG 101）
      const own = t.refundJpy > 0 ? Math.min(+t.selfJpy, eff(t)) : +t.selfJpy;
      // 自己負担を除いて申請し、さらに差額が出たときは、その差額も自己負担に入れる
      return isAdv(t) && t.settle && t.settle.status === 'settled' && t.settle.net ? Math.max(own, eff(t) - settledAmt(t)) : own;
    }
    if (t.burden === 'company') return 0;
    if (isAdv(t)) return (t.settle && t.settle.status === 'settled') ? Math.max(0, eff(t) - settledAmt(t)) : 0;
    return eff(t);
  }
  // 会社負担分＝支払額のうち自己負担でない部分（自己負担額 selfJpy を指定した会社負担・立替は差し引く。精算済みの立替は精算額まで）
  const companyOf = t => {
    if (t.kind !== 'exp' || (t.burden !== 'company' && t.burden !== 'adv_company')) return 0;
    const rest = Math.max(0, eff(t) - (t.selfJpy != null && t.selfJpy !== '' ? +t.selfJpy : 0));
    // 自己負担額は支払額から引く。精算額からも引くと、自己負担を除いた額で精算されたときに二重に引いてしまう（CHANGELOG 100）
    return t.burden === 'adv_company' && t.settle && t.settle.status === 'settled' ? Math.min(rest, settledAmt(t)) : rest;
  };
  /* 精算後の返金などで、受け取った精算額が実際の支払額を上回った分（会社などへ返す必要がある金額） */
  const overpaid = t => (t.kind === 'exp' && isAdv(t) && t.settle && t.settle.status === 'settled') ? Math.max(0, settledAmt(t) - claimOf(t)) : 0;
  const unsettledOf = t => (t.kind === 'exp' && isAdv(t) && !(t.settle && t.settle.status === 'settled')) ? Math.max(0, claimOf(t) - gotOf(t)) : 0;
  const taxAmt = t => t.kind === 'exp' ? Math.round(selfOf(t) * ((t.taxRatio == null ? 100 : t.taxRatio) / 100)) : (t.jpy || 0);

  /* 個人収支に含めるか（管理区分が「個人」以外のプロジェクトは除外） */
  function isPersonal(t, projects) {
    if (t.scope) return t.scope === '個人'; // 取引ごとに管理区分を指定した場合はそれを優先（未指定ならプロジェクトに従う）
    if (!t.projId) return true;
    const p = projects.get ? projects.get(t.projId) : projects[t.projId];
    return !p || !p.scope || p.scope === '個人';
  }
  const inPeriod = (d, period) => !period || (d || '').startsWith(period); // period: 'YYYY' or 'YYYY-MM'

  /* ダッシュボード用の主要数値。txs は削除済みを除いた配列 */
  function summary(txs, projects, cats, period) {
    const sport = new Set((cats || []).filter(c => c.sport).map(c => c.name));
    const r = { income: 0, salary: 0, inkind: 0, expense: 0, paid: 0, sport: 0, self: 0, company: 0, advance: 0, count: 0, nMissing: 0, nMissingInc: 0, nProvisional: 0, unpaidExp: 0, nUnpaidExp: 0 };
    for (const t of txs) {
      if (!inPeriod(t.date, period) || !isPersonal(t, projects)) continue;
      // 実際の支出の集計には未払いの請求を含めない（件数・金額は別に数える。遠征費の集計 tripSummary には含める）
      if (isUnpaidExp(t)) { r.nUnpaidExp++; if (!isMissing(t)) r.unpaidExp += eff(t); continue; }
      r.count++;
      if (isMissing(t)) { if (t.kind === 'inc') r.nMissingInc++; else r.nMissing++; } else if (isProvisional(t)) r.nProvisional++;
      if (t.kind === 'inc') {
        if (t.incType === 'inkind') r.inkind += t.jpy || 0;
        else if (t.incCls === 'salary') r.salary += t.jpy || 0;
        else r.income += t.jpy || 0;
      } else {
        const s = selfOf(t);
        r.paid += eff(t); r.self += s; r.expense += s; r.company += companyOf(t);
        if (isAdv(t)) r.advance += eff(t);
        if (sport.has(t.cat) || t.tripId) r.sport += eff(t);
      }
    }
    r.balance = r.income - r.expense;
    return r;
  }
  /* 期間に依存しない「いま対応が必要な残高」 */
  function outstanding(txs) {
    // 件数は状態で数える（円換算未確定の立替・未入金も件数に入れ、金額には含めず unsettledMiss・unpaidMiss に数える）
    let unsettled = 0, unsettledN = 0, unsettledMiss = 0, unpaid = 0, unpaidN = 0, unpaidMiss = 0, overpay = 0, overpayN = 0, billUnpaid = 0, billUnpaidN = 0;
    for (const t of txs) {
      if (t.kind === 'exp' && isAdv(t) && !(t.settle && t.settle.status === 'settled')) { unsettledN++; if (isMissing(t)) unsettledMiss++; else unsettled += unsettledOf(t); }
      if (t.kind === 'inc' && t.payStatus !== 'paid' && t.incType !== 'inkind') { unpaidN++; if (isMissing(t)) unpaidMiss++; else unpaid += t.jpy || 0; }
      if (isUnpaidExp(t)) { billUnpaidN++; if (!isMissing(t)) billUnpaid += eff(t); }
      const o = overpaid(t); if (o) { overpay += o; overpayN++; }
    }
    return { unsettled, unsettledN, unsettledMiss, unpaid, unpaidN, unpaidMiss, overpay, overpayN, billUnpaid, billUnpaidN };
  }
  function monthly(txs, projects, year) {
    const rows = [];
    for (let m = 1; m <= 12; m++) rows.push({ m, ym: year + '-' + String(m).padStart(2, '0'), income: 0, expense: 0, paid: 0 });
    for (const t of txs) {
      if (!inPeriod(t.date, String(year)) || !isPersonal(t, projects) || isUnpaidExp(t)) continue; // 未払いの請求は実際の支出に含めない
      const r = rows[+t.date.slice(5, 7) - 1]; if (!r) continue;
      if (t.kind === 'inc') { if (t.incType !== 'inkind' && t.incCls !== 'salary') r.income += t.jpy || 0; }
      else { r.expense += selfOf(t); r.paid += eff(t); }
    }
    rows.forEach(r => r.balance = r.income - r.expense);
    return rows;
  }
  function byCategory(txs, kind, period, valueFn) {
    const m = new Map();
    for (const t of txs) {
      if (t.kind !== kind || !inPeriod(t.date, period) || isUnpaidExp(t)) continue; // 未払いの請求は実際の支出に含めない
      const k = t.cat || '未分類';
      const o = m.get(k) || { name: k, total: 0, self: 0, n: 0, nMissing: 0 };
      if (isMissing(t)) o.nMissing++;
      o.total += kind === 'exp' ? eff(t) : (t.jpy || 0); o.self += selfOf(t); o.n++;
      if (valueFn) o.v = (o.v || 0) + valueFn(t);
      m.set(k, o);
    }
    return [...m.values()].sort((a, b) => b.total - a.total);
  }
  function tripSummary(trip, txs) {
    // 遠征費の集計は未払いの請求も含める（unpaid に内数。本人の決定 2026-12-21）
    const r = { total: 0, self: 0, company: 0, advance: 0, settled: 0, unsettled: 0, overpaid: 0, income: 0, nMissingInc: 0, n: 0, cats: {}, confirmed: 0, provisional: 0, nProvisional: 0, nMissing: 0, unpaid: 0, nUnpaid: 0 };
    for (const t of txs) {
      if (t.tripId !== trip.id) continue;
      r.n++;
      if (t.kind === 'inc') { r.income += t.jpy || 0; if (isMissing(t)) r.nMissingInc++; continue; }
      // 外貨: カード確定請求額（確定）と為替レートによる暫定額を分けて数える。レート未確定は金額0のまま件数だけ
      if (t.cur && t.cur !== 'JPY') { if (isMissing(t)) r.nMissing++; else if (isProvisional(t)) { r.provisional += eff(t); r.nProvisional++; } else r.confirmed += eff(t); }
      r.total += eff(t); r.self += selfOf(t); r.company += companyOf(t);
      if (isUnpaidExp(t)) { r.nUnpaid++; r.unpaid += eff(t); }
      if (isAdv(t)) r.advance += eff(t);
      r.settled += settledAmt(t); r.unsettled += unsettledOf(t); r.overpaid += overpaid(t);
      if (!isMissing(t)) r.cats[t.cat || '未分類'] = (r.cats[t.cat || '未分類'] || 0) + eff(t); // 円換算未確定は費目別の金額に入れない（件数は nMissing）
    }
    return r;
  }
  function projectSummary(proj, txs) {
    // total は総費用（自分・会社・立替の全部。未払いの請求を含む）、expense は自己負担。予算は総費用と比べる
    const r = { income: 0, expense: 0, received: 0, unpaid: 0, n: 0, nMissing: 0, nMissingExp: 0, total: 0, company: 0, advance: 0, settled: 0, unsettled: 0, budget: proj.budget > 0 ? proj.budget : 0 };
    for (const t of txs) {
      if (t.projId !== proj.id) continue;
      r.n++; if (isMissing(t)) r.nMissing++;
      if (t.kind === 'inc') {
        if (t.incType === 'inkind') continue;
        r.income += t.jpy || 0;
        if (t.payStatus === 'paid') r.received += t.jpy || 0; else r.unpaid += t.jpy || 0;
      } else {
        r.expense += selfOf(t); r.total += eff(t); r.company += companyOf(t); if (isMissing(t)) r.nMissingExp++;
        if (isAdv(t)) r.advance += eff(t);
        r.settled += settledAmt(t); r.unsettled += unsettledOf(t);
      }
    }
    r.balance = r.income - r.expense;
    r.other = Math.max(0, r.total - r.expense - r.company); // 自己負担にも会社負担にも入らない分（その他団体への立替など）
    r.budgetLeft = r.budget ? r.budget - r.total : null; r.over = r.budget > 0 && r.total > r.budget;
    return r;
  }
  /* 確定申告用の年間整理（判断はしない。設定された区分どおりに集計するだけ） */
  function taxReport(txs, projects, year) {
    const r = { year, miscIncome: 0, miscExpense: 0, salary: 0, inkind: 0, review: [], excluded: [], incByCat: {}, expByCat: {}, self: 0, company: 0, advSettled: 0, targets: [], missing: [], unpaid: [] };
    for (const t of txs) {
      // 年は経費計上日（bookDate）で判定（無ければ利用日）。支払年に固定しない（本人の決定 2026-12-21。税理士と相談して後から変えられる）
      if (!inPeriod(bookDateOf(t), String(year)) || !isPersonal(t, projects)) continue;
      if (isUnpaidExp(t)) r.unpaid.push(t); // 未払いの請求（申告の画面で知らせる）
      if (t.kind === 'exp') { r.self += selfOf(t); r.company += companyOf(t); r.advSettled += settledAmt(t); }
      const st = t.tax || 'review';
      if (st === 'review') { r.review.push(t); continue; }
      if (st === 'exclude') { r.excluded.push(t); continue; }
      r.targets.push(t);
      if (isMissing(t)) r.missing.push(t); // 申告対象だが円換算が未確定（金額に含まれていない）
      if (t.kind === 'inc') {
        if (t.incCls === 'salary') r.salary += t.jpy || 0;
        else if (t.incType === 'inkind') r.inkind += t.jpy || 0;
        else { r.miscIncome += t.jpy || 0; r.incByCat[t.cat || '未分類'] = (r.incByCat[t.cat || '未分類'] || 0) + (t.jpy || 0); }
      } else {
        const a = taxAmt(t);
        r.miscExpense += a; r.expByCat[t.cat || '未分類'] = (r.expByCat[t.cat || '未分類'] || 0) + a;
      }
    }
    r.net = r.miscIncome - r.miscExpense;
    return r;
  }
  /* 重複候補：同じ種別・日付・金額・通貨（支払先が両方あれば一致または包含） */
  function findDuplicates(t, txs) {
    return txs.filter(o => o.id !== t.id && o.kind === t.kind && o.date === t.date && o.cur === t.cur
      && Math.abs((o.amount || 0) - (t.amount || 0)) < 0.005
      && (!o.payee || !t.payee || norm(o.payee).includes(norm(t.payee)) || norm(t.payee).includes(norm(o.payee))));
  }
  function norm(s) { return String(s || '').toLowerCase().replace(/[\s　・\-‐－.,、。()（）株式会社㈱]/g, ''); }
  /* 応援チケット残数 */
  function ticketState(sup, uses, todayStr) {
    const used = uses.filter(u => u.supId === sup.id).reduce((s, u) => s + (u.count || 0), 0);
    const issued = sup.tickets || 0;
    const expired = !!(sup.expiry && todayStr && sup.expiry < todayStr);
    return { issued, used, left: Math.max(0, issued - used), expired };
  }
  function ticketsFor(amount, cfg) {
    const units = Math.floor((amount || 0) / (cfg.unitPrice || 10000));
    let n = units * (cfg.perUnit || 1);
    if (cfg.bonusEvery > 0 && cfg.bonusTickets > 0) n += Math.floor(units / cfg.bonusEvery) * cfg.bonusTickets;
    return n;
  }
  /* 精算額をまとめて記録したとき、各取引へ按分（端数は最後の1件で調整） */
  function prorate(txs, total) {
    // 円換算が未確定の取引には按分しない（null。金額が分からないものに 0 円を記録しない）
    const known = txs.filter(t => !isMissing(t)), base = known.reduce((s, t) => s + claimOf(t), 0);
    if (!base) return txs.map(t => (isMissing(t) ? null : 0));
    // 累計を丸めた差を割り当てる。合計が必ず一致し、どの支出も 0円未満・申請額超えにならない（少額の支出が多いと、最後の1件に端数がたまってマイナスになっていた）
    let cum = 0, acc = 0;
    return txs.map(t => { if (isMissing(t)) return null; cum += claimOf(t); const v = Math.round(total * cum / base) - acc; acc += v; return v; });
  }
  /* ---- ホームの「やること」・取引一覧の絞り込み（#tx?f=...）で使う判定。どちらも同じ定義を使う ---- */
  const isCardMethod = m => /カード|クレジット/.test(String(m || ''));
  const settleSt = t => (t.settle && t.settle.status) || 'unfiled';
  const TX_FLAGS = {
    // 要確認: カテゴリー未設定・支払先（支払元）未入力・未来の日付
    review: (t, td) => !t.cat || !String(t.payee || '').trim() || !!(td && t.date && t.date > td),
    ratemissing: t => !!t.rateMissing || isMissing(t),
    cardbill: t => t.kind === 'exp' && !!t.cur && t.cur !== 'JPY' && isCardMethod(t.method) && (t.billed == null || t.billed === ''),
    unfiled: t => t.kind === 'exp' && isAdv(t) && settleSt(t) === 'unfiled',
    unsettled: t => t.kind === 'exp' && isAdv(t) && (settleSt(t) === 'filed' || settleSt(t) === 'checking'),
    unpaid: t => t.kind === 'inc' && t.payStatus !== 'paid' && t.incType !== 'inkind',
    billunpaid: t => isUnpaidExp(t), // 未払いの請求（予納金・遠征後の請求書など）
  };
  const txFlag = (name, t, td) => !!(TX_FLAGS[name] && TX_FLAGS[name](t, td));
  /* 取引から「やること」の件数をまとめて数える（1回の走査で済ませる。5,000件でも数ms） */
  function todoCounts(txs, td, year) {
    const r = { review: 0, noCat: 0, noPayee: 0, future: 0, ratemissing: 0, cardbill: 0, cardbillAmt: 0, unfiled: 0, unfiledAmt: 0, unfiledMiss: 0, unfiledOther: 0, unsettledMiss: 0, unpaidMiss: 0,
      unsettled: 0, unsettledAmt: 0, filed: 0, checking: 0, unpaid: 0, unpaidAmt: 0, late: 0, lateAmt: 0, taxReview: 0, billunpaid: 0, billunpaidAmt: 0, billDue: 0, billOverdue: 0 };
    const soon = td ? new Date(new Date(td + 'T00:00:00Z').getTime() + 7 * 86400000).toISOString().slice(0, 10) : '';
    for (const t of txs) {
      if (TX_FLAGS.review(t, td)) { r.review++; if (!t.cat) r.noCat++; if (!String(t.payee || '').trim()) r.noPayee++; if (td && t.date > td) r.future++; }
      if (TX_FLAGS.ratemissing(t)) r.ratemissing++;
      if (TX_FLAGS.cardbill(t)) { r.cardbill++; r.cardbillAmt += t.jpy || 0; }
      if (TX_FLAGS.unfiled(t)) { r.unfiled++; if (isMissing(t)) r.unfiledMiss++; else r.unfiledAmt += claimOf(t); if (t.burden === 'adv_other') r.unfiledOther++; }
      if (TX_FLAGS.unsettled(t)) { r.unsettled++; if (isMissing(t)) r.unsettledMiss++; else r.unsettledAmt += unsettledOf(t); if (settleSt(t) === 'filed') r.filed++; else r.checking++; }
      if (TX_FLAGS.unpaid(t)) { r.unpaid++; if (isMissing(t)) r.unpaidMiss++; else r.unpaidAmt += t.jpy || 0; if (t.dueDate && td && t.dueDate < td) { r.late++; r.lateAmt += t.jpy || 0; } }
      if (TX_FLAGS.billunpaid(t)) { r.billunpaid++; if (!isMissing(t)) r.billunpaidAmt += eff(t); if (t.dueDate && td && t.dueDate <= soon) { r.billDue++; if (t.dueDate < td) r.billOverdue++; } }
      if (year && bookDateOf(t).startsWith(String(year)) && (t.tax || 'review') === 'review') r.taxReview++;
    }
    return r;
  }
  return { isAdv, isUnpaidExp, bookDateOf, isMissing, isProvisional, isCardPay, overpaid, eff, selfOf, companyOf, claimOf, isNetClaim, claimOrgs, settledAmt, gotOf, unsettledOf, taxAmt, isPersonal, summary, outstanding, txFlag, todoCounts, TX_FLAGS: Object.keys(TX_FLAGS), monthly, byCategory, tripSummary, projectSummary, taxReport, findDuplicates, ticketState, ticketsFor, prorate };
})();
if (typeof module !== 'undefined') module.exports = Calc;
