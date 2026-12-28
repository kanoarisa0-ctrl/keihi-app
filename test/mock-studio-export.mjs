/* PRIVATE STUDIO が、MY FINANCE の受け口を手元だけで試すための模擬サーバー（2026-12-24、K-47）。
   応答を作る処理は、本物の受け口（worker/src/link.js）と同じコード。大会・遠征・費用・鍵はすべて架空で、データはメモリの中だけ。
   実行: node mock-share.mjs 8898（Node 22.13 以上） */
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { LinkCore, handleExport, sha256 } from '../worker/src/link.js';

export const KEYS = { now: 'FICTIONAL-mf-cost-key-0123456789abcdefghijk', next: 'FICTIONAL-mf-cost-key-NEXT-0123456789abcdef' };
const db = new DatabaseSync(':memory:'), sql = { exec: (q, ...b) => { const rows = db.prepare(q).all(...b); return { toArray: () => rows }; } };
let clock = Date.parse('2026-12-20T00:00:00Z'), rev = 0, fault = '', open = true;
const iso = () => new Date(clock).toISOString(), core = new LinkCore(sql, () => clock);
const env = { get STUDIO_EXPORT() { return open ? 'on' : ''; }, SYNC: { idFromName: n => n, get: () => ({ fetch: async (u, i) => {
  const { op, a } = JSON.parse(i.body);
  try { return Response.json(await core.op(op, a, rev)); } catch (e) { if (!e.status) throw e; return Response.json({ error: e.code, message: e.message }, { status: e.status }); }
} }) } };

/* アプリの中の状態の代わり。E＝遠征、C＝費用、hold＝本人の選択を待っているもの、merged＝MY FENCING の大会に結び付けた遠征 */
const T = 'TEST-fin-', FENCING = 'TEST-mf-rt-01';
const S = { E: new Map(), C: new Map(), hold: new Map(), ended: {}, merged: [], gone: [], missing: new Set() };
const trip = (n, title, kind, s, e, place) => S.E.set(T + n, { id: T + n, kind, title: '【架空テスト】' + title, starts_on: s, ends_on: e, place, updated_at: iso() });
const cost = (n, ev, on, category, amount_yen) => S.C.set(T + n, { id: T + n, event_id: ev, spent_on: on, category, amount_yen, updated_at: iso() });
const edit = (n, o) => S.C.set(T + n, Object.assign({}, S.C.get(T + n), o, { updated_at: iso() }));
const drop = n => { S.C.delete(T + n); S.ended[T + n] = iso(); };
const wait = (kind, n) => S.hold.set(T + n, { kind, id: T + n, since: iso() });
/* アプリの同期の最後と同じ：写しを作り直して置く。保留・金額が決まらない費用は行を作らず、ID だけを知らせる */
async function place() {
  const stop = c => S.hold.has(c.id) || S.hold.has(c.event_id) || S.missing.has(c.id), all = [...S.C.values()], live = [...S.E.keys()];
  for (const c of all) if (S.hold.has(c.event_id) && !S.hold.has(c.id)) S.hold.set(c.id, { kind: 'cost', id: c.id, since: S.hold.get(c.event_id).since });
  const costs = all.filter(c => !stop(c)), used = new Set(costs.map(c => c.event_id));
  await core.put({ rev: ++rev, ver: 'mock', events: [...S.E.values()].filter(e => used.has(e.id) && !S.hold.has(e.id)), costs, ended: S.ended, hold: all.filter(stop).map(c => ({ id: c.id })).concat([...S.hold.values()].filter(h => h.kind === 'cost' && !S.C.has(h.id)).map(h => ({ id: h.id }))),
    live, merged: S.merged, gone: S.gone, on_hold: [...S.hold.values()], skipped: { rate_missing: S.missing.size }, after: '' }, rev);
}
const start = async () => {
  await core.register(await sha256(KEYS.now));
  trip('trip-1', 'カワウソ合宿', 'camp', '2098-07-01', '2098-07-05', '架空市E, 架空国'); trip('trip-2', 'ハリネズミ遠征', 'competition', '2098-11-10', '2098-11-14', '架空市F, 架空国');
  cost('c1', T + 'trip-1', '2098-06-01', '航空券', 80000); cost('c2', T + 'trip-1', '2098-07-02', '宿泊費', 24000); cost('c3', T + 'trip-2', '2098-10-01', '大会参加費', 12000); cost('c4', FENCING, '2098-07-20', '航空券', 150000); cost('c5', T + 'trip-2', '2098-11-11', '食費', 3000);
};
export const SC = {
  start: async () => {},
  normal: async () => { open = true; const s = core.get('studio'); s.keys.forEach(k => { k.exp = clock + 365 * 86400000; }); core.set('studio', s); return 'keep'; },
  correct: async () => { edit('c1', { amount_yen: 76000 }); edit('c5', { category: '交通費' }); cost('c6', T + 'trip-1', '2098-07-03', '交通費', 1800); },
  conflict: async () => { wait('cost', 'c2'); edit('c2', { amount_yen: 26000 }); },
  choose: async () => { for (const id of S.hold.keys()) { const n = id.slice(T.length); if (S.C.has(id)) edit(n, {}); else if (S.E.has(id)) S.E.set(id, Object.assign({}, S.E.get(id), { updated_at: iso() })); } S.hold.clear(); },
  new_conflict: async () => { cost('c7', T + 'trip-1', '2098-07-04', '食費', 900); wait('cost', 'c7'); },
  trip_conflict: async () => { S.E.set(T + 'trip-2', Object.assign({}, S.E.get(T + 'trip-2'), { title: '【架空テスト】ハリネズミ遠征（改）' })); wait('event', 'trip-2'); },
  delete_conflict: async () => { wait('cost', 'c3'); },
  delete_chosen: async () => { S.hold.clear(); drop('c3'); },
  refund: async () => { edit('c4', { amount_yen: 0 }); },
  missing: async () => { S.missing.add(T + 'c5'); },
  found: async () => { S.missing.clear(); edit('c5', { amount_yen: 3200 }); },
  merged: async () => { S.hold.clear(); S.E.delete(T + 'trip-1'); S.merged.push({ id: T + 'trip-1', into: FENCING }); for (const [id, c] of S.C) if (c.event_id === T + 'trip-1') edit(id.slice(T.length), { event_id: FENCING }); },
  removed: async () => { S.hold.clear(); S.E.delete(T + 'trip-2'); for (const [id, c] of [...S.C]) if (c.event_id === T + 'trip-2') drop(id.slice(T.length)); },
  memo: async () => { S.C.forEach((c, id) => { if (id === T + 'c1') edit('c1', {}); }); },
  expired: async () => { const s = core.get('studio'); s.keys.forEach(k => { k.exp = clock - 1; }); core.set('studio', s); return 'keep'; },
  rotate: async () => { await core.register(await sha256(KEYS.next)); return 'keep'; },
  closed: async () => { open = false; return 'keep'; },
};
const FAULTS = { broken: 1, counts: 1, same_time: 1, down: 1, no_copy: 1, too_many: 1, rate: 1 };
const send = (error, status) => Response.json({ error }, { status });
await start(); await place();

export async function answer(request) {
  const u = new URL(request.url);
  if (u.pathname === '/__receipts') return Response.json(core.get('receipts') || []);
  if (u.pathname === '/__scenario') {
    const n = u.searchParams.get('name') || '';
    if (Object.hasOwn(SC, n)) { fault = ''; clock += 60000; if (await SC[n]() !== 'keep') await place(); }
    else if (Object.hasOwn(FAULTS, n)) fault = n;
    else return Response.json({ error: 'unknown_scenario', names: [...Object.keys(SC), ...Object.keys(FAULTS)] }, { status: 400 });
    return Response.json({ scenario: n });
  }
  const get = request.method === 'GET' && u.pathname === '/studio-export/v1';
  if (fault === 'down') return new Response('down', { status: 503 });
  core.rate.n = 0; // 試験では続けて読むので、1分30回の制限は rate の場面でだけ試す
  const r = await handleExport(request, env);
  if (!fault || !get || r.status !== 200) return r;
  if (fault === 'rate') return send('rate_limited', 429);
  if (fault === 'no_copy') return send('no_copy', 503);
  if (fault === 'too_many') return send('too_many', 422);
  const t = await r.text();
  if (fault === 'broken') return new Response(t.slice(0, t.length / 2), { headers: r.headers });
  const o = JSON.parse(t);
  if (fault === 'counts') o.counts.costs++;
  if (fault === 'same_time') { const c = o.costs.find(x => x.id === T + 'c1'); c.amount_yen += 1; o.counts.costs_total_yen += 1; o.snapshot_id = 'f'.repeat(32); o.exported_at = new Date(clock + 1000).toISOString(); }
  return Response.json(o, { headers: { 'cache-control': 'no-store' } });
}
if (process.argv[1] && /mock-(share|studio-export)\.mjs$/.test(process.argv[1])) {
  const port = +process.argv[2] || 8898;
  http.createServer(async (q, s) => {
    const b = []; for await (const c of q) b.push(c);
    const r = await answer(new Request('http://localhost' + q.url, { method: q.method, headers: q.headers, ...(b.length ? { body: Buffer.concat(b) } : {}) }));
    s.writeHead(r.status, Object.fromEntries(r.headers)); s.end(Buffer.from(await r.arrayBuffer()));
  }).listen(port, '127.0.0.1', () => { console.log('模擬の受け口 http://localhost:' + port + '/studio-export/v1'); console.log('鍵（架空）', KEYS); });
}
