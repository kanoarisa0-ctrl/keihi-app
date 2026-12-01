/* テスト専用: window.claude の模擬実装（db は localStorage、assets/downloads はテストサーバー） */
(function () {
  const KEY = 'mockdb_' + (new URLSearchParams(location.search).get('user') || 'u_test');
  const uidv = new URLSearchParams(location.search).get('user') || 'u_test';
  let data = JSON.parse(localStorage.getItem(KEY) || '{}');
  const listeners = [];
  const persist = () => localStorage.setItem(KEY, JSON.stringify(data));
  window.addEventListener('storage', e => { if (e.key === KEY) { data = JSON.parse(e.newValue || '{}'); fire(); } });
  const fire = () => listeners.forEach(l => l());
  const snapDoc = (p) => ({ id: p.split('/').pop(), exists: p in data, data: () => data[p] ? Object.freeze(JSON.parse(JSON.stringify(data[p]))) : undefined, metadata: { fromCache: false, hasPendingWrites: false } });
  const check = p => { if (window.__offline) return Promise.reject({ code: 'unavailable', message: 'offline (test)' }); if (p.startsWith('data/users/') && p.split('/')[2] !== uidv) return Promise.reject({ code: 'invalid_argument', message: 'not yours' }); return null; };
  const delay = () => new Promise(r => setTimeout(r, 15));
  function doc(p) {
    if (p.split('/').length % 2) throw new TypeError('doc path must be even: ' + p);
    return { id: p.split('/').pop(), path: p,
      get: async () => { await delay(); return snapDoc(p); },
      set: async d => { const e = check(p); if (e) return e; await delay(); if (JSON.stringify(d).length > 262144) throw { code: 'invalid_argument', message: 'too big' }; data[p] = JSON.parse(JSON.stringify(d)); persist(); fire(); },
      update: async d => { const e = check(p); if (e) return e; await delay(); if (!(p in data)) throw { code: 'invalid_argument' }; Object.assign(data[p], d); persist(); fire(); },
      delete: async () => { const e = check(p); if (e) return e; await delay(); delete data[p]; persist(); fire(); },
      collection: c => collection(p + '/' + c) };
  }
  function collection(p) {
    if (p.split('/').length % 2 === 0) throw new TypeError('collection path must be odd: ' + p);
    const snap = () => { const docs = Object.keys(data).filter(k => k.startsWith(p + '/') && k.split('/').length === p.split('/').length + 1).sort().map(snapDoc); return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } }; };
    return { path: p, doc: id => doc(p + '/' + (id || Math.random().toString(36).slice(2))), get: async () => snap(),
      onSnapshot: (next) => { let last = ''; const l = () => { if (window.__offline) return; const s = snap(); const sig = JSON.stringify(s.docs.map(d => [d.id, d.data()])); if (sig !== last) { last = sig; next(s); } }; listeners.push(l); setTimeout(l, 30); return () => listeners.splice(listeners.indexOf(l), 1); } };
  }
  window.__downloads = [];
  const caps = {
    db: { doc, collection },
    user: { id: async () => uidv, isOwner: async () => true, me: async () => ({ id: uidv }) },
    assets: { upload: async (blob, o) => { if (window.__offline) throw { code: 'store_unavailable' }; const r = await fetch('/_upload', { method: 'POST', body: blob, headers: { 'content-type': (o && o.type) || blob.type } }); const j = await r.json(); return { id: j.id, url: '/_blob/' + j.id, sizeBytes: j.size, contentType: blob.type }; }, list: async () => ({ assets: [], usage: { files: 0, bytes: 0, maxFiles: 1000, maxBytes: 1073741824 } }), delete: async () => ({ deleted: true }) },
    downloads: { save: async ({ filename, data }) => { const b = data instanceof Blob ? data : new Blob([data]); window.__downloads.push({ filename, size: b.size }); await fetch('/_dl?name=' + encodeURIComponent(filename), { method: 'POST', body: b }); return { status: 'saved' }; } },
  };
  if (new URLSearchParams(location.search).get('noassets')) delete caps.assets;
  window.claude = { use: async n => caps[n] || null };
  window.__mock = { data: () => data, key: KEY };
})();
