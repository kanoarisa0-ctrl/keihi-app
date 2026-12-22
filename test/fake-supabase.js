/* テスト用の偽 Supabase サーバー（本物の Supabase には一切接続しない）。
   js/cloud.js が使う API だけを、docs/supabase/schema.sql と同じ規則で再現する:
   - Auth: POST /auth/v1/otp, /auth/v1/verify, /auth/v1/token?grant_type=refresh_token, /auth/v1/logout
   - PostgREST: GET /rest/v1/records?rev=gt.N&order=rev.asc&limit=M, POST /rest/v1/rpc/sync_push
   - Storage: POST /storage/v1/object/receipts/<uid>/<id>（x-upsert）, GET /storage/v1/object/authenticated/receipts/<path>
   本人の行・本人のフォルダ以外は見えない（RLS 相当）。行の削除 API は無い。
   テスト用の操作: /__test/*（コードの取得・障害の発生・トークンの失効・状態の確認） */
const http = require('http'), crypto = require('crypto');

function createFakeSupabase({ anonKey = 'test-anon-key', tokenTtl = 3600 } = {}) {
  const S = {
    users: new Map(),      // email → {id, email}
    codes: new Map(),      // email → code
    access: new Map(),     // token → {uid, exp}
    refresh: new Map(),    // token → uid
    rows: new Map(),       // uid|kind|id → row
    objects: new Map(),    // path → {buf, type}
    rev: 0, down: 0, requests: 0, log: [],
  };
  const rnd = () => crypto.randomBytes(12).toString('hex');
  const now = () => Math.floor(Date.now() / 1000);
  function issue(user) {
    const at = 'at_' + rnd(), rt = 'rt_' + rnd();
    S.access.set(at, { uid: user.id, exp: now() + tokenTtl });
    S.refresh.set(rt, user.id);
    return { access_token: at, refresh_token: rt, token_type: 'bearer', expires_in: tokenTtl, expires_at: now() + tokenTtl, user: { id: user.id, email: user.email } };
  }
  function cors(res) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, apikey, content-type, x-upsert, cache-control, accept, prefer, x-client-info');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, OPTIONS');
  }
  const send = (res, code, body, type) => { res.writeHead(code, { 'content-type': type || 'application/json' }); res.end(Buffer.isBuffer(body) ? body : (typeof body === 'string' ? body : JSON.stringify(body))); };
  const readBody = req => new Promise(r => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => r(Buffer.concat(ch))); });
  function authUid(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const a = m && S.access.get(m[1]);
    if (!a || a.exp < now()) return null;
    return a.uid;
  }
  const pub = row => ({ kind: row.kind, id: row.id, data: row.data, deleted: row.deleted, rev: row.rev, device_id: row.device_id, client_updated: row.client_updated });

  const server = http.createServer(async (req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    const body = await readBody(req);
    if (p.startsWith('/__test/')) {
      const q = Object.fromEntries(u.searchParams);
      if (p === '/__test/code') return send(res, 200, { code: S.codes.get(q.email) || null });
      if (p === '/__test/down') { S.down = +q.on || 0; return send(res, 200, { down: S.down }); }
      if (p === '/__test/quota') { S.quota = +q.on || 0; return send(res, 200, { quota: S.quota }); }
      if (p === '/__test/expire-access') { for (const v of S.access.values()) v.exp = 0; return send(res, 200, { ok: true }); }
      if (p === '/__test/revoke-refresh') { S.refresh.clear(); return send(res, 200, { ok: true }); }
      if (p === '/__test/requests') return send(res, 200, { requests: S.requests });
      if (p === '/__test/rows') return send(res, 200, [...S.rows.values()].map(r => Object.assign({ user_id: r.user_id }, pub(r))));
      if (p === '/__test/objects') return send(res, 200, [...S.objects.entries()].map(([k, v]) => ({ path: k, size: v.buf.length, type: v.type })));
      return send(res, 404, {});
    }
    S.requests++;
    S.log.push(req.method + ' ' + p);
    if (S.down) return send(res, 500, { message: 'service unavailable (test)' });
    if (req.headers.apikey !== anonKey) return send(res, 401, { message: 'Invalid API key' });
    let j = null; try { j = body.length && /json/.test(req.headers['content-type'] || '') ? JSON.parse(body.toString('utf8')) : null; } catch (e) { return send(res, 400, { message: 'bad json' }); }

    // ---- Auth ----
    if (p === '/auth/v1/otp' && req.method === 'POST') {
      if (!j || !j.email) return send(res, 400, { msg: 'email required' });
      S.codes.set(j.email, String(100000 + crypto.randomInt(900000)));
      return send(res, 200, {});
    }
    if (p === '/auth/v1/verify' && req.method === 'POST') {
      if (!j || j.type !== 'email' || !j.email || !j.token || S.codes.get(j.email) !== j.token) return send(res, 403, { error_code: 'otp_expired', msg: 'Token has expired or is invalid' });
      S.codes.delete(j.email);
      let user = S.users.get(j.email);
      if (!user) { user = { id: crypto.randomUUID(), email: j.email }; S.users.set(j.email, user); }
      return send(res, 200, issue(user));
    }
    if (p === '/auth/v1/token' && u.searchParams.get('grant_type') === 'refresh_token' && req.method === 'POST') {
      const uid = j && S.refresh.get(j.refresh_token);
      if (!uid) return send(res, 400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
      S.refresh.delete(j.refresh_token);
      const user = [...S.users.values()].find(x => x.id === uid);
      return send(res, 200, issue(user));
    }
    if (p === '/auth/v1/logout' && req.method === 'POST') { const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); if (m) S.access.delete(m[1]); res.writeHead(204); return res.end(); }

    const uid = authUid(req);
    if (!uid) return send(res, 401, { message: 'JWT expired' });

    // ---- PostgREST ----
    if (p === '/rest/v1/records' && req.method === 'GET') {
      const gt = +((u.searchParams.get('rev') || 'gt.0').replace(/^gt\./, '')) || 0;
      const limit = Math.min(1000, +u.searchParams.get('limit') || 1000);
      const rows = [...S.rows.values()].filter(r => r.user_id === uid && r.rev > gt).sort((a, b) => a.rev - b.rev).slice(0, limit).map(pub);
      return send(res, 200, rows);
    }
    if (p === '/rest/v1/rpc/sync_push' && req.method === 'POST') {
      const items = j && j.p_items;
      if (!Array.isArray(items) || items.length > 200) return send(res, 400, { message: 'p_items must be an array' });
      const out = [];
      for (const it of items) {
        if (!['tx', 'rc', 'misc'].includes(it.kind) || !it.id || !it.data || typeof it.data !== 'object') return send(res, 400, { message: 'invalid item' });
        const key = uid + '|' + it.kind + '|' + it.id, cur = S.rows.get(key);
        const base = it.base_rev == null ? null : +it.base_rev;
        if (!cur) {
          const row = { user_id: uid, kind: it.kind, id: it.id, data: it.data, deleted: !!it.deleted, device_id: it.device_id, client_updated: it.client_updated, rev: ++S.rev };
          S.rows.set(key, row); out.push({ kind: it.kind, id: it.id, rev: row.rev, conflict: false });
        } else if (base == null || cur.rev !== base) {
          out.push({ kind: it.kind, id: it.id, conflict: true, row: pub(cur) });
        } else {
          Object.assign(cur, { data: it.merge ? Object.assign({}, cur.data, it.data) : it.data, deleted: !!it.deleted, device_id: it.device_id, client_updated: it.client_updated, rev: ++S.rev });
          out.push({ kind: it.kind, id: it.id, rev: cur.rev, conflict: false });
        }
      }
      return send(res, 200, out);
    }

    // ---- Storage ----
    let m = /^\/storage\/v1\/object\/receipts\/(.+)$/.exec(p);
    if (m && (req.method === 'POST' || req.method === 'PUT')) {
      const path = m[1];
      if (path.split('/')[0] !== uid) return send(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' });
      // 本物の Storage と同じ形の応答（HTTP 400・本文の statusCode が 413）。容量の上限に達した状態の代役
      if (S.quota) return send(res, 400, { statusCode: '413', error: 'Payload too large', message: 'The object exceeded the maximum allowed size' });
      if (S.objects.has(path) && req.headers['x-upsert'] !== 'true') return send(res, 409, { message: 'The resource already exists' });
      S.objects.set(path, { buf: body, type: req.headers['content-type'] || 'application/octet-stream' });
      return send(res, 200, { Key: 'receipts/' + path });
    }
    m = /^\/storage\/v1\/object\/(?:authenticated\/)?receipts\/(.+)$/.exec(p);
    if (m && req.method === 'GET') {
      const path = m[1];
      if (path.split('/')[0] !== uid || !S.objects.has(path)) return send(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      const o = S.objects.get(path);
      return send(res, 200, o.buf, o.type);
    }
    return send(res, 404, { message: 'not found' });
  });
  return { server, S, anonKey };
}

module.exports = { createFakeSupabase };
