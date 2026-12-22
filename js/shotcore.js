/* shotcore.js — スクリーンショット・領収書のまとめ取り込み（2026-12-17〜）の計算部分（DOM非依存・Node で単体テスト可能）
   AI の読み取り結果（AiPrompt.parseShots の images）から、
     1. 同じ決済が別の画像にも写っているもの（重複）と、決済履歴・紙の領収書・電子領収書が同じ取引のものを1件の候補にまとめる
     2. 登録済みの支出と同じ決済（二重登録）を見つける
     3. 確信度の低い候補だけ「要確認」にする
     4. カード利用明細の行は、既存のカード明細の照合（Fin.matchStatement）に渡せる形にまとめる（重複した行は除く）
   画面と保存は shots.js。照合の点数・店名の比較は finance.js（Fin）を使い、同じ処理を二重に作らない。 */
'use strict';
const ShotCore = (() => {
  const F = () => (typeof Fin !== 'undefined' ? Fin : require('./finance.js'));
  const C = () => (typeof Calc !== 'undefined' ? Calc : require('./calc.js'));
  const dayNum = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN; };
  const minOf = t => { const m = /^(\d{2}):(\d{2})/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const FAM = { paper_receipt: 'receipt', e_receipt: 'receipt', payment_history: 'history', card_statement: 'stmt' };
  const DOC_LABEL = { paper_receipt: '紙の領収書', e_receipt: '電子領収書', payment_history: '決済履歴', card_statement: 'カード明細', other: 'その他' };
  const SVC_LABEL = { alipay: 'Alipay', wechat: 'WeChat Pay', paypay: 'PayPay', unionpay: '銀聯', applepay: 'Apple Pay' };
  const names = r => [r.payee].concat(r.alts || []).filter(Boolean);
  /* 2つの名前の集まりのうち、最も近い組み合わせの類似度 */
  function nameSim(a, b) { let m = 0; for (const x of a) for (const y of b) { m = Math.max(m, F().payeeSim(x, y)); if (m >= 1) return 1; } return m; }

  /* 画像ごとの読み取り結果 → 決済の記録の一覧。shots: [{ rcId, image: parseShots の1画像 }] */
  function records(shots) {
    const recs = [], stmt = [], incoming = [];
    for (const s of shots) {
      const im = s.image; if (!im) continue;
      const fam = FAM[im.docType];
      if (!fam) continue; // 経費と関係ない画像（other）
      im.entries.forEach((e, i) => {
        const r = Object.assign({ rid: s.rcId + '#' + i, rcId: s.rcId, docType: im.docType, fam }, e);
        // カード明細で円の請求額がある行は、カード明細の照合へ。円の額が無い外貨の行（未確定の利用）は決済の記録として扱う
        if (r.incoming) incoming.push(r); // 受け取ったお金（精算金・送金の受け取り）は経費にしない
        else if (fam === 'stmt' && r.jpy > 0) stmt.push(r); else recs.push(r);
      });
    }
    return { recs, stmt, incoming };
  }

  /* 2つの記録が同じ決済か。返り値 { s: 強さ（60以上でまとめる）, maybe: 同じ決済の可能性があるが決め手がない } */
  function sameEntry(a, b) {
    const no = { s: 0 };
    if (a.rcId === b.rcId) return no; // 同じ画像の別の行は別の決済（同じ店で2回買った場合など）
    if (!!a.refund !== !!b.refund) return no;
    if (a.cur && b.cur && a.cur !== b.cur) return no;
    if (Math.abs((a.amount || 0) - (b.amount || 0)) >= ((a.cur || b.cur) === 'JPY' ? 0.6 : 0.005)) return no;
    const dd = Math.abs(dayNum(a.date) - dayNum(b.date));
    if (!(dd === 0 || (dd === 1 && (!a.dateConfident || !b.dateConfident)))) return no;
    if (a.orderNo && b.orderNo) return a.orderNo.replace(/\s/g, '') === b.orderNo.replace(/\s/g, '') ? { s: 100 } : no;
    const ps = nameSim(names(a), names(b));
    const ta = minOf(a.time), tb = minOf(b.time);
    if (ta != null && tb != null) {
      const dt = Math.abs(ta - tb);
      if (a.fam === b.fam) return dt <= 2 ? { s: 90 } : no; // 同じ種類の画面の同じ決済なら時刻は一致する
      if (dt <= 20) return { s: 80 }; // 紙の領収書の時刻と決済の時刻は数分ずれることがある
      if (dt <= 90 && ps >= 0.5) return { s: 65 };
      return no;
    }
    if (ps >= 0.5) return { s: 70 };
    return dd === 0 ? { s: 0, maybe: true } : no; // 金額・日付だけ一致（店名が別の言語で別名も無い等）。まとめず本人に確認してもらう
  }

  /* 記録をまとめる（強い組み合わせから順に。1つのまとまりに同じ画像の記録は1つだけ） */
  function group(recs) {
    const parent = recs.map((_, i) => i), find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const imgs = recs.map(r => new Set([r.rcId]));
    const pairs = [], maybe = [];
    for (let i = 0; i < recs.length; i++) for (let j = i + 1; j < recs.length; j++) {
      const m = sameEntry(recs[i], recs[j]);
      if (m.s >= 60) pairs.push([m.s, i, j]); else if (m.maybe) maybe.push([i, j]);
    }
    pairs.sort((x, y) => y[0] - x[0]);
    for (const [, i, j] of pairs) {
      const a = find(i), b = find(j); if (a === b) continue;
      if ([...imgs[b]].some(x => imgs[a].has(x))) continue;
      parent[b] = a; imgs[b].forEach(x => imgs[a].add(x));
    }
    const by = new Map(); recs.forEach((r, i) => { const k = find(i); if (!by.has(k)) by.set(k, []); by.get(k).push(r); });
    const groups = [...by.values()];
    const gOf = new Map(); groups.forEach(g => g.forEach(r => gOf.set(r.rid, g)));
    for (const [i, j] of maybe) { const a = gOf.get(recs[i].rid), b = gOf.get(recs[j].rid); if (a !== b) { a.maybe = (a.maybe || 0) + 1; b.maybe = (b.maybe || 0) + 1; } }
    return groups;
  }

  /* 登録済みの支出のうち、同じ決済と思われるもの（点数の高い順） */
  function findExisting(c, txs) {
    const nm = names(c);
    return txs.filter(t => t && !t.del && t.kind === 'exp').map(t => {
      const fx = c.cur && c.cur !== 'JPY';
      const same = fx ? t.cur === c.cur && Math.abs((t.amount || 0) - c.amount) < 0.01 : (!t.cur || t.cur === 'JPY' || t.billed > 0) && Math.abs(C().eff(t) - c.amount) <= 1;
      if (!same) return null;
      const dd = Math.abs(dayNum(t.date) - dayNum(c.date)); if (!(dd <= (c.dateConfident ? 1 : 3))) return null;
      const ps = Math.max(0, ...nm.map(n => F().payeeSimT(n, t)));
      const tt = minOf(t.time), tc = minOf(c.time), timeOk = tt != null && tc != null && Math.abs(tt - tc) <= 20;
      if (tt != null && tc != null && !timeOk && ps < 0.5) return null;
      if (!(ps >= 0.5 || timeOk)) return null;
      return { id: t.id, score: Math.round(ps * 50) + (timeOk ? 40 : 0) + (1 - Math.min(dd, 1)) * 10, ps, dd };
    }).filter(Boolean).sort((a, b) => b.score - a.score);
  }

  /* 返金・取消の元になった支出の候補（同じ通貨・店名が近いか取引番号が同じ・返金額が支払額以下・利用日の3日前〜180日後）。
     元の支出には返金額（円）を記録するだけで、元の金額・外貨の金額は変えない（カード明細の返金と同じ refunds） */
  function refundTargets(c, txs) {
    const nm = names(c), cur = c.cur || 'JPY';
    return (txs || []).filter(t => t && !t.del && t.kind === 'exp' && (t.cur || 'JPY') === cur).map(t => {
      const d = dayNum(c.date) - dayNum(t.date); if (!(d >= -3 && d <= 180)) return null;
      if (!(c.amount <= (t.amount || 0) + (cur === 'JPY' ? 1 : 0.01))) return null;
      const jpy = refundJpy(c, t); if (!(jpy > 0) || jpy > C().eff(t) + 1) return null; // 返金済みの分を超える返金は候補にしない
      const ord = !!(c.orderNo && String(t.memo || '').includes(c.orderNo));
      const ps = Math.max(0, ...nm.map(n => F().payeeSimT(n, t)));
      if (!(ps >= 0.5 || ord)) return null;
      const full = Math.abs((t.amount || 0) - c.amount) < (cur === 'JPY' ? 1 : 0.01);
      return { id: t.id, score: Math.round(ps * 50) + (ord ? 40 : 0) + (full ? 20 : 0) - (d < 0 ? 10 : Math.min(20, d / 9)), jpy, full }; // 返金より後の日付の支出は下げる
    }).filter(Boolean).sort((a, b) => b.score - a.score);
  }
  /* 返金額（円）: 円ならそのまま。外貨は元の支出の円（カードの確定請求額があればそれ）を金額の割合で按分（全額の返金なら元の円の全額） */
  function refundJpy(c, t) {
    if ((c.cur || 'JPY') === 'JPY') return Math.round(c.amount);
    const base = t.billed > 0 ? t.billed : t.jpy;
    if (!(base > 0) || !(t.amount > 0)) return 0;
    return Math.round(base * Math.min(1, c.amount / t.amount));
  }

  const fpOf = c => [c.date, c.cur || '', c.amount, F().normP(c.payee || '')].join('|');
  /* opt: { txs, tripFor(date)→遠征ID, cardBy4(下4桁)→登録カード, privateFps: 以前に私的利用として除外した決済の印 } */
  function candidates(groups, opt) {
    opt = opt || {};
    const txs = opt.txs || [], pf = opt.privateFps || {};
    const pri = { receipt: 0, history: 1, stmt: 2 };
    return groups.map((g, gi) => {
      const rs = g.slice().sort((a, b) => pri[a.fam] - pri[b.fam]);
      const pick = k => { const r = rs.find(x => x[k] != null && x[k] !== ''); return r ? r[k] : null; };
      const conf = rs.find(r => r.dateConfident) || rs[0];
      const payee = pick('payee');
      const alts = []; rs.forEach(r => names(r).forEach(n => { if (n !== payee && !alts.includes(n)) alts.push(n); }));
      const c = {
        key: rs.map(r => r.rid).sort().join(','), rids: rs.map(r => r.rid), rcIds: [...new Set(rs.map(r => r.rcId))], docTypes: [...new Set(rs.map(r => r.docType))],
        date: conf.date, dateConfident: rs.some(r => r.dateConfident), time: (rs.find(r => r.fam === 'history' && r.time) || rs.find(r => r.time) || {}).time || null, // 決済履歴の時刻（決済の正確な時刻）を優先
        payee, alts: alts.slice(0, 6), amount: rs[0].amount, cur: pick('cur'), card4: pick('card4'), service: pick('service'), orderNo: pick('orderNo'),
        refund: !!rs[0].refund, fee: pick('feeLocal'), disc: pick('disc'), edited: rs.some(r => r.edited), cat: pick('cat'), desc: pick('desc'), dupShots: rs.length - new Set(rs.map(r => r.docType)).size, maybeSame: !!g.maybe,
      };
      c.method = rs.some(r => r.method === 'card' || r.card4 || r.fam === 'stmt') ? 'card' : rs.some(r => r.method === 'emoney' || r.service) ? 'emoney' : rs.some(r => r.method === 'cash') ? 'cash' : null;
      const card = c.card4 && opt.cardBy4 ? opt.cardBy4(c.card4) : null;
      if (card) c.cardId = card.id;
      c.tripId = opt.tripFor ? opt.tripFor(c.date) : null;
      if (c.refund) {
        const rt = refundTargets(c, txs);
        if (rt.length && (rt.length === 1 || rt[0].score - rt[1].score >= 15)) c.refundTo = rt[0].id;
        c.refundCands = rt.slice(0, 4).map(x => x.id);
      }
      const ex = c.refund ? [] : findExisting(c, txs);
      if (ex.length && (ex.length === 1 || ex[0].score - ex[1].score >= 15)) c.existing = ex[0].id;
      else if (ex.length) c.existingAmb = ex.map(x => x.id).slice(0, 3);
      c.prevPrivate = !!pf[fpOf(c)];
      const why = [];
      if (!c.cur) why.push('通貨');
      if (!c.payee) why.push('店名');
      if (!c.dateConfident) why.push('利用日');
      if (c.maybeSame) why.push('別の画像と同じ決済の可能性');
      if (c.existingAmb) why.push('登録済みの支出と重なる可能性');
      if (c.refund) why.push(c.refundTo ? '返金（元の支出に反映）' : c.refundCands.length ? '返金の元の支出を選ぶ' : '返金の元の支出が見つからない');
      c.reasons = why; c.conf = why.length ? 'low' : 'high';
      return c;
    }).sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''));
  }

  /* カード明細の行: 複数の画像に写った同じ行は1つにする（重なって撮ったスクリーンショット）。同じ画像の中の同じ内容の行はそのまま（別の利用）。
     返り値: [{ card4, lines: [AI の回答と同じ形の行] }]（カードの下4桁ごと。Fin.parseAiStatement でそのまま取り込める）, dup: 除いた行の数 */
  function statementGroups(stmt, imageCard4) {
    const key = r => [r.date, r.jpy, F().normP(r.payee || ''), r.cur === 'JPY' ? '' : r.amount, r.refund ? 'R' : '', r.card4 || ''].join('|');
    const perImg = new Map(); // key → 画像ごとの行数の最大
    const byImg = new Map(); stmt.forEach(r => { if (!byImg.has(r.rcId)) byImg.set(r.rcId, []); byImg.get(r.rcId).push(r); });
    const firstOf = new Map(), order = [];
    for (const rows of byImg.values()) {
      const cnt = new Map();
      rows.forEach(r => { const k = key(r); cnt.set(k, (cnt.get(k) || 0) + 1); if (!firstOf.has(k)) { firstOf.set(k, []); order.push(k); } if (firstOf.get(k).length < cnt.get(k)) firstOf.get(k).push(r); });
      for (const [k, n] of cnt) perImg.set(k, Math.max(perImg.get(k) || 0, n));
    }
    const out = new Map(); let kept = 0;
    for (const k of order) for (const r of firstOf.get(k)) {
      const c4 = r.card4 || (imageCard4 && imageCard4[r.rcId]) || '';
      if (!out.has(c4)) out.set(c4, []);
      out.get(c4).push({ date: r.date, post_date: r.postDate || null, payee: r.payee || '', amount_jpy: r.jpy, fee_jpy: r.fee || null, foreign_amount: r.cur && r.cur !== 'JPY' ? r.amount : null, currency: r.cur && r.cur !== 'JPY' ? r.cur : null, refund: !!r.refund, card_last4: c4 || null });
      kept++;
    }
    return { groups: [...out.entries()].map(([card4, lines]) => ({ card4, lines })), dup: stmt.length - kept };
  }

  /* 全体: shots → { cands, stmt: statementGroups の結果, counts } */
  function build(shots, opt) {
    const { recs, stmt, incoming } = records(shots);
    const groups = group(recs);
    const cands = candidates(groups, opt);
    const c4 = {}; shots.forEach(s => { if (s.image && s.image.card4) c4[s.rcId] = s.image.card4; });
    const st = statementGroups(stmt, c4);
    const byType = {}; shots.forEach(s => { const t = s.image ? s.image.docType : 'unread'; byType[t] = (byType[t] || 0) + 1; });
    return { cands, stmt: st, incoming: incoming.map(r => ({ rid: r.rid, rcId: r.rcId, date: r.date, time: r.time, payee: r.payee, amount: r.amount, cur: r.cur, service: r.service })), counts: { images: shots.length, byType, entries: recs.length + stmt.length, merged: recs.length - cands.length, stmtLines: stmt.length, stmtDup: st.dup, low: cands.filter(c => c.conf === 'low').length } };
  }

  /* 候補 → 新しい支出（保存の直前に画面側で id・為替レートなどを補う） */
  function txOf(c, o) {
    o = o || {};
    return {
      kind: 'exp', date: c.date, time: c.time || undefined, payee: c.payee || '', payeeAlt: c.alts && c.alts.length ? c.alts.slice(0, 6) : undefined, desc: c.desc || '',
      amount: c.amount, cur: c.cur || 'JPY', cat: o.cat != null ? o.cat : (c.cat || ''), method: o.method || '', card: c.cardId || undefined,
      burden: o.burden || 'self', tax: 'review', taxRatio: 100, tripId: o.tripId !== undefined ? o.tripId : (c.tripId || null), projId: o.projId || null,
      memo: [c.service ? (SVC_LABEL[c.service] || c.service) + 'の決済' : '', c.orderNo ? '取引番号 ' + c.orderNo : '',
        c.disc > 0 ? '割引 ' + c.disc + (c.cur ? ' ' + c.cur : '') + '（差し引き後の金額で登録）' : '', c.fee > 0 ? '手数料 ' + c.fee + (c.cur ? ' ' + c.cur : '') + ' を含む' : ''].filter(Boolean).join(' / '),
      receiptIds: c.rcIds.slice(), billed: null, selfJpy: null, settle: null, src: 'shots', importId: o.importId || null,
    };
  }

  /* 確認画面での修正を読み取り結果に反映する（元の値は orig に1回だけ残す）。res: { rcId: 1画像の結果 }、rids: ['rcId#番号']、fix: { date, time, payee, amount, cur, refund } */
  const FIX_KEYS = ['date', 'time', 'payee', 'amount', 'cur', 'refund'];
  function applyFix(res, rids, fix, at) {
    const touched = new Set();
    for (const rid of rids) {
      const k = rid.lastIndexOf('#'), id = rid.slice(0, k), i = +rid.slice(k + 1), im = res[id];
      const e = im && im.entries && im.entries[i]; if (!e) continue;
      if (!e.orig) e.orig = FIX_KEYS.reduce((o, x) => { o[x] = e[x] === undefined ? null : e[x]; return o; }, { dateConfident: !!e.dateConfident });
      FIX_KEYS.forEach(x => { if (fix[x] !== undefined) e[x] = fix[x]; });
      if (fix.date) e.dateConfident = true; // 本人が確認した利用日
      e.edited = at; touched.add(id);
    }
    return [...touched];
  }

  return { DOC_LABEL, SVC_LABEL, FAM, records, sameEntry, group, findExisting, candidates, statementGroups, build, txOf, fpOf, nameSim, refundTargets, refundJpy, applyFix };
})();
if (typeof module !== 'undefined') module.exports = ShotCore;
