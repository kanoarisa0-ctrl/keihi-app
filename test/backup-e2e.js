/* 分割暗号化バックアップの E2E テスト（本物のアプリを Chromium で動かす）。
   実行: node test/backup-e2e.js（test/real-server.js を子プロセスとして起動する）。ポートは E2E_PORT（既定 8766） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-backup');
const PORT = +process.env.E2E_PORT || 8766, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const PW = 'Backup-Test-1234';
const results = [];
let serverProc;

function startServer() {
  return new Promise((resolve, reject) => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    serverProc.stderr.on('data', d => console.error('[server]', String(d)));
    serverProc.on('error', reject);
    setTimeout(resolve, 1500);
  });
}
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 12).join('\n     ')); }
}
async function openApp(browser, hash) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  await page.goto(BASE + (hash || ''), { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
  return { ctx, page };
}
/* ページ内: 全データの要約（件数・updated・画像のハッシュと形式） */
const digestFn = async () => {
  const hex = async b => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()))].map(x => x.toString(16).padStart(2, '0')).join('');
  const st = Store.st, upd = {};
  for (const k of ['tx', 'rc', 'misc']) for (const d of st[k].values()) if (d.id !== 'settings') upd[k + ':' + d.id] = d.updated;
  const images = {};
  for (const id of await DB.getAllKeys('images')) { const r = await DB.get('images', id); images[id] = { sha: await hex(r.blob), type: r.blob.type, size: r.blob.size }; }
  return { tx: st.tx.size, rc: st.rc.size, upd, images };
};
/* ページ内: base64 の配列から File を作って復元する */
const restoreFn = async ({ files, pw }) => {
  const toFile = f => { const bin = atob(f.b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], f.name); };
  try {
    const r = await Backup.restore(files.map(toFile), pw);
    const p = r.prep;
    const plan = { add: p.plan.add.length, update: p.plan.update.length, skip: p.plan.skip, images: p.images, missing: p.missing, missingImages: p.missingImages, warnings: p.warnings, summary: Backup.summaryText(p) };
    const res = await r.apply();
    await new Promise(r2 => setTimeout(r2, 200));
    return { plan, res };
  } catch (e) { return { error: e.code || 'error', message: e.message }; }
};

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

  const src = await openApp(browser, '#export');
  let parts = [], srcDigest, legacyB64, uiFiles = [];

  await step('B1. 150件の領収書（PNG・PDF・ごみ箱の分を含む）と300件の取引を、上限を小さくして分割バックアップすると3ファイル以上になる', async () => {
    const st0 = await src.page.evaluate(() => Backup.status());
    assert.strictEqual(st0.needed, false, 'データが無いのにバックアップが必要と判定された');
    await src.page.evaluate(async () => {
      const old = i => new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString();
      for (let i = 0; i < 300; i++) Store.putRaw('tx', { id: 'tx' + i, kind: 'exp', date: '2025-01-0' + (1 + i % 9), amount: 100 + i, cur: 'JPY', rate: 1, jpy: 100 + i, payee: '店' + i, cat: '食費', burden: 'self', tax: 'review', receiptIds: i < 150 ? ['rc' + i] : [], created: old(i), updated: old(i) });
      const c = document.createElement('canvas'); c.width = 40; c.height = 30; const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 20, 30);
      const png = await new Promise(r => c.toBlob(r, 'image/png'));
      const pdf = new Blob(['%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'], { type: 'application/pdf' });
      for (let i = 0; i < 150; i++) {
        const mime = i === 0 ? 'image/png' : i === 1 ? 'application/pdf' : 'image/jpeg';
        const blob = i === 0 ? png : i === 1 ? pdf : new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]), crypto.getRandomValues(new Uint8Array(1500 + i * 7))], { type: 'image/jpeg' });
        await Store.saveImage('rc' + i, blob);
        Store.putRaw('rc', Object.assign({ id: 'rc' + i, mime, txId: 'tx' + i, created: old(i), updated: old(i) }, i === 2 ? { del: old(i) } : {}));
      }
      await Promise.all([...Store.st.tx.keys(), ...Store.st.rc.keys()].map(id => Store.written(id)));
    });
    const st1 = await src.page.evaluate(() => Backup.status());
    assert.deepStrictEqual([st1.needed, st1.lastAt, st1.itemsSinceBackup], [true, null, 450], 'バックアップ未実施の状態が正しくない: ' + JSON.stringify(st1));
    srcDigest = await src.page.evaluate(digestFn);
    assert.strictEqual(Object.keys(srcDigest.images).length, 150);
    assert.strictEqual(srcDigest.images.rc0.type, 'image/png');
    const out = await src.page.evaluate(async pw => {
      Backup.config.maxPartImages = 50; Backup.config.maxPartBytes = 200000;
      const list = [];
      const sum = await Backup.create(pw, { onPart: async ({ blob, name, index, total }) => {
        const u = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
        list.push({ name, index, total, b64: btoa(bin) });
      } });
      return { sum, list };
    }, PW);
    parts = out.list;
    assert.ok(parts.length >= 3, '分割されていない: ' + parts.length + 'ファイル');
    assert.strictEqual(out.sum.parts, parts.length);
    assert.strictEqual(out.sum.counts.images, 150);
    for (const p of parts) assert.ok(/^MYFINANCE_backup_\d{8}_\d{4}_part\d{2}-of-\d{2}\.keihibackup$/.test(p.name), 'ファイル名: ' + p.name);
    assert.ok(parts[0].b64.length > 100);
    // 従来形式（1ファイル）も作っておく（旧形式の復元テスト用）
    legacyB64 = await src.page.evaluate(async pw => { const b = await Store.exportEncryptedBackup(pw); let bin = ''; for (let i = 0; i < b.length; i += 8192) bin += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return btoa(bin); }, PW);
  });

  await step('B2. バックアップ状況: 作成直後は不要・最終日時を表示、31件変更すると必要になり、通知は3日に1回だけ', async () => {
    const s = await src.page.evaluate(() => Backup.status());
    assert.strictEqual(s.needed, false, JSON.stringify(s)); assert.ok(s.lastAt); assert.strictEqual(s.ageDays, 0); assert.strictEqual(s.itemsSinceBackup, 0);
    assert.ok(await src.page.evaluate(() => !!(Store.st.settings.lastBackup && Store.st.settings.lastBackup.at && JSON.parse(localStorage.getItem('kh_backup_status')).parts >= 3)), '最終バックアップが設定・端末に記録されていない');
    await src.page.evaluate(() => { location.hash = '#home'; });
    await src.page.evaluate(() => { location.hash = '#export'; });
    await src.page.waitForSelector('#bk-last');
    assert.ok(/今日/.test(await src.page.textContent('#bk-last')), '最終バックアップ日時が表示されていない');
    assert.strictEqual(await src.page.$('#bk-remind'), null, '不要なのにバックアップを促している');
    await src.page.evaluate(async () => { for (let i = 0; i < 31; i++) Store.put('tx', Object.assign({}, Store.st.tx.get('tx' + i), { memo: '変更' })); });
    const s2 = await src.page.evaluate(() => Backup.status());
    assert.strictEqual(s2.needed, true); assert.strictEqual(s2.itemsSinceBackup, 31); assert.ok(/31件/.test(s2.reason));
    await src.page.waitForSelector('#bk-remind', { timeout: 5000 });
    assert.ok(/取引 31件/.test(await src.page.textContent('#bk-since')));
    assert.deepStrictEqual(await src.page.evaluate(() => [Backup.shouldRemind(), Backup.shouldRemind()]), [true, false]);
  });

  await step('B3. 画面から分割バックアップを作成: 「ファイル n / N を保存」を順に押して全ファイルを保存できる', async () => {
    const downloads = [];
    src.page.on('download', d => downloads.push(d));
    await src.page.evaluate(() => { Backup.config.maxPartImages = 60; Backup.config.maxPartBytes = 300000; });
    await src.page.click('#bk-enc-make');
    await src.page.fill('#pwd-1', PW); await src.page.fill('#pwd-2', PW);
    await src.page.click('.sheet-foot button:has-text("OK")');
    for (;;) {
      const which = await Promise.race([src.page.waitForSelector('#bk-part-save', { timeout: 30000 }).then(() => 'save'), src.page.waitForSelector('#bk-done', { timeout: 30000 }).then(() => 'done')]);
      if (which === 'done') break;
      const label = await src.page.textContent('#bk-part-save');
      assert.ok(/ファイル \d+ \/ \d+ を保存/.test(label), label);
      const n = downloads.length;
      await src.page.click('#bk-part-save');
      for (let i = 0; i < 50 && downloads.length === n; i++) await src.page.waitForTimeout(100);
    }
    assert.ok(downloads.length >= 3, '保存されたファイル数: ' + downloads.length);
    for (const d of downloads) { const f = path.join(OUT, d.suggestedFilename()); await d.saveAs(f); uiFiles.push(f); }
    assert.ok(uiFiles.every(f => /part\d{2}-of-\d{2}\.keihibackup$/.test(f)));
    await src.page.click('#bk-done');
    assert.strictEqual(await src.page.evaluate(() => Backup.status().needed), false);
  });
  const finalDigest = await src.page.evaluate(digestFn);
  await src.ctx.close();

  await step('B4. 新しい端末で、画面から全ファイルをまとめて選んで復元 → 件数・updated・画像（PNG/PDFの形式、ごみ箱の分）が一致', async () => {
    const dst = await openApp(browser, '#export');
    const chooser = dst.page.waitForEvent('filechooser');
    await dst.page.click('#bk-enc-restore');
    await (await chooser).setFiles(uiFiles);
    await dst.page.fill('#pwd-1', PW);
    await dst.page.click('.sheet-foot button:has-text("OK")');
    await dst.page.waitForSelector('#dlg-ok', { timeout: 30000 });
    const detail = await dst.page.textContent('.dlg-detail');
    assert.ok(/追加 \d+件/.test(detail) && /領収書画像: 追加 150件/.test(detail), detail);
    await dst.page.click('#dlg-ok');
    await dst.page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(t => /復元しました/.test(t.textContent)), null, { timeout: 30000 });
    const d = await dst.page.evaluate(digestFn);
    assert.strictEqual(d.tx, 300); assert.strictEqual(d.rc, 150);
    for (const k of Object.keys(finalDigest.upd)) assert.strictEqual(d.upd[k], finalDigest.upd[k], 'updated が変わった: ' + k);
    assert.deepStrictEqual(d.images, finalDigest.images, '画像の内容・形式が一致しない');
    assert.strictEqual(d.images.rc0.type, 'image/png'); assert.strictEqual(d.images.rc1.type, 'application/pdf');
    assert.ok(d.images.rc2, 'ごみ箱の領収書の画像が復元されていない');
    assert.ok(await dst.page.evaluate(() => !!Store.st.rc.get('rc2').del), 'ごみ箱の状態が保たれていない');
    // 2回目の復元: 重複も上書きも起きない
    const again = await dst.page.evaluate(restoreFn, { files: parts, pw: PW });
    assert.ok(!again.error, JSON.stringify(again));
    assert.strictEqual(again.plan.add, 0); assert.strictEqual(again.res.imagesWritten, 0);
    const d2 = await dst.page.evaluate(digestFn);
    assert.strictEqual(d2.tx, 300); assert.strictEqual(d2.rc, 150); assert.deepStrictEqual(d2.images, finalDigest.images);
    await dst.ctx.close();
  });

  await step('B5. パスワード違いはエラーで何も書き込まない／1ファイル欠けても残りを復元して不足を知らせ、後から足しても重複しない', async () => {
    const dst = await openApp(browser);
    const bad = await dst.page.evaluate(restoreFn, { files: parts, pw: 'wrong-password' });
    assert.strictEqual(bad.error, 'bad_password', JSON.stringify(bad));
    let d = await dst.page.evaluate(digestFn);
    assert.deepStrictEqual([d.tx, d.rc, Object.keys(d.images).length], [0, 0, 0], 'パスワード違いなのに書き込まれた');
    const without2 = parts.filter(p => p.index !== 2);
    const r = await dst.page.evaluate(restoreFn, { files: without2, pw: PW });
    assert.ok(!r.error, JSON.stringify(r));
    assert.deepStrictEqual(r.plan.missing, [2]);
    assert.ok(r.plan.missingImages > 0 && /ファイル 2/.test(r.plan.summary), r.plan.summary);
    d = await dst.page.evaluate(digestFn);
    assert.strictEqual(d.tx, 300); assert.strictEqual(d.rc, 150);
    assert.strictEqual(Object.keys(d.images).length, 150 - r.plan.missingImages);
    const r2 = await dst.page.evaluate(restoreFn, { files: parts.filter(p => p.index === 2), pw: PW });
    assert.ok(!r2.error, JSON.stringify(r2));
    assert.ok(/ファイル1/.test(r2.plan.warnings.join(' ')), '画像だけのファイルである旨の案内が無い');
    assert.strictEqual(r2.res.imagesWritten, r.plan.missingImages);
    d = await dst.page.evaluate(digestFn);
    assert.deepStrictEqual(d.images, srcDigest.images);
    assert.strictEqual(d.tx, 300);
    // 別のバックアップのファイルが混ざっていたら何もしない
    await dst.ctx.close();
  });

  await step('B6. 従来の1ファイル形式の暗号化バックアップも復元でき、.jpg 名の PNG も正しい形式で戻る', async () => {
    const dst = await openApp(browser);
    const r = await dst.page.evaluate(restoreFn, { files: [{ name: '経費アプリ_暗号化バックアップ_2026-01-01.keihibackup', b64: legacyB64 }], pw: PW });
    assert.ok(!r.error, JSON.stringify(r));
    const d = await dst.page.evaluate(digestFn);
    assert.strictEqual(d.tx, 300); assert.strictEqual(d.rc, 150);
    assert.strictEqual(d.images.rc0.type, 'image/png'); assert.strictEqual(d.images.rc0.sha, srcDigest.images.rc0.sha);
    assert.strictEqual(d.images.rc1.type, 'application/pdf');
    assert.strictEqual(d.images.rc5.sha, srcDigest.images.rc5.sha);
    assert.strictEqual(d.upd['tx:tx299'], srcDigest.upd['tx:tx299'], '旧形式の復元でも updated を保つ');
    // 別々のバックアップのファイルを混ぜると拒否
    const mixed = await dst.page.evaluate(restoreFn, { files: [parts[0], { name: 'old.keihibackup', b64: legacyB64 }], pw: PW });
    assert.strictEqual(mixed.error, 'mixed');
    await dst.ctx.close();
  });

  await step('B7. 更新前の確認: 領収書がありバックアップが必要なときだけ「バックアップしてから更新／このまま更新」を出す', async () => {
    const dst = await openApp(browser);
    assert.strictEqual(await dst.page.evaluate(() => { let went = 0; Backup.beforeUpdate(() => { went++; }); return went; }), 1, 'データが無いのに更新を止めた');
    await dst.page.evaluate(async () => { await Store.saveImage('rcx', new Blob(['x'], { type: 'image/jpeg' })); Store.put('rc', { id: 'rcx', mime: 'image/jpeg' }); });
    await dst.page.evaluate(() => { window.__went = 0; Backup.beforeUpdate(() => { window.__went++; }); });
    await dst.page.waitForSelector('#dlg-backup');
    assert.ok(/バックアップしてから更新/.test(await dst.page.textContent('#dlg-backup')));
    await dst.page.click('#dlg-ok');
    assert.strictEqual(await dst.page.evaluate(() => window.__went), 1);
    await dst.page.evaluate(() => { Backup.beforeUpdate(() => { window.__went++; }); });
    await dst.page.click('#dlg-backup');
    assert.strictEqual(await dst.page.evaluate(() => [window.__went, location.hash].join()), '1,#export');
    await dst.ctx.close();
  });

  await step('B8. v2.15.0 で増えた項目（予納金・請求書の支払状況と内訳・読み取り失敗の前の結果・まとめ取り込みの結果・カード）が、暗号化バックアップ → 新しい端末への復元でそのまま戻る', async () => {
    const a = await openApp(browser, '#export');
    const made = await a.page.evaluate(async pw => {
      const now = '2026-12-22T00:00:00.000Z';
      await Store.saveImage('rcK', new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])], { type: 'image/jpeg' }));
      Store.putRaw('tx', { id: 'txK1', kind: 'exp', date: '2027-01-10', amount: 150000, cur: 'JPY', rate: 1, jpy: 150000, payee: '架空協会', cat: '遠征費', burden: 'self', tags: [], receiptIds: ['rcK'],
        payStatus: 'unpaid', dueDate: '2026-12-28', bookDate: '2027-01-10', bill: { stage: 'deposit', group: 'gK', issueDate: '2026-12-20', refundDue: 5000, breakdown: [{ label: '航空券', amount: 90000 }, { label: '宿泊費', amount: 60000 }] }, created: now, updated: now });
      Store.putRaw('tx', { id: 'txK2', kind: 'exp', date: '2027-01-10', amount: 90000, cur: 'JPY', rate: 1, jpy: 90000, payee: '架空航空', cat: '交通費', burden: 'self', tags: [], receiptIds: [], payStatus: 'paid', paidDate: '2026-12-25', bill: { group: 'gK' }, created: now, updated: now });
      Store.putRaw('rc', { id: 'rcK', mime: 'image/jpeg', txId: 'txK1', txIds: ['txK1', 'txK2'], ai: { batch: 'K261222-TEST', fields: { amount: 150000 } }, aiPrev: { batch: 'K261221-TEST', failed: true },
        shot: { batch: 'M261222-TEST' }, shotRes: [{ doc_type: 'invoice', amount: 150000, fixed: { amount: 150000 } }], created: now, updated: now });
      Store.putRaw('misc', { id: 'cardK', _t: 'card', name: '架空カード', last4: '0000', created: now, updated: now });
      await Promise.all(['txK1', 'txK2', 'rcK', 'cardK'].map(id => Store.written(id)));
      const pick = () => ({ tx1: Store.st.tx.get('txK1'), tx2: Store.st.tx.get('txK2'), rc: Store.st.rc.get('rcK'), card: Store.st.misc.get('cardK') });
      const list = [];
      await Backup.create(pw, { onPart: async ({ blob, name }) => {
        const u = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
        list.push({ name, b64: btoa(bin) });
      } });
      return { before: JSON.parse(JSON.stringify(pick())), list };
    }, PW);
    await a.ctx.close();
    const b = await openApp(browser, '#export');
    const r = await b.page.evaluate(restoreFn, { files: made.list, pw: PW });
    assert.ok(!r.error, '復元に失敗: ' + JSON.stringify(r));
    const after = await b.page.evaluate(async () => ({ tx1: Store.st.tx.get('txK1'), tx2: Store.st.tx.get('txK2'), rc: Store.st.rc.get('rcK'), card: Store.st.misc.get('cardK'), img: !!(await DB.get('images', 'rcK')) }));
    const strip = o => { const c = JSON.parse(JSON.stringify(o)); delete c._sync; return c; };
    for (const k of ['tx1', 'tx2', 'rc', 'card']) assert.deepStrictEqual(strip(after[k]), strip(made.before[k]), k + ' の内容が変わった');
    assert.ok(after.img, '画像が戻らない');
    await b.ctx.close();
  });

  await browser.close();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length, fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n=== バックアップ E2E 結果 ===\n' + pass + '/' + results.length + ' PASS');
  if (fail.length) { fail.forEach(f => console.log(' - ' + f[1] + ': ' + f[2])); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
