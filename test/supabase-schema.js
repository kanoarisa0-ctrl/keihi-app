/* docs/supabase/schema.sql を本物の PostgreSQL で検査する（npm run test:schema）。
   Supabase の最小限の代役（test/supabase/stub.sql：anon/authenticated の役割・auth.uid()・storage）を入れた一時的なデータベースに
   schema.sql を2回実行し（何度実行しても安全か）、test/supabase/check.sql で権限（RLS）・競合・論理削除・画像の置き場所を確かめる。
   外部には接続しない。PostgreSQL（initdb・pg_ctl・psql）が無い環境では「スキップ」と表示して終わる。 */
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

function findBin() {
  const cands = [];
  try { cands.push(path.dirname(execFileSync('which', ['initdb']).toString().trim())); } catch (e) { /* PATH に無い */ }
  try { for (const v of fs.readdirSync('/usr/lib/postgresql').sort().reverse()) cands.push('/usr/lib/postgresql/' + v + '/bin'); } catch (e) { /* 無い */ }
  return cands.find(d => ['initdb', 'pg_ctl', 'psql'].every(b => fs.existsSync(path.join(d, b))));
}
const bin = findBin();
if (!bin) { console.log('SKIP schema check（PostgreSQL が見つかりません）'); process.exit(0); }

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-pg-'));
const port = String(+process.env.SCHEMA_PG_PORT || 55433);
// root では initdb が動かないため postgres ユーザーで実行する
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const run = (cmd, args, opts) => asRoot
  ? execFileSync('su', ['postgres', '-s', '/bin/sh', '-c', [path.join(bin, cmd), ...args].map(a => "'" + String(a).replace(/'/g, "'\\''") + "'").join(' ')], Object.assign({ stdio: 'pipe' }, opts))
  : execFileSync(path.join(bin, cmd), args, Object.assign({ stdio: 'pipe' }, opts));
if (asRoot) { fs.chmodSync(tmp, 0o777); }
const data = path.join(tmp, 'data');
let started = false, ok = false;
try {
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres']);
  run('pg_ctl', ['-D', data, '-o', `-p ${port} -k ${tmp} -c listen_addresses=''`, '-l', path.join(tmp, 'log'), '-w', 'start']);
  started = true;
  const psql = (args) => run('psql', ['-h', tmp, '-p', port, '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', ...args]).toString();
  psql(['-c', 'create database sb']);
  // 検査用のファイルは一時フォルダに写してから読む（postgres ユーザーから読めるように）
  const copy = f => { const d = path.join(tmp, path.basename(f)); fs.copyFileSync(path.join(root, f), d); fs.chmodSync(d, 0o644); return d; };
  const stub = copy('test/supabase/stub.sql'), schema = copy('docs/supabase/schema.sql'), check = copy('test/supabase/check.sql');
  psql(['-d', 'sb', '-f', stub]);
  psql(['-d', 'sb', '-f', schema]);
  psql(['-d', 'sb', '-f', schema]); // 2回目（作り直しても既存のデータ・設定が壊れないこと）
  const out = psql(['-d', 'sb', '-f', check]);
  ok = /schema check: ALL PASS/.test(out);
  console.log(ok ? 'PASS schema check（権限・競合・論理削除・画像の置き場所・2回実行）' : 'FAIL schema check\n' + out);
} catch (e) {
  console.log('FAIL schema check\n' + String((e.stderr && e.stderr.toString()) || e.message).split('\n').filter(l => !/NOTICE/.test(l)).join('\n'));
} finally {
  if (started) { try { run('pg_ctl', ['-D', data, '-m', 'immediate', 'stop']); } catch (e) { /* 止まっていれば良い */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
