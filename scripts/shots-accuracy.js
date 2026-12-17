#!/usr/bin/env node
/* まとめ取り込み（K-38）の読み取り精度の採点（端末内・外部に送らない）。
   AI の回答（ChatGPT の回答の全文、または Claude API の応答の JSON）と、本人が書いた正解（CSV）を比べ、
   画像の種類・決済の取りこぼし／余分・項目ごとの正解率を出す。
   使い方: node scripts/shots-accuracy.js <回答.txt|json> <正解.csv> [--json]
   正解の CSV（1行目は見出し）: label,doc_type,date,time,payee,amount,currency,card_last4,refund,incoming,amount_jpy
     - label は画像の番号（R1 など）。1枚に複数の決済があれば同じ label を複数行。決済の無い画像は doc_type だけ書いて他は空
     - payee は正解の店名のどれか（別名は | で区切る。例: 星巴克|Starbucks）。空なら採点しない
     - refund / incoming は 1 か空。amount_jpy はカード明細の円の請求額（それ以外は空）
   実際の領収書の画像・回答・正解の CSV はリポジトリに入れない（個人情報）。 */
'use strict';
const fs = require('fs');
const AiPrompt = require('../js/ai-prompt.js');

function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(cur); cur = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(x => x.trim())) rows.push(row); row = []; } else cur += ch;
  }
  row.push(cur); if (row.some(x => x.trim())) rows.push(row);
  const head = (rows.shift() || []).map(h => h.trim());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}
const norm = v => String(v || '').normalize('NFKC').toLowerCase().replace(/[\s・,.'’\-*]/g, '');
const numEq = (a, b, tol) => a != null && b != null && Math.abs(Number(a) - Number(b)) <= tol;

/* answer: 回答の文字列かオブジェクト。expected: parseCsv の行。返り値: 採点の結果 */
function score(answer, expected) {
  const obj = typeof answer === 'string' ? AiPrompt.extractAny(answer) : answer;
  const src = obj && obj.shots ? obj.shots : obj; // Claude API の応答（{shots:{images}}）にも対応
  const labels = [...new Set(expected.map(e => AiPrompt.normLabel(e.label)).filter(Boolean))];
  const p = AiPrompt.parseShots(src, { labels });
  if (!p.ok && !(p.images || []).length) return { ok: false, error: p.error || '回答を読めませんでした' };
  const byLabel = new Map(p.images.map(im => [im.label, im]));
  const F = ['date', 'time', 'payee', 'amount', 'currency', 'card_last4', 'refund', 'incoming', 'amount_jpy'];
  const tally = Object.fromEntries(F.map(f => [f, { ok: 0, n: 0 }]));
  const doc = { ok: 0, n: 0 }, misses = [], extras = [], wrong = [];
  let expN = 0, found = 0;
  for (const label of labels) {
    const rows = expected.filter(e => AiPrompt.normLabel(e.label) === label);
    const im = byLabel.get(label);
    const want = rows[0].doc_type;
    if (want) { doc.n++; if (im && im.docType === want) doc.ok++; else wrong.push({ label, field: 'doc_type', want, got: im ? im.docType : '（結果なし）' }); }
    const exp = rows.filter(e => e.amount || e.amount_jpy);
    const got = im ? im.entries.slice() : [];
    expN += exp.length;
    for (const e of exp) {
      // 金額（現地通貨か円）と日付が最も近い決済を対応させる（同じ決済を2回使わない）
      const amt = e.amount ? Number(e.amount) : null, jpy = e.amount_jpy ? Number(e.amount_jpy) : null;
      let bi = -1, bs = -1;
      got.forEach((g, i) => {
        let sc = 0;
        if (amt != null && numEq(g.amount, amt, 0.011)) sc += 2; else if (jpy != null && numEq(g.jpy != null ? g.jpy : g.amount, jpy, 1)) sc += 2;
        if (e.date && g.date === e.date) sc += 1;
        if (sc > bs) { bs = sc; bi = i; }
      });
      if (bi < 0 || bs < 2) { misses.push({ label, want: [e.date, e.payee, e.amount || e.amount_jpy, e.currency].filter(Boolean).join(' ') }); continue; }
      const g = got.splice(bi, 1)[0]; found++;
      const chk = (f, ok, gv, wv) => { tally[f].n++; if (ok) tally[f].ok++; else wrong.push({ label, field: f, want: wv, got: gv == null ? '（なし）' : gv }); };
      if (e.date) chk('date', g.date === e.date, g.date, e.date);
      if (e.time) chk('time', g.time === e.time.padStart(5, '0'), g.time, e.time);
      if (e.payee) { const alts = e.payee.split('|').map(norm).filter(Boolean); const names = [g.payee].concat(g.alts || []).map(norm); chk('payee', names.some(n => alts.some(a => n && (n === a || n.includes(a) || a.includes(n)))), g.payee, e.payee); }
      if (amt != null) chk('amount', numEq(g.amount, amt, 0.011), g.amount, amt);
      if (e.currency) chk('currency', g.cur === e.currency.toUpperCase(), g.cur, e.currency.toUpperCase());
      if (e.card_last4) chk('card_last4', g.card4 === e.card_last4, g.card4, e.card_last4);
      chk('refund', !!g.refund === (e.refund === '1'), g.refund ? '1' : '0', e.refund === '1' ? '1' : '0');
      chk('incoming', !!g.incoming === (e.incoming === '1'), g.incoming ? '1' : '0', e.incoming === '1' ? '1' : '0');
      if (jpy != null) chk('amount_jpy', numEq(g.jpy, jpy, 1), g.jpy, jpy);
    }
    got.forEach(g => extras.push({ label, got: [g.date, g.payee, g.amount, g.cur].filter(x => x != null).join(' ') }));
  }
  const rate = t => (t.n ? Math.round(t.ok / t.n * 1000) / 10 : null);
  return { ok: true, images: labels.length, docType: { ...doc, rate: rate(doc) }, entries: { expected: expN, found, missed: misses.length, extra: extras.length, recall: expN ? Math.round(found / expN * 1000) / 10 : null },
    fields: Object.fromEntries(F.map(f => [f, { ...tally[f], rate: rate(tally[f]) }])), misses, extras, wrong };
}

function report(r) {
  if (!r.ok) return '採点できません: ' + r.error;
  const L = [];
  L.push('画像 ' + r.images + '枚・種類の正解率 ' + r.docType.rate + '%（' + r.docType.ok + '/' + r.docType.n + '）');
  L.push('決済 ' + r.entries.expected + '件中 ' + r.entries.found + '件を読み取り（取りこぼし ' + r.entries.missed + '・余分 ' + r.entries.extra + '）');
  for (const [f, t] of Object.entries(r.fields)) if (t.n) L.push('  ' + f.padEnd(11) + (t.rate + '%').padStart(7) + '  (' + t.ok + '/' + t.n + ')');
  if (r.misses.length) L.push('取りこぼし:', ...r.misses.map(m => '  ' + m.label + ' ' + m.want));
  if (r.extras.length) L.push('余分（正解に無い決済）:', ...r.extras.map(m => '  ' + m.label + ' ' + m.got));
  if (r.wrong.length) L.push('違い:', ...r.wrong.map(w => '  ' + w.label + ' ' + w.field + ': 正解 ' + w.want + ' / 読み取り ' + w.got));
  return L.join('\n');
}

if (require.main === module) {
  const [a, e] = process.argv.slice(2).filter(x => !x.startsWith('--'));
  if (!a || !e) { console.error('使い方: node scripts/shots-accuracy.js <回答.txt|json> <正解.csv> [--json]'); process.exit(2); }
  const r = score(fs.readFileSync(a, 'utf8'), parseCsv(fs.readFileSync(e, 'utf8')));
  console.log(process.argv.includes('--json') ? JSON.stringify(r, null, 2) : report(r));
  process.exit(r.ok ? 0 : 1);
}
module.exports = { score, report, parseCsv };
