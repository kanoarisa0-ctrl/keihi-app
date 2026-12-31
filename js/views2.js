/* views2.js — 応援チケット / 分析 / 確定申告 / インポート / 出力・バックアップ / AI補助 / 設定 / ごみ箱 / メニュー */
'use strict';

/* ================= 応援プロジェクト・チケット ================= */
function addMonths(d, n) { const x = new Date(d + 'T00:00:00'), day = x.getDate(); x.setMonth(x.getMonth() + n); if (x.getDate() !== day) x.setDate(0); // 8/31 の6か月後は 2月の末日（翌月へはみ出さない）
  return x.getFullYear() + '-' + pad2(x.getMonth() + 1) + '-' + pad2(x.getDate()); }
function openSupForm(sup) {
  const cfg = Store.st.settings.ticket, s = sup || { id: uid('s'), _t: 'sup', date: today(), amount: cfg.unitPrice, payStatus: 'unpaid' };
  const name = inp('sp-name', 'text', s.name || ''), contact = inp('sp-contact', 'text', s.contact || '', { placeholder: 'メール・電話など（任意）' });
  const date = inp('sp-date', 'date', s.date || today()), amount = inp('sp-amount', 'text', s.amount || '', { inputmode: 'numeric' });
  const tickets = inp('sp-tickets', 'number', s.tickets != null ? s.tickets : Calc.ticketsFor(s.amount, cfg), { min: 0, inputmode: 'numeric' });
  const expiry = inp('sp-expiry', 'date', s.expiry || (cfg.expiryMonths > 0 ? addMonths(s.date || today(), cfg.expiryMonths) : ''));
  const pay = seg('sp-pay', [['unpaid', '未入金'], ['paid', '入金済み']], s.payStatus || 'unpaid'), paid = inp('sp-paid', 'date', s.paidDate || '');
  const memo = h('textarea', { id: 'sp-memo', class: 'inp', rows: 2 }); memo.value = s.memo || '';
  // 応援金を収入としても記録する（二重入力をなくす）。既存の支援者で、まだ連動していないものは初期値オフ（既存の収入と重複させない）
  const linked = sup && Store.txs().find(t => t.supId === sup.id);
  const asIncome = h('input', { type: 'checkbox', id: 'sp-as-income', checked: !sup || !!linked });
  let ticketsTouched = !!sup;
  tickets.addEventListener('input', () => { ticketsTouched = true; });
  amount.addEventListener('input', () => { if (!ticketsTouched) tickets.value = Calc.ticketsFor(num(amount.value), cfg); });
  const foot = [h('button', { type: 'button', class: 'btn primary big', id: 'sp-save', text: '保存', onclick: () => {
    if (!name.value.trim()) { toast('支援者名を入力してください', 'err'); return; }
    const savedSup = Store.put('misc', Object.assign({}, s, { name: name.value.trim(), contact: contact.value.trim(), date: date.value, amount: num(amount.value), tickets: Math.max(0, Math.round(num(tickets.value))), expiry: expiry.value || null, payStatus: pay.value, paidDate: pay.value === 'paid' ? (paid.value || today()) : null, memo: memo.value.trim() }));
    if (asIncome.checked) syncSupportIncome(savedSup);
    sh.close(); toast('保存しました' + (asIncome.checked ? '（収入にも記録しました）' : ''), 'ok');
  } })];
  if (sup) foot.unshift(h('button', { type: 'button', class: 'btn danger-text', text: '削除', onclick: async () => { if (await confirmDlg('この支援者の記録を削除しますか？', { ok: '削除', danger: true, detail: linked ? '連動している収入の記録もごみ箱に移動します（ごみ箱から戻せます）。' : '' })) { Store.trash('misc', s.id); if (linked) Store.trash('tx', linked.id); Sheet.closeAll(); } } }));
  const sh = Sheet.open({ title: sup ? '支援の編集' : '支援を登録', body: h('div', { class: 'form' }, field('支援者名', name), field('連絡先', contact), h('div', { class: 'grid2' }, field('申込日', date), field('応援金額（円）', amount)),
    h('div', { class: 'grid2' }, field('チケット発行枚数', tickets, '1口' + yen(cfg.unitPrice) + 'につき' + cfg.perUnit + '枚で自動計算（変更可）'), field('有効期限', expiry, '未定なら空欄')),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: '入金状況' }), pay), field('入金日', paid), field('メモ', memo),
    h('label', { class: 'check' }, asIncome, h('span', { text: '収入（応援金）としても記録する（収支・確定申告の集計に含める。二重入力は不要）' }))), footer: foot });
}
/* 支援者の記録と連動する収入（応援金）を1件だけ作成・更新する（supId で紐付け。重複しない） */
function syncSupportIncome(sup) {
  const S = Store.st.settings;
  const cat = (S.incCats || []).find(c => c.name === '応援金') ? '応援金' : ((S.incCats || [])[0] || {}).name || '';
  const cur = Store.txs().find(t => t.supId === sup.id);
  const base = cur || Object.assign(txDefaults('inc'), { id: uid('t'), supId: sup.id, src: 'supporter' });
  Store.put('tx', Object.assign({}, base, { kind: 'inc', date: sup.date || today(), amount: sup.amount || 0, cur: 'JPY', rate: 1, jpy: sup.amount || 0, payee: sup.name, cat: cur ? cur.cat || cat : cat,
    payStatus: sup.payStatus || 'unpaid', paidDate: sup.payStatus === 'paid' ? (sup.paidDate || today()) : null, incCls: cur ? cur.incCls || 'misc' : 'misc', desc: cur ? cur.desc : '応援金（応援チケット）' }));
}
/* 支援者の個人情報を消す（本人から削除の求めがあったとき）。金額・枚数・日付・入金と収入の記録は残す。
   ごみ箱からの「完全に削除」では、同期サーバーの内容ともう一方の端末のごみ箱に名前と連絡先が残るため、先に中身を書き換えて同期で行き渡らせる。
   修正履歴（hist）に元の名前を残さないよう、Store.put ではなく putRaw で書く。what: 'contact' 連絡先とメモ / 'all' 名前も */
const SupPrivacy = (() => {
  const ANON = '匿名の支援者';
  const linked = id => [...Store.st.tx.values()].filter(t => t.supId === id);
  function plan(sup, what) {
    const at = nowIso(), old = String(sup.name || '').trim(), all = what === 'all', out = [];
    const anon = all ? ANON + '（' + String(sup.id).slice(-4) + '）' : sup.name, scrub = v => (all && old && typeof v === 'string' ? v.split(old).join(anon) : v);
    const s = Object.assign({}, sup, { name: anon, contact: '', memo: '', updated: at, privacyErasedAt: at }); delete s.conf; out.push(['misc', s]);
    if (all) {
      for (const t of linked(sup.id)) {
        const o = Object.assign({}, t, { payee: anon, desc: scrub(t.desc), memo: scrub(t.memo), updated: at }); delete o.conf; delete o.payeeAlt;
        if (Array.isArray(t.hist)) { o.hist = t.hist.map(e => { const c = Object.assign({}, e.c); delete c.payee; return Object.assign({}, e, { c }); }).filter(e => Object.keys(e.c).length); if (!o.hist.length) delete o.hist; }
        out.push(['tx', o]);
      }
      for (const u of Store.st.misc.values()) if (u._t === 'use' && u.supId === sup.id && old && String(u.memo || '').includes(old)) { const o = Object.assign({}, u, { memo: scrub(u.memo), updated: at }); delete o.conf; out.push(['misc', o]); }
    }
    return out;
  }
  async function erase(id, what) {
    const sup = Store.st.misc.get(id); if (!sup) return 0;
    const rows = plan(sup, what); for (const [k, o] of rows) Store.putRaw(k, o);
    // この端末の「直しの記録」（合わせる前の内容の控え）にも残っている
    const ids = new Set(rows.map(r => r[1].id)); for (const l of CloudSync.logs()) if (ids.has(l.rid)) Store.hardDelete('misc', l.id);
    await Store.flush(); return rows.length;
  }
  function open(id) {
    const s = Store.st.misc.get(id); if (!s) return;
    const what = seg('spv-what', [['contact', '連絡先とメモ'], ['all', 'お名前も']], 'contact');
    const sh = Sheet.open({ title: '支援者の個人情報を消す', body: h('div', { class: 'form' },
      h('p', { class: 'note', text: '支援者から削除の求めがあったときに使います。金額・枚数・日付・入金の記録は残るので、集計は変わりません。「お名前も」を選ぶと、支援者名と、連動した収入の支払元を「匿名の支援者」に書き換えます。' }),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: '消すもの' }), what),
      h('p', { class: 'note warn-note', text: '元に戻せません。税務で保存が必要な記録に名前が要るかを、先に確かめてください。' }),
      h('p', { class: 'note', text: '同期している場合は、もう一方の端末と同期サーバーにも反映されます（両方が「同期済み」になるまで待ってください）。次の3つには残るので、別に消してください：以前に作ったバックアップと CSV・Excel のファイル／各端末の自動の控え（新しい控えと入れ替わって消えます）／もう一方の端末の「直しの記録」。' })),
      footer: h('button', { type: 'button', class: 'btn danger-text big', id: 'spv-ok', text: '個人情報を消す', onclick: async () => {
        if (!(await confirmDlg(what.value === 'all' ? 'お名前・連絡先・メモを消しますか？' : '連絡先とメモを消しますか？', { detail: 'この操作は元に戻せません。', ok: '消す', danger: true }))) return;
        await erase(id, what.value); sh.close(); toast('個人情報を消しました', 'ok');
      } }) });
  }
  return { ANON, plan, erase, open };
})();
function openSupDetail(id) {
  const body = h('div', { class: 'stack' });
  const draw = () => {
    const s = misc(id); clear(body); if (!s || s.del) return;
    const uses = Store.all('use').filter(u => u.supId === id).sort((a, b) => (b.date || '').localeCompare(a.date || '')), st = Calc.ticketState(s, Store.all('use'), today());
    const linked = Store.txs().find(t => t.supId === id);
    const ud = inp('us-date', 'date', today()), uc = inp('us-count', 'number', 1, { min: 1, inputmode: 'numeric' }), um = inp('us-memo', 'text', '', { placeholder: '例: 12/14 練習会' });
    body.append(
      h('p', { class: 'note', text: ['申込日 ' + fmtDate(s.date), '応援金額 ' + yen(s.amount), s.payStatus === 'paid' ? '入金済み' + (s.paidDate ? '（' + fmtDate(s.paidDate) + '）' : '') : '未入金', s.expiry ? '有効期限 ' + fmtDate(s.expiry) + (st.expired ? '（期限切れ）' : '') : '有効期限なし', s.contact || ''].filter(Boolean).join(' / ') }),
      h('div', { class: 'stats' }, stat('発行枚数', st.issued + '枚'), stat('使用枚数', st.used + '枚'), stat('残り枚数', st.left + '枚', { tone: st.left ? '' : 'warn' })),
      section('チケットを使用', null, h('div', { class: 'form' }, h('div', { class: 'grid2' }, field('利用日', ud), field('枚数', uc)), field('メモ', um),
        btn('使用を記録', { cls: 'primary', id: 'us-save', disabled: st.left <= 0, onclick: () => { const n = Math.round(num(uc.value)); if (!(n > 0)) return; if (n > st.left) { toast('残り枚数を超えています', 'err'); return; } Store.put('misc', { id: uid('u'), _t: 'use', supId: id, date: ud.value || today(), count: n, memo: um.value.trim() }); toast('記録しました', 'ok'); } }))),
      section('利用履歴', null, uses.length ? h('div', { class: 'tx-list' }, uses.map(u => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-date', text: shortDate(u.date) }), h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: u.memo || 'チケット使用' })), h('span', { class: 'tx-right' }, h('span', { class: 'tx-amt', text: u.count + '枚' }), h('button', { type: 'button', class: 'link danger-text', text: '取消', onclick: async () => { if (await confirmDlg('この利用記録を取り消しますか？', { ok: '取り消す', danger: true })) Store.trash('misc', u.id); } }))))) : h('p', { class: 'note', text: 'まだ利用はありません。' })),
      h('div', { class: 'btn-row' }, btn('編集', { onclick: () => openSupForm(s) }), btn('個人情報を消す', { cls: 'danger-text', id: 'sup-erase', onclick: () => SupPrivacy.open(id) }),
        linked ? btn('収入の記録を開く', { onclick: () => openTxForm('inc', linked) }) : btn('応援金を収入として記録', { icon: 'inc', onclick: () => openTxForm('inc', null, { values: { supId: id, date: s.paidDate || s.date, amount: s.amount, payee: s.name, cat: '応援金', desc: '応援プロジェクト', payStatus: s.payStatus, paidDate: s.paidDate || null } }) })),
      h('p', { class: 'note', text: '支援の記録は収支に自動計上されません。二重計上を避けるため、収入として計上する場合のみ上のボタンから登録してください。' }));
  };
  draw(); const off = Store.onChange(draw);
  Sheet.open({ title: (misc(id) || {}).name || '支援者', body, wide: true, onClose: off });
}
function supRows() {
  const uses = Store.all('use');
  return Store.all('sup').sort((a, b) => (a.date || '').localeCompare(b.date || '')).map(s => { const st = Calc.ticketState(s, uses, today()); return { '支援者ID': s.id, '氏名': s.name, '連絡先': s.contact || '', '申込日': s.date || '', '応援金額': s.amount || 0, '入金状況': s.payStatus === 'paid' ? '入金済み' : '未入金', '入金日': s.paidDate || '', '発行枚数': st.issued, '使用枚数': st.used, '残り枚数': st.left, '有効期限': s.expiry || '', 'メモ': s.memo || '' }; });
}
async function importSupCsv() {
  const files = await pickFile('.csv,.xlsx'); if (!files.length) return;
  let rows;
  try { const wb = await IO.readFile(files[0]); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: true }); } catch (e) { toast('ファイルを読み込めませんでした', 'err'); return; }
  const cfg = Store.st.settings.ticket, exist = Store.all('sup'); let add = 0, upd = 0, skip = 0;
  const plan = [];
  for (const r of rows) {
    const name = String(r['氏名'] || r['支援者名'] || r['名前'] || '').trim(), date = normDate(r['申込日'] || r['日付']), amount = num(r['応援金額'] || r['金額']);
    if (!name) { skip++; continue; }
    const id = String(r['支援者ID'] || '').trim();
    const cur = exist.find(s => (id && s.id === id) || (s.name === name && (s.date || '') === date));
    const paidTxt = String(r['入金状況'] || '');
    const doc = Object.assign({}, cur || { id: uid('s') + plan.length, _t: 'sup' }, { name, contact: String(r['連絡先'] || (cur && cur.contact) || '').trim(), date: date || (cur && cur.date) || today(), amount: amount || (cur && cur.amount) || 0,
      payStatus: /済/.test(paidTxt) && !/未/.test(paidTxt) ? 'paid' : (cur ? cur.payStatus : 'unpaid'), paidDate: normDate(r['入金日']) || (cur && cur.paidDate) || null,
      tickets: r['発行枚数'] !== '' && r['発行枚数'] != null ? Math.round(num(r['発行枚数'])) : (cur ? cur.tickets : Calc.ticketsFor(amount, cfg)), expiry: normDate(r['有効期限']) || (cur && cur.expiry) || null, memo: String(r['メモ'] || (cur && cur.memo) || '').trim() });
    plan.push(doc); if (cur) upd++; else add++;
  }
  if (!plan.length) { toast('取り込める行がありません（「氏名」列が必要です）', 'err'); return; }
  if (!(await confirmDlg('支援者データを取り込みますか？', { detail: '新規 ' + add + '件 / 更新 ' + upd + '件 / スキップ ' + skip + '件', ok: '取り込む' }))) return;
  plan.forEach(d => Store.put('misc', d)); toast('取り込みました', 'ok');
}
function pickFile(accept, multiple) {
  return new Promise(res => { const i = h('input', { type: 'file', accept, multiple: !!multiple, style: { display: 'none' } }); i.addEventListener('change', () => { res([...i.files]); i.remove(); }); i.addEventListener('cancel', () => { setTimeout(() => { if (!i.files.length) { res([]); i.remove(); } }, 400); }); document.body.appendChild(i); i.click(); });
}
App.views.tickets = root => {
  const out = h('div', { class: 'stack' });
  const refresh = () => {
    clear(out);
    const sups = Store.all('sup').sort((a, b) => (b.date || '').localeCompare(a.date || '')), uses = Store.all('use');
    const states = sups.map(s => Calc.ticketState(s, uses, today()));
    out.append(h('div', { class: 'stats' }, stat('支援者数', sups.length + '人'), stat('応援金額 合計', yen(sum(sups, s => s.amount))), stat('未入金', yen(sum(sups.filter(s => s.payStatus !== 'paid'), s => s.amount)), { tone: sups.some(s => s.payStatus !== 'paid') ? 'warn' : '' }), stat('チケット残り', sum(states, s => s.left) + '枚', { sub: '発行 ' + sum(states, s => s.issued) + ' / 使用 ' + sum(states, s => s.used) })));
    if (!sups.length) out.append(empty('支援の記録はまだありません', '1口' + yen(Store.st.settings.ticket.unitPrice) + 'につき練習会チケット' + Store.st.settings.ticket.perUnit + '枚で管理します（設定で変更可）。'));
    else out.append(h('div', { class: 'tx-list' }, sups.map((s, i) => h('button', { type: 'button', class: 'tx-row', 'data-id': s.id, onclick: () => openSupDetail(s.id) },
      h('span', { class: 'tx-date', text: shortDate(s.date) }), h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: s.name }), h('span', { class: 'tx-sub', text: '残り ' + states[i].left + '枚 / 発行 ' + states[i].issued + '枚' + (s.expiry ? ' · 期限 ' + fmtDate(s.expiry) : '') })),
      h('span', { class: 'tx-right' }, h('span', { class: 'tx-amt', text: yen(s.amount) }), h('span', { class: 'tx-pills' }, s.payStatus === 'paid' ? pill('入金済み', 'ok') : pill('未入金', 'warn'), states[i].expired ? pill('期限切れ', 'warn') : null))))));
    out.append(section('ホームページとの連携', null, h('div', { class: 'btn-row' }, btn('CSV出力', { icon: 'down', id: 'sup-csv', disabled: !sups.length, onclick: () => IO.saveCsv('応援チケット_' + today() + '.csv', supRows()) }), btn('CSV取り込み', { icon: 'up', onclick: importSupCsv })),
      h('p', { class: 'note', text: '連携はCSVファイルの受け渡しで行います。支援者の個人情報は、この端末' + (CloudSync.status().signedIn ? 'と、ご自身の同期サーバー' : '') + 'にだけ保存され、公開されません。' })));
  };
  root.append(h('div', { class: 'toolbar' }, btn('支援を登録', { icon: 'plus', cls: 'primary', id: 'sup-add', onclick: () => openSupForm() })), out);
  return refresh;
};

/* ================= 分析 ================= */
function yearSwitch(onChange) {
  const el = h('div', { class: 'period' });
  const draw = () => { clear(el).append(h('div', { class: 'period-nav' },
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': '前年', onclick: () => { App.period = String(+App.year() - 1) + (App.mode === 'month' ? '-01' : ''); draw(); onChange(); } }, icon('back')),
    h('span', { class: 'period-label', text: App.year() + '年' }),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': '翌年', onclick: () => { App.period = String(+App.year() + 1) + (App.mode === 'month' ? '-01' : ''); draw(); onChange(); } }, icon('chev')))); };
  draw(); el.redraw = draw; return el;
}
/* 分析の切り替え（月別・年別・遠征別・プロジェクト別・負担区分別）。選んだ見方は次回も使う */
const AN_AXES = [['month', '月別'], ['year', '年別'], ['trip', '遠征別'], ['proj', 'プロジェクト別'], ['burden', '負担区分別']];
App.views.analysis = root => {
  const out = h('div', { class: 'stack' });
  let axis = 'month';
  try { const a = localStorage.getItem('kh_an_axis'); if (AN_AXES.some(x => x[0] === a)) axis = a; } catch (e) { /* 使えない環境 */ }
  const refresh = () => {
    clear(out);
    const txs = Store.txs(), P = Store.st.misc, S = Store.st.settings, y = App.year();
    const personal = txs.filter(t => Calc.isPersonal(t, P));
    const inYear = t => (t.date || '').startsWith(y);
    const m = Calc.monthly(txs, P, y), s = Calc.summary(txs, P, S.expCats, y);
    const axisSel = seg('an-axis', AN_AXES, axis, v => { axis = v; try { localStorage.setItem('kh_an_axis', v); } catch (e) { /* 使えない環境 */ } refresh(); });
    out.append(axisSel);
    if (axis === 'year') {
      const years = [...new Set(txs.map(t => (t.date || '').slice(0, 4)).filter(x => /^\d{4}$/.test(x)))].sort();
      if (!years.length) { out.append(empty('データはまだありません', '取引を登録すると、年別のグラフが表示されます。')); return; }
      const rows = years.map(yy => { const ss = Calc.summary(txs, P, S.expCats, yy); return { label: yy + '年', y: yy, income: ss.income, expense: ss.expense, balance: ss.balance }; });
      out.append(section('年別の収入と支出（全期間）', null, monthChart(rows, r => { App.period = r.y + (App.mode === 'month' ? '-01' : ''); axis = 'month'; if (ys.redraw) ys.redraw(); refresh(); }, { minCols: 6, aria: '年別の収入と支出' }),
        h('div', { class: 'table-wrap' }, h('table', { class: 'table', id: 'an-year-table' }, h('thead', {}, h('tr', {}, ['年', '収入', '支出（自己負担）', '収支'].map((x, i) => h('th', { class: i ? 'num' : '', text: x })))),
          h('tbody', {}, rows.map(r => h('tr', {}, h('td', { text: r.label }), h('td', { class: 'num', text: yen(r.income) }), h('td', { class: 'num', text: yen(r.expense) }), h('td', { class: 'num', text: yen(r.balance) }))))))));
      return;
    }
    if (!s.count) { out.append(empty(y + '年のデータはまだありません', '取引を登録すると、月別・カテゴリー別のグラフが表示されます。')); return; }
    out.append(h('div', { class: 'stats' }, stat('年間収入', yen(s.income)), stat('年間支出（自己負担）', yen(s.expense)), stat('年間収支', yen(s.balance), { tone: s.balance < 0 ? 'neg' : '' }), stat('支払総額', yen(s.paid), { sub: '会社負担・立替を含む' })), missNote(s.nMissing + s.nMissingInc, 'an-miss'));
    const yTxs = txs.filter(inYear);
    if (axis === 'month') {
      out.append(section('月別の収入と支出', null, monthChart(m, r => { App.mode = 'month'; App.period = r.ym; V.tx.range = 'period'; location.hash = 'tx'; }),
        h('details', { class: 'more' }, h('summary', { text: '表で見る' }), h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['月', '収入', '支出', '収支'].map((x, i) => h('th', { class: i ? 'num' : '', text: x })))),
          h('tbody', {}, m.map(r => h('tr', {}, h('td', { text: r.m + '月' }), h('td', { class: 'num', text: yen(r.income) }), h('td', { class: 'num', text: yen(r.expense) }), h('td', { class: 'num', text: yen(r.balance) })))))))));
    } else if (axis === 'trip') {
      const trips = Store.all('trip').map(tr => ({ tr, r: Calc.tripSummary(tr, yTxs) })).filter(x => x.r.total).sort((a, b) => b.r.total - a.r.total);
      out.append(section(y + '年の遠征別の総費用', null, trips.length ? barList(trips.map(x => ({ label: x.tr.name, value: x.r.total, sub: '（自己負担 ' + yen(x.r.self) + '）', onclick: () => openTripDetail(x.tr.id) }))) : h('p', { class: 'note', text: 'この年の遠征の支出はありません。' })));
    } else if (axis === 'proj') {
      const projs = Store.all('proj').map(p => ({ p, r: Calc.projectSummary(p, yTxs) })).filter(x => x.r.n);
      if (!projs.length) out.append(section(y + '年のプロジェクト別の収支', null, h('p', { class: 'note', text: 'この年のプロジェクトの取引はありません。' })));
      else {
        const head = h('thead', {}, h('tr', {}, ['プロジェクト', '収入', '支出', '収支', '未入金'].map((x, i) => h('th', { class: i ? 'num' : '', text: x }))));
        const body = h('tbody', {}, projs.map(x => h('tr', { tabindex: 0, onclick: () => openProjDetail(x.p.id) },
          h('td', { text: x.p.name + (x.p.scope && x.p.scope !== '個人' ? '〔' + x.p.scope + '〕' : '') }),
          h('td', { class: 'num', text: yen(x.r.income) }), h('td', { class: 'num', text: yen(x.r.expense) }), h('td', { class: 'num', text: yen(x.r.balance) }), h('td', { class: 'num', text: yen(x.r.unpaid) }))));
        const bars = barList(projs.map(x => ({ label: x.p.name, value: x.r.balance, sub: '（収入 ' + yen(x.r.income) + '・支出 ' + yen(x.r.expense) + '）', onclick: () => openProjDetail(x.p.id) })), { tone: 'inc' });
        out.append(section(y + '年のプロジェクト別の収支', null, bars, h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, head, body))));
      }
    } else if (axis === 'burden') {
      const rows = BURDENS.map(([k, l]) => ({ label: l, value: sum(txs.filter(t => t.kind === 'exp' && t.burden === k && inYear(t)), Calc.eff) })).filter(r => r.value);
      out.append(section(y + '年の負担区分別（支払額・会社負担を含む）', null, rows.length ? barList(rows) : h('p', { class: 'note', text: '支出はありません。' })));
    }
    const cats = Calc.byCategory(personal, 'exp', y);
    out.append(section('支出カテゴリー別（支払額）', null, cats.length ? barList(cats.map(c => ({ label: c.name, value: c.total, sub: '（自己負担 ' + yen(c.self) + '）', onclick: () => { V.tx.cat = c.name; V.tx.kind = 'exp'; V.tx.range = 'year'; location.hash = 'tx'; } }))) : h('p', { class: 'note', text: '支出はありません。' })));
    const inc = Calc.byCategory(personal.filter(t => t.incType !== 'inkind'), 'inc', y);
    if (inc.length) out.append(section('収入カテゴリー別', null, barList(inc.map(c => ({ label: c.name, value: c.total })), { tone: 'inc' })));
  };
  const ys = yearSwitch(refresh);
  root.append(ys, out);
  return refresh;
};

/* ================= 確定申告 ================= */
App.views.tax = root => {
  const out = h('div', { class: 'stack' }), picked = new Set();
  const refresh = () => {
    clear(out);
    const y = +App.year(), r = Calc.taxReport(Store.txs(), Store.st.misc, y);
    out.append(h('p', { class: 'note', text: 'このページは、設定された区分どおりに記録を整理するだけです。経費になるかどうかの判断は行いません。ご自身または税理士の確認用資料としてお使いください。' }),
      h('div', { class: 'stats' }, stat('申告対象の収入', yen(r.miscIncome), { sub: '副業・雑所得（給与・現物除く）' }), stat('申告対象の経費', yen(r.miscExpense), { sub: '自己負担×算入割合' }), stat('差引', yen(r.net), { tone: r.net < 0 ? 'neg' : '' }), stat('要確認', r.review.length + '件', { tone: r.review.length ? 'warn' : '' })),
      h('div', { class: 'stats' }, stat('個人負担分', yen(r.self)), stat('会社負担分', yen(r.company)), stat('立替精算分', yen(r.advSettled)), stat('申告対象外', r.excluded.length + '件')));
    if (r.missing.length) out.append(h('p', { class: 'note warn-note', id: 'tax-miss', text: '申告対象のうち円換算未確定 ' + r.missing.length + '件は、上の金額に含まれていません。為替レートの取得かカード明細の取り込みで確定してください。' }), btn('円換算未確定の取引を見る', { cls: 'sm', onclick: () => { location.hash = 'tx?f=ratemissing'; } }));
    if (r.unpaid.length) out.append(h('p', { class: 'note warn-note', id: 'tax-unpaid', text: 'この年の取引に未払いの請求が ' + r.unpaid.length + '件あります（' + yen(r.unpaid.reduce((n, t) => n + Calc.eff(t), 0)) + '）。経費に計上する年は、取引の「経費計上日」で変えられます（支払った年に固定しません。税理士に確認してください）。' }), btn('未払いの請求を見る', { cls: 'sm', id: 'tax-unpaid-open', onclick: () => { location.hash = 'tx?f=billunpaid'; } }));
    if (r.salary || r.inkind) out.append(h('p', { class: 'note', text: '別集計: ' + [r.salary ? '給与 ' + yen(r.salary) : '', r.inkind ? '現物支援 ' + yen(r.inkind) : ''].filter(Boolean).join(' / ') }));
    if (r.review.length) {
      [...picked].forEach(id => { if (!r.review.find(t => t.id === id)) picked.delete(id); });
      const setAll = tax => { const ids = picked.size ? [...picked] : []; if (!ids.length) { toast('取引を選択してください', 'err'); return; } ids.forEach(id => { const t = Store.st.tx.get(id); if (t) Store.put('tx', Object.assign({}, t, { tax })); }); picked.clear(); toast(ids.length + '件を「' + TAX_LABEL[tax] + '」にしました', 'ok'); };
      out.append(section('要確認の取引（' + r.review.length + '件）', null,
        h('div', { class: 'pick-bar top' }, h('button', { type: 'button', class: 'btn sm', id: 'tax-all', text: picked.size === r.review.length ? '選択解除' : 'すべて選択', onclick: () => { if (picked.size === r.review.length) picked.clear(); else r.review.forEach(t => picked.add(t.id)); refresh(); } }),
          h('button', { type: 'button', class: 'btn sm primary', id: 'tax-target', text: '申告対象にする', onclick: () => setAll('target') }), h('button', { type: 'button', class: 'btn sm', id: 'tax-bulk', text: 'まとめて操作', onclick: () => { if (!picked.size) { toast('取引を選択してください', 'err'); return; } Bulk.openActions([...picked], { onDone: refresh }); } }), h('button', { type: 'button', class: 'btn sm', id: 'tax-exclude', text: '対象外にする', onclick: () => setAll('exclude') })),
        h('div', { class: 'tx-list' }, r.review.sort(byDateDesc).slice(0, 300).map(t => h('div', { class: 'pick-row' }, h('input', { type: 'checkbox', class: 'chk', 'aria-label': '選択', checked: picked.has(t.id), onchange: e => { if (e.target.checked) picked.add(t.id); else picked.delete(t.id); } }), txRow(t))))));
    }
    const catTable = (title, obj) => Object.keys(obj).length ? section(title, null, barList(Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value })))) : null;
    out.append(catTable('収入カテゴリー別（申告対象）', r.incByCat) || '', catTable('経費カテゴリー別（申告対象・算入割合適用後）', r.expByCat) || '');
    const hist = Fin.historyRows([...Store.st.tx.values()], y);
    if (hist.length) out.append(section('修正履歴（' + hist.length + '件）', null, h('details', { class: 'more', id: 'tax-hist' }, h('summary', { text: y + '年の取引で、申告に関わる項目を変更した記録（新しい順）' }),
      h('div', { class: 'tx-list' }, hist.slice(0, 200).map(x => h('button', { type: 'button', class: 'tx-row', onclick: () => openTxForm(x.t.kind, x.t) },
        h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: x.label + '：' + x.from + ' → ' + x.to }),
          h('span', { class: 'tx-sub', text: fmtDate(localDate(x.at)) + ' 変更 · ' + fmtDate(x.t.date) + ' ' + (x.t.payee || '') + (x.t.del ? '（ごみ箱）' : '') }))))),
      hist.length > 200 ? h('p', { class: 'note', text: '最新200件を表示しています。すべての履歴は確定申告用Excelの「修正履歴」シートにあります。' }) : null)));
    out.append(section('出力', null, h('div', { class: 'btn-row' },
      btn(y + '年 確定申告用Excel', { icon: 'down', cls: 'primary', id: 'tax-xlsx', onclick: () => IO.saveXlsx('確定申告用_' + y + '.xlsx', IO.taxWorkbook(y)) }),
      btn('経費CSV', { icon: 'down', onclick: () => IO.saveCsv('確定申告_経費_' + y + '.csv', IO.txRows(r.targets.filter(t => t.kind === 'exp'))) }),
      btn('収入CSV', { icon: 'down', onclick: () => IO.saveCsv('確定申告_収入_' + y + '.csv', IO.txRows(r.targets.filter(t => t.kind === 'inc'))) }),
      btn(y + '年の領収書画像（ZIP）', { icon: 'down', id: 'tax-zip', onclick: () => IO.receiptsZip(y, null, Calc.bookDateOf) }),
      btn('仕訳CSV（会計ソフト用）', { icon: 'down', id: 'tax-journal', onclick: () => IO.save('仕訳_' + y + '.csv', IO.journalCsv(y)) })),
      h('p', { class: 'note', text: 'Excelには「収入区分別集計」「経費カテゴリー別（算入額＝自己負担×算入割合）」「明細（領収書ファイル名・要確認）」「未確認一覧」「仕訳」「修正履歴」が入ります。領収書ファイル名はZIP内の名前と同じです。仕訳の勘定科目は「設定」で変更できます。税務上の扱いはアプリでは判断しません。最終判断はご本人・税理士が行ってください。' })));
  };
  root.append(yearSwitch(refresh), out);
  return refresh;
};

/* ================= インポート ================= */
App.views.import = root => {
  const stt = { wb: null, file: '', sheet: '', rows: [], header: 0, map: {}, kind: 'auto', burden: 'self', paid: false, createLinks: true, includeDup: false };
  const out = h('div', { class: 'stack' }), hist = h('div');
  const drawHist = () => {
    clear(hist);
    const imps = Store.all('imp').sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    if (imps.length) hist.append(section('インポート履歴', null, h('div', { class: 'tx-list' }, imps.map(m => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: m.file }), h('span', { class: 'tx-sub', text: fmtDate(localDate(m.at)) + ' · ' + m.count + '件' + (m.undone ? ' · 取り消し済み' : '') })),
      m.undone ? null : h('button', { type: 'button', class: 'btn sm danger-text', text: '取り消す', onclick: async () => { if (await confirmDlg('このインポートを取り消しますか？', { detail: m.count + '件の取引をごみ箱に移動します。', ok: '取り消す', danger: true })) { const n = IO.undoImport(m.id); toast(n + '件を取り消しました', 'ok'); } } }))))));
  };
  const draw = () => {
    clear(out);
    out.append(h('div', { class: 'card' }, h('p', { text: 'ExcelまたはCSVファイルを選ぶと、列の対応付けとプレビューを確認してから取り込めます。元のファイルは変更されません。' }),
      btn('ファイルを選択（.xlsx / .xls / .csv）', { icon: 'up', cls: 'primary', id: 'imp-pick', onclick: async () => {
        const files = await pickFile('.xlsx,.xls,.csv,.tsv'); if (!files.length) return;
        try { stt.wb = await IO.readFile(files[0]); } catch (e) { toast('ファイルを読み込めませんでした', 'err'); return; }
        stt.file = files[0].name; stt.sheet = stt.wb.SheetNames[0]; loadSheet(); draw();
      } }), stt.file ? h('p', { class: 'note', text: '選択中: ' + stt.file }) : null));
    if (!stt.wb) return;
    const headers = (stt.rows[stt.header] || []).map(x => String(x));
    const colOpts = [['', '（使わない）'], ...headers.map((hd, i) => [String(i), (hd || '列' + (i + 1)) + '　例: ' + String((stt.rows[stt.header + 1] || [])[i] ?? '').slice(0, 12)])];
    const sheetSel = sel('imp-sheet', stt.wb.SheetNames, stt.sheet); sheetSel.addEventListener('change', () => { stt.sheet = sheetSel.value; loadSheet(); draw(); });
    const hdr = inp('imp-header', 'number', stt.header + 1, { min: 1, max: stt.rows.length }); hdr.addEventListener('change', () => { stt.header = Math.max(0, Math.round(num(hdr.value)) - 1); stt.map = IO.guessMap((stt.rows[stt.header] || []).map(String)); draw(); });
    out.append(section('1. シートと見出し行', null, h('div', { class: 'grid2' }, field('シート', sheetSel), field('見出しがある行番号', hdr))));
    out.append(section('2. 列の対応付け', null, h('p', { class: 'note', text: '見出し名から自動で推定しています。違っていれば選び直してください。日付と金額は必須です。' }),
      h('div', { class: 'filter-grid' }, IO.TARGETS.map(([key, label]) => { const s = sel('imp-map-' + key, colOpts, stt.map[key] != null ? String(stt.map[key]) : ''); s.addEventListener('change', () => { if (s.value === '') delete stt.map[key]; else stt.map[key] = +s.value; drawPreview(); }); return field(label + (key === 'date' ? ' *' : ''), s); }))));
    const kindSel = sel('imp-kind', [['auto', '自動（種別列・収入/支出列・符号で判定。不明は支出）'], ['exp', 'すべて支出'], ['inc', 'すべて収入']], stt.kind); kindSel.addEventListener('change', () => { stt.kind = kindSel.value; drawPreview(); });
    const burSel = sel('imp-burden', BURDENS, stt.burden); burSel.addEventListener('change', () => { stt.burden = burSel.value; drawPreview(); });
    const chk = (id, key, label) => h('label', { class: 'check' }, h('input', { type: 'checkbox', id, checked: stt[key], onchange: e => { stt[key] = e.target.checked; drawPreview(); } }), h('span', { text: label }));
    out.append(section('3. 取り込み方法', null, h('div', { class: 'grid2' }, field('種別', kindSel), field('負担区分の列がない支出の扱い', burSel)),
      chk('imp-paid', 'paid', '入金状況の列がない収入は「入金済み」として取り込む'), chk('imp-links', 'createLinks', 'ファイルにある遠征名・プロジェクト名が未登録なら新しく作成する'), chk('imp-dup', 'includeDup', '重複の可能性がある行も取り込む')));
    const pv = h('div', { id: 'imp-preview' }); out.append(pv);
    function drawPreview() {
      clear(pv);
      if (stt.map.date == null || (stt.map.amount == null && stt.map.amountIn == null && stt.map.amountOut == null)) { pv.append(h('p', { class: 'note warn-note', text: '日付と金額の列を指定してください。' })); return; }
      const items = IO.buildRows(stt.rows, stt.header, stt.map, stt);
      const ok = items.filter(i => !i.errors.length && (!i.dup || stt.includeDup)), errs = items.filter(i => i.errors.length), dups = items.filter(i => i.dup && !i.errors.length);
      pv.append(section('4. プレビュー', null,
        h('div', { class: 'stats' }, stat('取り込む行', ok.length + '件'), stat('重複の可能性', dups.length + '件', { tone: dups.length ? 'warn' : '' }), stat('エラー行', errs.length + '件', { tone: errs.length ? 'warn' : '' })),
        h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['行', '判定', '種別', '日付', '支払先', 'カテゴリー', '金額', '円換算'].map((x, i) => h('th', { class: i >= 6 ? 'num' : '', text: x })))),
          h('tbody', {}, items.slice(0, 300).map(it => h('tr', { class: it.errors.length ? 'row-err' : it.dup ? 'row-dup' : '' }, h('td', { text: it.line }), h('td', { text: it.errors.length ? 'エラー: ' + it.errors.join(' / ') : it.dup ? '重複の可能性' + (stt.includeDup ? '（取り込む）' : '（除外）') : 'OK' }),
            h('td', { text: it.tx.kind === 'exp' ? '支出' : '収入' }), h('td', { text: it.tx.date }), h('td', { text: it.tx.payee }), h('td', { text: it.tx.cat }), h('td', { class: 'num', text: money(it.tx.amount, it.tx.cur) }), h('td', { class: 'num', text: yen(it.tx.jpy) })))))),
        items.length > 300 ? h('p', { class: 'note', text: '先頭300行を表示しています（全' + items.length + '行）。' }) : null,
        h('div', { class: 'btn-row' }, btn(ok.length + '件を取り込む', { cls: 'primary big', id: 'imp-run', disabled: !ok.length, onclick: async () => {
          if (!(await confirmDlg(ok.length + '件を取り込みますか？', { detail: 'エラー行 ' + errs.length + '件' + (stt.includeDup ? '' : '・重複 ' + dups.length + '件') + 'は取り込みません。取り込み後に「取り消す」こともできます。', ok: '取り込む' }))) return;
          const n = IO.commitImport(ok, stt.file, stt); stt.wb = null; stt.file = ''; draw(); toast(n + '件を取り込みました', 'ok');
        } }))));
    }
    drawPreview();
  };
  function loadSheet() { stt.rows = IO.sheetRows(stt.wb, stt.sheet); stt.header = IO.guessHeader(stt.rows); stt.map = IO.guessMap((stt.rows[stt.header] || []).map(String)); }
  draw();
  root.append(out, hist);
  return drawHist;
};

/* ================= 出力・バックアップ ================= */
App.views.export = root => {
  const out = h('div', { class: 'stack' });
  const refresh = async () => {
    const y = App.year(), txs = Store.txs(), inYear = txs.filter(t => (t.date || '').startsWith(y));
    const snaps = await Store.listSnapshots();
    clear(out);
    out.append(section(y + '年のデータ出力', null, h('div', { class: 'btn-row' },
      btn('年間まとめExcel', { icon: 'down', cls: 'primary', id: 'ex-year', onclick: () => IO.saveXlsx('収支まとめ_' + y + '.xlsx', IO.yearWorkbook(+y)) }),
      btn('取引CSV（' + y + '年）', { icon: 'down', id: 'ex-csv', onclick: () => IO.saveCsv('取引_' + y + '.csv', IO.txRows(inYear.sort((a, b) => (a.date || '').localeCompare(b.date || '')))) }),
      btn('取引CSV（全期間）', { icon: 'down', onclick: () => IO.saveCsv('取引_全期間.csv', IO.txRows([...txs].sort((a, b) => (a.date || '').localeCompare(b.date || '')))) }),
      btn('確定申告用Excel', { icon: 'down', onclick: () => IO.saveXlsx('確定申告用_' + y + '.xlsx', IO.taxWorkbook(+y)) }))));
    out.append(StudioExport.card());
    out.append(section('暗号化バックアップ（推奨・領収書画像/PDFを含む）', null,
      Backup.statusCard(),
      h('p', { class: 'note', text: '機種変更・誤削除・故障に備えて、定期的に作成してください。取引データと領収書の画像・PDF（ごみ箱の分も含む）をパスワードで暗号化して保存します（AES-GCM）。画像が多い場合は複数のファイルに分かれます。他の端末やブラウザでそのまま復元できます。' }),
      h('div', { class: 'btn-row' },
        btn('暗号化バックアップを作成', { icon: 'down', cls: 'primary', id: 'bk-enc-make', onclick: async () => {
          const btnEl = $('#bk-enc-make'); if (btnEl) btnEl.disabled = true;
          try { await Backup.runCreateUI(); } finally { if (btnEl) btnEl.disabled = false; refresh(); }
        } }),
        btn('画像の読み出しを確認', { id: 'bk-check', onclick: () => Backup.runCheckUI() }))));
    const doRestore = async data => {
      const plan = Store.planRestore(data);
      if (!plan) { toast('このアプリのバックアップファイルではありません', 'err'); return; }
      if (!plan.add.length && !plan.update.length) { toast('復元するデータはありません（すべて最新です）'); return; }
      if (await confirmDlg('バックアップから復元しますか？', { detail: '追加 ' + plan.add.length + '件 / 新しい内容で更新 ' + plan.update.length + '件 / 変更なし ' + plan.skip + '件。現在のデータが削除されることはありません。', ok: '復元する' })) { Store.applyRestore(plan); toast('復元しました', 'ok'); }
    };
    out.append(section('復元', null, h('div', { class: 'btn-row' },
      btn('暗号化バックアップから復元', { icon: 'up', cls: 'primary', id: 'bk-enc-restore', onclick: async () => { const f = await pickFile('.keihibackup', true); if (!f.length) return; await Backup.runRestoreUI(f); } }),
      btn('JSONバックアップから復元', { icon: 'up', id: 'bk-restore', onclick: async () => { const f = await pickFile('.json'); if (!f.length) return; try { await doRestore(JSON.parse(await f[0].text())); } catch (e) { toast('ファイルを読み込めませんでした', 'err'); } } })),
      snaps.length ? h('details', { class: 'more' }, h('summary', { text: 'この端末の自動スナップショット（' + snaps.length + '日分）' }), h('p', { class: 'note', text: 'アプリを開いた日ごとに、この端末内へ自動保存された控えです（最大14日分・画像は含みません）。今の端末から無くなったデータだけを戻します。あとから編集した内容は変えません（削除したものは「ごみ箱」から戻せます）。' }),
        h('div', { class: 'tx-list' }, snaps.map(k => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: String(k).split(':').pop() })), h('button', { type: 'button', class: 'btn sm', text: '無くなったデータを戻す', onclick: async () => doRestore(await Store.readSnapshot(k)) }))))) : null));
    out.append(section('そのほかの保存（暗号化なし）', null,
      h('p', { class: 'note', text: 'ふだんは上の「暗号化バックアップ」で足ります。下のファイルは暗号化されないので、保存先に注意してください。' }),
      h('div', { class: 'btn-row' },
        btn('全データをバックアップ（JSON・画像は含まない）', { icon: 'down', id: 'bk-json', onclick: () => IO.save('経費アプリ_バックアップ_' + today() + '.json', JSON.stringify(Store.exportAll())) }),
        btn('領収書画像（' + y + '年・ZIP）', { icon: 'down', id: 'bk-zip', onclick: () => IO.receiptsZip(y) }), btn('領収書画像（全期間・ZIP）', { icon: 'down', onclick: () => IO.receiptsZip(null) }))));
  };
  root.append(yearSwitch(refresh), out);
  return refresh;
};

/* ================= AI補助（すべて端末内のルールベース。外部送信なし） ================= */
const Assist = {
  monthlyText(period) {
    const txs = Store.txs(), P = Store.st.misc, S = Store.st.settings;
    const s = Calc.summary(txs, P, S.expCats, period), os = Calc.outstanding(txs);
    const prevP = period.length === 7 ? (() => { const d = new Date(+period.slice(0, 4), +period.slice(5) - 2, 1); return d.getFullYear() + '-' + pad2(d.getMonth() + 1); })() : String(+period - 1);
    const prev = Calc.summary(txs, P, S.expCats, prevP);
    const personal = txs.filter(t => Calc.isPersonal(t, P));
    const cats = Calc.byCategory(personal, 'exp', period), pc = new Map(Calc.byCategory(personal, 'exp', prevP).map(c => [c.name, c.total]));
    const L = [];
    if (!s.count) return ymLabel(period) + 'の取引はまだ登録されていません。';
    L.push('【' + ymLabel(period) + 'のまとめ】');
    L.push('収入 ' + yen(s.income) + '、支出（自己負担）' + yen(s.expense) + '、収支 ' + (s.balance < 0 ? '−' : '+') + yen(Math.abs(s.balance)) + '。');
    L.push('支払総額は ' + yen(s.paid) + '（うち会社負担 ' + yen(s.company) + '、立替 ' + yen(s.advance) + '）。競技活動費は ' + yen(s.sport) + '。');
    if (prev.count) { const d = s.expense - prev.expense; L.push('前' + (period.length === 7 ? '月' : '年') + '比: 支出（自己負担）は ' + (d >= 0 ? '+' : '−') + yen(Math.abs(d)) + (prev.expense ? '（' + (d >= 0 ? '+' : '−') + Math.abs(Math.round(d / prev.expense * 100)) + '%）' : '') + '、収入は ' + (s.income - prev.income >= 0 ? '+' : '−') + yen(Math.abs(s.income - prev.income)) + '。'); }
    if (cats.length) L.push('支出の多いカテゴリー: ' + cats.slice(0, 3).map(c => c.name + ' ' + yen(c.total)).join('、') + '。');
    const up = cats.filter(c => pc.get(c.name) && c.total > pc.get(c.name) * 1.5 && c.total - pc.get(c.name) >= 5000).slice(0, 3);
    if (up.length) L.push('前期より大きく増えたカテゴリー: ' + up.map(c => c.name + '（' + yen(pc.get(c.name)) + ' → ' + yen(c.total) + '）').join('、') + '。');
    const big = personal.filter(t => t.kind === 'exp' && (t.date || '').startsWith(period)).sort((a, b) => Calc.eff(b) - Calc.eff(a))[0];
    if (big) L.push('最も大きい支出: ' + fmtDate(big.date) + ' ' + (big.payee || big.cat || '') + ' ' + yenOf(big) + '。');
    if (os.unsettled) L.push('未精算の立替が ' + os.unsettledN + '件・' + yen(os.unsettled) + ' あります。');
    if (os.unpaid) L.push('未入金が ' + os.unpaidN + '件・' + yen(os.unpaid) + ' あります。');
    return L.join('\n');
  },
  copyBox(title, text) {
    const ta = h('textarea', { class: 'inp copy-ta', rows: Math.min(18, Math.max(6, text.split('\n').length + 1)) }); ta.value = text;
    return h('div', { class: 'copy-box' }, ta, btn('コピー', { cls: 'sm', onclick: async () => { try { await navigator.clipboard.writeText(ta.value); toast('コピーしました', 'ok'); } catch (e) { ta.focus(); ta.select(); toast('選択しました。コピーしてください'); } } }));
  },
  mail(kind, ctx) {
    const co = Store.st.settings.company || '';
    let text;
    if (kind === 'settle') {
      const total = sum(ctx.txs, Calc.claimOf);
      text = '件名: 経費精算のお願い（' + ctx.batch.title + '）\n\n' + (co ? co + '\n' : '') + 'ご担当者様\n\nお疲れ様です。\n下記のとおり立替経費の精算をお願いいたします。\n\n■ 申請名: ' + ctx.batch.title + '\n■ 件数: ' + ctx.txs.length + '件\n■ 合計金額: ' + yen(total) + '\n\n【明細】\n' +
        ctx.txs.map(t => '・' + fmtDate(t.date) + ' ' + (t.payee || '') + ' ' + (t.desc || t.cat || '') + ' ' + (Calc.claimOf(t) !== Calc.eff(t) ? yen(Calc.claimOf(t)) + '（支払額 ' + yen(Calc.eff(t)) + ' から自己負担分を除く）' : yenOf(t)) + (t.cur !== 'JPY' ? '（' + money(t.amount, t.cur) + '）' : '')).join('\n') + '\n\n領収書と明細を添付いたします。\nご確認のほど、よろしくお願いいたします。';
    } else {
      const t = ctx.tx;
      text = '件名: ご入金状況の確認のお願い\n\n' + (t.payee || '') + ' ご担当者様\n\nいつもお世話になっております。\n下記の件につきまして、ご入金状況を確認させていただきたくご連絡いたしました。\n\n■ 内容: ' + (t.desc || t.cat || '') + '\n■ 金額: ' + yen(t.jpy) + '\n■ 発生日: ' + fmtDate(t.date) + (t.dueDate ? '\n■ お支払い予定日: ' + fmtDate(t.dueDate) : '') + '\n\n行き違いでご入金済みの場合は、何卒ご容赦ください。\nお手数をおかけしますが、ご確認のほどよろしくお願いいたします。';
    }
    Sheet.open({ title: 'メール文面の下書き', body: h('div', { class: 'stack' }, h('p', { class: 'note', text: 'このアプリからメールは送信されません。内容を確認・修正のうえ、ご自身のメールアプリに貼り付けてください。' }), Assist.copyBox('', text)) });
  },
  prompt(kind) {
    const y = App.year(), txs = Store.txs().filter(t => !SendGuard.isCompanyTx(t)), P = Store.st.misc, S = Store.st.settings; // 会社負担・会社への立替は、外部の AI に渡す集計に入れない
    const s = Calc.summary(txs, P, S.expCats, y), cats = Calc.byCategory(txs.filter(t => Calc.isPersonal(t, P)), 'exp', y), m = Calc.monthly(txs, P, +y);
    const data = '【' + y + '年の集計（単位: 円）】\n収入: ' + s.income + '\n支出（自己負担）: ' + s.expense + '\n支払総額: ' + s.paid + '\n競技活動費: ' + s.sport + '\n\n【カテゴリー別支出】\n' + cats.map(c => c.name + ': ' + c.total + '（自己負担 ' + c.self + '）').join('\n') + '\n\n【月別】\n' + m.map(r => r.m + '月 収入' + r.income + ' / 支出' + r.expense).join('\n');
    const ask = { trend: 'あなたは家計と個人事業の収支に詳しいアドバイザーです。以下は現役アスリート（会社員・副業あり）の年間収支の集計です。支出の傾向、見直せそうな点、来年に向けた資金計画上の注意点を、箇条書きで簡潔に教えてください。', tax: '以下は副業（雑所得として申告予定）を持つ会社員アスリートの年間収支の集計です。確定申告の準備として、一般的に確認しておくべき点や、税理士に相談するときに整理しておくとよい質問のリストを作ってください。税務判断の断定はせず、確認事項として挙げてください。', sponsor: '以下は現役フェンシング選手の年間の競技活動費の集計です。スポンサーや支援者に活動費の使途を報告する文章（300字程度、丁寧な文体）を作ってください。個別の店舗名などは含めず、費目ごとの概要で説明してください。' }[kind];
    return ask + '\n\n' + data;
  },
};
App.views.assist = root => {
  const out = h('div', { class: 'stack' });
  const refresh = () => {
    clear(out);
    const txs = Store.txs();
    out.append(h('p', { class: 'note', text: 'このページの要約・分析・文面はすべてこの端末内で作成しています。財務データが外部のAIサービスへ自動送信されることはありません。' }));
    out.append(section(ymLabel(App.period) + 'の要約', null, Assist.copyBox('', Assist.monthlyText(App.period))));
    const unpaid = txs.filter(t => t.kind === 'inc' && t.payStatus !== 'paid' && t.incType !== 'inkind').sort((a, b) => (a.dueDate || a.date || '').localeCompare(b.dueDate || b.date || ''));
    out.append(section('入金確認メールの下書き', null, unpaid.length ? h('div', { class: 'tx-list' }, unpaid.slice(0, 20).map(t => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: t.payee || '（支払元未入力）' }), h('span', { class: 'tx-sub', text: yen(t.jpy) + (t.dueDate ? ' · 予定日 ' + fmtDate(t.dueDate) : '') })), btn('文面を作成', { cls: 'sm', onclick: () => Assist.mail('unpaid', { tx: t }) })))) : h('p', { class: 'note', text: '未入金の収入はありません。' })));
    out.append(section('経費精算メールの下書き', null, h('p', { class: 'note' }, '「経費精算」画面の各申請にある「メール文面」から作成できます。 ', h('a', { href: '#settle', class: 'link', text: '経費精算を開く' }))));
    const kindSel = sel('pr-kind', [['trend', '支出傾向の分析を依頼する'], ['tax', '確定申告の確認事項を整理してもらう'], ['sponsor', '支援者向けの活動費報告文を作ってもらう']], 'trend');
    const box = h('div'); const drawP = () => clear(box).append(Assist.copyBox('', Assist.prompt(kindSel.value))); kindSel.addEventListener('change', drawP); drawP();
    out.append(section('外部AIに渡す指示文', null, h('p', { class: 'note', text: App.year() + '年の集計値（合計のみ。支払先名・支援者情報と、会社負担・会社への立替は含みません）を使った指示文です。コピーしてご自身で貼り付けた場合にのみ、外部へ渡ります。' }), field('目的', kindSel), box));
  };
  root.append(periodSwitch(refresh), out);
  return refresh;
};

/* ================= 設定 ================= */
/* get: 今の保存内容を返す関数。保存のときは、開いた後にもう一方の端末から届いた変更と合わせる */
function listEditor(title, get, cols, onSave, addLabel) {
  const items = get(), fields = ['name', ...cols.map(c => c.key)], norm = l => l.map(x => typeof x === 'string' ? { name: x } : x), keyOf = x => x._old !== undefined ? x._old : x.name;
  let orig = norm(items).map(x => Object.assign({}, x));
  let rows = items.map(x => Object.assign({}, typeof x === 'string' ? { name: x } : x, { _old: typeof x === 'string' ? x : x.name }));
  const box = h('div', { class: 'list-ed' });
  const draw = () => {
    clear(box);
    rows.forEach((r, i) => box.append(h('div', { class: 'list-ed-row' },
      h('input', { class: 'inp', type: 'text', value: r.name, 'aria-label': title + ' 名称', oninput: e => { r.name = e.target.value; } }),
      cols.map(c => c.type === 'check'
        ? h('label', { class: 'check sm' }, h('input', { type: 'checkbox', checked: !!r[c.key], onchange: e => { r[c.key] = e.target.checked; Drafts.touch(box); } }), h('span', { text: c.label }))
        : (() => { const s = sel('', c.options, r[c.key] || c.options[0][0], { 'aria-label': c.label }); s.addEventListener('change', () => { r[c.key] = s.value; }); return s; })()),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': '削除', onclick: () => { rows.splice(i, 1); draw(); Drafts.touch(box); } }, icon('x', 18)))));
    box.append(h('div', { class: 'btn-row' }, btn(addLabel || '追加', { cls: 'sm', icon: 'plus', onclick: () => { rows.push({ name: '' }); draw(); Drafts.touch(box); const ins = box.querySelectorAll('.list-ed-row input[type=text]'); ins[ins.length - 1].focus(); } }),
      btn('保存', { cls: 'sm primary', onclick: () => { const clean = rows.map(r => Object.assign({}, r, { name: r.name.trim() })).filter(r => r.name), merged = Drafts.mergeList(orig, clean, norm(get()), keyOf, fields);
        Drafts.saved(box); onSave(merged); orig = norm(get()).map(x => Object.assign({}, x)); rows = orig.map(x => Object.assign({}, x, { _old: x.name })); draw(); toast(title + 'を保存しました', 'ok'); } })));
  };
  draw();
  return h('details', { class: 'more' }, h('summary', { text: title + '（' + items.length + '）' }), box);
}
function renameCats(kind, rows) {
  for (const r of rows) if (r._old && r._old !== r.name) for (const t of Store.txs()) if (t.kind === kind && t.cat === r._old) Store.put('tx', Object.assign({}, t, { cat: r.name }));
}
/* iPhone と Mac の同期（js/cloud.js）の設定・状態 */
const csTime = iso => { if (!iso) return 'まだありません'; const d = new Date(iso); return fmtDate(localDate(iso)) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
function cloudSyncSection(refresh) {
  const title = 'iPhone と Mac の同期';
  if (typeof CloudSync === 'undefined') return section(title, null, h('p', { class: 'note', text: '同期機能を読み込めませんでした。この端末のデータはそのまま使えます。' }));
  const cs = CloudSync.status();
  const run = (b, f) => async () => { if (b) b.disabled = true; try { await f(); if (b) Drafts.saved(b); } catch (e) { toast((e && e.message) || '失敗しました', 'err'); } finally { if (b) b.disabled = false; refresh(); } };
  const cfDesc = 'Cloudflare の中継サーバー（AI読み取りと同じ。無料枠）';
  const intro = h('p', { class: 'note', text: '取引・領収書の画像/PDF・各種設定を、' + (cs.backend === 'supabase' ? 'ご自身の Supabase（無料枠）' : 'ご自身の ' + cfDesc) + 'を通じて iPhone と Mac で同じ内容にします。この端末のデータが常に正本で、同期できない間もこれまでどおり使えます。同じデータを両方の端末で変更した場合は、項目ごとに合わせます。同じ項目を違う内容に変えたときは、「両方の端末で直したデータ」であなたが選びます。' });
  // Cloudflare：本人確認（Face ID / Touch ID）→ 初めての端末は、送る内容を確認してから同期を始める
  const cfLogin = async () => {
    if (typeof AI === 'undefined') throw new Error('本人確認の機能を読み込めませんでした');
    if (!AI.loggedIn() && !(await AI.openLogin())) return;
    if (!cs.everSignedIn && !(await confirmDlg('この端末のデータを同期サーバーに送りますか？', { detail: '取引 ' + Store.txs().length + '件・領収書 ' + Store.rcs().length + '件（画像/PDF を含む）と設定を、ご自身の同期サーバー（Cloudflare）に送ります。この端末のデータは消えません。送信には時間がかかるので、Wi-Fi で充電しながら、アプリを開いたままにしてください。', ok: '送って同期を始める' }))) return;
    await CloudSync.signInCf();
    toast('同期を開始しました', 'ok');
  };
  if (!cs.configured) {
    const cu = inp('cs-cf-url', 'url', (typeof AI !== 'undefined' && AI.cfg().proxyUrl) || '', { placeholder: 'https://keihi-ai-proxy.xxxx.workers.dev', inputmode: 'url' });
    const cb = btn('保存', { cls: 'sm primary', id: 'cs-cf-save' });
    cb.onclick = run(cb, () => { CloudSync.configure({ type: 'cf', url: cu.value }); toast('同期先を保存しました。続けて本人確認をしてください', 'ok'); });
    const u = inp('cs-url', 'url', '', { placeholder: 'https://xxxx.supabase.co', inputmode: 'url' });
    const k = inp('cs-key', 'text', '', { placeholder: 'sb_publishable_…（または eyJ… の anon key）' });
    const b = btn('保存', { cls: 'sm primary', id: 'cs-save' });
    b.onclick = run(b, () => { CloudSync.configure({ url: u.value, anonKey: k.value }); toast('同期先を保存しました。続けてメールアドレスでログインしてください', 'ok'); });
    return section(title, null, intro, field('中継サーバーの URL（Cloudflare）', cu, 'AI読み取りと同じ中継サーバーです。手順はリポジトリの docs/cloudflare/SYNC_SETUP.md にあります。'), h('div', { class: 'btn-row' }, cb),
      h('details', { class: 'more', id: 'cs-sb-box' }, h('summary', { text: 'Supabase を使う（予備）' }), field('Supabase の URL', u), field('公開用キー（publishable key）', k, 'Supabase の Project Settings → API Keys に表示されます。公開しても問題のないキーです（データは本人のログインで保護されます）。secret / service_role のキーは入れないでください。'), h('div', { class: 'btn-row' }, b),
      h('p', { class: 'note', text: '準備の手順はリポジトリの docs/supabase/SETUP.md にあります。' })),
      h('p', { class: 'note', text: '設定しなくても、この端末だけでそのまま使えます。' }));
  }
  const kids = [intro];
  if (!cs.signedIn && cs.backend === 'cf') {
    if (cs.needLogin) kids.push(h('div', { class: 'banner err', id: 'cs-relogin' }, h('span', { text: '本人確認の有効期限が切れました。もう一度 Face ID / Touch ID で本人確認してください。未送信の ' + cs.pending + '件はこの端末に保持されています。' })));
    const lb = btn(cs.everSignedIn ? 'Face ID / Touch ID で本人確認' : '本人確認して同期を始める', { cls: 'primary', id: 'cs-cf-login' });
    lb.onclick = run(lb, cfLogin);
    const rg = btn('この端末を登録（初回）', { cls: 'sm', id: 'cs-cf-register' });
    rg.onclick = run(rg, async () => { if (typeof AI !== 'undefined' && (await AI.openRegister())) await cfLogin(); });
    const rb = btn('同期先の設定をやり直す', { cls: 'sm', id: 'cs-reset' });
    rb.onclick = run(rb, async () => { if (await confirmDlg('同期先の設定を削除しますか？', { detail: 'この端末のデータは消えません。同期だけが止まります。', ok: '削除する' })) CloudSync.clearConfig(); });
    kids.push(h('p', { class: 'note', text: '同期先：' + cs.url }), h('div', { class: 'btn-row' }, lb, rg), h('div', { class: 'btn-row' }, rb));
    if (cs.lastError && !cs.needLogin) kids.push(h('p', { class: 'note', id: 'cs-error', text: '前回のエラー: ' + cs.lastError }));
    return section(title, null, ...kids);
  }
  if (!cs.signedIn) {
    if (cs.needLogin) kids.push(h('div', { class: 'banner err', id: 'cs-relogin' }, h('span', { text: 'ログインの有効期限が切れました。もう一度ログインしてください。未送信の ' + cs.pending + '件はこの端末に保持されています。' })));
    const em = inp('cs-email', 'email', cs.pendingEmail || cs.email || '', { placeholder: 'you@example.com', autocomplete: 'email', inputmode: 'email' });
    const send = btn(cs.pendingEmail ? 'コードを再送する' : 'ログイン用のコードを送る', { cls: 'sm' + (cs.pendingEmail ? '' : ' primary'), id: 'cs-send' });
    send.onclick = run(send, async () => { await CloudSync.signInSendCode(em.value); toast('メールにログイン用のコードを送りました', 'ok'); });
    kids.push(field('メールアドレス（iPhone と Mac で同じものを使います）', em), h('div', { class: 'btn-row' }, send));
    if (cs.pendingEmail) {
      const code = inp('cs-code', 'text', '', { inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '6桁の数字', maxlength: 10 });
      const vb = btn('ログイン', { cls: 'sm primary', id: 'cs-verify' });
      vb.onclick = run(vb, async () => { await CloudSync.signInVerify(cs.pendingEmail, code.value); toast('ログインしました。同期を開始します', 'ok'); });
      kids.push(field(cs.pendingEmail + ' に届いたコード', code), h('div', { class: 'btn-row' }, vb));
    }
    const rb = btn('同期先の設定をやり直す', { cls: 'sm', id: 'cs-reset' });
    rb.onclick = run(rb, async () => { if (await confirmDlg('同期先（URL・キー）の設定を削除しますか？', { detail: 'この端末のデータは消えません。同期だけが止まります。', ok: '削除する' })) CloudSync.clearConfig(); });
    kids.push(h('div', { class: 'btn-row' }, rb));
    if (cs.lastError && !cs.needLogin) kids.push(h('p', { class: 'note', id: 'cs-error', text: '前回のエラー: ' + cs.lastError }));
    return section(title, null, ...kids);
  }
  kids.push(h('div', { class: 'stats' },
    stat(cs.backend === 'cf' ? '同期先' : 'ログイン中', cs.backend === 'cf' ? 'Cloudflare' : (cs.email || '—'), cs.backend === 'cf' && cs.usage ? { sub: '使用量 ' + (cs.usage.totalBytes / 1048576).toFixed(1) + 'MB / ' + Math.round(cs.usage.limitBytes / 1048576) + 'MB' } : undefined),
    stat('未送信', cs.pending + '件', { tone: cs.pending ? 'warn' : 'ok' }),
    stat('最終同期', cs.busy ? '同期中…' : csTime(cs.lastSyncAt)),
    stat('競合', cs.conflicts + '件', { tone: cs.conflicts ? 'warn' : '' })));
  if (cs.lastError) kids.push(h('div', { class: 'banner err', id: 'cs-error' }, h('span', { text: cs.lastError })));
  else if (!cs.online) kids.push(h('p', { class: 'note', text: 'オフラインです。通信が回復すると自動で同期します。' }));
  const now = btn('いますぐ同期', { cls: 'sm primary', id: 'cs-now', icon: 'cloud' });
  now.onclick = run(now, async () => { const r = await CloudSync.syncNow(); if (r && r.lastError) toast(r.lastError, 'err'); else toast('同期しました', 'ok'); });
  const out = btn('ログアウト', { cls: 'sm', id: 'cs-signout' });
  out.onclick = run(out, async () => { if (await confirmDlg('ログアウトしますか？', { detail: 'この端末のデータは消えません。未送信の変更は、次にログインしたときに送信します。', ok: 'ログアウト' })) await CloudSync.signOut(); });
  // なくした端末をここから止められるようにする（AI 読み取りの設定と同じ画面。K-48）。Supabase 版には登録端末が無い
  const dev = cs.backend === 'cf' && typeof AI !== 'undefined' ? btn('登録端末の管理', { cls: 'sm', id: 'cs-devices', onclick: () => AI.openDevices() }) : null;
  kids.push(h('div', { class: 'btn-row' }, now, dev, out));
  const cfl = CloudSync.conflicts();
  if (cfl.length) {
    kids.push(h('p', { class: 'note', text: '同じ項目が両方の端末で違う内容に直されていました。いまは新しい方を仮に使っています。「違いを見て選ぶ」で、項目ごとに使う方を選んでください。' }));
    kids.push(h('div', { class: 'tx-list', id: 'cs-conflicts' }, cfl.map(c => h('div', { class: 'tx-row static cs-conflict' }, h('span', { class: 'tx-main' },
      h('span', { class: 'tx-payee', text: Conflicts.title(c.kind, Store.st[c.kind].get(c.rid)) }),
      h('span', { class: 'tx-sub', text: Conflicts.summary(c) + '（' + csTime(c.at) + ' に検出）' })),
    h('span', { class: 'row-acts' }, btn('違いを見て選ぶ', { cls: 'sm primary', id: 'cs-pick-' + c.id, onclick: () => Conflicts.open(c.id) }))))));
  }
  if (CloudSync.logs().length) kids.push(h('div', { class: 'btn-row' }, btn('直しの記録', { cls: 'sm', id: 'cs-logs', onclick: () => Conflicts.openLogs() })));
  return section(title, null, ...kids);
}
App.views.config = root => {
  const out = h('div', { class: 'stack' }), part = Drafts.parts();
  const refresh = async () => {
    const S = Store.st.settings, st = Store.st;
    let usage = null; try { if (navigator.storage && navigator.storage.estimate) usage = await navigator.storage.estimate(); } catch (e) { /* ignore */ }
    const cs = typeof CloudSync !== 'undefined' ? CloudSync.status() : null;
    if (document.activeElement && out.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (Tap.wait(refresh)) return;
    clear(out);
    out.append(section('保存状態', null, h('div', { class: 'stats' },
      stat('保存先', 'この端末', { tone: 'ok' }),
      stat('iPhone と Mac の同期', cs && cs.signedIn ? (cs.pending ? '未送信 ' + cs.pending + '件' : '同期中') : cs && cs.needLogin ? '要ログイン' : '未設定'),
      stat('取引', Store.txs().length + '件'), stat('領収書', Store.rcs().length + '件', { sub: usage && usage.usage != null ? 'この端末の使用量 ' + (usage.usage / 1048576).toFixed(1) + 'MB' : '' })),
      h('p', { class: 'note', text: 'すべてのデータはこの端末のブラウザ内（IndexedDB）に保存され、オフラインでも読み書きできます。' + (cs && cs.signedIn ? '同期を設定しているため、通信できるときに iPhone と Mac の間で自動的にやり取りします。' : 'iPhone と Mac の同期は下の「iPhone と Mac の同期」で設定できます（設定しなくても、この端末だけでそのまま使えます）。') })));
    out.append(section('オフライン利用の準備状況', null,
      h('p', { class: 'note', text: '領収書の撮影・自動読み取りを含め、通信なしで使えるようにするため、このアプリに必要なファイル（画面・OCRエンジン・言語データなど）がこの端末にすべて保存されているかを確認できます。' }),
      h('div', { class: 'btn-row' }, btn('確認する', { cls: 'sm primary', id: 'cf-offline-check', onclick: async () => {
        if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) { toast('この端末ではまだオフライン機能が有効になっていません。ページを再読み込みしてください。', 'err'); return; }
        toast('確認しています…');
        const result = await new Promise(res => {
          const onMsg = e => { if (e.data && e.data.type === 'CACHE_STATUS') { navigator.serviceWorker.removeEventListener('message', onMsg); res(e.data); } };
          navigator.serviceWorker.addEventListener('message', onMsg);
          navigator.serviceWorker.controller.postMessage({ type: 'CHECK_CACHE' });
          setTimeout(() => { navigator.serviceWorker.removeEventListener('message', onMsg); res(null); }, 8000);
        });
        if (!result) { toast('確認に失敗しました（応答がありませんでした）。もう一度お試しください。', 'err'); return; }
        if (!result.missing.length) toast('オフライン利用の準備は完了しています（必要な' + result.total + '件すべてこの端末に保存済み）。領収書の読み取りを含め、通信なしでご利用いただけます。', 'ok');
        else toast(result.missing.length + '/' + result.total + '件のファイルがまだこの端末に保存されていません。通信環境の良い場所でページを再読み込みしてください（' + result.missing.slice(0, 3).join(', ') + (result.missing.length > 3 ? ' 他' : '') + '）', 'err');
      } }))));
    out.append(section('カテゴリーなどのマスタ', null,
      part('expCats', () => listEditor('支出カテゴリー', () => Store.st.settings.expCats, [{ key: 'sport', label: '競技活動費', type: 'check' }], rows => { renameCats('exp', rows); Store.saveSettings({ expCats: rows.map(r => ({ name: r.name, sport: !!r.sport })) }); })),
      part('incCats', () => listEditor('収入カテゴリー', () => Store.st.settings.incCats, [{ key: 'cls', label: '所得の区分', options: INC_CLS }], rows => { renameCats('inc', rows); Store.saveSettings({ incCats: rows.map(r => ({ name: r.name, cls: r.cls || 'misc' })) }); })),
      part('currencies', () => listEditor('通貨', () => Store.st.settings.currencies, [], rows => Store.saveSettings({ currencies: [...new Set(['JPY', ...rows.map(r => r.name.toUpperCase())])] }), '通貨コードを追加')),
      part('methods', () => listEditor('支払い方法', () => Store.st.settings.methods, [], rows => Store.saveSettings({ methods: [...new Set(rows.map(r => r.name))] }))),
      part('projTypes', () => listEditor('プロジェクトの種類', () => Store.st.settings.projTypes, [], rows => Store.saveSettings({ projTypes: [...new Set(rows.map(r => r.name))] }))),
      part('scopes', () => listEditor('管理区分', () => Store.st.settings.scopes, [], rows => Store.saveSettings({ scopes: [...new Set(['個人', ...rows.map(r => r.name)])] }))),
      h('p', { class: 'note', text: 'カテゴリー名を変更すると、登録済みの取引のカテゴリー名も一緒に変わります。「管理区分」が「個人」以外のプロジェクトは個人の収支に含めません。' })));
    if (typeof settleTplSection === 'function') out.append(section('精算書・会計ソフト向けの出力', null, part('tpl', settleTplSection), part('acc', accountMapSection)));
    out.append(part('ticket', () => {
    const tk = S.ticket, f = k => inp('tk-' + k, 'number', tk[k], { min: 0, inputmode: 'numeric' });
    const up = f('unitPrice'), pu = f('perUnit'), be = f('bonusEvery'), bt = f('bonusTickets'), em = f('expiryMonths'), els = [up, pu, be, bt, em], from = els.map(x => x.value);
    return section('応援チケットのルール', null, h('div', { class: 'filter-grid' }, field('1口の金額（円）', up), field('1口あたりの枚数', pu), field('特典: 何口ごとに', be, '0で特典なし'), field('特典: 追加枚数', bt), field('有効期限（月数）', em, '0で期限なし')),
      btn('ルールを保存', { cls: 'sm primary', id: 'tk-save', onclick: () => {
        const v = { unitPrice: num(up.value) || 10000, perUnit: num(pu.value) || 1, bonusEvery: num(be.value), bonusTickets: num(bt.value), expiryMonths: num(em.value) }, p = {};
        Object.keys(v).forEach((k, i) => { if (els[i].value !== from[i]) p[k] = v[k]; from[i] = els[i].value; }); // 直した欄だけを保存する
        Drafts.saved(up); Store.saveSettings({ ticket: Object.assign({}, v, Store.st.settings.ticket, p) }); toast('保存しました', 'ok'); } }),
      h('p', { class: 'note', text: 'ルールは新しく登録する支援の初期値にだけ使われます。登録済みの支援の枚数・期限は変わりません。' }));
    }));
    out.append(part('company', () => { const co = inp('cf-company', 'text', S.company || '', { placeholder: '例: ○○株式会社 人事部' });
    return section('その他', null, field('所属企業名（精算メール文面に使用・任意）', co), btn('保存', { cls: 'sm', onclick: () => { Drafts.saved(co); Store.saveSettings({ company: co.value.trim() }); toast('保存しました', 'ok'); } })); }));
    if (typeof AI !== 'undefined') out.append(part('ai', AI.settingsSection));
    const ocrCfg = Ocr.getOnlineConfig();
    out.append(part('ocr', () => section('領収書の読み取り精度（任意・オンライン高精度OCR）', null,
      h('p', { class: 'note', text: '通常、領収書の読み取りはすべて端末内（Tesseract.js）で行われ、画像が外部に送信されることはありません。文字が不鮮明な領収書向けに、オンライン時だけ高精度なOCRサービス（OCR.space・無料枠）を使うこともできます。ONにして以下にご自身の無料APIキーを設定した場合のみ、オンライン時に画像をそのサービスへ送信します。未設定・オフライン時は自動的に端末内OCRにフォールバックします。' }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'cf-ocr-online', checked: ocrCfg.enabled, onchange: e => { Ocr.setOnlineConfig(e.target.checked, null); toast(e.target.checked ? 'オンライン高精度OCRを有効にしました（画像を送信することに同意したものとして扱います）' : '端末内OCRのみに戻しました', 'ok'); } }),
        h('span', { text: 'オンライン時に高精度なOCRを使う（画像を外部サービスへ送信することに同意します）' })),
      field('OCR.space APIキー', inp('cf-ocr-key', 'text', ocrCfg.apiKey, { placeholder: '無料登録: https://ocr.space/ocrapi', onchange: e => { Ocr.setOnlineConfig(undefined, e.target.value); Drafts.saved(e.target); } })),
      h('div', { class: 'btn-row' }, btn('APIキーを保存', { cls: 'sm', onclick: () => { const k = document.getElementById('cf-ocr-key').value; Ocr.setOnlineConfig(document.getElementById('cf-ocr-online').checked, k); toast('保存しました', 'ok'); } })),
      h('p', { class: 'note', text: 'https://ocr.space/ocrapi で無料のAPIキーを取得できます（登録のみ、クレジットカード不要、月25,000回まで無料）。' }))));
    const ps = Store.persistState && Store.persistState.persisted;
    // 状態（未設定・ログイン前・ログイン中など）が変わったら、入力の途中でも作り直す
    out.append(part('sync:' + (cs ? [cs.configured, cs.signedIn, cs.needLogin, cs.pendingEmail || '', cs.backend].join() : ''), () => cloudSyncSection(refresh)));
    if (typeof Links !== 'undefined') out.append(part('links', Links.mount));
    out.append(section('データの保護', null,
      h('p', { class: 'note', id: 'persist-state', text: ps === true ? 'この端末のデータは、ブラウザに自動削除されないよう保護されています。' : ps === false ? 'ブラウザがデータの保護（自動削除の防止）を許可していません。ホーム画面に追加したアプリから使い、定期的に暗号化バックアップを作成してください。' : 'データの保護状態を確認できませんでした。定期的に暗号化バックアップを作成してください。' })));
    out.append(section('このアプリについて', null, h('p', { class: 'note', text: 'バージョン ' + APP_VERSION + (window.__swInfo && window.__swInfo.build && window.__swInfo.build !== 'dev' ? '（build ' + window.__swInfo.build + '）' : '') + ' / データ形式 v' + SCHEMA_VERSION + (CloudSync.status().signedIn ? '。データはこの端末のブラウザ内と、ご自身の同期サーバーに保存されます。' : '。すべてのデータはこの端末のブラウザ内にのみ保存されます。') }),
      typeof Updater !== 'undefined' ? h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', id: 'upd-check', text: '最新版を確認', onclick: async e => {
        const b = e.currentTarget; b.disabled = true;
        try {
          const r = await Updater.check(true);
          if (!r) toast(navigator.onLine === false ? 'オフラインのため確認できません' : '確認できませんでした', 'warn');
          else if (r.waiting || r.installing) toast('新しい版を準備しています。操作が終わると自動で切り替わります', 'ok');
          else if (r.error || Updater.stuckInfo()) toast('新しい版を準備できませんでした（' + (r.error || Updater.stuckInfo().err) + '）。今の版はそのまま使えます', 'warn');
          else toast('最新版（v' + APP_VERSION + '）です', 'ok');
        } finally { b.disabled = false; }
      } })) : null,
      (() => { const si = typeof Updater !== 'undefined' && Updater.stuckInfo(); return si ? h('p', { class: 'note warn', id: 'upd-stuck', text: '公開中の新しい版（v' + (si.version || '?') + '）をまだ準備できていません（' + si.err + '・' + si.n + '回）。今の版はそのまま使えます。通信できるときに自動で再試行します。' }) : null; })()));
  };
  root.append(out);
  return refresh;
};

/* ================= ごみ箱 ================= */
App.views.trash = root => {
  const out = h('div', { class: 'stack' }), picked = new Set();
  const label = ({ kind, doc }) => kind === 'tx' ? (doc.kind === 'exp' ? '支出' : '収入') + ' ' + fmtDate(doc.date) + ' ' + (doc.payee || '') + ' ' + (Calc.isMissing(doc) ? '円換算未確定' : yen(doc.jpy))
    : kind === 'rc' ? '領収書 ' + (doc.name || '') : ({ trip: '遠征', proj: 'プロジェクト', sup: '支援者', use: 'チケット利用', batch: '精算申請' }[doc._t] || 'データ') + ' ' + (doc.name || doc.title || doc.memo || '');
  const purge = async ({ kind, doc }) => {
    if (kind === 'rc') {
      await Store.deleteImage(doc);
      // 完全に削除した領収書を、取引の領収書一覧から外す（存在しない画像を指したままにしない）
      for (const t of Store.st.tx.values()) if ((t.receiptIds || []).includes(doc.id)) Store.put('tx', Object.assign({}, t, { receiptIds: t.receiptIds.filter(x => x !== doc.id) }));
    }
    Store.hardDelete(kind, doc.id);
  };
  const refresh = () => {
    clear(out);
    const items = Store.trashed();
    if (!items.length) { out.append(empty('ごみ箱は空です', '削除したデータはここに移動し、元に戻すことができます。')); return; }
    // まとめて元に戻す（選んだもの・すべて）
    const key = it => it.kind + ':' + it.doc.id;
    [...picked].forEach(k => { if (!items.some(it => key(it) === k)) picked.delete(k); });
    const restoreMany = list => { list.forEach(it => Store.restore(it.kind, it.doc.id)); picked.clear(); toast(list.length + '件を元に戻しました', 'ok'); refresh(); };
    out.append(h('div', { class: 'pick-bar top', id: 'trash-bar' },
      h('button', { type: 'button', class: 'btn sm', id: 'trash-all', text: picked.size === items.length ? '全解除' : 'すべて選択', onclick: () => { if (picked.size === items.length) picked.clear(); else items.forEach(it => picked.add(key(it))); refresh(); } }),
      h('button', { type: 'button', class: 'btn sm primary', id: 'trash-restore-sel', disabled: !picked.size, text: '選んだ ' + picked.size + '件を元に戻す', onclick: () => restoreMany(items.filter(it => picked.has(key(it)))) }),
      h('button', { type: 'button', class: 'btn sm', id: 'trash-restore-all', text: 'すべて元に戻す（' + items.length + '）', onclick: () => restoreMany(items) })));
    out.append(h('p', { class: 'note', text: 'ごみ箱のデータは集計に含まれません。完全に削除するまで保持されます。' }),
      h('div', { class: 'tx-list' }, items.map(it => h('div', { class: 'tx-row static pick-row' + (picked.has(key(it)) ? ' picked' : '') }, h('input', { type: 'checkbox', class: 'chk', 'aria-label': '選択', checked: picked.has(key(it)), onchange: e => { if (e.target.checked) picked.add(key(it)); else picked.delete(key(it)); refresh(); } }), h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: label(it) }), h('span', { class: 'tx-sub', text: '削除日 ' + fmtDate(localDate(it.doc.del)) })),
        h('span', { class: 'row-acts' }, btn('元に戻す', { cls: 'sm', icon: 'undo', onclick: () => { Store.restore(it.kind, it.doc.id); toast('元に戻しました', 'ok'); } }),
          it.kind === 'misc' && it.doc._t === 'sup' && !(it.doc.privacyErasedAt && String(it.doc.name).startsWith(SupPrivacy.ANON)) ? btn('個人情報を消す', { cls: 'sm danger-text', onclick: () => SupPrivacy.open(it.doc.id) }) : null, // 「完全に削除」だけでは同期サーバーに中身が残る
          btn('完全に削除', { cls: 'sm danger-text', onclick: async () => { if (await confirmDlg('完全に削除しますか？', { detail: 'この操作は取り消せません。', ok: '完全に削除', danger: true })) { await purge(it); } } }))))),
      btn('ごみ箱を空にする', { cls: 'danger-text', id: 'trash-empty', onclick: async () => { if (await confirmDlg('ごみ箱の ' + items.length + '件をすべて完全に削除しますか？', { detail: 'この操作は取り消せません。', ok: 'すべて完全に削除', danger: true })) { for (const it of items) await purge(it); toast('ごみ箱を空にしました'); } } }));
  };
  root.append(out);
  return refresh;
};

/* ================= メニュー（スマホ用） ================= */
const NAV = [
  ['home', 'ホーム', 'home'], ['tx', '取引', 'list'], ['receipts', '領収書', 'receipt'], ['settle', '経費精算', 'building'], ['card', 'カード明細', 'card'], ['trips', '遠征・大会', 'plane'],
  ['projects', 'プロジェクト', 'folder'], ['tickets', '応援チケット', 'ticket'], ['analysis', '分析', 'chart'], ['tax', '確定申告', 'doc'],
  ['import', 'インポート', 'up'], ['export', '出力・バックアップ', 'down'], ['assist', 'AI補助', 'spark'], ['config', '設定', 'gear'], ['trash', 'ごみ箱', 'trash'],
];
App.views.more = root => {
  root.append(h('nav', { class: 'menu-grid', 'aria-label': 'メニュー' }, NAV.slice(3).map(([k, l, ic]) => h('a', { class: 'menu-item', href: '#' + k }, icon(ic, 24), h('span', {}, ...l.split('・').flatMap((w, i, a) => (i < a.length - 1 ? [w + '・', h('wbr')] : [w])))))));
  return () => {};
};
