/* billing.js — 予納金・遠征費の請求と支払いの管理（2026-12-21、K-40）。DOM 非依存（Node でも単体テスト可能）
   新しい種類のデータは作らず、既存の「支出（tx）」「遠征（misc _t:'trip'）」「返金（tx.refunds）」に任意の項目を足す。
   - tx.payStatus: 'unpaid'（未払い）。無い・'paid' なら支払済み（既存の支出はすべて支払済みのまま。書き換えない）
   - tx.dueDate（支払期限）・tx.paidDate（実際の支払日）・tx.bookDate（経費計上日。無ければ利用日。税理士と相談して後から変えられる）
   - tx.bill: 請求書の情報 { doc, stage, issue, event, eventNo, from, to, amounts, breakdown, rcIds, refundDue, final }（読み取った値をそのまま。推測で埋めない）
   - trip.billDone: 最終精算の完了日（本人が完了にした日）
   遠征費総額（未払いを含む）と、実際の支出の集計（支払済みだけ）を分ける。予納金と最終請求書の「遠征費総額」は二重に数えない（支出は1回の支払い＝1件。総額は照合の参考だけ） */
'use strict';
const Billing = (() => {
  const C = () => (typeof Calc !== 'undefined' ? Calc : require('./calc.js'));
  const STAGES = [['deposit', '予納金'], ['final', '最終精算（追加請求）'], ['extra', '追加請求'], ['other', '請求']];
  const STAGE_LABEL = Object.fromEntries(STAGES);
  const BILL_DOCS = ['invoice', 'expense_report'];
  const PAY_DOCS = ['bank_transfer', 'payment_statement'];
  const isUnpaid = t => !!t && t.kind === 'exp' && t.payStatus === 'unpaid';
  const isBill = t => !!t && t.kind === 'exp' && (!!t.bill || t.payStatus === 'unpaid');
  const yenOf = t => C().eff(t);
  const nrm = s => String(s || '').toLowerCase().replace(/株式会社|㈱|(公益|一般)(社団|財団)法人/g, '').replace(/[\s　・\-‐－.,、。()（）「」]/g, '');
  const sim = (a, b) => { a = nrm(a); b = nrm(b); if (!a || !b) return 0; if (a === b) return 1; if (a.includes(b) || b.includes(a)) return 0.8; let n = 0; for (const ch of new Set(a)) if (b.includes(ch)) n++; return n / Math.max(new Set(a).size, new Set(b).size) * 0.6; };
  /* 経費計上日（確定申告の年の判定に使う）。本人・税理士が決めた日があればそれ、無ければ利用日 */
  const bookDate = t => (t && t.bookDate) || (t && t.date) || '';

  /* 読み取り結果（rc.ai.fields）→ 支出の bill。stage は書類の記載（予納金／最終）から。読み取れない項目は入れない */
  function fromFields(f, rcId) {
    const b = { doc: f.docType || 'invoice', stage: f.stage === 'deposit' ? 'deposit' : f.stage === 'final' ? 'final' : 'other' };
    if (f.issueDate) b.issue = f.issueDate;
    if (f.event) b.event = f.event;
    if (f.eventNo) b.eventNo = f.eventNo;
    if (f.periodFrom) b.from = f.periodFrom;
    if (f.periodTo) b.to = f.periodTo;
    if (f.amounts) b.amounts = Object.assign({}, f.amounts);
    if (f.breakdown && f.breakdown.length) b.breakdown = f.breakdown.map(x => ({ item: x.item, amount: x.amount }));
    if (f.amounts && f.amounts.refund > 0) b.refundDue = f.amounts.refund;
    if (rcId) b.rcIds = [rcId];
    return b;
  }
  /* 書類の利用日の既定（本人の決定 2026-12-21: 遠征期間の初日）。期間が無ければ遠征の初日。発行日・支払期限は使わない */
  function defaultDate(f, trip) {
    if (f && f.periodFrom) return f.periodFrom;
    if (trip && trip.start) return trip.start;
    return '';
  }
  /* 大会名・期間から遠征を探す（提案だけ。見つからなければ null） */
  function tripFor(f, trips) {
    if (!f || !trips || !trips.length) return null;
    const live = trips.filter(t => t && !t.del);
    if (f.event) {
      const byName = live.map(t => ({ t, s: sim(t.name, f.event) })).filter(x => x.s >= 0.8).sort((a, b) => b.s - a.s);
      if (byName.length === 1 || (byName.length > 1 && byName[0].s > byName[1].s)) return byName[0].t;
    }
    if (f.periodFrom) {
      const on = live.filter(t => t.start && t.end && t.start <= f.periodFrom && f.periodFrom <= t.end);
      if (on.length === 1) return on[0];
      const ov = live.filter(t => t.start && t.end && f.periodTo && t.start <= f.periodTo && f.periodFrom <= t.end);
      if (ov.length === 1) return ov[0];
    }
    return null;
  }
  /* 最終請求の金額の確認: 遠征費総額で登録しようとしている（予納金をもう一度払うことになる）なら、追加請求額を返す */
  function finalCheck(f, amount, txs, tripId) {
    const a = (f && f.amounts) || {};
    if (!(amount > 0)) return null;
    const dep = a.deposit > 0 ? a.deposit : depositOf(txs, tripId);
    const add = a.additional > 0 ? a.additional : (a.total_cost > 0 && dep > 0 && a.total_cost > dep ? a.total_cost - dep : 0);
    if (a.total_cost > 0 && dep > 0 && Math.abs(amount - a.total_cost) <= 1 && add > 0 && Math.abs(add - amount) > 1)
      return { warn: '遠征費総額（' + a.total_cost + '円）で登録しようとしています。予納金（' + dep + '円）を支払済みなら、今回の支払いは追加請求額の ' + add + '円です（予納金を二重に計上しません）', fix: add };
    return null;
  }
  const depositOf = (txs, tripId) => tripId ? (txs || []).filter(t => !t.del && t.tripId === tripId && t.bill && t.bill.stage === 'deposit').reduce((n, t) => n + (t.amount || 0), 0) : 0;

  /* 振込明細・支払証明 → 支払済みにする未払いの請求の候補（金額が同じ。支払先が似ている・同じ遠征・大会名が同じ）。点数の高い順 */
  function payCands(p, txs) {
    const amt = +p.amount || 0; if (!(amt > 0)) return [];
    // 内訳ごとに分けた請求（同じ group）は、まとめて1回の支払いとして比べる
    const units = new Map();
    for (const t of txs || []) {
      if (!isUnpaid(t) || t.del) continue;
      const k = t.bill && t.bill.group ? 'g:' + t.bill.group : t.id;
      const u = units.get(k) || { lead: t, list: [] }; u.list.push(t); if (t.id === (t.bill && t.bill.group)) u.lead = t; units.set(k, u);
    }
    return [...units.values()].filter(u => (!p.cur || p.cur === 'JPY' ? (u.lead.cur || 'JPY') === 'JPY' : u.lead.cur === p.cur)).map(u => {
      const t = u.lead, ta = u.list.reduce((n, x) => n + (!p.cur || p.cur === 'JPY' ? yenOf(x) : (x.amount || 0)), 0);
      if (Math.abs(ta - amt) > 1) return null;
      const ps = Math.max(sim(p.payee, t.payee), p.event && t.bill && t.bill.event ? sim(p.event, t.bill.event) : 0);
      const trip = p.tripId && t.tripId === p.tripId;
      if (ps < 0.3 && !trip) return null;
      return { id: t.id, t, ids: u.list.map(x => x.id), score: Math.round(ps * 60) + (trip ? 30 : 0) + (t.dueDate && p.date && p.date <= t.dueDate ? 5 : 0) };
    }).filter(Boolean).sort((a, b) => b.score - a.score);
  }
  /* 返金の書類 → 返金を記録する元の支出の候補（同じ支払先・同じ遠征の支出。返金予定額が同じものを優先）。返金額が支払額を超えるものは除く */
  function refundCands(p, txs) {
    const amt = +p.amount || 0; if (!(amt > 0)) return [];
    return (txs || []).filter(t => t && !t.del && t.kind === 'exp' && (t.cur || 'JPY') === 'JPY').map(t => {
      if (amt > yenOf(t) + 1) return null;
      const ps = Math.max(sim(p.payee, t.payee), p.event && t.bill && t.bill.event ? sim(p.event, t.bill.event) : 0);
      const trip = p.tripId && t.tripId === p.tripId;
      if (ps < 0.3 && !trip) return null;
      const due = t.bill && t.bill.refundDue > 0 && Math.abs(t.bill.refundDue - refunded(t) - amt) <= 1;
      return { id: t.id, t, score: Math.round(ps * 40) + (trip ? 20 : 0) + (due ? 50 : 0) + (t.bill ? 10 : 0) + (t.bill && t.bill.stage === 'deposit' ? 5 : 0) };
    }).filter(Boolean).sort((a, b) => b.score - a.score);
  }
  /* 最終精算で予納金が余った（返金になる）書類 → 返金予定を記録する予納金の支出の候補 */
  function depositCands(p, txs) {
    return (txs || []).filter(t => t && !t.del && t.kind === 'exp' && t.bill && t.bill.stage === 'deposit').map(t => {
      const ps = Math.max(sim(p.payee, t.payee), p.event && t.bill.event ? sim(p.event, t.bill.event) : 0);
      const trip = p.tripId && t.tripId === p.tripId;
      if (ps < 0.3 && !trip) return null;
      const dep = p.amounts && p.amounts.deposit > 0 && Math.abs(p.amounts.deposit - (t.amount || 0)) <= 1;
      return { id: t.id, t, score: Math.round(ps * 40) + (trip ? 30 : 0) + (dep ? 30 : 0) };
    }).filter(Boolean).sort((a, b) => b.score - a.score);
  }
  const best = cs => cs.length === 1 || (cs.length > 1 && cs[0].score - cs[1].score >= 15) ? cs[0] : null;
  const refunded = t => (t && t.refundJpy > 0 ? t.refundJpy : 0);
  const refundPending = t => (t && t.bill && t.bill.refundDue > 0 ? Math.max(0, t.bill.refundDue - refunded(t)) : 0);

  /* 支払済みにする（振込明細・カード明細・手動）。元の支出の金額は変えない。via: 'transfer' | 'card' | 'manual' */
  function markPaid(t, date, via, rcId) {
    const o = Object.assign({}, t, { payStatus: 'paid', paidDate: date || t.paidDate || null, paidVia: via || 'manual' });
    if (rcId) {
      o.receiptIds = [...new Set([...(t.receiptIds || []), rcId])];
      if (o.bill) o.bill = Object.assign({}, o.bill, { rcIds: [...new Set([...(o.bill.rcIds || []), rcId])] });
    }
    return o;
  }
  /* 返金を記録する（カード明細の返金と同じ refunds。元の金額は変えない） */
  function addRefund(t, jpy, date, rcId) {
    const rf = { date: date || null, jpy: Math.round(jpy), src: 'doc', rcId: rcId || undefined, at: new Date().toISOString() };
    const refunds = (t.refunds || []).concat([rf]);
    const o = Object.assign({}, t, { refunds, refundJpy: refunds.reduce((n, x) => n + (x.jpy || 0), 0) });
    if (rcId) o.receiptIds = [...new Set([...(t.receiptIds || []), rcId])];
    return o;
  }
  /* 最終精算書で返金になる（追加の支払いが無い）: 予納金の支出に返金予定額と書類を記録する */
  function addRefundDue(t, f, rcId) {
    const a = (f && f.amounts) || {};
    const bill = Object.assign({}, t.bill || { stage: 'deposit' }, { refundDue: a.refund > 0 ? a.refund : (t.bill && t.bill.refundDue) || 0,
      final: { issue: f.issueDate || undefined, amounts: f.amounts ? Object.assign({}, f.amounts) : undefined, breakdown: f.breakdown || undefined, rcId: rcId || undefined } });
    if (rcId) bill.rcIds = [...new Set([...(bill.rcIds || []), rcId])];
    return Object.assign({}, t, { bill, receiptIds: rcId ? [...new Set([...(t.receiptIds || []), rcId])] : t.receiptIds });
  }
  /* 内訳ごとに支出を分ける（本人が選んだときだけ）。元の支出は最初の内訳（＋内訳に入らない残り）、残りの内訳は新しい支出。
     支払いは1回のままなので、同じ group を持たせ、支払済みにするときはまとめて扱う。円の支出だけ */
  function split(t, newId) {
    const bd = (t.bill && t.bill.breakdown) || [];
    if ((t.cur || 'JPY') !== 'JPY' || bd.length < 2 || t.refundJpy > 0) return null;
    const sum = bd.reduce((n, x) => n + (x.amount || 0), 0);
    if (!(sum > 0) || sum > t.amount + 1) return null;
    const group = t.bill.group || t.id, total = t.amount;
    const first = Object.assign({}, t, { amount: total - (sum - bd[0].amount), jpy: total - (sum - bd[0].amount), desc: bd[0].item, bill: Object.assign({}, t.bill, { group, part: bd[0].item, groupTotal: total }) });
    const rest = bd.slice(1).map((x, i) => Object.assign({}, t, { id: newId(i), amount: x.amount, jpy: x.amount, desc: x.item, cat: '', receiptIds: [], created: undefined, updated: undefined, _sync: undefined, cardMatched: undefined, conf: undefined, hist: undefined,
      memo: '「' + (t.payee || '') + '」の請求の内訳（' + (t.bill.event || '') + '）', bill: Object.assign({}, t.bill, { group, part: x.item, groupTotal: total, rcIds: t.bill.rcIds, refundDue: undefined, final: undefined }) }));
    // 支出全体に1つだけの金額（自己負担額・精算された額・カード請求額・手数料）は、内訳の金額の割合で分ける。そのまま写すと内訳の数だけ重複して数える（端数は最初の内訳。2026-12-30）
    const spread = (v, set) => { if (v == null || v === '') return; let left = +v; for (const o of rest) { const x = Math.round(+v * o.amount / total); left -= x; set(o, x); } set(first, left); };
    spread(t.selfJpy, (o, v) => { o.selfJpy = v; });
    if (t.settle) for (const k of ['amount', 'got']) spread(t.settle[k], (o, v) => { o.settle = Object.assign({}, o.settle || t.settle, { [k]: v }); });
    if (t.billed > 0) spread(t.billed, (o, v) => { o.billed = v; });
    if (t.fee > 0) spread(t.fee, (o, v) => { o.fee = v; });
    return [first].concat(rest).map(o => { for (const x of [o, o.bill]) Object.keys(x).forEach(k => x[k] === undefined && delete x[k]); return o; });
  }
  /* 同じ遠征（または同じ支払先・大会）に、同じ段階・同じ金額の請求がすでにあるか（同じ請求書の二重登録の防止。予納金・追加請求・最終精算書） */
  function sameBill(p, txs) {
    const amt = +p.amount || 0; if (!(amt > 0)) return null;
    return (txs || []).find(t => t && !t.del && t.kind === 'exp' && t.bill && Math.abs((t.amount || 0) - amt) <= 1 && (t.bill.stage === p.stage || (t.bill.issue && p.issue && t.bill.issue === p.issue))
      && ((p.tripId && t.tripId === p.tripId) || sim(p.payee, t.payee) >= 0.8 || (p.event && t.bill.event && sim(p.event, t.bill.event) >= 0.8))) || null;
  }
  const groupOf = (t, txs) => t && t.bill && t.bill.group ? (txs || []).filter(x => !x.del && x.bill && x.bill.group === t.bill.group) : [t];

  /* 遠征ごとの請求・支払いの状況。txs は削除済みを除いた配列。
     遠征費総額＝支払済み＋未払い（返金済みは差し引く）。実際の支出の集計（Calc.summary 等）は支払済みだけ */
  function tripStatus(trip, txs) {
    const r = { total: 0, paid: 0, unpaid: 0, nUnpaid: 0, refundDue: 0, refunded: 0, deposit: 0, additional: 0, nBills: 0, due: null, overdue: 0, docTotal: null, docs: [], bills: [], hasFinal: false, ready: false, done: !!(trip && trip.billDone), doneAt: trip && trip.billDone || null };
    if (!trip) return r;
    const now = new Date(), td = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10); // 端末の日付（UTC のままだと日本時間の朝9時まで前日になる）
    for (const t of txs) {
      if (t.tripId !== trip.id || t.kind !== 'exp') continue;
      const v = C().isMissing(t) ? 0 : yenOf(t);
      r.total += v; r.refunded += refunded(t);
      if (isUnpaid(t)) { r.unpaid += v; r.nUnpaid++; if (t.dueDate && (!r.due || t.dueDate < r.due)) r.due = t.dueDate; if (t.dueDate && t.dueDate < td) r.overdue++; } else r.paid += v;
      if (!t.bill) continue;
      r.nBills++; r.bills.push(t);
      r.refundDue += refundPending(t);
      if (t.bill.stage === 'deposit') r.deposit += t.amount || 0; else r.additional += t.amount || 0;
      if (t.bill.stage === 'final' || t.bill.final) r.hasFinal = true;
      const a = (t.bill.final && t.bill.final.amounts) || (t.bill.stage === 'final' && t.bill.amounts) || null;
      if (a && a.total_cost > 0) r.docTotal = a.total_cost;
      for (const id of new Set([...(t.receiptIds || []), ...(t.bill.rcIds || [])])) if (!r.docs.includes(id)) r.docs.push(id);
    }
    r.bills.sort((a, b) => (a.bill.stage === 'deposit' ? 0 : 1) - (b.bill.stage === 'deposit' ? 0 : 1) || String(a.bill.issue || a.date).localeCompare(String(b.bill.issue || b.date)));
    // 書類の遠征費総額と、登録した支払い（予納金＋追加請求−返金）の比較（予納金を二重に数えていないかの確認）
    if (r.docTotal != null) { const sum = r.deposit + r.additional - (r.refunded + r.refundDue); r.docDiff = Math.round(sum - r.docTotal); }
    r.ready = r.hasFinal && !r.nUnpaid && !r.refundDue;
    return r;
  }
  /* 支払期限が近い（days 日以内）・過ぎた未払いの請求 */
  function dueSoon(txs, td, days) {
    const lim = addDays(td, days == null ? 7 : days);
    return (txs || []).filter(t => isUnpaid(t) && !t.del && t.dueDate && t.dueDate <= lim).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  }
  function addDays(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
  return { STAGES, STAGE_LABEL, BILL_DOCS, PAY_DOCS, isUnpaid, isBill, bookDate, fromFields, defaultDate, tripFor, finalCheck, sameBill, payCands, refundCands, depositCands, best, refunded, refundPending, markPaid, addRefund, addRefundDue, split, groupOf, tripStatus, dueSoon, sim };
})();
if (typeof module !== 'undefined') module.exports = Billing;
