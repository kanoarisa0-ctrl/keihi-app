/* finance.js — カード確定請求額・カード明細照合・精算書テンプレート・会計ソフト向け仕訳（DOM非依存・Nodeでも単体テスト可能）
   画面は views3.js。ここでは計算と変換だけを行い、保存（Store）には触れない。 */
'use strict';
const Fin = (() => {
  const C = () => (typeof Calc !== 'undefined' ? Calc : require('./calc.js'));
  const pad = n => String(n).padStart(2, '0');
  const toNum = v => (typeof num === 'function' ? num(v) : (isFinite(+v) ? +v : 0));
  const toDate = v => (typeof normDate === 'function' ? normDate(v) : String(v || ''));

  /* ---------- 1. カード確定請求額 ---------- */
  const isCard = t => !!(t && t.card) || /カード|クレジット/i.test((t && t.method) || '');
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
    // 暫定レート（市場レート）があれば、カード会社の上乗せ（海外事務手数料などを含む実質の差）を記録する
    if (t.rate > 0 && t.amount > 0 && !t.rateMissing) o.fxSource.spread = Math.round((b / (t.amount * t.rate) - 1) * 10000) / 100;
    return o;
  }

  /* ---------- 2. カード明細の取り込みと照合 ---------- */
  const STMT_TARGETS = [
    ['date', '利用日 *', /^(ご?利用日|ご?利用年月日|取引日|利用日付|日付|売上日|date|transaction date)$/i, /利用日|取引日|日付|date/i],
    ['payee', '利用店名 *', /^(ご?利用店名?.*|ご?利用先.*|加盟店名?|店名|利用先|摘要|内容|merchant|description)$/i, /利用店|利用先|店名|加盟店|摘要|merchant|description/i],
    ['amount', '利用金額（円） *', /^(ご?利用金額.*|ご?請求金額.*|支払総額|金額|円貨.*|amount.*)$/i, /金額|請求額|amount/i],
    ['foreign', '現地通貨額（任意）', /^(現地通貨額|現地利用額|外貨(金額|額)?|海外利用金額|現地金額|foreign amount)$/i, /現地|外貨|foreign/i],
    ['cur', '通貨（任意）', /^(通貨|通貨略称|通貨コード|現地通貨|currency)$/i, /通貨|currency/i],
    ['fee', '海外事務手数料（任意）', /^(海外)?(事務)?手数料.*$|^fee$/i, /手数料|fee/i],
    ['post', '明細記載日・計上日（任意）', /^(計上日|売上計上日|売上日付|処理日|明細記載日|posting date)$/i, /計上日|処理日|記載日|posting/i],
    ['card', 'カード番号下4桁（任意）', /^(カード番号|カード下4桁|card( no\.?| number)?)$/i, /カード番号|下4桁|card no/i],
  ];
  const EXCLUDE_AMOUNT = /現地|外貨|通貨|手数料|レート|rate|foreign/i;
  function guessStmtMap(headers) {
    const map = {}, used = new Set(), hs = headers.map(x => String(x == null ? '' : x).trim());
    for (const [key, , strict, loose] of STMT_TARGETS) {
      let i = hs.findIndex((x, j) => !used.has(j) && strict.test(x) && !(key === 'amount' && EXCLUDE_AMOUNT.test(x)) && !(key === 'cur' && /額/.test(x)));
      if (i < 0) i = hs.findIndex((x, j) => !used.has(j) && x && loose.test(x) && !(key === 'amount' && EXCLUDE_AMOUNT.test(x)) && !(key === 'cur' && /額|レート/.test(x)) && !(key === 'date' && /支払/.test(x)));
      if (i >= 0) { map[key] = i; used.add(i); }
    }
    // 金額の列が「支払総額・請求額」なら手数料込み。そうでなければ手数料の列を足したものを実際の請求額とする
    if (map.amount != null) map.amountInclFee = /総額|請求|合計/.test(hs[map.amount]);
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
  /* カード番号から下4桁だけを取り出す（番号全体は保存しない）。4桁が無ければ '' */
  function last4(v) { const d = String(v == null ? '' : v).replace(/\D/g, ''); return d.length >= 4 ? d.slice(-4) : ''; }
  /* 登録カード（設定 cards: [{id, name, last4, method}]）。カード番号全体・セキュリティコードは保存しない */
  function cards(settings) { return ((settings && settings.cards) || []).filter(c => c && c.id && !c.del); }
  /* 支払い方法の名前が登録カードの名前と同じなら、そのカード（1枚に決まるときだけ）。選び直しを減らすため */
  function cardForMethod(settings, method) { if (!method) return null; const m = cards(settings).filter(c => c.name === method || c.method === method); return m.length === 1 ? m[0] : null; }
  function cardLabel(c) { return c ? c.name + (c.last4 ? '（下4桁 ' + c.last4 + '）' : '') : ''; }
  /* ChatGPT 等で読み取った明細（JSON）→ CSV と同じ形の行。 obj: {batch, card_last4, lines:[{date, post_date, payee, amount_jpy, foreign_amount, currency, fee_jpy, refund}]} */
  function parseAiStatement(obj) {
    const list = obj && (Array.isArray(obj) ? obj : Array.isArray(obj.lines) ? obj.lines : Array.isArray(obj.transactions) ? obj.transactions : null);
    if (!list) return { ok: false, error: '明細の行（lines）が見つかりませんでした。ChatGPT の回答全体をコピーしてください。', lines: [] };
    const out = [], seen = new Map(), bad = [];
    list.forEach((x, i) => {
      if (!x || typeof x !== 'object') return;
      const date = toDate(x.date || x.use_date || ''), payee = String(x.payee || x.merchant || x.description || '').trim();
      let amount = Math.round(toNum(x.amount_jpy != null ? x.amount_jpy : x.amount));
      if (x.refund === true && amount > 0) amount = -amount;
      if (!date || !amount) { bad.push(i + 1); return; }
      const foreign = Math.abs(toNum(x.foreign_amount)), cur = String(x.currency || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
      const fee = Math.round(toNum(x.fee_jpy)), post = toDate(x.post_date || ''), card4 = last4(x.card_last4 || (obj && obj.card_last4) || '');
      const base = date + '|' + amount + '|' + normP(payee), n = (seen.get(base) || 0) + 1; seen.set(base, n);
      if (fee > 0 && amount > 0) amount += fee; // 実際の請求額は手数料込み（CSV の取り込みと同じ）
      out.push(Object.assign({ idx: out.length, row: i + 1, date, payee, amount, foreign: foreign > 0 && cur && cur !== 'JPY' ? foreign : 0, cur: foreign > 0 && cur !== 'JPY' ? cur : '', fp: date + ':' + hash(base + '#' + n) },
        fee ? { fee } : {}, post && post !== date ? { post } : {}, card4 ? { card4 } : {}));
    });
    return { ok: out.length > 0, lines: out, bad, error: out.length ? null : '日付と金額を読み取れた行がありませんでした。' };
  }
  /* PDF の文字（位置付き）→ 行のテキスト。同じ高さの文字をまとめ、左から順に並べる（列の間は空白2つ） */
  function pdfTextLines(items) {
    const rows = [];
    for (const it of items) {
      if (!it || !String(it.str || '').trim()) continue;
      const tol = Math.max(2, (it.h || 10) * 0.5);
      let r = rows.find(x => Math.abs(x.y - it.y) <= tol);
      if (!r) { r = { y: it.y, parts: [] }; rows.push(r); }
      r.parts.push(it);
    }
    rows.sort((a, b) => b.y - a.y);
    return rows.map(r => { r.parts.sort((a, b) => a.x - b.x); let out = '', end = null; for (const p of r.parts) { if (end != null) out += p.x - end > Math.max(4, (p.h || 10) * 0.8) ? '  ' : (p.x - end > 1 ? ' ' : ''); out += p.str; end = p.x + (p.w || 0); } return out.trim(); }).filter(Boolean);
  }
  /* テキストのカード番号の下4桁（「****-****-****-1234」「下4桁 1234」など）。番号全体は扱わない */
  function textLast4(text) {
    const s = String(text || '').normalize ? String(text || '').normalize('NFKC') : String(text || '');
    const m = s.match(/(?:[*＊xX•●]{4}[\s-]?){2,3}(\d{4})/) || s.match(/下\s*4\s*桁[^\d]{0,6}(\d{4})/) || s.match(/末尾[^\d]{0,6}(\d{4})/);
    return m ? m[1] : '';
  }
  /* コピーした明細テキスト・PDF の文字から、利用の行を読み取る（この端末の中だけ。結果は反映する前に一覧で確認する）。
     1行に「利用日」と「金額」がある行を利用とみなす。年の無い日付（11/05）は、本文の「2026年11月」などから補う。
     外貨の行（「20.00 USD」）が次の行に分かれている明細は、直前の利用に付ける。合計・前回請求などの行は除く */
  const SKIP_ROW = /合計|小計|ご請求|請求金額|お支払(い)?金額|前回|繰越|残高|振替日|支払日|お支払日|年会費のご案内|ポイント|口座/;
  function parseTextStatement(text) {
    let s = String(text || ''); try { s = s.normalize('NFKC'); } catch (e) { /* 古い環境 */ }
    const ym = s.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月/) || s.match(/(20\d{2})[\/.-](\d{1,2})(?![\/.-]?\d)/);
    const now = new Date(), baseY = ym ? +ym[1] : now.getFullYear(), baseM = ym ? +ym[2] : now.getMonth() + 1; // 年月がどこにも無い明細は今月を基準にする（1月に12月の利用を読むと前年）
    const out = [];
    const DATE = /(?:^|[^\d])((20\d{2})[\/.\-年](\d{1,2})[\/.\-月](\d{1,2})日?|(\d{2})[\/.](\d{1,2})[\/.](\d{1,2})|(\d{1,2})[\/月](\d{1,2})日?)(?=[^\d]|$)/;
    const AMT = /(-|▲|△)?[¥￥]?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\s?円)?(?=\s|$)/g;
    const FX = /(\d[\d,]*\.\d{1,2})\s*([A-Z]{3})\b|\b([A-Z]{3})\s*(\d[\d,]*\.\d{1,2})/;
    for (const raw of s.split(/\r?\n/)) {
      const line = raw.replace(/\t/g, '  ').trim(); if (!line) continue;
      const d = line.match(DATE);
      const fx = line.match(FX);
      if (!d) { // 外貨の情報だけの行は直前の利用に付ける
        const prev = out[out.length - 1];
        if (prev && fx && !prev.foreign_amount) { prev.foreign_amount = toNum(fx[1] || fx[4]); prev.currency = fx[2] || fx[3]; }
        continue;
      }
      if (SKIP_ROW.test(line)) continue;
      let y, mo, da;
      if (d[2]) { y = +d[2]; mo = +d[3]; da = +d[4]; }
      else if (d[5]) { y = 2000 + +d[5]; mo = +d[6]; da = +d[7]; }
      else { mo = +d[8]; da = +d[9]; y = mo > baseM + 1 ? baseY - 1 : baseY; }
      if (!(mo >= 1 && mo <= 12 && da >= 1 && da <= 31)) continue;
      const date = y + '-' + String(mo).padStart(2, '0') + '-' + String(da).padStart(2, '0');
      let rest = line.slice(line.indexOf(d[1]) + d[1].length);
      if (fx) rest = rest.replace(fx[0], ' ');
      // 金額: 日付より後の最初の「金額らしい数字」（カンマ付き・円・3桁以上）。店名の中の数字（「7-ELEVEN」の 7 など）は使わない
      let amount = null, payeeEnd = rest.length, m; AMT.lastIndex = 0;
      while ((m = AMT.exec(rest))) {
        const v = toNum(m[2]); const looks = /,/.test(m[2]) || /円|[¥￥]/.test(m[0]) || m[2].length >= 3;
        const before = rest.slice(0, m.index);
        if (looks && v > 0 && /\S/.test(before)) { amount = (m[1] ? -1 : 1) * v; payeeEnd = m.index; break; }
      }
      if (amount == null) continue;
      const payee = rest.slice(0, payeeEnd).replace(/\s(本人|家族|ご本人|1回払い|1回|2回払い|リボ|ボーナス一括|分割)(?=\s|$)/g, ' ').replace(/\s{2,}/g, ' ').trim();
      if (!payee) continue;
      const refund = amount < 0 || /取消|返品|返金|キャンセル|REFUND/i.test(line);
      out.push({ date, post_date: null, payee, amount_jpy: Math.abs(amount), fee_jpy: null, foreign_amount: fx ? toNum(fx[1] || fx[4]) : null, currency: fx ? (fx[2] || fx[3]) : null, refund });
    }
    return out;
  }
  /* 前回までに取り込んだ行と同じ利用か（別の形式で取り込んだ同じ明細：CSV と ChatGPT の読み取り など）。店名の表記は違ってもよい */
  function sameUse(a, b) {
    if (!a || !b || a.amount !== b.amount) return false;
    if (Math.abs(dayNum(a.date) - dayNum(b.date)) > 1) return false;
    if (a.foreign && b.foreign && Math.abs(a.foreign - b.foreign) > 0.01) return false;
    if (a.card4 && b.card4 && a.card4 !== b.card4) return false;
    return payeeSim(a.payee, b.payee) >= 0.5 || (!!a.foreign && a.foreign === b.foreign);
  }
  /* 明細の行 → { idx, row, date, payee, amount（実際の請求額・円。手数料の列があれば込み）, foreign, cur, fee?, post?（明細記載日）, card4?, fp }。日付・金額が読めない行（合計行など）は除外 */
  function parseStatement(rows, headerIdx, map) {
    const out = [], seen = new Map(), get = (r, k) => (map[k] == null ? '' : r[map[k]]);
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i]; if (!r || r.every(x => String(x == null ? '' : x).trim() === '')) continue;
      const date = toDate(get(r, 'date')), amount = Math.round(toNum(get(r, 'amount')));
      if (!date || !amount) continue;
      const payee = String(get(r, 'payee') == null ? '' : get(r, 'payee')).trim();
      const foreign = map.foreign != null ? toNum(get(r, 'foreign')) : 0;
      const cur = map.cur != null ? String(get(r, 'cur') || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) : '';
      const fee = map.fee != null ? Math.round(toNum(get(r, 'fee'))) : 0;
      const total = amount + (fee && !map.amountInclFee ? fee : 0);
      const post = map.post != null ? toDate(get(r, 'post')) : '';
      const card4 = map.card != null ? last4(get(r, 'card')) : '';
      const base = date + '|' + amount + '|' + normP(payee), n = (seen.get(base) || 0) + 1; seen.set(base, n);
      out.push(Object.assign({ idx: out.length, row: i + 1, date, payee, amount: total, foreign: foreign > 0 ? foreign : 0, cur: foreign > 0 ? cur : '', fp: date + ':' + hash(base + '#' + n) }, // 同じ日・店・金額の行が複数あっても区別する
        fee ? { fee } : {}, post && post !== date ? { post } : {}, card4 ? { card4 } : {}));
    }
    return out;
  }
  const dayNum = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN; };
  /* 支払先の類似度 0〜1（部分一致は1、それ以外は2文字単位の一致率） */
  // 決済サービス経由のカード明細の接頭辞（ALIPAY*・WECHAT PAY* など）は店名の比較に使わない（2026-12-17）
  const SVC_PREFIX = /^(alipay|alp|wechatpay|wechat|weixin|wxpay|tenpay|支付宝|财付通|微信支付)(?=..)/;
  function payeeSim(a, b) {
    const x = normP(a).replace(SVC_PREFIX, ''), y = normP(b).replace(SVC_PREFIX, '');
    if (!x || !y) return 0;
    if (x === y) return 1;
    if (Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x))) return 1;
    const bg = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
    const A = bg(x), B = bg(y); let inter = 0, na = 0, nb = 0;
    for (const v of A.values()) na += v; for (const v of B.values()) nb += v;
    for (const [k, v] of A) inter += Math.min(v, B.get(k) || 0);
    return na + nb ? 2 * inter / (na + nb) : 0;
  }
  /* 取引の店名と別表記（payeeAlt：中国語・英語・日本語などの別名。スクリーンショットの一括取り込みで AI が読み取る）のうち、最も近いもの */
  function payeeSimT(p, t) { let m = payeeSim(p, t && t.payee); for (const a of (t && Array.isArray(t.payeeAlt) ? t.payeeAlt : [])) { if (m >= 1) break; m = Math.max(m, payeeSim(p, a)); } return m; }
  const DAY_WINDOW = 5, DAY_WINDOW_MAX = 10, AUTO_SCORE = 70, AUTO_GAP = 15;
  /* 請求書の支出（予納金・追加請求など、K-40）の利用日は遠征の初日なので、支払った日とは離れている。
     明細の日付は支払いの時期と比べる: 支払日が分かればその日、未払いなら発行日（無ければ利用日の90日前）〜支払期限の30日後の間を0日とする */
  const payDays = (date, t) => {
    if (!t || !t.bill) return null;
    const d = dayNum(date); if (!isFinite(d)) return null;
    if (t.payStatus !== 'unpaid') { const p = dayNum(t.paidDate || ''); return isFinite(p) ? Math.abs(d - p) : null; }
    const iss = dayNum(t.bill.issue || ''), due = dayNum(t.dueDate || ''), td = dayNum(t.date);
    const from = isFinite(iss) ? iss : td - 90, to = isFinite(due) ? due + 30 : (isFinite(iss) ? iss + 90 : td + 30);
    return d < from ? from - d : d > to ? d - to : 0;
  };
  /* ---------- 為替レートによる照合（v2.8.1） ----------
     カードの請求額（円）÷ 現地通貨の金額 ＝ 逆算レート。利用日ごろの参考レートと比べ、現実的でない候補は通常の表示から外す。
     カード会社の換算は市場レートに海外事務手数料（おおむね1.6〜3%）を上乗せするため、参考レートの約1.02倍を最も自然とみなす。
     参考レートの出どころ（信頼できる順）: この明細の外貨の金額がある行・カード確定済みの取引（実際の換算）／取引に保存された利用日のレート（ECB）
     → 端末に記録した直近のレート → 下の目安表（概算。これだけのときは判定を緩くする） */
  const FEE_MID = 1.02, FEE_MAX = 1.04;
  const RATE_HINT = { USD: 150, EUR: 170, GBP: 200, CHF: 185, AUD: 98, NZD: 88, CAD: 108, HKD: 19.5, MOP: 18.8, CNY: 21, TWD: 4.8, KRW: 0.108, SGD: 115, THB: 4.5, MYR: 35, PHP: 2.6, IDR: 0.0093, VND: 0.0058, INR: 1.75, AED: 41, SEK: 15, NOK: 14, DKK: 23, PLN: 40, CZK: 6.8, HUF: 0.42, TRY: 3.6, MXN: 8, BRL: 27, ZAR: 8.3 };
  /* 参考レートの材料を集める。extra: { 通貨: レート }（端末の直近の取得値など） */
  function ratePool(txs, lines, extra) {
    const pool = {}, add = (cur, date, rate, kind) => { if (cur && cur !== 'JPY' && rate > 0 && isFinite(rate)) (pool[cur] = pool[cur] || []).push({ d: dayNum(date), rate, kind }); };
    for (const t of txs || []) {
      if (!t || t.del || !t.cur || t.cur === 'JPY' || !(t.amount > 0)) continue;
      if (t.billed > 0) add(t.cur, t.date, (t.billed - (t.fee > 0 ? t.fee : 0)) / t.amount / FEE_MID, 'card');
      else if (t.rate > 0 && !(t.fxSource && /前回/.test(t.fxSource.src || ''))) add(t.cur, (t.fxSource && t.fxSource.asOf) || t.date, t.rate, 'market');
    }
    for (const l of lines || []) if (l.foreign > 0 && l.cur && l.amount > 0) add(l.cur, l.date, (l.amount - (l.fee > 0 ? l.fee : 0)) / l.foreign / FEE_MID, 'card');
    for (const [cur, r] of Object.entries(extra || {})) if (r > 0) add(cur, '', r, 'hint');
    return pool;
  }
  const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  /* 利用日ごろの参考レート（市場レート相当）: { rate, src: 'data'|'hint'|'builtin' } | null */
  function refRate(pool, cur, date) {
    const list = (pool && pool[cur]) || [], d = dayNum(date);
    const near = list.filter(x => x.kind !== 'hint' && isFinite(x.d) && Math.abs(x.d - d) <= 45);
    if (near.length) return { rate: median(near.map(x => x.rate)), src: 'data' };
    const far = list.filter(x => x.kind !== 'hint');
    if (far.length) return { rate: median(far.map(x => x.rate)), src: 'hint' };
    const hint = list.filter(x => x.kind === 'hint');
    if (hint.length) return { rate: median(hint.map(x => x.rate)), src: 'hint' };
    return RATE_HINT[cur] ? { rate: RATE_HINT[cur], src: 'builtin' } : null;
  }
  /* 逆算レートの判定: good（手数料込みで自然）/ near / weak / off（現実的でない → 通常は表示しない） */
  function rateCheck(implied, ref) {
    if (!(implied > 0) || !ref || !(ref.rate > 0)) return null;
    const ratio = implied / ref.rate, dev = Math.abs(Math.log(ratio / FEE_MID));
    const lim = ref.src === 'data' ? [0.045, 0.10, 0.18] : ref.src === 'hint' ? [0.07, 0.13, 0.22] : [0, 0.15, 0.28];
    const cls = dev <= lim[0] ? 'good' : dev <= lim[1] ? 'near' : dev <= lim[2] ? 'weak' : 'off';
    return { cls, ratio: Math.round(ratio * 1000) / 1000, pct: Math.round((ratio - 1) * 1000) / 10, ref: Math.round(ref.rate * 10000) / 10000, src: ref.src };
  }
  const RATE_SCORE = { good: 45, near: 30, weak: 10 };
  /* 1行と1取引の照合スコア。条件を満たさなければ null。
     opt: { card: 取り込むカード, cardOf: 取引→カード, alias: 覚えた表記ゆれ, pool: ratePool の結果 }
     返り値: { id, score, how, dd, ps, diff, rate?（逆算レート）, rc?（rateCheck の結果）, off?（現実的でないレート → 通常は表示しない） } */
  function scoreCandidate(line, t, opt) {
    opt = opt || {};
    if (!t || t.del || t.kind !== 'exp' || t.cardMatched) return null;
    // 利用日と明細記載日（計上日）のずれ: どちらか近い方で比べる。海外利用は計上が遅れるため最大10日まで（離れるほど低い点）
    const pd = payDays(line.date, t);
    const dd = Math.min(Math.abs(dayNum(line.date) - dayNum(t.date)), line.post ? Math.abs(dayNum(line.post) - dayNum(t.date)) : Infinity, pd != null ? pd : Infinity);
    const fxT = t.cur && t.cur !== 'JPY';
    if (!(dd <= (fxT || line.foreign ? DAY_WINDOW_MAX : DAY_WINDOW))) return null;
    // 利用したカード・通貨: 両方わかっていて違えば対象外
    const tc = opt.cardOf ? opt.cardOf(t) : null;
    if (tc && opt.card && tc.id !== opt.card.id) return null;
    if (tc && tc.last4 && line.card4 && tc.last4 !== line.card4) return null;
    if (fxT && line.cur && line.cur !== 'JPY' && line.cur !== t.cur && !(t.billed > 0)) return null;
    const eff = C().eff(t);
    let ps = payeeSimT(line.payee, t);
    if (opt.alias && opt.alias[normP(line.payee)] === normP(t.payee)) ps = 1; // 以前に本人が確定した表記ゆれ
    // 逆算レート（手数料が別の列なら除いて比べる）と、利用日ごろの参考レートとの比較
    let rate = null, rc = null;
    if (fxT && t.amount > 0 && line.amount > 0 && !(t.billed > 0)) {
      rate = Math.round((line.amount - (line.fee > 0 ? line.fee : 0)) / t.amount * 100) / 100;
      // 取引に利用日のレートが保存されていれば、それが最も正確な参考（ほかは明細・他の取引・目安から）
      const own = t.rate > 0 && t.jpy > 0 && !(t.fxSource && /前回/.test(t.fxSource.src || '')) ? { rate: t.rate, src: 'data' } : null;
      rc = rateCheck((line.amount - (line.fee > 0 ? line.fee : 0)) / t.amount, own || refRate(opt.pool, t.cur, t.date));
    }
    let how = null, base = 0;
    if (line.foreign > 0 && fxT && Math.abs((t.amount || 0) - line.foreign) < 0.01 && (!line.cur || line.cur === t.cur)) { how = 'foreign'; base = 60; }
    else if (Math.abs(eff - line.amount) <= 1 && (!fxT || !line.cur || line.cur === t.cur || t.billed > 0)) { how = 'jpy'; base = 60; }
    else if (fxT && line.foreign > 0 && (!line.cur || line.cur === t.cur)) return null; // 明細の外貨の金額と違う
    else if (fxT && !(t.billed > 0) && t.jpy > 0 && Math.abs(t.jpy - line.amount) / line.amount <= 0.07) { how = 'approx'; base = 35 + (rc && rc.ratio >= 0.995 && rc.ratio <= FEE_MAX ? 10 : 0); }
    else if (fxT && !(t.billed > 0) && t.jpy > 0) return null; // 利用日のレートで換算した額から7%超ずれる
    else if (fxT && !(t.billed > 0) && rc && rc.cls !== 'off') { how = 'rate'; base = RATE_SCORE[rc.cls] - (rc.src === 'builtin' ? 10 : 0); }
    else if (fxT && !(t.billed > 0) && !rc && !line.foreign && ps >= 0.75 && dd <= DAY_WINDOW) { how = 'payee'; base = 25; } // 参考レートが全く無い: 店名と日付だけ（必ず確認）
    else if (fxT && rc && rc.cls === 'off' && ps >= 0.5) { how = 'rate'; base = 0; } // 店名は近いがレートが現実的でない → 通常は表示しない
    if (!how) return null;
    const off = !!(rc && rc.cls === 'off');
    // 登録済みの支払い方法がカード以外（現金など）の支出は、カード明細の相手として不自然（v2.14.0）
    const nonCard = !!(t.method && /現金|cash|振込|振替|口座/i.test(t.method) && !/カード|クレジット|card/i.test(t.method) && !(opt.cardNames && opt.cardNames.has(t.method)) && !t.card); /* 電子決済はカード経由のことがあるので対象外にしない */
    // 確信度が低い候補（v2.14.0）: 店名が似ておらず利用日も離れている／現金などで払った支出。表示はするが最有力にしない
    const weak = nonCard || (ps < 0.35 && dd >= 2) || (how === 'rate' && ps < 0.2 && dd >= 1);
    // 外貨の金額が一致しても、逆算レートが現実的でなければ（通貨の読み違い等）確実とはしない
    const penalty = how === 'foreign' && off ? 30 : 0;
    const score = off && how === 'rate' ? 0 : Math.max(0, base - penalty + (DAY_WINDOW - dd) * 3 + Math.round(ps * 25) + (tc && opt.card && tc.id === opt.card.id ? 5 : 0) - (nonCard ? 25 : 0) - (weak ? 10 : 0));
    return Object.assign({ id: t.id, score, how, dd, ps: Math.round(ps * 100) / 100, diff: line.amount - eff }, rate ? { rate, rc } : {}, off ? { off: true } : {}, weak ? { weak: true } : {}, nonCard ? { nonCard: true } : {});
  }
  /* 返金・取消（マイナスの行）の元になった支出の候補: 同じカード・店名が近い・返金額が支払額以下・180日以内 */
  function refundCands(line, txs, opt) {
    const amt = Math.abs(line.amount);
    return txs.filter(t => t && !t.del && t.kind === 'exp' && !(opt && opt.cardOf && opt.card && opt.cardOf(t) && opt.cardOf(t).id !== opt.card.id))
      .map(t => {
        const d = dayNum(line.date) - dayNum(t.date); if (!(d >= -3 && d <= 180)) return null;
        // 外貨の金額が同じなら、円の確定請求額が未確定（暫定の円換算は手数料の分だけ少ない）でも全額の返金として扱う
        const fxSame = !!(line.foreign && t.cur && t.cur !== 'JPY' && (!line.cur || line.cur === t.cur) && Math.abs((t.amount || 0) - line.foreign) < 0.01);
        const left = C().eff(t); if (!(left > 0) && !fxSame) return null;
        if (amt > left + 1 && !(fxSame && !(t.billed > 0))) return null;
        const ps = payeeSimT(line.payee, t); if (ps < 0.5 && !fxSame) return null;
        const full = Math.abs(left - amt) <= 1 || (fxSame && !(t.billed > 0));
        return { id: t.id, score: Math.round(ps * 50) + (full ? 30 : 0) + (fxSame ? 20 : 0) + (t.cardMatched ? 10 : 0), how: 'refund', full };
      }).filter(Boolean).sort((a, b) => b.score - a.score);
  }
  /* 1件のカード決済に複数の支出（別々の領収書）が当たる組み合わせ（v2.13.0）。自動では確定しない（要確認で本人が選ぶ）
     条件: 利用日が近い（円 ±1日・外貨 ±3日）・カードが矛盾しない・未照合の支出 2〜4件・同じ通貨・店名が明細と近い（各 0.5 以上）
       円: 支払額の合計 ＝ 明細の円（±1円）／外貨: 現地通貨の合計 ＝ 明細の外貨の金額、明細に外貨が無ければ逆算レートが自然（good・near）
     返り値: [{ id: 'multi:a,b', ids, score, how: 'multi', sum, cur, rate?, rc? }]（点数の高い順・最大3件） */
  const MULTI_MAX = 4;
  const multiIds = v => String(v || '').startsWith('multi:') ? String(v).slice(6).split(',').filter(Boolean) : null;
  function multiCands(line, txs, opt, used) {
    if (!(line.amount > 0)) return [];
    const near = txs.filter(t => t && !t.del && t.kind === 'exp' && !t.cardMatched && !(t.billed > 0) && !(used && used.has(t.id)))
      .map(t => ({ t, dd: Math.abs(dayNum(line.date) - dayNum(t.date)), ps: payeeSimT(line.payee, t) }))
      .filter(x => x.dd <= (x.t.cur && x.t.cur !== 'JPY' ? 3 : 1) && (x.ps >= 0.5 || (opt.alias && opt.alias[normP(line.payee)] === normP(x.t.payee))))
      .filter(x => { const tc = opt.cardOf ? opt.cardOf(x.t) : null; return !(tc && opt.card && tc.id !== opt.card.id) && !(tc && tc.last4 && line.card4 && tc.last4 !== line.card4); })
      .sort((a, b) => a.dd - b.dd || b.ps - a.ps).slice(0, 14);
    const out = [], fee = line.fee > 0 ? line.fee : 0;
    const byCur = new Map(); near.forEach(x => { const c = x.t.cur || 'JPY'; if (!byCur.has(c)) byCur.set(c, []); byCur.get(c).push(x); });
    for (const [cur, list] of byCur) {
      if (list.length < 2) continue;
      if (cur !== 'JPY' && line.cur && line.cur !== cur) continue;
      const fx = cur !== 'JPY';
      const pick = [];
      const test = () => {
        const sum = Math.round(pick.reduce((n, x) => n + (fx ? x.t.amount : C().eff(x.t)), 0) * 100) / 100;
        let how = null, base = 0, rate = null, rc = null;
        if (!fx) { if (Math.abs(sum - line.amount) <= 1) { how = 'jpy'; base = 55; } }
        else if (line.foreign > 0) { if (Math.abs(sum - line.foreign) < 0.01) { how = 'foreign'; base = 55; } }
        else if (sum > 0) {
          rate = Math.round((line.amount - fee) / sum * 100) / 100;
          rc = rateCheck((line.amount - fee) / sum, refRate(opt.pool, cur, line.date));
          if (rc && (rc.cls === 'good' || rc.cls === 'near')) { how = 'rate'; base = rc.cls === 'good' ? 40 : 28; }
        }
        if (!how) return;
        const ids = pick.map(x => x.t.id), ps = pick.reduce((n, x) => n + x.ps, 0) / pick.length, dd = Math.max(...pick.map(x => x.dd));
        out.push(Object.assign({ id: 'multi:' + ids.join(','), ids, how: 'multi', by: how, sum, cur, score: base + Math.round(ps * 20) - dd * 3 - (ids.length - 2) * 5 }, rate ? { rate, rc } : {}));
      };
      const walk = start => { if (pick.length >= 2) test(); if (pick.length === MULTI_MAX || out.length > 50) return; for (let i = start; i < list.length; i++) { pick.push(list[i]); walk(i + 1); pick.pop(); } };
      walk(0);
    }
    // 内訳ごとに分けた請求（同じ bill.group、K-40）は1回の支払い: 内訳の合計を明細の金額と比べる（円の請求だけ。日付は支払いの時期）
    const groups = new Map();
    for (const t of txs) if (t && !t.del && t.kind === 'exp' && t.bill && t.bill.group && !t.cardMatched && !(t.billed > 0) && (t.cur || 'JPY') === 'JPY') { if (!groups.has(t.bill.group)) groups.set(t.bill.group, []); groups.get(t.bill.group).push(t); }
    for (const [g, ts] of groups) {
      if (ts.length < 2 || line.foreign > 0 || ts.some(t => used && used.has(t.id))) continue;
      const sum = ts.reduce((n, t) => n + C().eff(t), 0); if (Math.abs(sum - line.amount) > 1) continue;
      const lead = ts.find(t => t.id === g) || ts[0], tc = opt.cardOf ? opt.cardOf(lead) : null;
      if ((tc && opt.card && tc.id !== opt.card.id) || (tc && tc.last4 && line.card4 && tc.last4 !== line.card4)) continue;
      const pd = payDays(line.date, lead), dd = Math.min(Math.abs(dayNum(line.date) - dayNum(lead.date)), pd != null ? pd : Infinity);
      if (!(dd <= DAY_WINDOW_MAX)) continue;
      const ps = Math.max(...ts.map(t => payeeSimT(line.payee, t))), ids = ts.map(t => t.id);
      out.push({ id: 'multi:' + ids.join(','), ids, how: 'multi', by: 'group', sum, cur: 'JPY', ps: Math.round(ps * 100) / 100, score: 62 + Math.round(ps * 25) - dd * 2 });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 3);
  }
  /* 割り当て問題（点数の合計が最大）: rows[i] = 行 i の候補 [{id, score}]。返り値: 行ごとの id（割り当てなしは null）。
     候補を共有する行どうしのまとまりごとに解く（ハンガリー法）。大きすぎるまとまりは点数の高い組み合わせから順に決める */
  function assignMax(rows) {
    const out = rows.map(() => null), seen = new Array(rows.length).fill(false);
    const byId = new Map(); rows.forEach((cs, i) => cs.forEach(c => { if (!byId.has(c.id)) byId.set(c.id, []); byId.get(c.id).push(i); }));
    for (let s0 = 0; s0 < rows.length; s0++) {
      if (seen[s0] || !rows[s0].length) continue;
      const comp = [], ids = new Set(), stack = [s0]; seen[s0] = true;
      while (stack.length) { const i = stack.pop(); comp.push(i); for (const c of rows[i]) { if (ids.has(c.id)) continue; ids.add(c.id); for (const j of byId.get(c.id)) if (!seen[j]) { seen[j] = true; stack.push(j); } } }
      const idList = [...ids];
      if (comp.length > 150 || idList.length > 300) { // 大きすぎる: 高い順に決める
        const pairs = []; comp.forEach(i => rows[i].forEach(c => pairs.push([i, c]))); pairs.sort((a, b) => b[1].score - a[1].score);
        const used = new Set(); for (const [i, c] of pairs) { if (out[i] || used.has(c.id)) continue; out[i] = c.id; used.add(c.id); }
        continue;
      }
      // 行 n・列 m（支出）＋行ごとの「割り当てなし」n 列。費用 = −点数（候補でない組み合わせは使えない）
      const n = comp.length, m = idList.length + n, INF = 1e9, col = new Map(idList.map((id, j) => [id, j]));
      const cost = comp.map((i, a) => { const r = new Array(m).fill(INF); rows[i].forEach(c => { r[col.get(c.id)] = -c.score + a * 1e-6; /* 同点なら前の行を優先 */ }); r[idList.length + a] = 0; return r; });
      const u = new Array(n + 1).fill(0), v = new Array(m + 1).fill(0), p = new Array(m + 1).fill(0), way = new Array(m + 1).fill(0);
      for (let i = 1; i <= n; i++) {
        p[0] = i; let j0 = 0; const minv = new Array(m + 1).fill(Infinity), used = new Array(m + 1).fill(false);
        do {
          used[j0] = true; const i0 = p[j0]; let delta = Infinity, j1 = 0;
          for (let j = 1; j <= m; j++) if (!used[j]) { const cur = cost[i0 - 1][j - 1] - u[i0] - v[j]; if (cur < minv[j]) { minv[j] = cur; way[j] = j0; } if (minv[j] < delta) { delta = minv[j]; j1 = j; } }
          for (let j = 0; j <= m; j++) if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
          j0 = j1;
        } while (p[j0] !== 0);
        do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
      }
      for (let j = 1; j <= idList.length; j++) if (p[j]) { const a = p[j] - 1; if (cost[a][j - 1] < INF) out[comp[a]] = idList[j - 1]; }
    }
    return out;
  }
  /* 明細全体を照合する。全明細×全取引の組み合わせを点数の合計が最大になるように割り当て（1つの取引は1行だけ・1行は1つの取引だけ。assignMax）、
     次の条件をすべて満たすものだけ「確実な一致」（status matched）にする:
       点数が AUTO_SCORE 以上／その行の次点との差が AUTO_GAP 以上／その取引を狙う別の行の点数とも AUTO_GAP 以上の差
     それ以外は候補（cands）として点数順に並べ、全体の割り当てで最も有力な取引を r.best に入れる（画面で強調・初期選択）。
     現実的でないレートの候補（off）は r.hidden に分けて、通常は表示しない。
     status: matched / cands / none / done（取り込み済み）/ refund（返金・マイナス） */
  function matchStatement(lines, txs, doneFps, opt) {
    opt = Object.assign({}, opt || {});
    // 照合済みの支出が覚えている明細の行も取り込み済みとして扱う（反映の途中でアプリが終わり、行の記録だけが残らなかったときに二重に登録しないため。2026-12-30）
    const done = Object.assign({}, doneFps); for (const t of txs || []) if (t && !t.del && t.cardMatched && t.cardMatched.fp && !done[t.cardMatched.fp]) done[t.cardMatched.fp] = t.cardMatched.imp || '1';
    const prior = opt.prior || [], res = lines.map(l => ({ line: l, cands: [], hidden: [], status: 'none', pick: null, best: null }));
    // opt.only: 選んだ取引だけを候補にする（一覧で複数選択して照合するとき。参考レートは全取引から）
    const exp = txs.filter(t => t && !t.del && t.kind === 'exp' && (!opt.only || opt.only.has(t.id)));
    if (!opt.pool) opt.pool = ratePool(txs, lines, opt.rateHints);
    for (const r of res) {
      if (done[r.line.fp]) { r.status = 'done'; continue; }
      // 別の形式（CSV と ChatGPT の読み取り等）で取り込み済みの同じ利用
      const dup = prior.find(p => sameUse(p, r.line));
      if (dup) { r.status = 'done'; r.dupOf = dup; continue; }
      if (r.line.amount < 0) { r.status = 'refund'; r.cands = refundCands(r.line, exp, opt); continue; }
      const all = exp.map(t => scoreCandidate(r.line, t, opt)).filter(Boolean).sort((a, b) => b.score - a.score);
      r.cands = all.filter(c => !c.off); r.hidden = all.filter(c => c.off);
    }
    const open = res.filter(r => r.status === 'none');
    // 全体の割り当て: 明細全体と支出全体の組み合わせで点数の合計が最大になるように決める（同じ店・同じ日の複数の利用でも、
    // 1行ずつ高い順に取ると別の行の正解を奪うことがあるため）。1つの支出は1行だけ
    // 確信度が低い候補（weak）は割り当てに使わない＝最有力にしない（一覧には出す）
    const bestIds = assignMax(open.map(r => r.cands.filter(c => !c.weak)));
    open.forEach((r, i) => { const id = bestIds[i]; if (id) { r.best = id; r.bestScore = r.cands.find(c => c.id === id).score; } });
    // 確実な一致
    // 同じ日・同じ店・同じ金額の行どうし（どちらに割り当てても同じ）は競合とみなさない
    const twinLine = (a, b) => a.amount === b.amount && a.date === b.date && normP(a.payee) === normP(b.payee) && (a.foreign || 0) === (b.foreign || 0);
    const rival = (r, id) => Math.max(0, ...open.filter(o => o !== r && !(o.status === 'matched' && o.pick === id) && !twinLine(o.line, r.line)).map(o => (o.cands.find(c => c.id === id) || { score: 0 }).score));
    const taken = new Set(), txById = new Map(exp.map(t => [t.id, t]));
    for (const r of open) {
      if (!r.best) continue;
      // 同じ日・同じ店・同じ金額の支出どうし（どちらを当てても同じ）で、もう一方が同じ内容の別の行に割り当てられていれば競合とみなさない
      const bt = txById.get(r.best);
      const twinTx = x => { const o = txById.get(x.id); return bt && o && o.date === bt.date && o.amount === bt.amount && (o.cur || 'JPY') === (bt.cur || 'JPY') && normP(o.payee) === normP(bt.payee); };
      const c = r.cands.find(x => x.id === r.best), second = r.cands.find(x => x.id !== r.best && !(twinTx(x) && open.some(o => o !== r && o.best === x.id && twinLine(o.line, r.line))));
      const sure = c.score >= AUTO_SCORE && (!second || c.score - second.score >= AUTO_GAP) && c.score - rival(r, c.id) >= AUTO_GAP && c.score >= r.cands[0].score;
      if (sure && !taken.has(c.id)) { r.status = 'matched'; r.pick = c.id; taken.add(c.id); }
    }
    for (const r of open) {
      if (r.status !== 'none') continue;
      r.cands = r.cands.filter(c => !taken.has(c.id));
      r.hidden = r.hidden.filter(c => !taken.has(c.id));
      if (r.best && taken.has(r.best)) r.best = null;
      if (r.cands.length) r.status = 'cands';
      else if (!r.hidden.length) r.best = null;
    }
    // 1件の決済に複数の支出（別々の領収書）。確実な一致に使った支出は使わない。組み合わせの点数が1件ずつの最有力より高い行は、組み合わせを最有力にする
    // （点数の高い組み合わせから順に。使った支出をほかの行が最有力にしていたら、その行は次の候補へ）
    const used = new Set(); for (const r of res) if (r.pick) used.add(r.pick);
    const wins = [];
    for (const r of open) {
      if (r.status === 'matched' || r.status === 'refund' || !(r.line.amount > 0)) continue;
      const m = multiCands(r.line, exp, opt, used);
      if (!m.length) continue;
      r.multi = m;
      if (!r.best || m[0].score > (r.bestScore || 0)) wins.push(r);
    }
    wins.sort((a, b) => b.multi[0].score - a.multi[0].score);
    const inMulti = new Set();
    for (const r of wins) {
      const m = r.multi.find(x => x.ids.every(id => !inMulti.has(id)));
      if (!m) continue;
      m.ids.forEach(id => inMulti.add(id)); r.best = m.id; r.bestScore = m.score; r.status = 'cands';
      // 内訳ごとに分けた請求（K-40）: 合計が一致し、店名が近く、ほかに紛らわしい候補（別の組み合わせ・1件の支出・同じ請求を狙う別の行）が無ければ確実な一致
      const groupsHere = r.multi.filter(x => x.by === 'group');
      if (m.by === 'group' && m.ps >= 0.5 && groupsHere.length === 1 && r.multi.length === 1 && !r.cands.some(c => !c.weak && c.score >= m.score - AUTO_GAP)
        && !open.some(o => o !== r && (o.multi || []).some(x => x.ids.some(id => m.ids.includes(id))))) { r.status = 'matched'; r.pick = m.id; }
    }
    if (inMulti.size) {
      const bests = new Set(open.map(r => r.best).filter(Boolean));
      for (const r of open) {
        if (!r.best || String(r.best).startsWith('multi:') || !inMulti.has(r.best)) continue;
        const c = r.cands.find(x => !x.weak && !inMulti.has(x.id) && !bests.has(x.id));
        r.best = c ? c.id : null; r.bestScore = c ? c.score : 0; if (c) bests.add(c.id);
      }
    }
    return res;
  }
  const KEEP = ['billed', 'rate', 'jpy', 'rateMissing', 'fxSource', 'cardMatched', 'fee', 'card', 'refunds', 'refundJpy', 'payStatus', 'paidDate', 'paidVia'];
  /* 未払いの請求（K-40）をカード明細で照合したら支払済みにする（支払日＝明細の利用日。照合を解除すると元に戻る） */
  const paidByCard = (after, l) => { if (after.kind === 'exp' && after.payStatus === 'unpaid') Object.assign(after, { payStatus: 'paid', paidDate: l.date || after.paidDate || null, paidVia: 'card' }); return after; };
  /* 申請済み・確認中・精算済みの立替は、提出した金額が変わらないよう自動では書き換えない（照合の印と確定額の記録だけ。要確認） */
  const locked = t => !!(t && t.settle && ['filed', 'checking', 'settled'].includes(t.settle.status));
  /* 円換算の状態: jpy（円の取引）/ confirmed（カード確定請求額あり）/ provisional（暫定レート）/ missing（レート未確定） */
  // jpy＝円の取引 / confirmed＝カード請求額で確定 / rate＝利用日のレートで確定（現金など） / provisional＝暫定（カード請求額待ち・直近のレート） / missing＝円換算未確定
  const jpyStatus = t => !t || !t.cur || t.cur === 'JPY' ? 'jpy' : t.billed > 0 ? 'confirmed' : C().isMissing(t) ? 'missing' : C().isProvisional(t) ? 'provisional' : 'rate';
  const JPY_STATUS_LABEL = { jpy: '円', confirmed: '確定（カード請求額）', rate: '確定（利用日のレート）', provisional: '暫定（為替レート）', missing: '円換算未確定' };
  /* 反映内容を作る。sel: 行idx → 取引ID（反映）/ 'new'（支出として登録）/ null（反映しない）
     円の取引の金額は変更しない（差額は cardMatched.diff に記録し画面で知らせる） */
  function buildApply(results, sel, txById, opt) {
    const at = opt.at, updates = [], creates = [], fps = [], usedTx = new Set();
    // 返金は最後に処理する（同じ明細に元の利用と返金があるとき、確定請求額を反映した後の支出に返金を記録するため）
    const isRf = r => String(sel.get(r.line.idx) || '').startsWith('refund:');
    const byId = new Map();
    for (const r of results.filter(x => !isRf(x)).concat(results.filter(isRf))) {
      const s = sel.get(r.line.idx); if (!s) continue;
      const l = r.line, lineRef = { date: l.date, payee: l.payee, amount: l.amount, foreign: l.foreign || undefined, cur: l.cur || undefined, row: l.row };
      if (typeof s === 'string' && s.startsWith('refund:')) { // 返金・取消: 元の支出に返金額を記録（元の金額・外貨金額は変えない）
        const id = s.slice(7), prev = byId.get(id);
        // 同じ取り込みで元の利用を照合済みなら、その反映後の内容に返金を重ねる（1つの更新にまとめる）
        if (prev && prev.refund) continue; // 1つの支出に返金の行は1つだけ
        const t = prev ? prev.after : txById(id); if (!t || (!prev && usedTx.has(id))) continue;
        const before = prev ? prev.before : {}; if (!prev) KEEP.forEach(k => { if (t[k] !== undefined) before[k] = t[k]; });
        const rf = { date: l.date, jpy: Math.abs(l.amount), at, imp: opt.impId, line: lineRef };
        if (locked(t)) { const u = { id: t.id, before, after: Object.assign({}, t, { cardRefundPending: rf }), review: 'locked', refund: true }; if (prev) Object.assign(prev, u); else updates.push(u); fps.push(l.fp); usedTx.add(t.id); byId.set(t.id, prev || u); continue; }
        const refunds = (t.refunds || []).concat([rf]);
        const u = { id: t.id, before, after: Object.assign({}, t, { refunds, refundJpy: refunds.reduce((n, x) => n + x.jpy, 0) }), refund: true };
        if (prev) { prev.after = u.after; prev.refund = true; } else updates.push(u);
        usedTx.add(t.id); byId.set(t.id, prev || u); fps.push(l.fp); continue;
      }
      if (s === 'skip') { fps.push(l.fp); continue; } // 対象外（個人の利用など）: 取引は作らず、処理済みとして覚えるだけ
      if (s === 'new') {
        if (l.amount < 0) continue; // 返金だけの行から支出は作らない
        const fx = l.foreign > 0 && l.cur && l.cur !== 'JPY';
        creates.push({ id: opt.newId(creates.length), kind: 'exp', date: l.date, payee: l.payee, desc: '', amount: fx ? l.foreign : l.amount, cur: fx ? l.cur : 'JPY',
          rate: fx ? Math.round(l.amount / l.foreign * 10000) / 10000 : 1, jpy: l.amount, billed: fx ? l.amount : null, fxSource: fx ? { src: 'カード確定請求額', at } : undefined,
          cat: '', method: opt.method || 'クレジットカード', burden: 'self', tax: 'review', taxRatio: 100, memo: 'カード明細から登録', receiptIds: [], selfJpy: null, settle: null,
          src: 'card-import', importId: opt.impId, cardMatched: { at, imp: opt.impId, line: lineRef, diff: 0, fp: l.fp }, card: (opt.card && opt.card.id) || undefined, fee: l.fee || undefined, tripId: (opt.tripFor && opt.tripFor(l.date)) || null });
        fps.push(l.fp); continue;
      }
      const mids = multiIds(s);
      if (mids) { // 1件の決済に複数の支出（v2.13.0）: 円の請求額・手数料を現地通貨（円の支出は支払額）の割合で分ける。端数は最後の支出に
        const ts = mids.map(id => txById(id)).filter(Boolean);
        if (ts.length !== mids.length || ts.some(t => usedTx.has(t.id))) continue;
        ts.forEach(t => usedTx.add(t.id));
        const w = ts.map(t => (t.cur && t.cur !== 'JPY' ? t.amount : C().eff(t)) || 0), W = w.reduce((n, x) => n + x, 0) || 1;
        let restAmt = l.amount, restFee = l.fee || 0;
        ts.forEach((t, i) => {
          const last = i === ts.length - 1;
          const share = last ? restAmt : Math.round(l.amount * w[i] / W), feeShare = last ? restFee : Math.round((l.fee || 0) * w[i] / W);
          restAmt -= share; restFee -= feeShare;
          const before = {}; KEEP.forEach(k => { if (t[k] !== undefined) before[k] = t[k]; });
          const fx = t.cur && t.cur !== 'JPY', lock = locked(t), setBilled = fx && !(t.billed > 0) && !lock;
          let after = setBilled ? withBilled(t, share, at) : Object.assign({}, t);
          const diff = setBilled ? 0 : share - C().eff(t);
          after.cardMatched = Object.assign({ at, imp: opt.impId, line: lineRef, diff, fp: l.fp, before, group: mids, share }, lock && fx && !(t.billed > 0) ? { pendingBilled: share } : {});
          if (feeShare && setBilled) after.fee = feeShare;
          if (opt.card && opt.card.id && !t.card) after.card = opt.card.id;
          paidByCard(after, l);
          const u = Object.assign({ id: t.id, before, after }, lock && (diff || (fx && !(t.billed > 0))) ? { review: 'locked' } : diff ? { review: 'diff' } : {});
          updates.push(u); byId.set(t.id, u);
        });
        fps.push(l.fp); continue;
      }
      const t = txById(s); if (!t || usedTx.has(t.id)) continue; usedTx.add(t.id);
      const before = {}; KEEP.forEach(k => { if (t[k] !== undefined) before[k] = t[k]; });
      let after = Object.assign({}, t);
      const fx = t.cur && t.cur !== 'JPY';
      const lock = locked(t);
      // 外貨: 確定請求額（手数料込み）を反映し、実質の換算レートを逆算。外貨の元の金額は変えない。申請済み・精算済みは書き換えない
      const setBilled = fx && !(t.billed > 0) && !lock;
      if (setBilled) after = withBilled(t, l.amount, at);
      const diff = setBilled ? 0 : l.amount - C().eff(t);
      after.cardMatched = Object.assign({ at, imp: opt.impId, line: lineRef, diff, fp: l.fp, before }, lock && fx && !(t.billed > 0) ? { pendingBilled: l.amount } : {});
      if (l.fee && setBilled) after.fee = l.fee;
      if (opt.card && opt.card.id && !t.card) after.card = opt.card.id;
      paidByCard(after, l);
      const u = Object.assign({ id: t.id, before, after }, lock && (diff || (fx && !(t.billed > 0))) ? { review: 'locked' } : diff ? { review: 'diff' } : {});
      updates.push(u); byId.set(t.id, u);
      fps.push(l.fp);
    }
    return { updates, creates, fps };
  }
  /* 領収書から登録しようとしている支出と同じ利用が、カード明細から（領収書なしで）登録済みか。二重計上の防止用。1件に絞れたときだけ返す */
  function findCardTwin(o, txs) {
    const c = txs.filter(t => t && !t.del && t.id !== o.id && t.kind === 'exp' && t.src === 'card-import' && !(t.receiptIds || []).length).map(t => {
      // 請求書（K-40）は支払いの時期（発行日〜支払期限）とカード明細の日付を比べる（予納金・追加請求をカード明細から登録済みなら二重にしない）
      const pd = payDays(t.date, o), dd = Math.min(Math.abs(dayNum(t.date) - dayNum(o.date)), pd != null ? pd : Infinity); if (!(dd <= DAY_WINDOW_MAX)) return null;
      const same = o.cur && o.cur !== 'JPY' ? (t.cur === o.cur && Math.abs((t.amount || 0) - (o.amount || 0)) < 0.01) : Math.abs(C().eff(t) - (o.amount || 0)) <= 1;
      if (!same) return null;
      const ps = o.payee ? Math.max(payeeSimT(o.payee, t), ...(o.payeeAlt || []).map(a => payeeSimT(a, t))) : 0.5;
      return ps >= 0.3 || dd <= 3 ? { t, score: ps * 25 + (DAY_WINDOW_MAX - dd) } : null;
    }).filter(Boolean).sort((a, b) => b.score - a.score);
    return c.length === 1 || (c.length > 1 && c[0].score - c[1].score >= 10) ? c[0].t : null;
  }
  /* 領収書の内容を、カード明細から登録済みの同じ支出に紐付ける。金額・通貨・円の確定額はカード明細の値を残し、空の項目だけ領収書側で埋める */
  const TWIN_FILL = ['payee', 'payeeAlt', 'desc', 'cat', 'tripId', 'projId', 'scope', 'time', 'taxRate'];
  function mergeTwin(twin, o) {
    const m = Object.assign({}, twin, { receiptIds: [...new Set([...(twin.receiptIds || []), ...(o.receiptIds || [])])] });
    for (const k of TWIN_FILL) if ((m[k] == null || m[k] === '') && o[k] != null && o[k] !== '') m[k] = o[k];
    if ((m.tax || 'review') === 'review' && o.tax && o.tax !== 'review') { m.tax = o.tax; m.taxRatio = o.taxRatio; }
    if (m.burden === 'self' && o.burden && o.burden !== 'self') { m.burden = o.burden; m.settle = o.settle || null; }
    if (o.memo && !(m.memo || '').includes(o.memo)) m.memo = [m.memo, o.memo].filter(Boolean).join(' / ');
    if (o.cur && o.cur !== 'JPY' && m.cur === o.cur && !(m.amount > 0)) m.amount = o.amount;
    m.twinOf = { at: new Date().toISOString(), src: o.src || 'receipt' };
    return m;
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
    ['claim', '精算対象額(円)'], ['jpyStatus', '円換算の状態'], ['method', '支払い方法'], ['burden', '負担区分'], ['claimTo', '精算先'], ['status', '精算状況'], ['receipt', '領収書ファイル名'], ['receiptN', '領収書枚数'], ['memo', 'メモ'],
  ];
  const FIELD_LABEL = Object.fromEntries(FIELDS.map(f => [f[0], f[1]]));
  const FX_FIELDS = new Set(FIELDS.filter(f => f[2]).map(f => f[0]));
  const col = k => ({ key: k, label: FIELD_LABEL[k] });
  const BUILTIN_TEMPLATES = [
    { id: 'tpl_std', name: '標準', recipient: '', columns: ['no', 'date', 'payee', 'desc', 'cat', 'trip', 'cur', 'amount', 'rate', 'billed', 'claim', 'jpyStatus', 'method', 'receipt', 'memo'].map(col), groupBy: 'none', dateFormat: 'YYYY-MM-DD', includeForeign: true, sheetName: '精算明細', notes: '' },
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
      case 'jpy': return C().isMissing(t) ? '' : t.jpy || 0;
      case 'billed': return t.billed || '';
      case 'claim': return C().isMissing(t) ? '円換算未確定' : C().claimOf(t);
      case 'jpyStatus': return JPY_STATUS_LABEL[jpyStatus(t)];
      case 'method': return t.method || '';
      case 'burden': return (ctx.burdenLabel && ctx.burdenLabel[t.burden]) || '';
      case 'claimTo': return t.claimTo || '';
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
      const names = rcs.map((rc, k) => String(no).padStart(digits, '0') + '_' + (t.date || '') + '_' + (safe(t.payee) || '支払先未入力') + '_' + (C().isMissing(t) ? '円換算未確定' : Math.round(C().eff(t))) + (rcs.length > 1 ? '-' + (k + 1) : '') + rcExt(rc));
      rcs.forEach((rc, k) => files.push({ rc, name: names[k], no }));
      return { t, no, files: names };
    });
    const total = items.reduce((s, it) => s + C().claimOf(it.t), 0);
    const byCat = new Map(); items.forEach(it => { const k = it.t.cat || '未分類'; const o = byCat.get(k) || { n: 0, v: 0 }; o.n++; o.v += C().claimOf(it.t); byCat.set(k, o); });
    const summary = [['精算書', opt.title || ''], ['提出先', tpl.recipient || ''], ['対象', opt.scopeLabel || ''], ['期間', opt.period || ''], ['テンプレート', tpl.name], ['件数', items.length], ['合計金額(円)', total], ['作成日', opt.today || '']]
      .map(([k, v]) => ({ '項目': k, '内容': v }));
    const nProv = items.filter(it => jpyStatus(it.t) === 'provisional').length, nMiss = items.filter(it => jpyStatus(it.t) === 'missing').length;
    if (nProv) summary.push({ '項目': '円換算が暫定の件数（カード請求額未確定）', '内容': nProv });
    if (nMiss) summary.push({ '項目': '円換算未確定の件数（合計金額に含まない。為替レートかカード請求額で確定してから提出）', '内容': nMiss });
    summary.push({ '項目': '', '内容': '' }, { '項目': '【カテゴリー別】', '内容': '' });
    [...byCat].sort((a, b) => b[1].v - a[1].v).forEach(([k, o]) => summary.push({ '項目': k + '（' + o.n + '件）', '内容': o.v }));
    if (g !== 'none' && g !== 'cat') {
      const by = new Map(); items.forEach(it => { const k = groupKey(it.t, g, ctx); by.set(k, (by.get(k) || 0) + C().claimOf(it.t)); });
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
    // 日付は経費計上日（bookDate。無ければ利用日。K-40）
    const list = [...report.targets].sort((a, b) => C().bookDateOf(a).localeCompare(C().bookDateOf(b)));
    for (const t of list) {
      if (t.kind === 'exp') {
        const v = C().taxAmt(t); if (!v) continue;
        rows.push({ '日付': fmtDateBy(C().bookDateOf(t), f), '借方勘定科目': acc.exp[t.cat] || acc.expDefault, '借方金額': v, '貸方勘定科目': acc.expCredit, '貸方金額': v, '摘要': [t.cat, t.desc].filter(Boolean).join(' ') || '経費', '取引先': t.payee || '', '税区分': acc.taxClass });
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
    if (t.rateMissing || C().isMissing(t)) r.push('為替レート未確定');
    return r;
  }

  /* ---------- 確定申告の修正履歴 ----------
     取引の保存時に、申告に関わる項目の変更（前→後）を取引自身の hist に残す（最新20件。同期・バックアップにそのまま含まれる） */
  const HIST_FIELDS = [['date', '日付'], ['amount', '金額'], ['cur', '通貨'], ['jpy', '円換算'], ['billed', '確定請求額'], ['refundJpy', '返金'], ['bookDate', '経費計上日'], ['payee', '支払先'], ['cat', 'カテゴリー'],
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
  /* 指定年（経費計上日。無ければ取引の日付。申告の集計と同じ）の修正履歴を新しい順に。行: { at, t, label, from, to } */
  function historyRows(txs, year) {
    const out = [];
    for (const t of txs) {
      if (!Array.isArray(t.hist) || !(t.bookDate || t.date || '').startsWith(String(year))) continue;
      for (const e of [...t.hist].reverse()) for (const [k, l] of HIST_FIELDS) if (e.c && e.c[k]) out.push({ at: e.at, t, key: k, label: l, from: histValue(k, e.c[k][0]), to: histValue(k, e.c[k][1]) });
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  return { HIST_FIELDS, histDiff, withHist, historyRows, isCard, billedTargets, groupTargets, withBilled, STMT_TARGETS, guessStmtMap, guessStmtHeader, parseStatement, payeeSim, payeeSimT, scoreCandidate, matchStatement, ratePool, refRate, rateCheck, RATE_HINT, buildApply, revert, mergeTwin, hash, normP,
    last4, cards, cardForMethod, cardLabel, parseAiStatement, parseTextStatement, pdfTextLines, textLast4, sameUse, refundCands, findCardTwin, locked, jpyStatus, JPY_STATUS_LABEL,
    FIELDS, FIELD_LABEL, BUILTIN_TEMPLATES, GROUP_BY, DATE_FORMATS, templates, activeColumns, renderRows, fmtDateBy, buildSettlement, eligibility,
    DEFAULT_ACCOUNTS, accounts, journalRows, reviewReasons, AUTO_SCORE, assignMax, multiCands, multiIds };
})();
if (typeof module !== 'undefined') module.exports = Fin;
