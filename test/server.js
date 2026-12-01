/* テスト専用サーバー。本番（Claude Artifact）の db / assets / downloads を模したシムを注入して配信する。
   本番データには一切触れない。 使い方: node test/server.js [port] */
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..'), PORT = +process.argv[2] || 8765;
const OUT = process.env.DL_DIR || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const blobs = new Map();
const MIME = { '.js': 'text/javascript', '.html': 'text/html', '.gz': 'application/gzip', '.json': 'application/json', '.css': 'text/css' };
const SHIM = fs.readFileSync(path.join(__dirname, 'shim.js'), 'utf8');
const page = () => '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;padding:env(safe-area-inset-top,0px) 0 env(safe-area-inset-bottom,0px)}body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body><script>' + SHIM + '</script>' + fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/', 'vendor/') + '</body></html>';
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const body = cb => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => cb(Buffer.concat(ch))); };
  if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page()); }
  if (u.pathname === '/_upload') return body(b => { const id = require('crypto').randomBytes(16).toString('hex'); blobs.set(id, { b, type: req.headers['content-type'] }); res.end(JSON.stringify({ id, size: b.length })); });
  if (u.pathname.startsWith('/_blob/')) { const x = blobs.get(u.pathname.slice(7)); if (!x) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-type': x.type }); return res.end(x.b); }
  if (u.pathname === '/_dl') return body(b => { fs.writeFileSync(path.join(OUT, path.basename(decodeURIComponent(u.searchParams.get('name')))), b); res.end('ok'); });
  const f = path.join(ROOT, path.normalize(u.pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(PORT, () => console.log('test server http://localhost:' + PORT));
