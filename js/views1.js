/* views1.js — ホーム / 取引 / 領収書 / 精算 / 遠征 / プロジェクト */
'use strict';
const App = { mode: 'month', period: today().slice(0, 7), views: {} };
App.year = () => App.period.slice(0, 4);
const misc = id => (id && Store.st.misc.get(id)) || null;

function periodSwitch(onChange) {
  const el = h('div', { class: 'period' });
  const draw = () => {
    clear(el);
    const step = d => {
      if (App.mode === 'year') App.period = String(+App.period.slice(0, 4) + d);
      else { const dt = new Date(+App.period.slice(0, 4), +App.period.slice(5) - 1 + d, 1); App.period = dt.getFullYear() + '-' + pad2(dt.getMonth() + 1); }
      draw(); onChange();
    };
    el.append(
      seg('period-mode', [['month', '月'], ['year', '年']], App.mode, v => {
        App.mode = v;
        App.period = v === 'year' ? App.period.slice(0, 4) : (App.period.slice(0, 4) === today().slice(0, 4) ? today().slice(0, 7) : App.period.slice(0, 4) + '-01');
        draw(); onChange();
      }),
      h('div', { class: 'period-nav' },
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '前へ', id: 'period-prev', onclick: () => step(-1) }, icon('back')),
        h('span', { class: 'period-label', id: 'period-label', text: ymLabel(App.period) }),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '次へ', id: 'period-next', onclick: () => step(1) }, icon('chev'))));
  };
  draw();
  return el;
}

function txRow(t, opts) {
  const isExp = t.kind === 'exp', trip = misc(t.tripId), proj = misc(t.projId);
  const sub = [t.cat || '未分類', isExp && t.burden !== 'self' ? BURDEN_LABEL[t.burden] : '', trip ? trip.name : '', proj ? proj.name : ''].filter(Boolean).join(' · ');
  const pills = [];
  if (t.conf && Merge.open('tx', t).length) pills.push(pill('要確認：両方の端末で直した内容', 'warn'));
  if (isExp && Calc.isAdv(t)) { const s = (t.settle && t.settle.status) || 'unfiled'; pills.push(pill(SETTLE_LABEL[s], s === 'settled' ? 'ok' : 'warn')); }
  if (!isExp && t.incType === 'inkind') pills.push(pill('現物'));
  if (!isExp && t.payStatus !== 'paid' && t.incType !== 'inkind') pills.push(pill('未入金', 'warn'));
  if (isExp && t.cur !== 'JPY' && Fin.isCard(t) && !(t.billed > 0)) pills.push(pill(t.rateMissing ? 'カード請求額未確定・レート未確定' : 'カード請求額未確定', 'warn'));
  else if (t.rateMissing) pills.push(pill('レート未確定', 'warn'));
  if (isExp && t.refundJpy > 0) pills.push(pill('返金 ' + yen(t.refundJpy)));
  if (isExp && t.bill) pills.push(pill(Billing.STAGE_LABEL[t.bill.stage] || '請求'));
  if (isExp && t.payStatus === 'unpaid') pills.push(pill('未払い' + (t.dueDate ? '・期限 ' + shortDate(t.dueDate) : ''), 'warn'));
  return h('button', { type: 'button', class: 'tx-row', 'data-id': t.id, onclick: () => (opts && opts.onTap ? opts.onTap(t) : openTxForm(t.kind, t)) },
    h('span', { class: 'tx-date', text: shortDate(t.date) }),
    // 店名は2行まで表示し、状態の表示は店名の下にまとめる（右側の金額欄で店名を圧迫しない）
    h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: t.payee || t.desc || (isExp ? '（支払先未入力）' : '（支払元未入力）') }), sub ? h('span', { class: 'tx-sub', text: sub }) : null,
      pills.length || (t.receiptIds || []).length ? h('span', { class: 'tx-pills' }, (t.receiptIds || []).length ? h('span', { class: 'clip', title: '領収書あり' }, icon('receipt', 14)) : null, pills) : null),
    h('span', { class: 'tx-right' }, txAmount(t)));
}
/* 金額の表示: 外貨は外貨の金額も併記。円換算が未確定（レートもカード請求額も無い）なら ¥0 ではなく「円換算未確定」と表示する */
function txAmount(t) {
  const isExp = t.kind === 'exp', fx = t.cur && t.cur !== 'JPY', st = Fin.jpyStatus(t);
  const main = st === 'missing' ? h('span', { class: 'tx-amt unk', text: '円換算未確定' })
    : h('span', { class: 'tx-amt ' + (isExp ? '' : 'pos'), text: (isExp ? '' : '+') + yen(isExp ? Calc.eff(t) : t.jpy) + (st === 'provisional' ? '*' : ''), title: st === 'provisional' ? '暫定の円換算（為替レート）' : '' });
  return [main, fx ? h('span', { class: 'tx-fx', text: !(t.amount > 0) ? t.cur + ' 金額未入力' : money(t.amount, t.cur) + (st === 'provisional' ? ' · 暫定' : st === 'confirmed' || st === 'rate' ? ' · 確定' : '') }) : null];
}
const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '') || (b.created || '').localeCompare(a.created || '');

/* ================= ホーム ================= */
App.views.home = root => {
  const out = h('div', { class: 'stack' }), todoBox = h('div', { class: 'home-todo-wrap' });
  const refresh = () => {
    clear(todoBox).append(HomeTodo.build()); // やること（js/todo.js）
    clear(out);
    const txs = Store.txs(), S = Store.st.settings, P = Store.st.misc;
    const cur = Calc.summary(txs, P, S.expCats, App.period);
    const yr = Calc.summary(txs, P, S.expCats, App.year());
    const os = Calc.outstanding(txs);
    const rcs = Store.rcs(), rcTodo = rcs.filter(r => ['new', 'review'].includes(Receipts.status(r))).length;
    const block = (title, s, id) => h('div', { class: 'hero', id },
      h('div', { class: 'hero-top' }, h('span', { class: 'hero-l', text: title + 'の収支' }), h('span', { class: 'hero-v ' + (s.balance < 0 ? 'neg' : ''), text: (s.balance < 0 ? '−' : '') + yen(Math.abs(s.balance)) })),
      h('div', { class: 'hero-row' }, h('span', {}, h('small', { text: '収入' }), h('b', { class: 'pos', text: yen(s.income) })), h('span', {}, h('small', { text: '支出（自己負担）' }), h('b', { text: yen(s.expense) }))),
      s.nMissing + s.nMissingInc ? h('p', { class: 'hero-note', text: '円換算未確定 ' + (s.nMissing + s.nMissingInc) + '件は含まれていません' }) : null,
      s.nUnpaidExp ? h('p', { class: 'hero-note', id: id + '-unpaid', text: '未払いの請求 ' + yen(s.unpaidExp) + '（' + s.nUnpaidExp + '件）は支払うまで支出に含めません' }) : null);
    if (App.mode === 'month') out.append(block(ymLabel(App.period), cur, 'hero-month'));
    out.append(block(App.year() + '年', yr, 'hero-year'));
    if (yr.salary || yr.inkind) out.append(h('p', { class: 'note', text: '上記の収入に含めていないもの（' + App.year() + '年）: ' + [yr.salary ? '給与 ' + yen(yr.salary) : '', yr.inkind ? '現物支援 ' + yen(yr.inkind) : ''].filter(Boolean).join(' / ') }));
    out.append(section(ymLabel(App.period) + 'の内訳', null, h('div', { class: 'stats' },
      stat('競技活動にかかった費用', yen(cur.sport), { sub: '負担者を問わない総額' }),
      stat('自己負担額', yen(cur.self)),
      stat('会社負担額', yen(cur.company)),
      stat('立替金', yen(cur.advance), { sub: 'この期間に立て替えた額' })), missNote(cur.nMissing, 'home-miss')));
    if (os.overpay) out.append(h('p', { class: 'note warn-note', id: 'home-overpay', text: '精算後の返金などで、受け取った精算額が支払額を ' + yen(os.overpay) + '（' + os.overpayN + '件）上回っています。会社・団体への返金が必要か確認してください。' }));
    out.append(section('現在の残高', null, h('div', { class: 'stats' },
      stat('未精算金額', yen(os.unsettled), { sub: os.unsettledN + '件' + (os.unsettledMiss ? '（うち円換算未確定 ' + os.unsettledMiss + '件）' : ''), tone: os.unsettledN ? 'warn' : '', onclick: () => { location.hash = 'settle'; } }),
      stat('未入金金額', yen(os.unpaid), { sub: os.unpaidN + '件' + (os.unpaidMiss ? '（うち円換算未確定 ' + os.unpaidMiss + '件）' : ''), tone: os.unpaidN ? 'warn' : '', onclick: () => { V.tx.kind = 'inc'; V.tx.status = 'unpaid'; V.tx.range = 'all'; location.hash = 'tx'; } }),
      stat('未登録の領収書', rcTodo + '件', { tone: rcTodo ? 'warn' : '', onclick: () => { V.rc.tab = 'todo'; location.hash = 'receipts'; } }))));
    const recent = [...txs].sort((a, b) => (b.created || '').localeCompare(a.created || '')).slice(0, 6);
    out.append(section('最近の取引', h('a', { href: '#tx', class: 'link', text: 'すべて見る' }), recent.length
      ? h('div', { class: 'tx-list' }, recent.map(t => txRow(t)))
      : empty('まだ取引がありません', '領収書を撮影するか、支出・収入を登録するとここに表示されます。')));
  };
  // いちばん使う「撮影」を最上部に（やることが多い日でも、すぐ撮れるように）
  const quick = h('div', { class: 'quick', id: 'home-quick' },
    h('button', { type: 'button', class: 'quick-main', id: 'q-camera', onclick: () => Receipts.capture(true) }, icon('camera', 26), h('span', { text: '領収書を撮影' })),
    h('button', { type: 'button', class: 'quick-sub', id: 'q-exp', onclick: () => openTxForm('exp') }, icon('exp', 20), h('span', { text: '支出' })),
    h('button', { type: 'button', class: 'quick-sub', id: 'q-inc', onclick: () => openTxForm('inc') }, icon('inc', 20), h('span', { text: '収入' })),
    // カード明細の取り込み（領収書とは別の機能。PDF・スクリーンショット・CSV・テキスト・ChatGPT の回答。v2.13.0）
    h('button', { type: 'button', class: 'quick-card', id: 'q-card', onclick: () => openCardImport() }, icon('card', 20), h('span', { text: 'カード明細取り込み' })));
  root.append(quick, todoBox, periodSwitch(refresh), out);
  return refresh;
};

/* ================= 取引一覧 ================= */
/* ホームの「やること」から開く絞り込み（#tx?f=...）。判定は Calc.txFlag（ホームの件数と同じ定義） */
const TX_SPECIAL = { review: '要確認（カテゴリー・支払先が未入力／未来の日付）', ratemissing: '為替レート未確定', cardbill: 'カード請求額未確定', unpaid: '未入金', billunpaid: '未払いの請求（予納金・遠征費など）', unfiled: '未申請の立替', unsettled: '精算待ちの立替（申請済み・確認中）' };
const V = { tx: { picked: new Set(), selecting: false, special: '', q: '', kind: 'all', range: 'period', cat: '', trip: '', proj: '', burden: '', status: '', from: '', to: '', sort: 'date-desc' }, rc: { tab: 'all', q: '', selecting: false, picked: new Set() }, settle: { tab: 'unfiled', target: 'adv_company', org: '', picked: new Set() } };
/* 検索用の文字列（取引ごとに作ってとっておく。取引が保存し直されると別のオブジェクトになるので自動的に作り直される） */
const hayCache = new WeakMap();
function txHay(t) {
  const trip = misc(t.tripId), proj = misc(t.projId), tn = trip ? trip.name : '', pn = proj ? proj.name : '';
  const c = hayCache.get(t);
  if (c && c.tn === tn && c.pn === pn) return c.hay;
  const hay = norm([t.payee, t.desc, t.memo, t.cat, tn, pn, t.amount, t.jpy, t.date].join(' '));
  hayCache.set(t, { hay, tn, pn });
  return hay;
}
function filterTx(txs, f) {
  const q = norm(f.q), td = today();
  return txs.filter(t => {
    if (f.special && !Calc.txFlag(f.special, t, td)) return false;
    if (f.kind !== 'all' && t.kind !== f.kind) return false;
    // 遠征・プロジェクトで絞り込んだときは、月・年をまたぐ遠征も全体が見えるよう期間で切らない
    const allTime = f.special || f.trip || f.proj;
    if (!allTime && f.range === 'period' && !(t.date || '').startsWith(App.period)) return false;
    if (!allTime && f.range === 'year' && !(t.date || '').startsWith(App.year())) return false;
    if (f.from && (t.date || '') < f.from) return false;
    if (f.to && (t.date || '') > f.to) return false;
    if (f.cat && t.cat !== f.cat) return false;
    if (f.trip && t.tripId !== f.trip) return false;
    if (f.proj && t.projId !== f.proj) return false;
    if (f.burden && t.burden !== f.burden) return false;
    if (f.status === 'unsettled' && !Calc.unsettledOf(t)) return false;
    if (f.status === 'unpaid' && !(t.kind === 'inc' && t.payStatus !== 'paid' && t.incType !== 'inkind')) return false;
    if (f.status === 'review' && (t.tax || 'review') !== 'review') return false;
    if (f.status === 'norc' && (t.receiptIds || []).length) return false;
    if (q && !txHay(t).includes(q)) return false;
    return true;
  }).sort((a, b) => {
    switch (f.sort) {
      case 'date-asc': return -byDateDesc(a, b);
      case 'amt-desc': return (b.jpy || 0) - (a.jpy || 0);
      case 'amt-asc': return (a.jpy || 0) - (b.jpy || 0);
      case 'payee': return (a.payee || '').localeCompare(b.payee || '', 'ja');
      default: return byDateDesc(a, b);
    }
  });
}
App.views.tx = (root, params) => {
  const f = V.tx, S = Store.st.settings;
  // 「やること」から来た場合は、その条件に当てはまる取引だけを全期間から表示する（他の条件は解除）
  const sp = params && params.get('f');
  f.special = TX_SPECIAL[sp] ? sp : '';
  if (f.special) Object.assign(f, { q: '', kind: 'all', cat: '', trip: '', proj: '', burden: '', status: '', from: '', to: '' });
  const out = h('div'), sumEl = h('div', { class: 'list-sum' });
  const re = () => refresh();
  const bind = (el, key, ev) => { el.addEventListener(ev || 'change', () => { f[key] = el.value; re(); }); return el; };
  // 検索は入力が止まってから絞り込む（1文字ごとに数千件を描き直さない）
  let qT = null;
  const q = inp('tx-q', 'search', f.q, { placeholder: '支払先・内容・金額・遠征名で検索', class: 'inp search' });
  q.addEventListener('input', () => { clearTimeout(qT); qT = setTimeout(() => { if (f.q !== q.value) { f.q = q.value; re(); } }, 200); });
  // PC（幅900px以上）は表、スマホはリスト。見えない方は作らない
  const wideMq = window.matchMedia ? window.matchMedia('(min-width:900px)') : null;
  const isWide = () => !!(wideMq && wideMq.matches);
  let lastWide = isWide();
  if (wideMq) { const onMq = () => { if (!root.isConnected) { wideMq.removeEventListener && wideMq.removeEventListener('change', onMq); return; } if (isWide() !== lastWide) re(); }; wideMq.addEventListener ? wideMq.addEventListener('change', onMq) : wideMq.addListener(onMq); }
  const chip = f.special ? h('div', { class: 'filter-chip', id: 'tx-chip' }, h('span', { text: '絞り込み: ' + TX_SPECIAL[f.special] }),
    h('button', { type: 'button', class: 'filter-chip-x', id: 'tx-chip-clear', 'aria-label': '絞り込みを解除', onclick: () => { location.hash = 'tx'; } }, icon('x', 16))) : null;
  const kind = seg('tx-kind', [['all', 'すべて'], ['exp', '支出'], ['inc', '収入']], f.kind, v => { f.kind = v; re(); });
  // 複数選択: 「選択」で切り替え。選んだ取引は絞り込みを変えても残る（表示外の件数も表示）
  const selBtn = h('button', { type: 'button', class: 'btn sm' + (f.selecting ? ' on' : ''), id: 'tx-select', 'aria-pressed': String(f.selecting), text: f.selecting ? '選択をやめる' : '選択', onclick: () => {
    f.selecting = !f.selecting; if (!f.selecting) f.picked.clear();
    selBtn.textContent = f.selecting ? '選択をやめる' : '選択'; selBtn.classList.toggle('on', f.selecting); selBtn.setAttribute('aria-pressed', String(f.selecting)); re();
  } });
  const barBox = h('div', { class: 'bulk-dock' });
  let curList = [];
  const toggle = t => { if (f.picked.has(t.id)) f.picked.delete(t.id); else f.picked.add(t.id); const c = document.getElementById('pk-' + t.id); if (c) c.checked = f.picked.has(t.id); const r = c && c.closest('.pick-row, tr'); if (r) r.classList.toggle('picked', f.picked.has(t.id)); drawBar(); };
  let bar = null;
  const drawBar = () => { if (bar) bar.redraw(); };
  const pickRow = t => h('div', { class: 'pick-row' + (f.picked.has(t.id) ? ' picked' : '') },
    h('input', { type: 'checkbox', class: 'chk', id: 'pk-' + t.id, 'aria-label': (t.payee || '取引') + 'を選択', checked: f.picked.has(t.id), onchange: () => toggle(t) }), txRow(t, { onTap: toggle }));
  const cats = [...new Set([...S.expCats, ...S.incCats].map(c => c.name))];
  const filters = h('details', { class: 'filters', open: !!(f.cat || f.trip || f.proj || f.burden || f.status || f.from || f.to) },
    h('summary', { text: '絞り込み・並べ替え' }),
    h('div', { class: 'filter-grid' },
      field('期間', bind(sel('tx-range', [['period', '選択中の月/年'], ['year', '選択中の年'], ['all', '全期間']], f.range), 'range')),
      field('開始日', bind(inp('tx-from', 'date', f.from), 'from')), field('終了日', bind(inp('tx-to', 'date', f.to), 'to')),
      field('カテゴリー', bind(sel('tx-cat', [['', 'すべて'], ...cats], f.cat), 'cat')),
      field('大会・遠征', bind(sel('tx-trip', [['', 'すべて'], ...Store.all('trip').map(t => [t.id, t.name])], f.trip), 'trip')),
      field('プロジェクト', bind(sel('tx-proj', [['', 'すべて'], ...Store.all('proj').map(t => [t.id, t.name])], f.proj), 'proj')),
      field('負担区分', bind(sel('tx-burden', [['', 'すべて'], ...BURDENS], f.burden), 'burden')),
      field('状態', bind(sel('tx-status', [['', 'すべて'], ['unsettled', '未精算'], ['unpaid', '未入金'], ['review', '申告区分が要確認'], ['norc', '領収書なし']], f.status), 'status')),
      field('並べ替え', bind(sel('tx-sort', [['date-desc', '日付が新しい順'], ['date-asc', '日付が古い順'], ['amt-desc', '金額が大きい順'], ['amt-asc', '金額が小さい順'], ['payee', '支払先順']], f.sort), 'sort'))),
    h('button', { type: 'button', class: 'btn sm', id: 'tx-clear', text: '条件をクリア', onclick: () => { Object.assign(f, { q: '', kind: 'all', range: 'period', cat: '', trip: '', proj: '', burden: '', status: '', from: '', to: '', sort: 'date-desc' }); if (f.special) location.hash = 'tx'; else route(true); } }));
  const refresh = () => {
    const list = filterTx(Store.txs(), f); curList = list;
    [...f.picked].forEach(id => { const t = Store.st.tx.get(id); if (!t || t.del) f.picked.delete(id); });
    clear(barBox); bar = null;
    if (f.selecting) { bar = Bulk.bar({ picked: f.picked, visible: () => curList, all: () => Store.txs(), onChange: () => re(), id: 'tx-bulk' }); barBox.append(bar); }
    const inc = sum(list.filter(t => t.kind === 'inc'), t => t.jpy), exp = sum(list.filter(t => t.kind === 'exp'), Calc.eff);
    const nMiss = list.filter(t => Fin.jpyStatus(t) === 'missing').length;
    clear(sumEl).append((f.trip || f.proj) && !f.special ? h('span', { id: 'tx-sum-all', text: '全期間' }) : null, h('span', { text: list.length + '件' }), h('span', { text: '収入 ' + yen(inc) }), h('span', { text: '支払額 ' + yen(exp) }), nMiss ? h('span', { class: 'warn', id: 'tx-sum-miss', text: '円換算未確定 ' + nMiss + '件（金額に含まない）' }) : null);
    clear(out);
    if (!list.length) { out.append(empty(f.special ? '該当する取引はありません' : '該当する取引がありません', f.special ? 'この項目はすべて対応済みです。' : Store.txs().length ? '検索条件や期間を変えてみてください。' : '右下の「＋」から最初の取引を登録できます。')); return; }
    // PC: 表、スマホ: リスト（CSSで切替。見えない方は作らない。どちらも先頭から少しずつ描画する）
    lastWide = isWide();
    if (!lastWide) {
      const box = h('div', { class: 'tx-list only-narrow' });
      out.append(box); const more = lazyList(box, list, f.selecting ? pickRow : t => txRow(t), { first: 100, step: 100, max: 400, id: 'tx-more' }); if (more) out.append(more);
      if (list.length > 400) out.append(h('p', { class: 'note only-narrow', text: '先頭400件を表示しています。条件を絞り込んでください。' }));
      return;
    }
    const tbody = h('tbody');
    out.append(h('div', { class: 'table-wrap only-wide' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, (f.selecting ? [''] : []).concat(['日付', '支払先・内容', '金額', '円換算', '自己負担', 'カテゴリー', '遠征/プロジェクト', '負担区分', '状態']).map((x, i) => { const k = i - (f.selecting ? 1 : 0); return h('th', { class: k >= 2 && k <= 4 ? 'num' : '', text: x }); }))),
      tbody)));
    const more = lazyList(tbody, list, t => {
        const isExp = t.kind === 'exp', trip = misc(t.tripId), proj = misc(t.projId);
        const state = isExp ? (Calc.isAdv(t) ? SETTLE_LABEL[(t.settle && t.settle.status) || 'unfiled'] : '') : (t.incType === 'inkind' ? '現物' : t.payStatus === 'paid' ? '入金済み' : '未入金');
        const open = () => (f.selecting ? toggle(t) : openTxForm(t.kind, t));
        return h('tr', { tabindex: 0, 'data-id': t.id, class: f.selecting && f.picked.has(t.id) ? 'picked' : '', onclick: e => { if (e.target.tagName !== 'INPUT') open(); }, onkeydown: e => { if (e.key === 'Enter') open(); } },
          f.selecting ? h('td', {}, h('input', { type: 'checkbox', class: 'chk', id: 'pk-' + t.id, 'aria-label': '選択', checked: f.picked.has(t.id), onchange: () => toggle(t) })) : null,
          h('td', { text: fmtDate(t.date) }),
          // 金額の列が右端で隠れないよう、支払先と内容は1列にまとめて折り返す（Mac の幅でも金額が見える）
          h('td', { class: 'td-payee', title: [t.payee, t.desc].filter(Boolean).join(' / ') }, isExp ? null : pill('収入', 'ok'), h('span', { text: t.payee || '' }), t.desc ? h('small', { text: t.desc }) : null),
          h('td', { class: 'num', text: money(t.amount, t.cur) }), Fin.jpyStatus(t) === 'missing' ? h('td', { class: 'num warn', text: '円換算未確定' }) : h('td', { class: 'num', text: yen(isExp ? Calc.eff(t) : t.jpy) + (Fin.jpyStatus(t) === 'provisional' ? '*' : '') }), h('td', { class: 'num', text: isExp ? (Calc.isMissing(t) ? '未確定' : yen(Calc.selfOf(t))) : '' }),
          h('td', { class: 'td-clip', text: t.cat || '' }),
          h('td', { class: 'td-clip', text: [trip && trip.name, proj && proj.name].filter(Boolean).join(' / ') }), h('td', { text: isExp ? BURDEN_LABEL[t.burden] || '' : '' }), h('td', { text: state }));
    }, { first: 100, step: 150, max: 1000, id: 'tx-more' });
    if (more) out.append(more);
    if (list.length > 1000) out.append(h('p', { class: 'note', text: '先頭1000件を表示しています。条件を絞り込んでください。' }));
  };
  root.append(...[h('div', { class: 'toolbar' }, q, kind, selBtn), chip, f.special ? null : periodSwitch(re), filters, sumEl, out, barBox].filter(Boolean));
  return refresh;
};

/* ================= 領収書 ================= */
const RC_TABS = [['all', 'すべて'], ['todo', '未登録'], ['new', '未処理'], ['review', '確認待ち'], ['done', '登録済み'], ['wait', '精算待ち'], ['settled', '精算済み'], ['keep', '保管のみ']];
App.views.receipts = (root, params) => {
  const f = V.rc, out = h('div'), tabs = h('div', { class: 'tabs', role: 'tablist' }), aiBox = h('div', { id: 'ai-box' });
  const pt = params && params.get('tab'); // 例: #receipts?tab=todo（ホームの「やること」から）
  if (pt && RC_TABS.some(x => x[0] === pt)) f.tab = pt;
  const q = inp('rc-q', 'search', f.q, { placeholder: '店舗名・読み取りテキストで検索', class: 'inp search' });
  let qT = null, shown = 0, shownKey = '';
  q.addEventListener('input', () => { clearTimeout(qT); qT = setTimeout(() => { if (f.q !== q.value) { f.q = q.value; refresh(); } }, 200); });
  // 複数選択（取引一覧と同じ操作: 「選択」→ タップで選択 → 下のバーでまとめて操作）
  const barBox = h('div', { class: 'bulk-dock' }); let bar = null, curList = [];
  const selBtn = h('button', { type: 'button', class: 'btn sm' + (f.selecting ? ' on' : ''), id: 'rc-select', 'aria-pressed': String(f.selecting), text: f.selecting ? '選択をやめる' : '選択', onclick: () => {
    f.selecting = !f.selecting; if (!f.selecting) f.picked.clear();
    selBtn.textContent = f.selecting ? '選択をやめる' : '選択'; selBtn.classList.toggle('on', f.selecting); selBtn.setAttribute('aria-pressed', String(f.selecting)); refresh();
  } });
  const toggle = r => { if (f.picked.has(r.id)) f.picked.delete(r.id); else f.picked.add(r.id); const c = document.getElementById('rpk-' + r.id); if (c) { c.checked = f.picked.has(r.id); c.closest('.rc-card').classList.toggle('picked', c.checked); } if (bar) bar.redraw(); };
  const refresh = () => {
    const rcs = Store.rcs().map(r => ({ r, s: Receipts.status(r), t: r.txId && Store.st.tx.get(r.txId) })).sort((a, b) => (b.r.created || '').localeCompare(a.r.created || ''));
    [...f.picked].forEach(id => { const r = Store.st.rc.get(id); if (!r || r.del) f.picked.delete(id); });
    if (typeof AI !== 'undefined') { clear(aiBox); const a = AI.receiptActions(); if (a) aiBox.append(a); }
    const cnt = k => rcs.filter(x => k === 'all' || (k === 'todo' ? ['new', 'review'].includes(x.s) : x.s === k)).length;
    clear(tabs);
    for (const [k, l] of RC_TABS)
      tabs.append(h('button', { type: 'button', role: 'tab', 'aria-selected': String(f.tab === k), class: f.tab === k ? 'on' : '', onclick: () => { f.tab = k; refresh(); } }, l, h('small', { text: String(cnt(k)) })));
    const qq = norm(f.q);
    const list = rcs.filter(x => (f.tab === 'all' || (f.tab === 'todo' ? ['new', 'review'].includes(x.s) : x.s === f.tab))
      && (!qq || norm([x.r.name, x.r.ocr && x.r.ocr.text, x.t && x.t.payee, x.t && x.t.jpy].join(' ')).includes(qq)));
    curList = list.map(x => x.r);
    clear(barBox); bar = null;
    if (f.selecting) {
      bar = Bulk.bar({ picked: f.picked, visible: () => curList, all: () => Store.rcs(), allLabel: 'すべての領収書を選択', unit: '枚', id: 'rc-bulk', onChange: () => refresh(),
        summary: ids => { const sel = ids.map(id => Store.st.rc.get(id)).filter(Boolean), reg = sel.filter(r => r.txId).length; return h('span', { text: '未登録 ' + (sel.length - reg) + '枚・登録済み ' + reg + '枚' }); },
        actions: ids => Bulk.rcActions(ids, { onDone: refresh }) });
      barBox.append(bar);
    }
    clear(out);
    if (!list.length) { out.append(empty(rcs.length ? '該当する領収書がありません' : '領収書はまだありません', rcs.length ? '' : '撮影すると画像が保存されます。AI（Claude・ChatGPT）でまとめて読み取るか、手入力で登録できます。')); return; }
    // 先頭60件だけ描画し、残りはスクロールに合わせて60件ずつ追加する（サムネイルも画面に近づいてから読み込む）
    // データ更新で描き直すときは、すでに表示していた件数までは描く（スクロール位置が飛ばないように）
    const key = f.tab + '|' + f.q; if (key !== shownKey) { shownKey = key; shown = 0; }
    const grid = h('div', { class: 'rc-grid' }), sg = SendGuard.index();
    out.append(grid);
    const more = lazyList(grid, list, ({ r, s, t }, i) => {
      if (i >= shown) shown = i + 1;
      const fl = (r.ocr && r.ocr.fields) || {};
      const title = t ? (t.payee || t.desc || '（支払先未入力）') : (fl.payee || r.name || '領収書');
      const amount = t ? yenOf(t) : (fl.amount != null ? money(fl.amount, fl.cur || 'JPY') : '金額未読取');
      const date = t ? t.date : fl.date;
      return h('div', { class: 'rc-card' + (f.selecting && f.picked.has(r.id) ? ' picked' : ''), 'data-id': r.id },
        f.selecting ? h('input', { type: 'checkbox', class: 'chk rc-chk', id: 'rpk-' + r.id, 'aria-label': title + 'を選択', checked: f.picked.has(r.id), onchange: () => toggle(r) }) : null,
        h('button', { type: 'button', class: 'rc-card-main', onclick: () => f.selecting ? toggle(r) : t && !t.del ? openTxForm(t.kind, t) : openTxForm('exp', null, { fromReceipt: r }) },
          Receipts.thumb(r, 'lg'),
          h('span', { class: 'rc-info' }, h('span', { class: 'rc-title', text: title }), h('span', { class: 'rc-amt', text: amount }), h('span', { class: 'rc-date', text: date ? fmtDate(date) : '日付未読取' }),
            pill(RC_STATUS[s], s === 'new' || s === 'review' || s === 'wait' ? 'warn' : s === 'keep' ? '' : 'ok'),
            r.ocrErr && !r.ocr ? pill('読み取り失敗', 'warn') : null, sg(r) === 'company' ? pill('会社・AIへ送らない', '') : null)),
        h('div', { class: 'rc-card-acts' },
          h('button', { type: 'button', class: 'link', text: '画像', onclick: () => Receipts.view(r) }),
          !r.ocr && r.ocrErr ? h('button', { type: 'button', class: 'link', text: '再読み取り', title: r.ocrErr || '', onclick: async () => { toast('読み取り直しています…'); await Receipts.runOcr(r.id, { device: true }); toast('完了しました', 'ok'); refresh(); } }) : null,
          !t || t.del ? h('button', { type: 'button', class: 'link danger-text', text: '削除', onclick: async () => { if (await confirmDlg('この領収書を削除しますか？', { detail: 'ごみ箱に移動します。', ok: '削除', danger: true })) { Store.trash('rc', r.id); toast('ごみ箱に移動しました'); } } }) : null));
    }, { first: Math.max(60, shown), step: 60, id: 'rc-more' });
    if (more) out.append(more);
  };
  root.append(h('div', { class: 'toolbar' },
    btn('撮影', { icon: 'camera', cls: 'primary', id: 'rc-camera', onclick: () => Receipts.capture(true) }),
    btn('写真・PDF', { icon: 'image', id: 'rc-file', onclick: () => Receipts.capture(false) }),
    btn('貼り付け', { icon: 'copy', id: 'rc-paste', onclick: () => Receipts.paste() }),
    typeof AI !== 'undefined' && !AI.deviceOcrAuto() ? null : btn('端末内OCRで再読み取り', { icon: 'spark', cls: 'sm', id: 'rc-retry-all', onclick: async () => {
      const targets = Store.rcs().filter(r => !r.ocr && !r.txId);
      if (!targets.length) { toast('未処理の領収書はありません', 'ok'); return; }
      if (!(await confirmDlg(targets.length + '件の未処理の領収書を読み取り直しますか？', { detail: '通信環境・端末の状態が改善していれば読み取れる場合があります。', ok: '読み取る' }))) return;
      toast(targets.length + '件を読み取っています…');
      for (const r of targets) await Receipts.runOcr(r.id, { device: true });
      toast('読み取りが完了しました', 'ok');
      refresh();
    } }),
    selBtn, q), aiBox, tabs, out, barBox);
  return refresh;
};

/* ================= 会社への経費精算 ================= */
function settleRows(txs) {
  const org = txs.some(t => t.claimTo); // 精算先を使っていない人の Excel は列を増やさない
  return txs.map(t => { const trip = misc(t.tripId); return Object.assign(org ? { '精算先': t.claimTo || '' } : {}, { '利用日': t.date, '支払先': t.payee || '', '内容': t.desc || '', 'カテゴリー': t.cat || '', '大会・遠征': trip ? trip.name : '', '通貨': t.cur, '金額': t.amount, '為替レート': t.cur === 'JPY' ? '' : t.rate, '日本円換算額': Calc.isMissing(t) ? '' : t.jpy, 'カード請求額': t.billed || '', '精算対象額(円)': Calc.isMissing(t) ? '円換算未確定' : Calc.claimOf(t), '円換算の状態': Fin.JPY_STATUS_LABEL[Fin.jpyStatus(t)], '支払い方法': t.method || '', '領収書': (t.receiptIds || []).length ? 'あり' : 'なし', '精算状況': SETTLE_LABEL[(t.settle && t.settle.status) || 'unfiled'], '精算日': (t.settle && t.settle.date) || '', 'メモ': t.memo || '' }); });
}
/* 申請のうち、すでに受け取った合計（一部だけ精算されたとき。残りは未精算のまま） */
const batchGot = b => sum(b.got || [], g => +g.amount || 0);
const batchTxs = b => b.txIds.map(id => Store.st.tx.get(id)).filter(t => t && !t.del);
const batchLeft = b => Math.max(0, sum(batchTxs(b), Calc.claimOf) - batchGot(b));
function applyBatch(batch, patch) {
  const b = Store.put('misc', Object.assign({}, batch, patch));
  const txs = batchTxs(b);
  const shares = b.status === 'settled' ? Calc.prorate(txs, b.amount != null ? b.amount : sum(txs, Calc.claimOf)) : [], got = b.status !== 'settled' && batchGot(b) ? Calc.prorate(txs, batchGot(b)) : [];
  txs.forEach((t, i) => Store.put('tx', Object.assign({}, t, { settle: Object.assign({ status: b.status, batchId: b.id, date: b.status === 'settled' ? b.settledDate : null, amount: b.status === 'settled' ? shares[i] : null }, got[i] > 0 ? { got: got[i] } : {}, Calc.isNetClaim(t) ? { net: true } : {}) })));
  return b;
}
function openSettleDone(batch) {
  const txs = batchTxs(batch), total = sum(txs, Calc.claimOf), got = batchGot(batch), left = batchLeft(batch); // ごみ箱に入れた支出は含めない
  const d = inp('sd-date', 'date', today()), a = inp('sd-amt', 'text', left, { inputmode: 'numeric' });
  // 申請額より少ないとき：残りを後で受け取るのか、受け取らない（差額は自己負担）のかを本人が選ぶ。選ぶまで記録しない
  const rest = seg('sd-rest', [['later', '残りは後で受け取る'], ['self', '差額は自己負担']], '', () => {}), restNote = h('small', { class: 'note' }), restBox = h('div', { class: 'field', id: 'sd-rest-box', hidden: true }, h('span', { class: 'field-label', text: '残りの金額' }), restNote, rest);
  const short = () => (String(a.value).trim() === '' ? 0 : Math.max(0, left - num(a.value)));
  const upd = () => { restBox.hidden = !short(); restNote.textContent = '申請額より ' + yen(short()) + ' 少ない金額です'; }; a.addEventListener('input', upd);
  const save = () => {
    const v = String(a.value).trim() === '' ? null : num(a.value), date = d.value || today(); // 空欄は「残り全部」（0円扱いにしない）
    if (short() && !rest.value) { toast('残りを後で受け取るか、差額を自己負担にするかを選んでください', 'err'); return; }
    if (short() && rest.value === 'later') {
      if (!(v > 0)) { toast('受け取った金額を入力してください', 'err'); return; }
      applyBatch(batch, { got: (batch.got || []).concat([{ date, amount: v }]) }); s.close(); toast('一部の受け取りを記録しました（残り ' + yen(short()) + '）', 'ok'); return;
    }
    applyBatch(batch, { status: 'settled', settledDate: date, amount: v == null ? (got ? total : null) : got + v }); s.close(); toast('精算済みにしました', 'ok');
  };
  const s = Sheet.open({ title: '精算済みにする', body: h('div', { class: 'form' }, h('p', { class: 'note', text: batch.title + '（' + txs.length + '件・申請額 ' + yen(total) + (got ? '・受け取り済み ' + yen(got) + '・残り ' + yen(left) : '') + '）' }), field('精算日', d), field(got ? '今回受け取った金額（円）' : '精算された金額（円）', a), restBox),
    footer: h('button', { type: 'button', class: 'btn primary big', id: 'sd-ok', text: '記録する', onclick: save }) });
}
App.views.settle = root => {
  const f = V.settle, out = h('div', { class: 'stack' });
  const refresh = () => {
    clear(out);
    const all = Store.txs().filter(t => t.kind === 'exp' && Calc.isAdv(t));
    // その他団体への立替は、精算先（団体名）で絞れる。名前を入れていなければ、いままでと同じ1つの一覧
    const orgs = f.target === 'adv_other' ? Calc.claimOrgs(all) : [], NONE = '\u0000';
    if (f.org && f.org !== NONE && !orgs.includes(f.org) || f.target !== 'adv_other') f.org = '';
    const inOrg = v => !f.org || (v || NONE) === f.org;
    const mine = all.filter(t => t.burden === f.target && inOrg(t.claimTo));
    if (orgs.length) out.append(h('div', { class: 'btn-row', id: 'settle-orgs' }, [['', 'すべての精算先'], ...orgs.map(o => [o, o]), [NONE, '精算先なし']].map(([k, l]) => h('button', { type: 'button', class: 'btn sm' + (f.org === k ? ' primary' : ''), 'aria-pressed': String(f.org === k), text: l, onclick: () => { f.org = k; f.picked.clear(); refresh(); } }))));
    const st = t => (t.settle && t.settle.status) || 'unfiled';
    const tot = (k, f) => sum(mine.filter(t => st(t) === k && !Calc.isMissing(t)), f || Calc.claimOf);
    out.append(h('div', { class: 'stats' },
      stat('未精算金額', yen(sum(mine, Calc.unsettledOf)), { tone: 'warn', sub: '未申請＋申請済み＋確認中' }),
      stat('未申請', yen(tot('unfiled'))), stat('申請済み', yen(tot('filed', Calc.unsettledOf))), stat('確認中', yen(tot('checking', Calc.unsettledOf)))),
      missNote(mine.filter(t => st(t) !== 'settled' && Calc.isMissing(t)).length, 'settle-miss'),
      (own => own ? h('p', { class: 'note', id: 'settle-own', text: '最終的な自己負担額 ' + yen(own) + ' は、申請する金額から除いています。' }) : null)(sum(mine.filter(t => st(t) !== 'settled'), t => Calc.eff(t) - Calc.claimOf(t))));
    const tabs = h('div', { class: 'tabs' }, SETTLE.map(([k, l]) => h('button', { type: 'button', class: f.tab === k ? 'on' : '', onclick: () => { f.tab = k; f.picked.clear(); refresh(); } }, l, h('small', { text: String(mine.filter(t => st(t) === k).length) }))));
    out.append(tabs);
    const list = mine.filter(t => st(t) === f.tab).sort(byDateDesc);
    if (f.tab === 'unfiled') {
      [...f.picked].forEach(id => { if (!list.find(t => t.id === id)) f.picked.delete(id); });
      const bar = h('div', { class: 'pick-bar' });
      const drawBar = () => {
        let picked = list.filter(t => f.picked.has(t.id));
        clear(bar).append(
          h('button', { type: 'button', class: 'btn sm', id: 'pick-all', text: f.picked.size === list.length && list.length ? '選択解除' : 'すべて選択', onclick: () => { if (f.picked.size === list.length) f.picked.clear(); else list.forEach(t => f.picked.add(t.id)); refresh(); } }),
          h('span', { class: 'pick-sum', text: !picked.length ? '立替を選んでください' : picked.length + '件 ' + yen(sum(picked, Calc.claimOf)) + (picked.some(Calc.isMissing) ? '（円換算未確定 ' + picked.filter(Calc.isMissing).length + '件を除く）' : '') }),
          h('button', { type: 'button', class: 'btn primary', id: 'pick-file', disabled: !picked.length, text: 'まとめて申請済みにする', onclick: async () => {
            const to = [...new Set(picked.map(t => t.claimTo || ''))];
            if (to.length > 1) { toast('精算先が違う立替が混ざっています。上のボタンで精算先を選び、団体ごとに申請してください', 'err'); return; }
            // 円換算が未確定の支出は金額が分からないため申請に含めない（0円で申請しない）
            const miss = picked.filter(Calc.isMissing);
            if (miss.length) {
              const ok = await confirmDlg('円換算が未確定の ' + miss.length + '件は申請に含めません', { detail: '金額（円）が決まっていないため、0円で申請しないように除きます。「まとめて操作」→「為替レートを取得」か、カード明細の取り込みで円の金額を確定してから申請してください。', ok: miss.length === picked.length ? 'わかった' : '残りの ' + (picked.length - miss.length) + '件を申請する' });
              if (!ok || miss.length === picked.length) return;
              picked = picked.filter(t => !Calc.isMissing(t));
            }
            const title = inp('bt-title', 'text', today().slice(0, 7) + ' 経費精算' + (to[0] ? '（' + to[0] + '）' : '')), d = inp('bt-date', 'date', today());
            const s = Sheet.open({ title: '精算申請をまとめる', body: h('div', { class: 'form' }, h('p', { class: 'note', text: picked.length + '件・' + yen(sum(picked, Calc.claimOf)) + ' を1つの申請として記録します。' }), field('申請名', title), field('申請日', d)),
              footer: h('button', { type: 'button', class: 'btn primary big', id: 'bt-ok', text: '申請済みとして記録', onclick: () => {
                applyBatch(Object.assign({ id: uid('b'), _t: 'batch', title: title.value || '経費精算', target: f.target, txIds: picked.map(t => t.id), filedDate: d.value || today() }, to[0] ? { claimTo: to[0] } : {}), { status: 'filed' });
                f.picked.clear(); s.close(); f.tab = 'filed'; toast('申請済みにしました', 'ok');
              } }) });
          } }),
          h('button', { type: 'button', class: 'btn sm', id: 'settle-bulk', disabled: !picked.length, text: 'まとめて操作', onclick: () => Bulk.openActions(picked.map(t => t.id), { onDone: refresh }) }));
      };
      drawBar();
      out.append(list.length ? h('div', { class: 'tx-list' }, list.map(t => h('div', { class: 'pick-row' },
        h('input', { type: 'checkbox', class: 'chk', id: 'pick-' + t.id, 'aria-label': '選択', checked: f.picked.has(t.id), onchange: e => { if (e.target.checked) f.picked.add(t.id); else f.picked.delete(t.id); drawBar(); } }), txRow(t))))
        : empty('未申請の立替はありません', '負担区分を「会社への立替」にした支出がここに並びます。'), list.length ? bar : null);
    } else {
      const batches = Store.all('batch').filter(b => b.target === f.target && inOrg(b.claimTo) && b.status === f.tab).sort((a, b) => (b.filedDate || '').localeCompare(a.filedDate || ''));
      const inBatch = new Set(batches.flatMap(b => b.txIds));
      for (const b of batches) {
        const txs = batchTxs(b);
        out.append(h('div', { class: 'card batch', 'data-id': b.id },
          h('div', { class: 'card-head' }, h('div', {}, h('b', { text: b.title }), h('small', { text: ' 申請日 ' + fmtDate(b.filedDate) + (b.settledDate ? ' / 精算日 ' + fmtDate(b.settledDate) : '') })),
            h('span', { class: 'card-amt', text: yen(b.status === 'settled' && b.amount != null ? b.amount : sum(txs, Calc.claimOf)) })),
          b.status !== 'settled' && batchGot(b) ? h('small', { class: 'warn-note batch-got', text: '受け取り済み ' + yen(batchGot(b)) + '（' + (b.got || []).map(g => fmtDate(g.date) + ' ' + yen(g.amount)).join('、') + '）・残り ' + yen(batchLeft(b)) }) : null,
          h('div', { class: 'card-acts' },
            b.status === 'filed' ? btn('確認中にする', { cls: 'sm', onclick: () => applyBatch(b, { status: 'checking' }) }) : null,
            b.status !== 'settled' ? btn(batchGot(b) ? '受け取りを記録' : '精算済みにする', { cls: 'sm primary', onclick: () => openSettleDone(b) }) : null,
            btn('まとめて操作', { cls: 'sm', id: 'batch-bulk-' + b.id, onclick: () => Bulk.openActions(txs.map(t => t.id), { onDone: refresh }) }),
            btn('Excel', { cls: 'sm', icon: 'down', onclick: () => IO.saveXlsx('精算_' + b.title + '.xlsx', { '精算明細': settleRows(txs) }) }),
            btn('CSV', { cls: 'sm', icon: 'down', onclick: () => IO.saveCsv('精算_' + b.title + '.csv', settleRows(txs)) }),
            btn('メール文面', { cls: 'sm', onclick: () => Assist.mail('settle', { batch: b, txs }) }),
            btn('精算書', { cls: 'sm', icon: 'doc', onclick: () => openSettleExport({ scope: 'batch', id: b.id }) }),
            btn('申請を取り消す', { cls: 'sm danger-text', onclick: async () => { if (await confirmDlg('この申請を取り消して、すべて「未申請」に戻しますか？', { detail: batchGot(b) ? '受け取り済み ' + yen(batchGot(b)) + ' の記録も消えます。' : '', ok: '未申請に戻す' })) { txs.forEach(t => Store.put('tx', Object.assign({}, t, { settle: { status: 'unfiled' } }))); Store.trash('misc', b.id); } } })),
          h('details', {}, h('summary', { text: txs.length + '件の明細' }), h('div', { class: 'tx-list' }, txs.map(t => txRow(t))))));
      }
      const loose = list.filter(t => !inBatch.has(t.id));
      if (loose.length) out.append(section('個別に変更した取引', btn('まとめて操作', { cls: 'sm', id: 'settle-loose-bulk', onclick: () => Bulk.openActions(loose.map(t => t.id), { onDone: refresh }) }), h('div', { class: 'tx-list' }, loose.map(t => txRow(t)))));
      if (!batches.length && !loose.length) out.append(empty(SETTLE_LABEL[f.tab] + 'の精算はありません'));
    }
    const open = mine.filter(t => Calc.unsettledOf(t));
    out.append(section('会社提出用の出力', null, h('div', { class: 'btn-row' },
      btn('精算書を作成（遠征・プロジェクト・申請別）', { icon: 'doc', cls: 'primary', id: 'settle-report', onclick: () => openSettleExport({ scope: 'trip', burdens: [f.target], org: f.org && f.org !== NONE ? f.org : '' }) }),
      btn('未精算分をExcel出力', { icon: 'down', id: 'settle-xlsx', disabled: !open.length, onclick: () => IO.saveXlsx('経費精算_未精算_' + today() + '.xlsx', { '未精算明細': settleRows(open.sort(byDateDesc).reverse()) }) }),
      btn('未精算分をCSV出力', { icon: 'down', disabled: !open.length, onclick: () => IO.saveCsv('経費精算_未精算_' + today() + '.csv', settleRows(open.sort(byDateDesc).reverse())) })),
      h('p', { class: 'note', text: '会社提出用の出力には立替分のみが含まれ、確定申告用データとは別になっています。精算で戻ってきたお金は収入として計上されません。' })));
  };
  root.append(seg('settle-target', [['adv_company', '会社への立替'], ['adv_other', 'その他団体への立替']], f.target, v => { f.target = v; f.picked.clear(); refresh(); }), out);
  return refresh;
};

/* ================= 遠征・大会 ================= */
function openTripForm(trip, onSaved) {
  const t = trip || { id: uid('p'), _t: 'trip', kind: '大会' };
  let unlink = false; // MY FENCING の大会との結び付きを外す（保存したときに反映）
  const name = inp('tr-name', 'text', t.name || '', { placeholder: '例: ワールドカップ ○○大会' }), kind = seg('tr-kind', [['大会', '大会'], ['合宿', '合宿'], ['その他', 'その他']], t.kind || '大会');
  const S = Store.st.settings, curPick = pickGrid('tr-cur', (S.currencies || ['JPY']).map(c => [c, c]), t.cur || '', { noneLabel: '国から自動' });
  const country = inp('tr-country', 'text', t.country || ''), city = inp('tr-city', 'text', t.city || ''), s = inp('tr-start', 'date', t.start || ''), e = inp('tr-end', 'date', t.end || '');
  const memo = h('textarea', { id: 'tr-memo', class: 'inp', rows: 2 }); memo.value = t.memo || '';
  const foot = [h('button', { type: 'button', class: 'btn primary big', id: 'tr-save', text: '保存', onclick: () => {
    if (!name.value.trim()) { toast('名称を入力してください', 'err'); return; }
    const o = Object.assign({}, t, { name: name.value.trim(), kind: kind.value, country: country.value.trim(), city: city.value.trim(), cur: curPick.value || undefined, start: s.value, end: e.value, memo: memo.value.trim() });
    if (unlink) { delete o.fencingId; delete o.fencingSeen; o.fencingAt = nowIso(); }
    const saved = Store.put('misc', o);
    sh.close(); toast('保存しました', 'ok');
    if (onSaved) onSaved(saved);
  } })];
  if (trip) foot.unshift(h('button', { type: 'button', class: 'btn danger-text', text: '削除', onclick: async () => { if (await confirmDlg('この遠征を削除しますか？', { detail: '紐付いた取引は削除されません。遠征はごみ箱に移り、ごみ箱から戻すと取引との紐付けも元どおりになります。', ok: '削除', danger: true })) { Store.trash('misc', t.id); Sheet.closeAll(); } } }));
  const linkRow = t.fencingId ? h('div', { class: 'field', id: 'tr-fencing' }, h('span', { class: 'field-label', text: 'MY FENCING の大会と結び付いています' }), btn('結び付きを外す', { id: 'tr-unlink', onclick: () => { unlink = !unlink; linkRow.querySelector('.btn span').textContent = unlink ? '保存すると外れます（取り消す）' : '結び付きを外す'; } })) : null;
  const sh = Sheet.open({ title: trip ? '遠征・大会の編集' : '遠征・大会を追加', body: h('div', { class: 'form' }, field('大会・合宿名', name), field('種別', kind), h('div', { class: 'grid2' }, field('国', country), field('都市', city)), h('div', { class: 'field' }, h('span', { class: 'field-label', text: '使用通貨' }), curPick), h('div', { class: 'grid2' }, field('開始日', s), field('終了日', e)), field('メモ', memo), linkRow), footer: foot });
}
/* 予納金・遠征費の精算の状況（K-40）。請求書から登録した支出・未払いの支出がある遠征だけ表示する。
   遠征費総額は未払いを含む（実際の支出の集計とは別）。予納金と最終請求書の「遠征費総額」は二重に数えない（支払い1回＝支出1件） */
function tripBillSection(trip, txs) {
  const b = Billing.tripStatus(trip, txs);
  if (!b.nBills && !b.nUnpaid && !b.done) return null;
  const status = b.done ? '完了（' + fmtDate(b.doneAt) + '）' : b.ready ? '請求・支払い・返金が済んでいます' : !b.hasFinal ? '遠征後の請求書（最終精算）を待っています' : b.nUnpaid ? '未払いがあります' : b.refundDue ? '返金を待っています' : '未完了';
  const toggle = async () => {
    const tr = misc(trip.id); if (!tr) return;
    if (tr.billDone) { Store.put('misc', Object.assign({}, tr, { billDone: null })); toast('最終精算を「未完了」に戻しました'); return; }
    // 画面の再描画より先に押されても、その時点のデータで確認する
    const b = Billing.tripStatus(tr, Store.txs().filter(t => t.tripId === tr.id));
    if (!b.ready && !(await confirmDlg('最終精算を完了にしますか？', { detail: [b.nUnpaid ? '未払いが ' + b.nUnpaid + '件あります' : '', b.refundDue ? '返金予定 ' + yen(b.refundDue) + ' が未受領です' : '', !b.hasFinal ? '遠征後の請求書（最終精算）が登録されていません' : ''].filter(Boolean).join('。') + '。', ok: '完了にする' }))) return;
    Store.put('misc', Object.assign({}, tr, { billDone: today() })); toast('最終精算を完了にしました', 'ok');
  };
  return section('予納金・遠征費の精算', null, h('div', { class: 'stack', id: 'trip-bill' },
    h('div', { class: 'stats' },
      stat('遠征費総額', yen(b.total), { sub: '支払済み＋未払い（返金済みを除く）' }),
      stat('支払済み', yen(b.paid)),
      stat('未払い', yen(b.unpaid), { tone: b.unpaid ? 'warn' : '', sub: b.due ? '支払期限 ' + fmtDate(b.due) + (b.overdue ? '（期限切れ ' + b.overdue + '件）' : '') : '' }),
      stat('返金予定', yen(b.refundDue), { tone: b.refundDue ? 'warn' : '' }),
      stat('返金済み', yen(b.refunded))),
    h('p', { class: 'note', id: 'trip-bill-breakdown', text: '予納金 ' + yen(b.deposit) + ' / 追加請求 ' + yen(b.additional) + (b.refundDue ? ' / 返金を受け取った後の遠征費 ' + yen(b.total - b.refundDue) : '') + '。実際の支出の集計（ホーム・分析）には、支払うまで未払いを含めません。' }),
    b.docTotal != null ? h('p', { class: 'note' + (b.docDiff ? ' warn-note' : ''), id: 'trip-bill-doc', text: '遠征後の請求書の遠征費総額 ' + yen(b.docTotal) + (b.docDiff ? '。登録した支払い（予納金＋追加請求−返金）と ' + yen(Math.abs(b.docDiff)) + ' 違います。予納金の二重計上・登録漏れがないか確認してください' : '。登録した支払い（予納金＋追加請求−返金）と一致しています（予納金の二重計上なし）') }) : null,
    b.bills.length ? h('div', { class: 'tx-list', id: 'trip-bill-list' }, b.bills.map(t => h('div', { class: 'bill-row', 'data-id': t.id }, txRow(t),
      Billing.isUnpaid(t) ? h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn sm', 'data-pay': t.id, text: '支払済みにする', onclick: () => openPaidDialog(t.id) })) : null))) : null,
    b.docs.length ? h('div', { class: 'field', id: 'trip-bill-docs' }, h('span', { class: 'field-label', text: '請求書・精算書・振込明細・領収書（' + b.docs.length + '枚）' }),
      h('div', { class: 'rc-strip' }, b.docs.map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.del).map(rc => h('button', { type: 'button', class: 'rc-open', 'aria-label': '画像を表示', onclick: () => Receipts.view(rc) }, Receipts.thumb(rc))))) : null,
    h('div', { class: 'banner ' + (b.done ? 'ok' : 'info'), id: 'trip-bill-status' }, h('span', { text: '最終精算: ' + status }),
      h('button', { type: 'button', class: 'link', id: 'trip-bill-done', text: b.done ? '未完了に戻す' : '完了にする', onclick: toggle }))));
}
/* 未払いの請求を支払済みにする（支払日・支払い方法）。内訳ごとに分けた請求はまとめて支払済みにする */
function openPaidDialog(id) {
  const t = Store.st.tx.get(id); if (!t || t.del) return;
  const S = Store.st.settings, grp = Billing.groupOf(t, Store.txs());
  const date = inp('paid-date', 'date', today());
  const method = pickGrid('paid-method', (S.methods || []).map(m => [m, m]), t.method || '', { noneLabel: '変更しない' });
  const sh = Sheet.open({ title: '支払済みにする', body: h('div', { class: 'form' },
    h('p', { class: 'note', text: fmtDate(t.date) + ' ' + (t.payee || '') + ' ' + yen(grp.reduce((n, x) => n + Calc.eff(x), 0)) + (grp.length > 1 ? '（内訳 ' + grp.length + '件をまとめて）' : '') + '。振込明細・カード明細を取り込むと自動で支払済みになります。' }),
    field('支払日', date), h('div', { class: 'field' }, h('span', { class: 'field-label', text: '支払い方法' }), method)),
  footer: [h('button', { type: 'button', class: 'btn primary big', id: 'paid-save', text: '支払済みにする', onclick: () => {
    for (const x of grp) { const cur = Store.st.tx.get(x.id); if (!cur || cur.del) continue; const o = Billing.markPaid(cur, date.value || today(), 'manual'); if (method.value) o.method = method.value; Store.put('tx', o); }
    sh.close(); toast('支払済みにしました', 'ok');
  } })] });
}
/* 遠征・プロジェクトの取引を、取引一覧の選択モードで開く（一覧と同じ「まとめて操作」を使う） */
function openTxSelect(key, id) {
  Sheet.closeAll();
  Object.assign(V.tx, { special: '', q: '', kind: 'all', cat: '', trip: '', proj: '', burden: '', status: '', from: '', to: '', selecting: true }, { [key]: id });
  V.tx.picked = new Set(Store.txs().filter(t => t[key === 'trip' ? 'tripId' : 'projId'] === id).map(t => t.id));
  if (location.hash.replace(/\?.*/, '') === '#tx') route(true); else location.hash = 'tx';
}
function openTripDetail(id) {
  const body = h('div', { class: 'stack' });
  const draw = () => {
    const trip = misc(id); clear(body); if (!trip || trip.del) return;
    const txs = Store.txs().filter(t => t.tripId === id).sort(byDateDesc), r = Calc.tripSummary(trip, txs);
    body.append(h('p', { class: 'note', text: [trip.kind, [...new Set([trip.country, trip.city])].filter(Boolean).join(' '), trip.start ? fmtDate(trip.start) + '〜' + fmtDate(trip.end) : ''].filter(Boolean).join(' / ') }),
      tripBillSection(trip, txs), // 予納金から最終精算までの状況を先頭に（請求のある遠征だけ）
      h('div', { class: 'stats' }, stat('総費用', yen(r.total)), stat('実際の自己負担額', yen(r.self)), stat('会社負担額', yen(r.company)), stat('立替額', yen(r.advance)), stat('精算済み', yen(r.settled)), stat('未精算', yen(r.unsettled), { tone: r.unsettled ? 'warn' : '' })),
      r.overpaid ? h('p', { class: 'note warn-note', id: 'trip-overpaid', text: '精算後の返金などで、受け取った精算額が支払額を ' + yen(r.overpaid) + ' 上回っています（返金が必要か確認してください）。' }) : null,
      r.nProvisional || r.nMissing ? h('p', { class: 'note warn-note', id: 'trip-fx-note', text: (r.nProvisional ? '総費用のうち ' + yen(r.provisional) + '（' + r.nProvisional + '件）は為替レートによる暫定額です' : '総費用は確定額です') + (r.nMissing ? '。ほかに為替レート未確定の外貨の支出が ' + r.nMissing + '件あり、総費用に含まれていません' : '') + '。カード明細を取り込むと、実際の円の請求額で確定します。' }) : null,
      section('費目別', null, Object.keys(r.cats).length ? barList(Object.entries(r.cats).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value }))) : h('p', { class: 'note', text: 'まだ支出がありません。' })),
      h('div', { class: 'btn-row' }, btn('この遠征の支出を追加', { icon: 'plus', cls: 'primary', onclick: () => openTxForm('exp', null, { values: { tripId: id } }) }), btn('編集', { onclick: () => openTripForm(trip) }),
        btn('Excel出力', { icon: 'down', disabled: !txs.length, onclick: () => IO.saveXlsx('遠征_' + trip.name + '.xlsx', { '明細': IO.txRows(txs) }) }),
        btn('選んでまとめて操作', { icon: 'list', id: 'trip-bulk', disabled: !txs.length, onclick: () => openTxSelect('trip', id) }),
        btn('精算書を作成', { icon: 'doc', id: 'trip-settle-report', disabled: !txs.some(t => Calc.isAdv(t)), onclick: () => openSettleExport({ scope: 'trip', id }) })),
      section('取引（' + txs.length + '件）', null, txs.length ? h('div', { class: 'tx-list' }, txs.map(t => txRow(t))) : empty('この遠征に紐付いた取引はありません')));
  };
  draw(); const off = Store.onChange(draw);
  Sheet.open({ title: (misc(id) || {}).name || '遠征', body, wide: true, onClose: off });
}
App.views.trips = root => {
  const out = h('div', { class: 'stack' });
  const refresh = () => {
    clear(out);
    const trips = Store.all('trip').sort((a, b) => (b.start || '').localeCompare(a.start || '')), txs = Store.txs();
    if (!trips.length) { out.append(empty('遠征・大会はまだありません', '登録すると、支出を遠征ごとにまとめて総費用と自己負担額を確認できます。')); return; }
    out.append(h('div', { class: 'cards' }, trips.map(tr => {
      const r = Calc.tripSummary(tr, txs);
      return h('button', { type: 'button', class: 'card link-card', 'data-id': tr.id, onclick: () => openTripDetail(tr.id) },
        h('div', { class: 'card-head' }, h('div', {}, h('b', { text: tr.name }), h('small', { text: ' ' + [...new Set([tr.country, tr.city])].filter(Boolean).join(' ') })), pill(tr.kind || '大会')),
        h('small', { class: 'muted', text: tr.start ? fmtDate(tr.start) + ' 〜 ' + fmtDate(tr.end) : '日程未設定' }),
        h('div', { class: 'mini-stats' }, h('span', {}, h('small', { text: '総費用' }), h('b', { text: yen(r.total) })), h('span', {}, h('small', { text: '自己負担' }), h('b', { text: yen(r.self) })), h('span', {}, h('small', { text: '未精算' }), h('b', { class: r.unsettled ? 'warn' : '', text: yen(r.unsettled) }))),
        r.nMissing || r.nProvisional ? h('small', { class: 'warn-note', text: [r.nMissing ? '円換算未確定 ' + r.nMissing + '件（金額に含まない）' : '', r.nProvisional ? '暫定 ' + r.nProvisional + '件' : ''].filter(Boolean).join('・') }) : null);
    })));
  };
  root.append(h('div', { class: 'toolbar' }, btn('遠征・大会を追加', { icon: 'plus', cls: 'primary', id: 'trip-add', onclick: () => openTripForm() }), btn('MY FENCING の大会から追加', { icon: 'down', id: 'trip-fencing', onclick: () => FencingImport.start() })), out);
  return refresh;
};

/* ================= プロジェクト ================= */
function openProjForm(proj, onSaved) {
  const S = Store.st.settings, p = proj || { id: uid('p'), _t: 'proj', scope: '個人' };
  const name = inp('pj-name', 'text', p.name || ''), type = pickGrid('pj-type', S.projTypes.map(x => [x, x]), p.type || S.projTypes[0]), scope = pickGrid('pj-scope', S.scopes.map(x => [x, x]), p.scope || '個人');
  const budget = inp('pj-budget', 'text', p.budget > 0 ? p.budget : '', { inputmode: 'numeric', placeholder: '決めていなければ空欄' }), s = inp('pj-start', 'date', p.start || ''), e = inp('pj-end', 'date', p.end || '');
  const memo = h('textarea', { id: 'pj-memo', class: 'inp', rows: 2 }); memo.value = p.memo || '';
  const foot = [h('button', { type: 'button', class: 'btn primary big', id: 'pj-save', text: '保存', onclick: () => {
    if (!name.value.trim()) { toast('名称を入力してください', 'err'); return; }
    if (s.value && e.value && e.value < s.value) { toast('終了日を開始日より後にしてください', 'err'); return; }
    const bud = num(budget.value); if (budget.value.trim() && !(bud >= 0)) { toast('予算は数字で入力してください', 'err'); return; }
    // 空欄の項目は書かない（予算・期間を使わないプロジェクトの記録は、前の版と同じ形のまま）
    const o = Object.assign({}, p, { name: name.value.trim(), type: type.value, scope: scope.value, memo: memo.value.trim() });
    for (const [k, v] of [['budget', bud > 0 ? Math.round(bud) : null], ['start', s.value], ['end', e.value]]) if (v) o[k] = v; else delete o[k];
    const saved = Store.put('misc', o); sh.close(); toast('保存しました', 'ok');
    if (onSaved) onSaved(saved);
  } })];
  if (proj) foot.unshift(h('button', { type: 'button', class: 'btn danger-text', text: '削除', onclick: async () => { if (await confirmDlg('このプロジェクトを削除しますか？', { detail: '紐付いた取引は削除されません。プロジェクトはごみ箱に移り、ごみ箱から戻すと取引との紐付けも元どおりになります。', ok: '削除', danger: true })) { Store.trash('misc', p.id); Sheet.closeAll(); } } }));
  const sh = Sheet.open({ title: proj ? 'プロジェクトの編集' : 'プロジェクトを追加', body: h('div', { class: 'form' }, field('プロジェクト名', name), field('種類', type), field('管理区分', scope, '「個人」以外を選ぶと、このプロジェクトの取引は個人の収支・確定申告集計に含めません'), field('予算（円・任意）', budget, 'このプロジェクトの総費用と比べます。会社負担や立替も含みます'), h('div', { class: 'grid2' }, field('開始日（任意）', s), field('終了日（任意）', e)), field('メモ', memo)), footer: foot });
}
/* 予算の使い方。総費用（会社負担・立替・未払いの請求を含む）と比べる */
function projBudget(r, split) {
  if (!r.budget) return null;
  const pct = Math.round(r.total / r.budget * 100);
  return h('div', { class: 'stack', 'data-over': r.over ? '1' : '0' },
    h('div', { class: 'pj-bar' + (r.over ? ' over' : ''), role: 'img', 'aria-label': '予算の' + pct + '%を使用' }, h('span', { style: 'width:' + Math.min(100, pct) + '%' })),
    h('small', { class: r.over ? 'warn-note' : 'muted', text: '予算 ' + yen(r.budget) + ' のうち ' + yen(r.total) + '（' + pct + '%）・' + (r.over ? yen(-r.budgetLeft) + ' 超過' : '残り ' + yen(r.budgetLeft)) + (r.nMissingExp ? '。円換算未確定 ' + r.nMissingExp + '件は含まない' : '') }),
    split ? h('small', { class: 'muted pj-split', text: '内訳：自己負担 ' + yen(r.expense) + '・会社負担 ' + yen(r.company) + (r.other ? '・その他（団体への立替など） ' + yen(r.other) : '') }) : null);
}
const projDays = p => (p.start || p.end ? (p.start ? fmtDate(p.start) : '') + ' 〜 ' + (p.end ? fmtDate(p.end) : '') : '');
function openProjDetail(id) {
  const body = h('div', { class: 'stack' });
  const draw = () => {
    const p = misc(id); clear(body); if (!p || p.del) return;
    const txs = Store.txs().filter(t => t.projId === id).sort(byDateDesc), r = Calc.projectSummary(p, txs);
    body.append(h('p', { class: 'note', text: [p.type, projDays(p), '管理区分: ' + (p.scope || '個人')].filter(Boolean).join(' / ') + (p.scope && p.scope !== '個人' ? '（個人収支には含めません）' : '') }),
      h('div', { class: 'stats' }, stat('収入', yen(r.income)), stat('支出', yen(r.expense)), stat('収支', yen(r.balance), { tone: r.balance < 0 ? 'neg' : '' }), stat('入金済み', yen(r.received)), stat('未入金', yen(r.unpaid), { tone: r.unpaid ? 'warn' : '' })),
      projBudget(r),
      r.total !== r.expense || r.budget ? h('div', { class: 'stats', id: 'proj-cost' }, stat('総費用', yen(r.total), { sub: '会社負担・立替を含む' }), stat('自己負担額', yen(r.expense)), stat('会社負担額', yen(r.company)), r.other ? stat('その他', yen(r.other), { sub: 'その他団体への立替など' }) : null, stat('立替', yen(r.advance)), stat('精算済み', yen(r.settled)), stat('未精算', yen(r.unsettled), { tone: r.unsettled ? 'warn' : '' })) : null,
      missNote(r.nMissing, 'proj-miss'),
      h('div', { class: 'btn-row' }, btn('収入を追加', { icon: 'inc', cls: 'primary', onclick: () => openTxForm('inc', null, { values: { projId: id } }) }), btn('支出を追加', { icon: 'exp', onclick: () => openTxForm('exp', null, { values: { projId: id } }) }), btn('編集', { onclick: () => openProjForm(p) }),
        btn('Excel出力', { icon: 'down', disabled: !txs.length, onclick: () => IO.saveXlsx('プロジェクト_' + p.name + '.xlsx', { '明細': IO.txRows(txs) }) }),
        btn('選んでまとめて操作', { icon: 'list', id: 'proj-bulk', disabled: !txs.length, onclick: () => openTxSelect('proj', id) }),
        btn('精算書を作成', { icon: 'doc', id: 'proj-settle-report', disabled: !txs.some(t => Calc.isAdv(t)), onclick: () => openSettleExport({ scope: 'proj', id, burdens: ['adv_company', 'adv_other'] }) })),
      section('関連する取引（' + txs.length + '件）', null, txs.length ? h('div', { class: 'tx-list' }, txs.map(t => txRow(t))) : empty('このプロジェクトの取引はありません')));
  };
  draw(); const off = Store.onChange(draw);
  Sheet.open({ title: (misc(id) || {}).name || 'プロジェクト', body, wide: true, onClose: off });
}
App.views.projects = root => {
  const out = h('div', { class: 'stack' });
  const refresh = () => {
    clear(out);
    const ps = Store.all('proj'), txs = Store.txs();
    if (!ps.length) { out.append(empty('プロジェクトはまだありません', '個人レッスンやキャンプなど、活動ごとの収支を分けて確認できます。')); return; }
    const groups = groupBy(ps, p => p.scope || '個人');
    for (const [scope, list] of groups) out.append(section(scope === '個人' ? '個人の活動' : scope + '（個人収支と分離）', null, h('div', { class: 'cards' }, list.map(p => {
      const r = Calc.projectSummary(p, txs);
      return h('button', { type: 'button', class: 'card link-card', 'data-id': p.id, onclick: () => openProjDetail(p.id) },
        h('div', { class: 'card-head' }, h('b', { text: p.name }), pill(p.type || '')),
        projDays(p) ? h('small', { class: 'muted', text: projDays(p) }) : null,
        h('div', { class: 'mini-stats' }, h('span', {}, h('small', { text: '収入' }), h('b', { text: yen(r.income) })), h('span', {}, h('small', { text: '支出' }), h('b', { text: yen(r.expense) })), h('span', {}, h('small', { text: '収支' }), h('b', { class: r.balance < 0 ? 'neg' : '', text: yen(r.balance) })), h('span', {}, h('small', { text: '未入金' }), h('b', { class: r.unpaid ? 'warn' : '', text: yen(r.unpaid) })), r.unsettled ? h('span', {}, h('small', { text: '未精算' }), h('b', { class: 'warn', text: yen(r.unsettled) })) : null), projBudget(r, true));
    }))));
  };
  root.append(h('div', { class: 'toolbar' }, btn('プロジェクトを追加', { icon: 'plus', cls: 'primary', id: 'proj-add', onclick: () => openProjForm() })), out);
  return refresh;
};
