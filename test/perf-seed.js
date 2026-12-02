/* 大量データ（取引5,000件・領収書2,000件）を IndexedDB に直接書き込む（性能テスト用）。
   画像は小さな合成JPEG（実物の領収書画像は使わない）。件数の内訳は EXPECT に固定し、ホームの「やること」の件数検証に使う */
const EXPECT = {
  txs: 5000, rcs: 2000,
  review: 220,        // カテゴリー未設定100 + 支払先未入力100 + 未来の日付20
  ratemissing: 50, cardbill: 50, unfiled: 50, unsettled: 50, unpaid: 50,
  rcTodo: 90,         // 未登録100のうち AI読み取り済み10件を除く
  aiReview: 10,
};

async function seed(page, opts) {
  opts = Object.assign({ nTx: 5000, nRc: 2000 }, opts || {});
  return page.evaluate(async ({ nTx, nRc }) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('keihi-app'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const c = document.createElement('canvas'); c.width = 90; c.height = 120; const g = c.getContext('2d');
    const blobs = [];
    for (let i = 0; i < 4; i++) {
      g.fillStyle = ['#eeeeee', '#dddddd', '#f5f0e0', '#e0e8f0'][i]; g.fillRect(0, 0, 90, 120);
      g.fillStyle = '#333333'; g.font = '14px sans-serif'; g.fillText('RECEIPT ' + i, 6, 30); g.fillText('¥1,000', 6, 60);
      blobs.push(await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8)));
    }
    const pad = n => String(n).padStart(2, '0');
    const iso = (i) => new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString();
    const txs = [], rcs = [], imgs = [];
    for (let i = 0; i < nTx; i++) {
      const m = 1 + (i % 11), d = 1 + (i % 28);
      const t = { id: 'tperf' + i, kind: 'exp', date: '2026-' + pad(m) + '-' + pad(d), amount: 1000 + i, cur: 'JPY', rate: 1, jpy: 1000 + i, payee: 'Shop ' + i, desc: '', cat: '食費', method: '現金', burden: 'self', tax: 'review', taxRatio: 100, receiptIds: [], created: iso(i), updated: iso(i) };
      if (i % 50 === 0) t.cat = '';
      else if (i % 50 === 1) t.payee = '';
      if (i % 250 === 2) t.date = '2099-01-01';
      const k = i % 100;
      if (k === 3) Object.assign(t, { cur: 'USD', amount: 10, rate: 0, jpy: 0, rateMissing: true });
      if (k === 4) Object.assign(t, { cur: 'EUR', amount: 20, rate: 160, jpy: 3200, method: 'クレジットカード', billed: null });
      if (k === 5) Object.assign(t, { burden: 'adv_company', settle: { status: 'unfiled' } });
      if (k === 6) Object.assign(t, { burden: 'adv_company', settle: { status: 'filed', batchId: null } });
      if (k === 7) Object.assign(t, { kind: 'inc', cat: '賞金', payStatus: 'unpaid', incType: 'cash', incCls: 'misc' });
      if (i < nRc - 100) t.receiptIds = ['rperf' + i];
      txs.push(t);
    }
    for (let i = 0; i < nRc; i++) {
      const linked = i < nRc - 100;
      const rc = { id: 'rperf' + i, status: linked ? 'review' : 'new', name: 'perf' + i + '.jpg', mime: 'image/jpeg', size: blobs[i % 4].size, txId: linked ? 'tperf' + i : null, created: iso(i), updated: iso(i) };
      if (!linked && i >= nRc - 10) rc.ai = { at: iso(i), isReceipt: true, fields: { date: '2026-03-0' + (1 + (i % 9)), amount: 500 + i, cur: 'JPY', payee: 'AI店' + i, cat: '食費' } };
      rcs.push(rc);
      imgs.push({ id: rc.id, blob: blobs[i % 4], mime: 'image/jpeg', size: blobs[i % 4].size });
    }
    await new Promise((res, rej) => {
      const tr = db.transaction(['tx', 'rc', 'images'], 'readwrite');
      const ts = tr.objectStore('tx'), rs = tr.objectStore('rc'), is = tr.objectStore('images');
      txs.forEach(t => ts.put(t)); rcs.forEach(r => rs.put(r)); imgs.forEach(x => is.put(x));
      tr.oncomplete = res; tr.onerror = () => rej(tr.error);
    });
    db.close();
    return { tx: txs.length, rc: rcs.length };
  }, opts);
}

module.exports = { seed, EXPECT };
