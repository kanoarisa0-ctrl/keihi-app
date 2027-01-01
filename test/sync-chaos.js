/* 同期の「荒らし」試験（2026-12-30）：2台の端末と本物の同期サーバーのコードを Node の中で動かし、
   でたらめな順番の編集・オフライン・通信の切断（サーバーには届いたのに返事だけ届かない場合を含む）・
   保存の途中での強制終了・時計のずれ・端末内のデータベースだけが消えた場合・バックアップからの復元を繰り返す。
   最後に両方の端末を同期し終えたとき、
     1) 両方の端末とサーバーの内容が同じ
     2) 端末に保存し終えた直しが、黙って消えていない（いまの値か、本人が選ぶ値（conf）のどちらかに残っている。本人が見た後で直した値は除く）
   を確かめる。ブラウザは使わない（IndexedDB と localStorage は代役）。
   版の混在（2026-12-31、v2.20.0 の公開の予行）：公開中の v2.19.0 と今の版が混ざったまま、公開中の中継サーバーのコードで同じことを繰り返す。
   途中で片方ずつ更新・前の版へ戻す・サーバーだけ更新する。前の版で直っていない不具合（保存の途中の終了・データベースの消失・復元。CHANGELOG 92〜94）は、前の版の端末では起こさない。
   実行: node test/sync-chaos.js（CHAOS_SEEDS=回数、CHAOS_MIX_SEEDS=混在の回数、CHAOS_SEED=1つだけ再現、CHAOS_SEED と CHAOS_MIX=1 で混在の1つだけ） */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), os = require('os'), { execSync } = require('child_process'), { pathToFileURL } = require('url');
const ROOT = path.join(__dirname, '..');
const FILES = ['core.js', 'calc.js', 'billing.js', 'finance.js', 'merge.js', 'store.js', 'cloud.js', 'backup.js'];
const load = dir => new vm.Script('(function(){' + FILES.map(f => fs.readFileSync(path.join(dir, 'js', f), 'utf8').replace(/^'use strict';/m, '')).join('\n;\n') + '\n;return { DB, Store, CloudSync, SyncLogic, Merge, Backup, APP_VERSION };})()', { filename: 'app.js' });
const SCRIPT = load(ROOT), OLD_APP = '0c7f8c6', OLD_WORKER = '7bd30a9'; // 公開中の v2.19.0 と、公開中の中継サーバー
const rng = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const STORES = ['misc', 'tx', 'rc', 'images', 'snaps', 'syncQueue'];
const clone = v => (v === undefined ? undefined : structuredClone(v));

/* 1台の端末。disk と ls は強制終了しても残る。書き込みはストアごとの順番で確定する（IndexedDB と同じ。別のストアの順番は決まっていない） */
class Device {
  constructor(name, net, skew, rand) { Object.assign(this, { name, net, skew, rand, script: SCRIPT, online: true, disk: Object.fromEntries(STORES.map(s => [s, new Map()])), ls: new Map() }); }
  save(s, o) { this.disk[s].set(o.id, o); if (this.onSave) this.onSave(s, o); }
  async boot() {
    const d = this, life = this.life = { dead: false }, pend = this.pend = [];
    const commit = w => { if (w.done) return; w.done = true; w.run(); w.res(); };
    this.commitAll = () => { while (pend.length) commit(pend.shift()); };
    const write = (stores, run) => new Promise(res => { pend.push({ stores, run, res }); setImmediate(() => { if (!life.dead) d.commitAll(); }); });
    const DB = {
      init: async () => {}, isReady: () => true, isMemory: () => false,
      get: async (s, k) => clone(d.disk[s].get(k)), getAll: async s => clone([...d.disk[s].values()]), getAllKeys: async s => [...d.disk[s].keys()],
      put: (s, o) => { const c = clone(o); return write([s], () => d.save(s, c)); },
      putAll: list => { const c = clone(list); return write(c.map(x => x[0]), () => c.forEach(([s, o]) => d.save(s, o))); },
      delete: (s, k) => write([s], () => d.disk[s].delete(k)),
    };
    const RealDate = Date, skew = this.skew;
    class D extends RealDate { constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + skew); } static now() { return RealDate.now() + skew; } }
    const g = {
      console: { log() {}, warn() {}, error: (...a) => { if (process.env.CHAOS_LOG) console.log('[' + d.name + ']', ...a); } },
      localStorage: { getItem: k => (d.ls.has(k) ? d.ls.get(k) : null), setItem: (k, v) => { if (!life.dead) d.ls.set(k, String(v)); }, removeItem: k => { if (!life.dead) d.ls.delete(k); } },
      navigator: { get onLine() { return d.online; } }, location: { hostname: 'localhost' }, document: { addEventListener() {}, visibilityState: 'visible' },
      Date: D, DB, crypto, structuredClone, TextEncoder, TextDecoder, Blob, URL, AbortController, setInterval: () => 0, clearInterval() {}, clearTimeout: t => clearTimeout(t),
      setTimeout: (f, ms) => (ms > 4000 || f.name === 'auto' ? 0 : setTimeout(() => { if (!life.dead) f(); }, 0)),
      AI: { loggedIn: () => true, cfg: () => ({ proxyUrl: 'http://localhost', session: { token: 't' } }), setCfg() {} },
      fetch: async (u, o) => { const r = await d.net(d, u, o); if (life.dead) return new Promise(() => {}); return r; },
    };
    g.window = g; g.addEventListener = () => {}; vm.createContext(g);
    this.app = this.script.runInContext(g);
    await this.app.Store.init();
    if (!this.ls.has('kh_cloud_cfg')) this.app.CloudSync.configure({ type: 'cf', url: 'http://localhost' });
    this.app.CloudSync.start();
    await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
    if (this.online) await this.app.CloudSync.signInCf().catch(() => {});
  }
  /* 保存の途中での強制終了。確定していない書き込みは、ストアごとに途中までしか残らない */
  crash() {
    this.life.dead = true; const cut = {}; let n = 0;
    for (const w of this.pend) { if (w.done) continue; if (w.stores.some(s => cut[s]) || this.rand() < 0.5) { w.stores.forEach(s => { cut[s] = true; }); continue; } w.done = true; w.run(); n++; }
    return n;
  }
  sync() { return this.app.CloudSync.syncNow(); }
}

/* 直してよい項目。1つの組に1つの項目だけを使う（組の中身の食い違いは unit・conflict-e2e で見ている） */
const FIELDS = { tx: [['payee', 'payee'], ['memo', 'memo'], ['cat', 'cat'], ['desc', 'desc'], ['tripId', 'trip'], ['time', 'date']], trip: [['name', 'name'], ['memo', 'memo'], ['city', 'place']] };
/* 次の版の候補で足した項目（精算先・予算・期間・外部の AI へ送ってよいかの印）。前の版は知らない項目なので、版の混在では使わない
   （前の版の端末が合わせると、新しい方の値になる。docs/NEXT_FEATURES.md 4章の制限） */
const NEW_FIELDS = { tx: FIELDS.tx.concat([['claimTo', 'burden']]), trip: FIELDS.trip, proj: [['name', 'name'], ['budget', 'budget'], ['end', 'days']], rc: [['send', 'send']] };
const LAB = process.env.CHAOS_KEEP_GOING;

async function run(seed, mods) {
  const rand = rng(seed), pick = a => a[Math.floor(rand() * a.length)], { SyncStore, sqliteStorage } = mods, shots = [];
  const servers = new Map(), disks = new Map(), sv = n => { if (!disks.has(n)) disks.set(n, sqliteStorage().storage); if (!servers.has(n)) servers.set(n, new Server({ storage: disks.get(n) }, {})); return servers.get(n); };
  let Server = mods.old ? mods.old.SyncStore : SyncStore;
  let calm = false;
  const net = async (d, url, o) => {
    await new Promise(r => setImmediate(r));
    if (!d.online) throw new TypeError('offline');
    const u = new URL(url), p = u.pathname, h = { 'x-uid': 'U' }, dice = calm ? 1 : rand();
    if (dice < 0.05) throw new TypeError('lost before');
    if (dice < 0.09) return new Response('{"error":"down"}', { status: 500 });
    let r;
    if (p === '/v1/sync/me') r = Response.json({ uid: 'U', usage: {} });
    else if (p === '/v1/sync/pull') r = await sv('owner').fetch(new Request('https://s/pull' + u.search, { headers: h }));
    else if (p === '/v1/sync/push') r = await sv('owner').fetch(new Request('https://s/push', { method: 'POST', headers: h, body: o.body }));
    else if (p.startsWith('/v1/sync/blob/')) { // 画像：容量の予約 → 8つに分けた保存先（worker/src/index.js の handleSync と同じ順番）
      const path = p.slice(14), qs = '?path=' + encodeURIComponent(path), shard = sv('blob-' + mods.shardOf(path));
      if (o.method === 'GET') r = await shard.fetch(new Request('https://s/get' + qs, { headers: h }));
      else {
        const buf = await o.body.arrayBuffer(); r = await sv('owner').fetch(new Request('https://s/reserve' + qs + '&size=' + buf.byteLength, { method: 'POST', headers: h }));
        if (r.ok && dice < 0.11) throw new TypeError('lost middle'); // 予約だけ済んで、画像は届いていない
        if (r.ok) r = await shard.fetch(new Request('https://s/put' + qs, { method: 'POST', headers: Object.assign({ 'content-type': o.body.type }, h), body: buf }));
      }
    } else throw new Error('unknown ' + p);
    if (dice < 0.15) throw new TypeError('lost after'); // サーバーでは書き込み済み、返事だけ届かない
    return r;
  };
  const devs = [new Device('iphone', net, 0, rand), new Device('mac', net, pick([0, 0, 90000, -90000, 3600000]), rand)];
  if (mods.old) { const x = rand(); if (x < 0.7) devs[0].script = mods.old.script; if (x > 0.4) devs[1].script = mods.old.script; }
  const isOld = d => !!mods.old && d.script === mods.old.script;
  for (const d of devs) await d.boot();
  const backups = [], edits = [], trace = [], say = s => trace.push(s); let n = 0;
  for (const d of devs) d.onSave = (s, o) => { if (s === 'rc') { const x = shots.find(y => y.id === o.id); if (x) x.saved = true; } for (const e of edits) if (!e.saved && e.d === d.name && e.kind === s && e.id === o.id && o[e.f] === e.v) e.saved = true; };
  const kindOf = id => (id[0] === 't' ? 'tx' : id[0] === 'r' ? 'rc' : 'misc'), newF = !mods.old || !!process.env.CHAOS_NEW, F = newF ? NEW_FIELDS : FIELDS;
  const valueSeen = (doc, f, g) => [doc && doc[f], ...(((doc && doc.conf && doc.conf.g && doc.conf.g[g]) || []).map(a => a.v[f]))].filter(v => v != null);
  const steps = 25 + Math.floor(rand() * 40);
  for (let i = 0; i < steps; i++) {
    const d = pick(devs), S = d.app.Store, x = rand();
    if (mods.old && rand() < 0.06) { // 更新・前の版へ戻す（アプリの開き直し）。まれに中継サーバーだけを入れ替える（保存先はそのまま）
      if (rand() < 0.25) { Server = Server === SyncStore ? mods.old.SyncStore : SyncStore; servers.clear(); say('サーバーを入れ替え'); continue; }
      if (d.lost) continue; // データベースが消えた直後に前の版で開くと、受け取り直さない（不具合 93 そのもの）
      d.commitAll(); await S.flush(); d.crash(); d.script = isOld(d) ? SCRIPT : mods.old.script; await d.boot(); say(d.name + ' を v' + d.app.APP_VERSION + ' に'); continue;
    }
    if (x < 0.05) { // 領収書の撮影：画像を保存し終えてから、領収書のデータを保存する（アプリと同じ順番）
      const id = 'r' + ++n, text = '画像' + id + '-' + seed, blob = new Blob([text], { type: 'image/jpeg' }), life = d.life;
      const p = d.app.DB.put('images', { id, blob, mime: 'image/jpeg', size: blob.size }).then(() => { if (life.dead) return; shots.push({ d: d.name, id, text }); S.put('rc', { id, mime: 'image/jpeg', name: id }); return S.written(id); });
      say(d.name + ' ' + id + ' 撮影'); if (rand() < 0.7) await p;
    } else if (x < 0.5) {
      const y = rand(), rcs = newF && y > 0.9 ? [...S.st.rc.keys()] : [], what = y < 0.2 ? 'trip' : rcs.length ? 'rc' : newF && y > 0.78 && y <= 0.9 ? 'proj' : 'tx';
      const id = what === 'rc' ? pick(rcs) : { trip: 'p', proj: 'j', tx: 't' }[what] + Math.floor(rand() * 4), kind = kindOf(id), cur = S.st[kind].get(id);
      const [f, g] = pick(F[what]), v = 'v' + ++n;
      const base = cur || (what !== 'tx' ? { id, _t: what } : { id, kind: 'exp', date: '2026-12-01', cur: 'JPY', rate: 1, amount: 100, jpy: 100 });
      const next = Object.assign({}, base, { [f]: v }); if (cur && cur.del) delete next.del;
      edits.push({ d: d.name, id, kind, f, g, v, seen: valueSeen(cur, f, g) });
      S.put(kind, next); say(d.name + ' ' + id + '.' + f + '=' + v + ' (前 ' + (cur ? cur[f] : '新規') + ')');
      if (rand() < 0.7) await S.written(id);
    } else if (x < 0.75) { const p = d.sync(); say(d.name + ' 同期'); if (rand() < 0.8) await p; }
    else if (x < 0.79) { // 削除・ごみ箱から戻す
      const id = 't' + Math.floor(rand() * 4), cur = S.st.tx.get(id); if (!cur) continue;
      if (cur.del) S.restore('tx', id); else S.trash('tx', id); say(d.name + ' ' + id + (cur.del ? ' 戻す' : ' 削除')); if (rand() < 0.7) await S.written(id);
    } else if (x < 0.81) { backups.push(clone(d.app.Store.exportAll())); say(d.name + ' バックアップ作成 #' + backups.length); }
    else if (x < 0.82 && backups.length && mods.lose && !isOld(d)) { const b = pick(backups), plan = S.planRestore(clone(b)); S.applyRestore(plan); say(d.name + ' 復元 #' + (backups.indexOf(b) + 1) + ' 追加' + plan.add.length + ' 更新' + plan.update.length); if (rand() < 0.7) await S.flush(); }
    else if (x < 0.86) { d.online = !d.online; say(d.name + (d.online ? ' 通信あり' : ' 通信なし')); }
    else if (x < 0.94) { if (isOld(d)) { await S.flush(); d.commitAll(); } d.crash(); say(d.name + ' 強制終了'); await d.boot(); }
    else if (x < 0.96 && mods.lose && !isOld(d)) { // 端末内のデータベースだけが消え、localStorage は残った（この端末のまだ送っていない直しは失われる）
      if ([...d.disk.syncQueue.keys()].length || d.app.CloudSync.status().pending) continue;
      d.crash(); d.lost = true; for (const s of STORES) d.disk[s].clear(); say(d.name + ' データベース消失'); await d.boot();
    } else await new Promise(r => setTimeout(r, 2));
  }
  calm = true;
  const finish = async images => {
  for (const d of devs) { d.online = true; await d.sync(); }
  for (let k = 0; k < 6; k++) for (const d of devs) { await d.sync(); await d.app.Store.flush(); for (const rc of [...d.app.Store.st.rc.values()]) await d.app.CloudSync.fetchImage(rc); }
  const bad = [];
  const rows = new Map((sv('owner'), disks.get('owner')).sql.exec('SELECT kind, id, data FROM records').toArray().map(r => [r.kind + ':' + r.id, JSON.parse(r.data)]));
  const body = x => { if (!x) return 'なし'; const o = Object.assign({}, x); for (const k of ['_sync', 'cloud', 'updated', 'created', 'hist']) delete o[k]; return d0.app.SyncLogic.stable(o); }, d0 = devs[0];
  const ids = new Set(edits.map(e => e.kind + ':' + e.id));
  for (const d of devs) if (d.app.CloudSync.status().pending) bad.push(d.name + ' に送信待ちが残った: ' + d.app.CloudSync.status().lastError);
  for (const k of ids) {
    const [kind, id] = k.split(':'), a = devs.map(d => body(d.disk[kind].get(id)));
    if (a[0] !== a[1]) bad.push('端末の内容が違う ' + k + '\n   ' + a.join('\n   '));
    else if (a[0] !== body(rows.get(k))) bad.push('サーバーの内容が違う ' + k + '\n   ' + a[0] + '\n   ' + body(rows.get(k)));
    // 端末には保存し終えた直しだけを数える（途中で終わったものは、どの端末にもサーバーにも無い値として除く）
    const list = edits.filter(e => e.kind + ':' + e.id === k), last = devs[0].disk[kind].get(id);
    for (const e of list) {
      if (!e.saved) continue;
      if (valueSeen(last, e.f, e.g).includes(e.v)) continue;
      if (list.some(o => o !== e && o.f === e.f && o.saved && o.seen.includes(e.v))) continue;
      bad.push('消えた直し ' + e.d + ' ' + e.id + '.' + e.f + '=' + e.v);
    }
  }
  if (images) for (const x of shots) { // 撮影した領収書は、どちらの端末にも画像が揃い、中身が元のまま（領収書のデータを保存する前に終わったものは除く）
    if (!devs.some(d => d.disk.rc.has(x.id))) { if (x.saved) bad.push('消えた領収書 ' + x.id); continue; }
    for (const d of devs) {
      const rc = d.disk.rc.get(x.id), im = d.disk.images.get(x.id);
      if (!rc) bad.push(d.name + ' に領収書が無い ' + x.id); else if (!im) bad.push(d.name + ' に画像が無い ' + x.id + ' ' + JSON.stringify(rc.cloud || null)); else if (await im.blob.text() !== x.text) bad.push('画像の中身が違う ' + x.id);
    }
  }
  return bad;
  };
  if (!mods.old) return { bad: await finish(true), trace };
  // 混在のまま同期し終えたとき（画像は除く：前の版の端末が画像を送らない不具合 98 が残る）→ 両方を今の版に更新したとき（画像も揃う）
  const bad = await finish(false); if (bad.length) return { bad: ['混在のまま', ...bad], trace };
  for (const d of devs) if (isOld(d)) { await d.app.Store.flush(); d.crash(); d.script = SCRIPT; await d.boot(); say(d.name + ' を最後に更新'); }
  const end = await finish(true); return { bad: end.length ? ['両方を更新した後', ...end] : [], trace };
}

/* サーバーの1行の中身が読めなくなったとき：端末のデータを空にしない。次にその支出を直したとき、サーバーの行も元に戻る */
async function brokenRow({ SyncStore, sqliteStorage }) {
  const s = new SyncStore({ storage: sqliteStorage().storage }, {}), h = { 'x-uid': 'U' };
  const net = async (d, url, o) => {
    const u = new URL(url), p = u.pathname;
    if (p === '/v1/sync/me') return Response.json({ uid: 'U', usage: {} });
    return p === '/v1/sync/pull' ? s.fetch(new Request('https://s/pull' + u.search, { headers: h })) : s.fetch(new Request('https://s/push', { method: 'POST', headers: h, body: o.body }));
  };
  const [a, b] = [new Device('iphone', net, 0, rng(1)), new Device('mac', net, 0, rng(2))], T = { id: 't1', kind: 'exp', date: '2026-12-01', cur: 'JPY', rate: 1, amount: 100, jpy: 100, payee: 'テスト商店' };
  await a.boot(); await b.boot();
  a.app.Store.put('tx', T); await a.app.Store.flush(); await a.sync(); await b.sync(); await b.app.Store.flush();
  const now = d => d.disk.tx.get('t1') || {}, bad = [], check = (ok, m) => { if (!ok) bad.push(m); };
  check(now(b).payee === 'テスト商店', '準備の同期ができていない');
  s.sql.exec("UPDATE records SET data = 'x', rev = rev + 100 WHERE id = 't1'");
  await b.sync(); await b.app.Store.flush(); check(now(b).amount === 100, '読めない行を受け取って、端末のデータが空になった');
  b.app.Store.put('tx', Object.assign({}, b.app.Store.st.tx.get('t1'), { memo: 'm' })); await b.app.Store.flush();
  let end; const slow = new Promise(r => { end = setTimeout(() => r('slow'), 5000); }); check(await Promise.race([b.sync(), slow]) !== 'slow', '同期が終わらない'); clearTimeout(end); await b.app.Store.flush();
  const row = s.sql.exec("SELECT data FROM records WHERE id = 't1'").toArray()[0].data;
  check(/"payee":"テスト商店"/.test(row) && /"memo":"m"/.test(row), 'サーバーの行が元に戻らない');
  check(now(b).payee === 'テスト商店' && now(b).memo === 'm' && !b.app.CloudSync.status().pending, '直した内容が端末に残らない');
  return bad;
}

/* この端末に送れる画像が無い領収書（一覧用の縮小画像だけ・中身が無い）を、同期のたびに送り直さない。画像が戻ったら送る */
async function noImage({ SyncStore, sqliteStorage }) {
  const s = new SyncStore({ storage: sqliteStorage().storage }, {}), h = { 'x-uid': 'U' }; let pushes = 0, blobs = 0;
  const net = async (d, url, o) => {
    const u = new URL(url), p = u.pathname;
    if (p === '/v1/sync/me') return Response.json({ uid: 'U', usage: {} });
    if (p === '/v1/sync/pull') return s.fetch(new Request('https://s/pull' + u.search, { headers: h }));
    if (p === '/v1/sync/push') { pushes++; return s.fetch(new Request('https://s/push', { method: 'POST', headers: h, body: o.body })); }
    blobs++; return Response.json({ ok: true });
  };
  const a = new Device('iphone', net, 0, rng(1)), bad = [], check = (ok, m) => { if (!ok) bad.push(m); }, blob = new Blob(['x'], { type: 'image/jpeg' });
  await a.boot(); a.disk.images.set('r1', { id: 'r1', blob, thumb: true }); a.disk.images.set('r2', { id: 'r2' });
  for (const id of ['r1', 'r2']) a.app.Store.put('rc', { id, mime: 'image/jpeg', name: id });
  await a.app.Store.flush(); await a.sync(); await a.app.Store.flush(); check(pushes > 0 && !a.app.CloudSync.status().pending, '準備の同期ができていない');
  const n = pushes; for (let i = 0; i < 3; i++) await a.sync(); check(pushes === n, '送れる画像が無い領収書を、同期のたびに送り直している（' + (pushes - n) + '回）');
  a.disk.images.set('r1', { id: 'r1', blob, mime: 'image/jpeg', size: 1 }); await a.sync(); await a.app.Store.flush();
  check(blobs === 1 && !!(a.disk.rc.get('r1').cloud || {}).path, '画像が戻っても送らない');
  return bad;
}

/* 端末のデータベースだけが消え、同期より先に古いバックアップを復元しても、バックアップより後の分が届く（CHANGELOG 104） */
async function restoreFirst({ SyncStore, sqliteStorage }) {
  const s = new SyncStore({ storage: sqliteStorage().storage }, {}), h = { 'x-uid': 'U' }, T = { kind: 'exp', date: '2026-12-01', cur: 'JPY', rate: 1, amount: 100, jpy: 100 };
  const net = async (d, url, o) => {
    if (!d.online) throw new TypeError('offline');
    const u = new URL(url), p = u.pathname;
    if (p === '/v1/sync/me') return Response.json({ uid: 'U', usage: {} });
    return p === '/v1/sync/pull' ? s.fetch(new Request('https://s/pull' + u.search, { headers: h })) : s.fetch(new Request('https://s/push', { method: 'POST', headers: h, body: o.body }));
  };
  const [a, b] = [new Device('iphone', net, 0, rng(1)), new Device('mac', net, 0, rng(2))], put = async (d, t) => { d.app.Store.put('tx', Object.assign({}, T, d.app.Store.st.tx.get(t.id), t)); await d.app.Store.flush(); await d.sync(); await d.app.Store.flush(); };
  await a.boot(); await b.boot(); await put(a, { id: 't1' }); await b.sync(); const old = clone(a.app.Store.exportAll());
  await put(b, { id: 't2' }); await put(b, { id: 't1', memo: '後の直し' }); await a.sync(); await a.app.Store.flush();
  a.crash(); for (const x of STORES) a.disk[x].clear(); a.online = false; await a.boot();
  a.app.Store.applyRestore(a.app.Store.planRestore(clone(old))); await a.app.Store.flush(); a.online = true; await a.sync(); await a.app.Store.flush();
  const bad = [], t1 = a.disk.tx.get('t1') || {};
  if (!a.disk.tx.has('t2')) bad.push('バックアップより後の支出が届かないまま、同期が終わった');
  // バックアップの内容が、その端末だけの直しなのかは分からないので、食い違いは本人が選ぶ形で残ってよい（黙って消えないこと）
  if (t1.memo !== '後の直し' && !JSON.stringify(t1.conf || '').includes('後の直し')) bad.push('バックアップより後の直しが届かない');
  if (a.app.CloudSync.status().pending) bad.push('送信待ちが残った');
  return bad;
}

/* 公開中のアプリと中継サーバーを git の履歴から取り出す（履歴の無い環境では null） */
function previous() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-chaos-'));
  try { for (const [c, w] of [[OLD_WORKER, 'worker js'], [OLD_APP, 'js']]) execSync(`git archive ${c} ${w} | tar -x -C "${d}"`, { cwd: ROOT, stdio: 'pipe', shell: '/bin/bash' }); return fs.existsSync(path.join(d, 'js', 'merge.js')) ? d : null; }
  catch (e) { return null; }
}

(async () => {
  process.removeAllListeners('warning');
  let ended = false; process.on('exit', () => { if (!ended) { console.log('FAIL 同期の荒らし試験: 途中で止まった（終わらない処理がある）'); process.exitCode = 1; } });
  const { SyncStore, shardOf } = await import('../worker/src/sync.js'), { sqliteStorage } = await import('../worker/test/sqlite-do.js');
  const one = process.env.CHAOS_SEED, n = +process.env.CHAOS_SEEDS || 300, mixN = +process.env.CHAOS_MIX_SEEDS || 200;
  const old = previous();
  if (!one) { const bad = await brokenRow({ SyncStore, sqliteStorage }); console.log(bad.length ? 'FAIL サーバーの行が壊れたとき\n  ' + bad.join('\n  ') : 'PASS サーバーの行が壊れたとき、端末のデータを空にせず、直すと元に戻る'); if (bad.length) { ended = true; process.exit(1); } }
  if (!one) { const bad = await noImage({ SyncStore, sqliteStorage }); console.log(bad.length ? 'FAIL 送れる画像が無い領収書\n  ' + bad.join('\n  ') : 'PASS 送れる画像が無い領収書を送り続けず、画像が戻ったら送る'); if (bad.length) { ended = true; process.exit(1); } }
  if (!one) { const bad = await restoreFirst({ SyncStore, sqliteStorage }); console.log(bad.length ? 'FAIL 同期より先の復元\n  ' + bad.join('\n  ') : 'PASS データベースが消えた端末で、同期より先に古いバックアップを復元しても、後の分が届く'); if (bad.length) { ended = true; process.exit(1); } }
  let failed = false; const from = +process.env.CHAOS_FROM || 1; // 種の始まり。分けて同時に回すとき
  for (const [label, total, prev] of [['同期の荒らし試験', n, null], ['版の混在の荒らし試験（v2.19.0 と今の版、公開中のサーバー）', mixN, old]]) {
    if (one && !!prev !== !!process.env.CHAOS_MIX) continue;
    if (label[0] === '版' && !prev) { console.log('（git の履歴から前の版を取り出せないため、版の混在の試験を省略します）'); continue; }
    const mods = { SyncStore, sqliteStorage, shardOf, lose: !process.env.CHAOS_NO_LOSE };
    if (prev) mods.old = { script: load(prev), SyncStore: (await import(pathToFileURL(path.join(prev, 'worker', 'src', 'sync.js')).href)).SyncStore };
    let ng = 0; const kinds = {};
    for (let s = one ? +one : from; s <= (one ? +one : from + total - 1); s++) {
      const r = await run(s, mods);
      if (one) console.log(r.trace.join('\n'));
      if (r.bad.length) { ng++; const k = r.bad[0].split(' ')[0]; kinds[k] = (kinds[k] || 0) + 1; if (ng <= 5 || one) console.log('NG seed ' + s + '\n  ' + r.bad.join('\n  ')); if (!LAB && ng >= 5) break; }
    }
    console.log(ng ? 'FAIL ' + label + ': ' + ng + '回で食い違い ' + JSON.stringify(kinds) : 'PASS ' + label + ' ' + (one ? 1 : total) + '回');
    if (ng) failed = true;
  }
  if (old) fs.rmSync(old, { recursive: true, force: true });
  ended = true; process.exit(failed ? 1 : 0);
})();
