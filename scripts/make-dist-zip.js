/* 配布用ZIPを作成する。開発用ファイル（node_modules, .git, テスト出力など）は含めない。
   使い方: node scripts/make-dist-zip.js [出力先パス] */
const { execFileSync } = require('child_process');
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || path.join(path.dirname(ROOT), 'keihi-app-dist.zip');

const INCLUDE = [
  'index.html', 'manifest.json', 'service-worker.js',
  'js', 'vendor', 'icons', '.github',
  'package.json', 'README.md', 'DEPLOYMENT_GUIDE.md', '.env.example', '.gitignore',
  'test/unit.js', 'test/real-server.js', 'test/real-e2e.js',
];

fs.rmSync(OUT, { force: true });
const args = ['-r', OUT, ...INCLUDE.filter(p => fs.existsSync(path.join(ROOT, p)))];
execFileSync('zip', args, { cwd: ROOT, stdio: 'inherit' });
const stat = fs.statSync(OUT);
console.log('作成しました:', OUT, '(' + (stat.size / 1048576).toFixed(2) + ' MB)');
