/* preview.js — プレビュー版だけの案内とサンプルデータ（本番 https://kanoarisa0-ctrl.github.io/keihi-app/ では何もしない）
   プレビューは本番と保存場所が別のため、本番のデータを読んだり変更したりしない。
   サンプルの領収書画像はその場で描いた架空のもの（実在の店舗・個人情報は含まない）。 */
'use strict';
const Preview = (() => {
  if (typeof IS_PREVIEW === 'undefined' || !IS_PREVIEW) return { active: false, banner: () => null };

  function receiptImage(lines, w, h) {
    const c = document.createElement('canvas'); c.width = w || 600; c.height = h || 900;
    const g = c.getContext('2d');
    g.fillStyle = '#e9e6df'; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#ffffff'; g.fillRect(40, 30, c.width - 80, c.height - 60);
    g.fillStyle = '#222'; g.textBaseline = 'top';
    let y = 70;
    lines.forEach(([t, size, bold]) => { g.font = (bold ? 'bold ' : '') + (size || 26) + 'px sans-serif'; g.fillText(t, 80, y); y += (size || 26) + 18; });
    return new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  }
  const ymd = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return ymd(d); };

  async function seed() {
    if (Store.txs().length && !(await confirmDlg('サンプルデータを追加しますか？', { detail: 'プレビューの中だけに追加されます（本番のデータには影響しません）', ok: '追加する' }))) return;
    toast('サンプルデータを作成しています…');
    const S = Store.st.settings;
    if (!S.currencies.includes('EUR')) Store.saveSettings({ currencies: S.currencies.concat(['EUR']) });
    const tripNow = Store.put('misc', { id: 'pv_trip1', _t: 'trip', name: 'ワールドカップ 見本大会', kind: '大会', country: 'フランス', city: 'パリ', cur: 'EUR', start: daysAgo(5), end: daysAgo(-3), sample: true });
    const tripOld = Store.put('misc', { id: 'pv_trip2', _t: 'trip', name: '国内合宿（見本）', kind: '合宿', country: '日本', city: '長野', start: daysAgo(60), end: daysAgo(55), sample: true });
    const proj = Store.put('misc', { id: 'pv_proj1', _t: 'proj', name: 'フェンシング教室（見本）', type: 'イベント', scope: '個人', sample: true });
    const tx = (o) => Store.put('tx', Object.assign(txDefaults(o.kind || 'exp'), { id: uid('t'), cur: 'JPY', rate: 1, burden: 'self', tax: 'review', receiptIds: [], src: 'sample' }, o, { jpy: o.jpy != null ? o.jpy : o.amount }));
    tx({ date: daysAgo(3), payee: '見本エアライン', cat: '航空券', amount: 182000, method: 'クレジットカード', tripId: tripNow.id, burden: 'adv_company', settle: { status: 'unfiled' } });
    tx({ date: daysAgo(2), payee: 'Hôtel Exemple', cat: '宿泊費', amount: 540, cur: 'EUR', rate: 162.4, jpy: 87696, method: 'クレジットカード', tripId: tripNow.id, billed: null, fxSource: { src: 'frankfurter.app (ECB)', asOf: daysAgo(2), provisional: false } });
    tx({ date: daysAgo(2), payee: 'Taxi Paris (sample)', cat: '交通費', amount: 38, cur: 'EUR', rate: 0, jpy: 0, rateMissing: true, method: '現金', tripId: tripNow.id });
    tx({ date: daysAgo(1), payee: 'Café Exemple', cat: '食費', amount: 14.5, cur: 'EUR', rate: 162.1, jpy: 2350, method: 'クレジットカード', tripId: tripNow.id });
    tx({ date: daysAgo(20), payee: '見本スポーツ用品店', cat: 'フェンシング用具', amount: 24800, method: 'クレジットカード', burden: 'adv_company', settle: { status: 'filed' } });
    tx({ date: daysAgo(57), payee: '見本旅館', cat: '宿泊費', amount: 36000, method: '銀行振込', tripId: tripOld.id, burden: 'company' });
    tx({ date: daysAgo(40), payee: '見本ジム', cat: 'トレーニング費', amount: 8800, method: 'クレジットカード' });
    tx({ date: daysAgo(10), payee: '見本コンディショニング', cat: 'コンディショニング費', amount: 6600, method: '現金' });
    tx({ kind: 'inc', date: daysAgo(15), payee: '見本スポンサー株式会社', cat: 'スポンサー収入', amount: 300000, payStatus: 'paid', paidDate: daysAgo(12) });
    tx({ kind: 'inc', date: daysAgo(6), payee: '個人レッスン（見本）', cat: '個人レッスン', amount: 8000, payStatus: 'unpaid', dueDate: daysAgo(-7), projId: proj.id });
    tx({ kind: 'inc', date: daysAgo(30), payee: '講演（見本）', cat: '講演', amount: 50000, payStatus: 'paid', paidDate: daysAgo(25) });
    for (let i = 1; i <= 8; i++) tx({ date: daysAgo(30 + i * 9), payee: ['見本カフェ', '見本ドラッグ', '見本タクシー', '見本書店'][i % 4], cat: ['食費', 'コンディショニング費', '交通費', '消耗品費'][i % 4], amount: 600 + i * 430, method: i % 2 ? 'クレジットカード' : '現金' });
    const sup = Store.put('misc', { id: 'pv_sup1', _t: 'sup', name: '見本 応援者', date: daysAgo(8), amount: 30000, tickets: 3, payStatus: 'unpaid', sample: true });
    if (typeof syncSupportIncome === 'function') syncSupportIncome(sup);
    // 領収書: AIで読み取り済み（確認待ち）2枚、未処理1枚
    const rcs = [
      { lines: [['RESTAURANT EXEMPLE', 30, true], ['12 rue Exemple, Paris', 20], ['', 10], ['Menu du jour     24,00 €', 24], ['Eau minérale      4,50 €', 24], ['TOTAL            28,50 €', 28, true], ['CB VISA', 22], [daysAgo(1).split('-').reverse().join('/') + '  12:41', 22]],
        ai: { amount: 28.5, cur: 'EUR', date: daysAgo(1), dateConfident: true, time: '12:41', payee: 'Restaurant Exemple', method: 'card', cat: '食費', taxRate: 10 } },
      { lines: [['見本ストア 駅前店', 30, true], ['', 10], ['スポーツドリンク  ¥180', 24], ['テーピング        ¥980', 24], ['合計  ¥1,160', 30, true], ['(内消費税 ¥105)', 22], ['現金  ¥2,000  お釣 ¥840', 22]],
        ai: { amount: 1160, cur: 'JPY', date: daysAgo(4), dateConfident: false, payee: '見本ストア 駅前店', method: 'cash', cat: '消耗品費', tax: 105 }, notes: '年の印字が不鮮明です' },
      { lines: [['MÉTRO EXEMPLE', 30, true], ['Ticket t+ x10', 24], ['TOTAL  17,35 €', 28, true]], ai: null },
    ];
    for (const r of rcs) {
      const id = uid('r'), blob = await receiptImage(r.lines);
      const ref = await Store.saveImage(id, blob);
      const base = Object.assign({ id, status: 'new', name: 'sample.jpg', size: blob.size, txId: null }, ref);
      if (r.ai) Object.assign(base, { status: 'review', ai: { via: 'claude', model: 'sample', at: nowIso(), fields: r.ai, notes: r.notes || null, issues: [], isReceipt: true }, ocr: { text: '', fields: r.ai, via: 'claude', at: nowIso() } });
      Store.put('rc', base);
    }
    toast('サンプルデータを追加しました（プレビューの中だけ）', 'ok');
    location.hash = 'home';
  }

  async function clearSamples() {
    if (!(await confirmDlg('プレビューのデータをすべて消しますか？', { detail: 'プレビューの中のデータだけが消えます（本番のデータには影響しません）', ok: '消す', danger: true }))) return;
    for (const k of ['tx', 'rc', 'misc']) for (const id of [...Store.st[k].keys()]) if (id !== 'settings') Store.hardDelete(k, id);
    toast('プレビューのデータを消しました', 'ok');
  }

  function banner() {
    return h('div', { class: 'banner info', id: 'preview-banner', style: { flexDirection: 'column', alignItems: 'stretch', gap: '6px' } },
      h('span', { text: 'プレビュー版：本番のデータとは別で、本番には影響しません' + (DB.isMemory && DB.isMemory() ? '（閉じると消えます）' : '') + '。撮影はファイル選択で。ダウンロード・共有は使えません。' }),
      h('span', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn sm', id: 'preview-seed', text: 'サンプルデータを入れる', onclick: seed }),
        h('button', { type: 'button', class: 'btn sm', id: 'preview-clear', text: 'データを消す', onclick: clearSamples })));
  }
  return { active: true, banner, seed };
})();
