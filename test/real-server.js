/* 本番同等の静的ファイルサーバー（シムなし）。
   window.claude のような模擬オブジェクトは一切注入しない。GitHub Pages のサブディレクトリ配信
   (https://user.github.io/keihi-app/) を再現するため、既定で /keihi-app/ というプレフィックス配下で配信する。
   使い方: node test/real-server.js [port] [prefix]
     例: node test/real-server.js 8766 /keihi-app  → http://localhost:8766/keihi-app/ で配信
         node test/real-server.js 8767 ''          → プレフィックスなし（ルート直下）で配信
*/
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const PORT = +process.argv[2] || 8766;
const PREFIX = process.argv[3] !== undefined ? process.argv[3] : '/keihi-app';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.gz': 'application/gzip', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let p = decodeURIComponent(u.pathname);
  if (PREFIX) {
    if (p === PREFIX) p = PREFIX + '/';
    if (!p.startsWith(PREFIX + '/')) { res.writeHead(404); return res.end('not found (expected prefix ' + PREFIX + ')'); }
    p = p.slice(PREFIX.length);
  }
  if (p === '/' || p === '') p = '/index.html';
  const f = path.join(ROOT, path.normalize(p));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('not found: ' + p); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
server.listen(PORT, () => console.log('real static server (no shim) http://localhost:' + PORT + PREFIX + '/'));
module.exports = server;
