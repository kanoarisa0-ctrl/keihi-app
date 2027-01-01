/* todo.js — ホームの「やること」
   アプリを開いたらすぐ「いま何をすればよいか」が分かり、タップでその作業の画面へ直接移動できるようにする。
   件数が0の項目は出さない。すべて0なら「すべて完了」。件数の判定は Calc.todoCounts / Calc.txFlag（取引一覧の絞り込みと同じ定義） */
'use strict';
const HomeTodo = (() => {
  const SHOW = 5;          // スマホで最初に表示する項目数
  let open = false;       // 「ほか n 項目」を開いているか（画面を描き直しても保つ）
  function daysSince(v) {
    if (v == null || v === '') return null;
    const t = typeof v === 'number' || /^\d+$/.test(String(v)) ? +v : Date.parse(v);
    return isFinite(t) ? Math.max(0, Math.floor((Date.now() - t) / 86400000)) : null;
  }
  /* バックアップの案内。Backup モジュール（別途実装）があればその判定に従い、無ければ localStorage の記録から判断する */
  function backupInfo() {
    if (typeof Backup !== 'undefined' && Backup && typeof Backup.status === 'function') {
      try {
        const s = Backup.status() || {};
        if (!s.needed) return null;
        // Backup.status(): { lastAt, ageDays, needed, reason, last:{at,...} }
        return { days: s.ageDays != null ? s.ageDays : s.lastAt ? daysSince(s.lastAt) : null, reason: s.reason || '' };
      } catch (e) { return null; }
    }
    return null;
  }
  function syncInfo() {
    let pending = 0, error = null;
    try { pending = +Store.pendingCount() || 0; } catch (e) { /* ignore */ }
    if (typeof CloudSync !== 'undefined' && CloudSync && typeof CloudSync.status === 'function') {
      try {
        const s = CloudSync.status() || {};
        pending = Math.max(pending, +s.pending || 0);
        if (s.error) error = typeof s.error === 'string' ? s.error : (s.error.message || '同期でエラーが発生しました');
      } catch (e) { /* ignore */ }
    }
    return pending || error ? { pending, error } : null;
  }
  /* 未登録の領収書（AIの読み取り結果が確認待ちのものは別項目にするので除く） */
  function receiptCounts() {
    const ready = typeof AI !== 'undefined' ? new Set(AI.readyForReview().map(r => r.id)) : new Set();
    const failed = typeof AI !== 'undefined' && AI.failedRcs ? new Set(AI.failedRcs().map(r => r.id)) : new Set();
    let todo = 0;
    // Receipts.status は取引が無い（ごみ箱にある場合を含む）領収書だけを new / review にする。読み取りに失敗した画像は別の項目
    for (const rc of Store.rcs()) if (!ready.has(rc.id) && !failed.has(rc.id) && !rc.shot && ['new', 'review'].includes(Receipts.status(rc))) todo++; // まとめ取り込み中の画像は別の項目
    return { todo, ready: ready.size, failed: failed.size };
  }

  /* 表示する項目の一覧（件数0の項目は含めない）。テストからも参照する */
  function items() {
    const td = today(), year = App.year(), txs = Store.txs(), c = Calc.todoCounts(txs, td, year), rc = receiptCounts();
    const out = [];
    const add = it => { if (it.count > 0) out.push(it); };
    // 0. 両方の端末で直したデータ（片方の直しが表に出ていない。金額が違うことがあるので最初に出す。K-46）
    if (typeof Conflicts !== 'undefined') { try { const cf = Conflicts.todoItem(); if (cf) add(cf); } catch (e) { console.warn('[HomeTodo] conflict', e); } }
    // 1. 未処理の領収書
    let action = null;
    if (typeof AI !== 'undefined' && rc.todo) {
      const mode = AI.cfg().mode, pn = AI.pending().length;
      if (pn && mode === 'api') action = { label: 'AIで読み取る', fn: () => (AI.apiConfigured() ? AI.readPendingWithConsent() : toast('設定画面で中継サーバーのURLと送信への同意を設定してください', 'warn')) };
      else if (pn && mode === 'chatgpt') action = { label: 'ChatGPTで読み取る', fn: () => AI.startRun() };
    }
    add({ id: 'receipts', icon: 'receipt', label: '未処理の領収書', count: rc.todo, tone: 'warn', href: '#receipts?tab=todo',
      hint: action ? '撮影した領収書をまとめて読み取って登録できます' : '撮影した領収書を取引として登録しましょう', action });
    // まとめ取り込み（スクリーンショット・領収書の混在）の途中
    if (typeof Shots !== 'undefined' && Shots.active()) {
      const n = Store.rcs().filter(r => r.shot && ['new', 'review'].includes(Receipts.status(r))).length;
      add({ id: 'shots', icon: 'image', label: 'まとめ取り込みの続き', count: n, tone: 'warn', href: '#home', hint: 'スクリーンショット・領収書の読み取りと登録の続き', action: { label: '続ける', fn: () => Shots.open() } });
    }
    // 2. AIの読み取り結果の確認待ち
    add({ id: 'ai-review', icon: 'spark', label: 'AI読み取り結果の確認待ち', count: rc.ready, tone: 'warn', onclick: () => AI.openReview(), hint: '内容を確認して、まとめて登録できます' });
    // 2a. AIの読み取りに失敗した画像（取り込み済みには数えない。修正された回答の取り込み・再読み取り・手入力）
    add({ id: 'ai-failed', icon: 'alert', label: 'AI読み取りの失敗', count: rc.failed, tone: 'warn', onclick: () => AI.openFailed(), hint: '修正された回答の取り込み・再読み取り・手入力ができます' });
    // 2b. ChatGPT の回答待ち（領収書とカード利用明細の件数を区別。0件なら表示しない）
    if (typeof GptQueue !== 'undefined') { try { const g = GptQueue.todoItem(); if (g) add(g); } catch (e) { console.warn('[HomeTodo] gpt', e); } }
    // 3. 要確認の取引
    add({ id: 'review', icon: 'alert', label: '要確認の取引', count: c.review, tone: 'warn', href: '#tx?f=review',
      hint: [c.noCat ? 'カテゴリー未設定 ' + c.noCat : '', c.noPayee ? '支払先未入力 ' + c.noPayee : '', c.future ? '未来の日付 ' + c.future : ''].filter(Boolean).join('・') });
    // 4. 為替レート未確定
    add({ id: 'ratemissing', icon: 'chart', label: '為替レート未確定', count: c.ratemissing, tone: 'warn', href: '#tx?f=ratemissing', hint: '外貨の取引の円換算額を確定してください' });
    // 5. カード請求額未確定（カード明細の画面があればそちら、無ければ取引一覧の絞り込み）
    add({ id: 'cardbill', icon: 'doc', label: 'カード請求額未確定', count: c.cardbill, tone: 'warn', href: App.views.card ? '#card' : '#tx?f=cardbill', hint: '外貨のカード払いの確定請求額（円）を入力してください' });
    // 6. 未申請の経費（立替）
    add({ id: 'unfiled', icon: 'building', label: '未申請の経費', count: c.unfiled, tone: 'warn', href: '#settle',
      onclick: () => { V.settle.tab = 'unfiled'; V.settle.target = c.unfiledOther === c.unfiled ? 'adv_other' : 'adv_company'; V.settle.org = ''; V.settle.picked.clear(); },
      hint: (c.unfiledAmt ? '立替 ' + yen(c.unfiledAmt) + ' を精算申請しましょう' : '精算申請しましょう') + (c.unfiledMiss ? '（円換算未確定 ' + c.unfiledMiss + '件は先に円の金額を確定）' : '') });
    // 7. 未精算の経費（申請済み・確認中）
    add({ id: 'unsettled', icon: 'building', label: '未精算の経費', count: c.unsettled, tone: 'info', href: '#settle',
      onclick: () => { V.settle.tab = c.filed ? 'filed' : 'checking'; V.settle.org = ''; V.settle.picked.clear(); },
      hint: [c.filed ? '申請済み ' + c.filed + '件' : '', c.checking ? '確認中 ' + c.checking + '件' : ''].filter(Boolean).join('・') + '（' + yen(c.unsettledAmt) + (c.unsettledMiss ? '・円換算未確定 ' + c.unsettledMiss + '件' : '') + '）' });
    // 7a. 未払いの請求（予納金・遠征後の請求書など、K-40）。支払期限が7日以内・過ぎたものがあれば強調
    add({ id: 'billunpaid', icon: 'doc', label: '未払いの請求', count: c.billunpaid, tone: c.billDue ? 'warn' : 'info', href: '#tx?f=billunpaid',
      hint: yen(c.billunpaidAmt) + (c.billDue ? '（支払期限が7日以内・過ぎたもの ' + c.billDue + '件' + (c.billOverdue ? '、うち期限切れ ' + c.billOverdue + '件' : '') + '）' : '') });
    // 8. 未入金
    add({ id: 'unpaid', icon: 'inc', label: '未入金', count: c.unpaid, tone: c.late ? 'warn' : 'info', href: '#tx?f=unpaid',
      hint: yen(c.unpaidAmt) + (c.unpaidMiss ? '・円換算未確定 ' + c.unpaidMiss + '件' : '') + (c.late ? '（入金予定日を過ぎたもの ' + c.late + '件・' + yen(c.lateAmt) + '）' : '') });
    // 8a. PRIVATE STUDIO へ書き出した後に変わった費用（一度も書き出していなければ出さない）
    if (typeof StudioExport !== 'undefined' && !(typeof Links !== 'undefined' && Links.studioOn())) {
      try { add({ id: 'studio', icon: 'down', label: '書き出し後に変わった費用', count: StudioExport.pending().length, tone: 'info', onclick: () => StudioExport.open(), hint: 'PRIVATE STUDIO 用にもう一度書き出すと、新しい金額になります' }); }
      catch (e) { console.warn('[HomeTodo] studio', e); }
    }
    // 8b. MY FENCING とつないであるとき：まだ見ていない新しい大会・変わった大会
    if (typeof Links !== 'undefined') {
      try { add({ id: 'fencing', icon: 'plane', label: 'MY FENCING の新しい大会', count: Links.unseen().length, tone: 'info', onclick: () => FencingImport.start(), hint: '名前や日程を打たずに、遠征を作れます' }); }
      catch (e) { console.warn('[HomeTodo] fencing', e); }
    }
    // 9. 未同期
    const sy = syncInfo();
    if (sy) add({ id: 'sync', icon: 'cloud', label: sy.error ? '同期できていません' : '未同期のデータ', count: sy.pending || 1, tone: 'warn', href: '#config',
      hint: sy.error ? sy.error : sy.pending + '件が未送信です（通信回復後に自動送信）' });
    // 10. バックアップ
    const bk = backupInfo();
    if (bk) add({ id: 'backup', icon: 'down', label: 'バックアップ', count: 1, countText: bk.days != null ? bk.days + '日前' : '未実施', tone: 'warn', href: '#export',
      hint: '前回のバックアップ: ' + (bk.days != null ? bk.days + '日前' : '未実施') + '。暗号化バックアップを作成してください' });
    // 11. 確定申告の区分が「要確認」（従来の「対応が必要な項目」から引き継ぎ）
    //     新しい取引は既定で「要確認」のため、常に表示すると件数が大きいだけの案内になる。確定申告の時期（1月〜3月15日）に前年分だけ表示する
    const now = new Date(), season = now.getMonth() <= 1 || (now.getMonth() === 2 && now.getDate() <= 15);
    if (season) {
      const py = String(now.getFullYear() - 1);
      const n = Store.txs().filter(t => Calc.bookDateOf(t).startsWith(py) && (t.tax || 'review') === 'review').length;
      add({ id: 'tax', icon: 'doc', label: '確定申告の区分が未確認', count: n, tone: 'info', href: '#tax', onclick: () => { App.period = App.mode === 'year' ? py : py + '-12'; }, hint: py + '年の取引の申告区分が「要確認」です（確定申告の準備）' });
    }
    return out;
  }

  function build() {
    let list;
    try { list = items(); } catch (e) { console.error('[HomeTodo]', e); list = []; }
    const box = h('section', { class: 'home-todo', id: 'home-todo', 'aria-label': 'やること' },
      h('div', { class: 'home-todo-head' }, h('h2', { text: 'やること' }), list.length ? h('span', { class: 'home-todo-n', text: list.length + '項目' }) : null));
    if (!list.length) {
      box.append(h('div', { class: 'home-todo-clear', id: 'todo-clear' }, h('span', { class: 'home-todo-ic ok' }, icon('check', 22)),
        h('span', { class: 'home-todo-body' }, h('b', { text: 'すべて完了' }), h('small', { text: 'いま対応が必要なことはありません。' }))));
      return box;
    }
    // スマホでは優先度の高い順に SHOW 件だけ表示し、残りは「ほか n 項目」で開く（撮影ボタン・収支の要約が遠くならないように）。PC は全件
    box.append(h('div', { class: 'home-todo-grid' }, list.map((it, i) => h('div', { class: 'home-todo-item ' + it.tone + (i >= SHOW ? ' home-todo-extra' : ''), id: 'todo-' + it.id, 'data-count': String(it.count) },
      h(it.href ? 'a' : 'button', { class: 'home-todo-main', href: it.href, type: it.href ? null : 'button', onclick: it.onclick },
        h('span', { class: 'home-todo-ic' }, icon(it.icon, 22)),
        h('span', { class: 'home-todo-body' },
          h('span', { class: 'home-todo-label' }, h('span', { text: it.label }), h('b', { class: 'home-todo-count', text: it.countText || it.count + '件' })),
          it.hint ? h('span', { class: 'home-todo-hint', text: it.hint }) : null),
        icon('chev', 18)),
      it.action ? h('button', { type: 'button', class: 'btn primary home-todo-act', id: 'todo-act-' + it.id, onclick: it.action.fn }, icon('spark', 18), h('span', { text: it.action.label })) : null))));
    if (list.length > SHOW) {
      const more = h('button', { type: 'button', class: 'btn home-todo-more', id: 'todo-more', 'aria-expanded': String(open), onclick: () => {
        open = !open; box.classList.toggle('open', open); more.setAttribute('aria-expanded', String(open)); more.textContent = label();
      } });
      const label = () => (open ? '閉じる' : 'ほか ' + (list.length - SHOW) + ' 項目を表示');
      more.textContent = label();
      box.classList.toggle('open', open);
      box.append(more);
    }
    return box;
  }
  return { items, build };
})();
