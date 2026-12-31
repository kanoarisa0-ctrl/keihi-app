/* ほかのアプリとの既存の連携（ファイルでの受け渡し）が、前の版と同じままかを確かめる（2026-12-31）。データはすべて架空。
   でたらめな取引・遠征を作り、保存・修正・削除・返金・自己負担・未払いなどを繰り返しながら、公開中の v2.19.0 と今の版で
     1) PRIVATE STUDIO 用のファイルが同じ（今の版だけにある行の変更日時 updated_at を除く。取り込み先は現行版でも読めることを確認済み。CHANGELOG の K-47）
     2) 書き出しの控えを、どちらの版が書いてももう片方が続きから使える（2台の版が違うとき・前の版に戻したとき）
     3) MY FENCING のファイルから作る遠征が同じ（今の版だけの「確認中の大会は選ばれていない」を除く）
   を見る。git の履歴が無い環境では省略する。実行: node test/compat.js（COMPAT_RUNS=回数） */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { execSync } = require('child_process');
const ROOT = path.join(__dirname, '..'), OLD = '0c7f8c6', dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-compat-'));
try { execSync(`git archive ${OLD} js | tar -x -C "${dir}"`, { cwd: ROOT, stdio: 'pipe', shell: '/bin/bash' }); if (!fs.existsSync(path.join(dir, 'js/fencing.js'))) throw 0; }
catch (e) { console.log('（git の履歴から v2.19.0 を取り出せないため、連携の比較を省略します）'); process.exit(0); }
const at = d => ({ S: require(path.join(d, 'js/studio.js')), F: require(path.join(d, 'js/fencing.js')) }), A = at(dir), B = at(ROOT);
const rng = s => () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const plain = f => Object.assign({}, f, { costs: f.costs.map(c => Object.assign({}, c, { updated_at: undefined })), events: f.events.map(c => Object.assign({}, c, { updated_at: undefined })) });
const same = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), m);
const N = +process.env.COMPAT_RUNS || 400; let files = 0, rowsN = 0, fen = 0;
for (let seed = 1; seed <= N; seed++) {
  const r = rng(seed), n = k => Math.floor(r() * k), pick = a => a[n(a.length)]; let clock = Date.parse('2026-01-01T00:00:00Z'), ledger = [], txs = [], trips = [];
  const iso = () => new Date(clock += 60000 * (1 + n(500))).toISOString(), day = () => pick(['2025', '2026', '2027']) + '-' + String(1 + n(12)).padStart(2, '0') + '-' + String(1 + n(28)).padStart(2, '0');
  const edit = () => {
    if (r() < 0.25 || !trips.length) { const id = 'p' + n(4), i = trips.findIndex(t => t.id === id), o = Object.assign({ id, _t: 'trip', created: iso() }, trips[i], { name: '架空遠征' + n(9), kind: pick(['大会', '合宿', '', 'その他']), start: r() < 0.1 ? '' : day(), city: pick(['架空市', '']), updated: iso() }); if (r() < 0.3) { o.fencingId = pick(['', 'mf-1', 'mf-2']); o.fencingAt = iso(); } o.del = r() < 0.12 ? iso() : undefined; if (i < 0) trips.push(o); else trips[i] = o; return; }
    if (txs.length && r() < 0.08) { txs.splice(n(txs.length), 1); return; } // 完全に削除
    const id = 't' + n(14), i = txs.findIndex(t => t.id === id), jpy = n(90000), cur = r() < 0.2 ? 'EUR' : 'JPY';
    const o = Object.assign({ id, kind: r() < 0.1 ? 'inc' : 'exp', created: iso() }, txs[i], { date: r() < 0.03 ? '' : day(), cat: pick(['航空券', '宿泊費', '食費', '']), cur, amount: cur === 'JPY' ? jpy : jpy / 100, rate: cur === 'JPY' ? 1 : r() < 0.3 ? null : 160, jpy: cur === 'JPY' ? jpy : undefined, tripId: pick(['', 'p0', 'p1', 'p2', 'p3', 'pX']), updated: iso() });
    if (cur !== 'JPY' && o.rate) o.jpy = Math.round(o.amount * o.rate);
    if (r() < 0.25) { o.refunds = [{ jpy: n(jpy + 1), date: day() }]; o.refundJpy = o.refunds[0].jpy; } else { delete o.refunds; delete o.refundJpy; }
    o.selfJpy = r() < 0.2 ? n(jpy + 1) : undefined; o.payStatus = r() < 0.15 ? 'unpaid' : undefined; o.billed = r() < 0.1 ? jpy + n(500) : undefined; o.burden = pick(['self', 'company', 'reimburse', undefined]);
    if (o.burden === 'reimburse' && r() < 0.5) o.settle = { status: pick(['applied', 'settled']), amount: n(jpy + 1) };
    o.del = r() < 0.12 ? iso() : undefined; if (i < 0) txs.push(o); else txs[i] = o;
  };
  for (let k = 0; k < 6; k++) {
    for (let e = 0; e < 6; e++) edit();
    const arg = { txs, trips, ledger, period: pick([{ type: 'all' }, { type: 'year', y: 2026 }, { type: 'season', y: 2026 }]), mode: pick(['trip', 'all']), now: iso(), held: r() < 0.2 ? { tx: ['t1'], trip: ['p1'], at: {} } : { tx: [], trip: [], at: {} } };
    const [a, b] = [A.S.plan(structuredClone(arg)), B.S.plan(structuredClone(arg))], m = '種 ' + seed + '・' + (k + 1) + '回目';
    same(plain(a.file), plain(b.file), m + '：ファイルの内容'); same(a.totals, b.totals, m + '：遠征ごとの合計'); same(a.delta, b.delta, m + '：控えに足す行'); same(A.S.pending(structuredClone(arg)), B.S.pending(structuredClone(arg)), m + '：書き出しの後に変わった費用');
    assert.ok(b.file.costs.every(c => !isNaN(Date.parse(c.updated_at))), m + '：変更日時が無い行');
    files++; rowsN += b.file.costs.length;
    if (r() < 0.7) { const by = r() < 0.5 ? [A, a] : [B, b]; ledger = ledger.concat(by[0].S.ledgerDocs(by[1], 'b' + k, i => 'l' + k + '-' + i)); } // 控えは、どちらかの版が書く
    // MY FENCING → 遠征
    const ev = Array.from({ length: 1 + n(4) }, (_, i) => { const s = day(); return { id: 'mf-' + (i + 1) + (r() < 0.2 ? '#team' : ''), kind: 'competition', title: '架空大会' + n(9), starts_on: s, ends_on: r() < 0.5 ? s : undefined, place: pick(['架空市, 架空国', '架空市', undefined]), scope: pick(['domestic', 'international']) }; });
    const text = JSON.stringify({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: iso(), events: ev }), run = X => { const p = X.F.parse(text), v = X.F.review(p.items, structuredClone(trips), '2026-06-01'); return { p, v }; };
    let x, y, ex, ey; try { x = run(A); } catch (e) { ex = e.message; } try { y = run(B); } catch (e) { ey = e.message; }
    assert.strictEqual(ex, ey, m); if (x) { same(x, y, m + '：MY FENCING の大会の読み取り'); fen += x.v.length; }
  }
}
assert.ok(rowsN > N && fen > N, '試験のデータが少なすぎる');
fs.rmSync(dir, { recursive: true, force: true });
console.log('PASS 既存の連携の比較（v2.19.0 と今の版）：書き出し ' + files + '回・費用 ' + rowsN + '行・大会 ' + fen + '件がすべて同じ');
