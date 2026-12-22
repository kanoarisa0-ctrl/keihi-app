/* 全画面の表示の点検（2026-12-16）。取引300件・領収書120件を入れた状態で、iPhone（390・320幅）・iPhone のダーク・Mac（1440幅）の
   すべての画面と主な入力画面を開き、横にはみ出す要素・横スクロール・「undefined」「NaN」などの表示・画面エラーが無いことを確かめる。
   実行: npm run test:layout（npm test には含めない。表示を変えたときに実行） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const { seed } = require('./perf-seed.js');
const PORT = +process.env.LAYOUT_E2E_PORT || 8899, BASE = `http://localhost:${PORT}/keihi-app/`;
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => setTimeout(r, 1500));
  const out = []; let checked = 0;
  for (const [label, vp, dark] of [['iPhone', { width: 390, height: 844 }, false], ['iPhoneSE', { width: 320, height: 640 }, false], ['iPhoneDark', { width: 390, height: 844 }, true], ['Mac', { width: 1440, height: 900 }, false]]) {
    const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
    const ctx = await b.newContext({ viewport: vp, colorScheme: dark ? 'dark' : 'light', hasTouch: label.startsWith('iPhone'), isMobile: label.startsWith('iPhone') });
    await ctx.route(/frankfurter/, r => r.abort());
    const page = await ctx.newPage();
    const errs = []; page.on('pageerror', e => errs.push(e.message)); page.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 150)); });
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    if (label === 'iPhone' || label === 'Mac' || label === 'iPhoneSE' || label === 'iPhoneDark') { await seed(page, { nTx: 300, nRc: 120 }); await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])'); }
    const views = await page.evaluate(() => Object.keys(App.views));
    const check = async where => page.evaluate(where => {
      const W = document.documentElement.clientWidth, res = [];
      if (document.documentElement.scrollWidth > W + 1) res.push('横スクロール: scrollWidth=' + document.documentElement.scrollWidth + ' > ' + W);
      const vis = el => { const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && el.offsetParent !== null; };
      const inScroller = el => { for (let p = el.parentElement; p; p = p.parentElement) { const s = getComputedStyle(p); if (/(auto|scroll|hidden)/.test(s.overflowX) && p !== document.body && p !== document.documentElement) return true; } return false; };
      let n = 0;
      for (const el of document.querySelectorAll('body *')) {
        if (!vis(el) || el.children.length > 0 && el.tagName !== 'BUTTON') continue;
        const r = el.getBoundingClientRect(); if (r.width === 0) continue;
        if ((r.right > W + 1 || r.left < -1) && !inScroller(el)) { if (n++ < 5) res.push('はみ出し: <' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className ? '.' + String(el.className).split(' ')[0] : '') + '> "' + (el.textContent || '').trim().slice(0, 30) + '" left=' + Math.round(r.left) + ' right=' + Math.round(r.right)); }
      }
      const t = document.body.innerText;
      for (const bad of ['undefined', 'NaN', '[object', 'Invalid Date']) if (t.includes(bad)) { const i = t.indexOf(bad); res.push('不正な文字 ' + bad + ': …' + t.slice(Math.max(0, i - 30), i + 20).replace(/\n/g, ' ') + '…'); }
      return res.map(x => where + ': ' + x);
    }, where);
    for (const v of views) {
      await page.evaluate(() => Sheet.closeAll());
      await page.goto(BASE + '#' + v); await page.waitForTimeout(500);
      out.push(...(await check(label + ' #' + v))); checked++;
    }
    // シート: 支出入力・収入入力・ChatGPT 一括・まとめて読み取り
    const sheets = [['支出入力', () => openTxForm('exp')], ['収入入力', () => openTxForm('inc')], ['AIまとめて', () => AI.openPicker && AI.openPicker()], ['STUDIO書き出し', () => StudioExport.open()]];
    for (const [nm, fn] of sheets) {
      await page.evaluate(() => Sheet.closeAll()); await page.goto(BASE + '#home'); await page.waitForTimeout(300);
      try { await page.evaluate(fn); await page.waitForTimeout(600); out.push(...(await check(label + ' sheet ' + nm))); } catch (e) { out.push(label + ' sheet ' + nm + ': 開けない ' + e.message.slice(0, 100)); }
    }
    out.push(...errs.map(e => label + ' エラー: ' + e));
    await b.close();
  }
  srv.kill();
  console.log(out.length ? out.join('\n') : '問題なし');
  console.log('\n=== 結果（全画面の表示の点検） ===\n点検した画面: ' + checked + '（' + (out.length ? 'FAIL ' + out.length + '件' : 'PASS') + '）');
  process.exit(out.length || checked < 40 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
