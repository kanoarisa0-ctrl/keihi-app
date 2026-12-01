const { chromium, devices } = require('playwright');
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['iPhone 14'] });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', e => errs.push('PAGEERROR ' + e.message + '\n' + e.stack));
  await p.goto('http://localhost:8765/?user=u_smoke');
  await p.waitForSelector('#app:not([hidden])', { timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(500);
  await p.screenshot({ path: process.argv[2] + '/home.png' });
  for (const v of ['tx','receipts','settle','trips','projects','tickets','analysis','tax','import','export','assist','config','trash','more']) {
    await p.goto('http://localhost:8765/?user=u_smoke#' + v); await p.waitForTimeout(250);
    const t = await p.textContent('#page-title'); console.log(v, '->', t);
  }
  console.log('ERRORS', JSON.stringify(errs, null, 1));
  await b.close();
})();
