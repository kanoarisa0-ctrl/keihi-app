/* links.js — ほかのアプリとのつながり（2026-12-24、K-47）。サーバー側は worker/src/link.js
   - サーバーの受け口が開いていて、本人がこの画面でつないだときだけ動く。それまでは画面にも出さず、何も送らない
   - PRIVATE STUDIO：読まれるのは、大会・遠征と、結び付いた費用の日付・区分・金額だけ。この画面で、最後に読まれた日時・件数・合計を確かめられる
   - MY FENCING：大会の一覧をファイルなしで読む。遠征を作る・直すのは、いままでどおり本人が選んでから（js/fencing.js）
   - 鍵そのものはこの端末に置かない（この端末が持つのは、本人確認のログインだけ） */
'use strict';
const Links = (() => {
  const K = 'kh_links', LIST = 'kh_fencing_list', DAY = 86400000;
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
  const write = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 覚えられなくても、次に開いたときに読み直す */ } };
  const st = () => read(K, {}), set = o => write(K, Object.assign(st(), o));
  const ready = () => typeof AI !== 'undefined' && !!AI.cfg().proxyUrl && AI.loggedIn();
  const studioOn = () => !!st().studio, fencingOn = () => !!st().fencing;
  const setStudio = on => { if (studioOn() !== on) set({ studio: on }); };

  /* --- PRIVATE STUDIO に渡す写し（送るのは js/cloud.js の同期の最後） --- */
  const verNum = v => String(v || '').split('.').reduce((a, x) => a * 1000 + (parseInt(x, 10) || 0), 0);
  /* 同じ内容なら送らない。作り方が変わった新しい版だけが、同じ内容でも作り直す（2台の版が違うときに、送り合いにならないように） */
  const copyDue = (hint, rev) => hint.rev !== rev || verNum(APP_VERSION) > verNum(hint.ver);
  const copy = rev => Object.assign({ rev, ver: APP_VERSION }, StudioCore.copyOf(Object.assign({ now: nowIso() }, StudioExport.data())));

  /* --- MY FENCING --- */
  const FAIL = {
    network: 'MY FENCING につながりませんでした。通信の良い所で、もう一度お試しください。', key: 'MY FENCING に登録した値と鍵が合いません。設定の「ほかのアプリとのつながり」で、照合用の値を登録し直してください。',
    key_expired: '鍵の期限が切れています。設定の「ほかのアプリとのつながり」で、新しい鍵を作ってください。', counts: '届いた件数が合わないため、読み込みませんでした。', format: '届いた内容の形が違うため、読み込みませんでした。',
    key_replaced: 'この鍵は、新しい鍵に入れ替えた後のものです。設定の「ほかのアプリとのつながり」で、新しい鍵を作って登録してください。',
    closed: 'MY FENCING の受け口が見つからないか、止まっています。登録済みの遠征は、そのまま残っています。', secret: 'サーバーの設定が変わったため、鍵を使えません。設定の「ほかのアプリとのつながり」で、新しい鍵を作ってください。',
  };
  async function owner(f, why) {
    try { if (!AI.loggedIn()) throw Object.assign(new Error(), { code: 'login_required' }); return await f(); }
    catch (e) {
      if (!['reauth_required', 'login_required'].includes(e.code)) throw e;
      if (!(await AI.openLogin(why))) throw new Error('本人確認をしていないため、中止しました');
      return f();
    }
  }
  const keep = r => { set({ fencing: !!r.on, readAt: r.readAt }); if (r.list) write(LIST, r.list); return r; };
  /* 戻り値 {list} か {message}。byHand: 本人が押したとき（ログインの期限が切れていれば本人確認を求める） */
  async function readFencing(byHand) {
    if (byHand) toast('MY FENCING から読み込んでいます');
    try {
      // 先に同期する（もう一方の端末で作った遠征を、もう一度候補に出さない）
      if (byHand && CloudSync.status().signedIn && CloudSync.status().online) await CloudSync.syncNow().catch(() => {});
      const f = () => AI.call('/v1/link/fencing/read', {}), r = byHand ? await owner(f, 'MY FENCING の大会を読むために、本人確認をしてください。') : await f();
      keep(r);
      return r.error ? { message: FAIL[r.error] || FAIL.format } : { list: r.list };
    } catch (e) { return { message: e.message || FAIL.network }; }
  }
  /* アプリを開いたとき、前に読んでから 20 時間たっていれば読む（1日1回の目安） */
  let trying = 0, onNew = () => {};
  function auto() {
    if (!fencingOn() || !ready() || navigator.onLine === false || Date.now() - trying < 3600000 || Date.now() - (Date.parse(st().readAt) || 0) < 20 * 3600000) return;
    trying = Date.now();
    readFencing(false).then(r => { if (r.list) onNew(); });
  }
  const sig = it => [it.name, it.start, it.end, it.city, it.country, ...(it.hold ? ['hold'] : [])].join('|'); // 確認中でなくなったら、もう一度知らせる
  function current() { const l = fencingOn() ? read(LIST, null) : null; try { return l ? FencingCore.parse(JSON.stringify(l)).items : []; } catch (e) { return []; } }
  /* まだ画面で見ていない、新しい・変わった大会（2か月以上前に終わったものは除く） */
  function unseen() {
    const items = current(); if (!items.length) return [];
    const seen = st().seen || {};
    return FencingCore.review(items, FencingImport.allTrips(), today()).filter(r => (r.status === 'changed' || (!r.past && ['new', 'similar'].includes(r.status))) && seen[r.it.id] !== sig(r.it));
  }
  const markSeen = () => set({ seen: Object.fromEntries(current().map(it => [it.id, sig(it)])) });

  /* --- 設定の画面 --- */
  const when = v => (v ? csTime(new Date(v).toISOString()) : 'まだありません');
  const countText = c => '大会・遠征 ' + c.events + '件・費用 ' + c.costs + '件';
  const act = (f, refresh) => async e => { const b = e.currentTarget; b.disabled = true; try { await f(); } catch (x) { toast(x.message || '失敗しました', 'err'); } finally { b.disabled = false; refresh(); } };
  /* PRIVATE STUDIO が返す理由（受け取りの記録の error）。ここに無い理由は「取り込めませんでした」とだけ出す */
  const WHY = { count_mismatch: '件数か合計が合いませんでした', bad_format: '内容の形が正しくありませんでした', too_large: '費用が多すぎました（5,000行まで）', link_off: 'PRIVATE STUDIO 側で始めていないか、止めています', db_error: 'PRIVATE STUDIO 側の不具合です', error: 'PRIVATE STUDIO 側の不具合です' };
  const LATE = 2 * DAY; // 毎朝1回読まれるので、2日届かなければ止まっている
  const late = s => { const from = Math.max(Date.parse(s.receivedAt || '') || 0, s.registeredAt || 0); return !!from && Date.now() - from > LATE; }; // つないだ直後・鍵を入れ替えた直後は待つ
  function receiptText(s) {
    if (!s.read) return 'まだ読まれていません';
    const r = s.receipt && s.receipt.snapshot_id === s.read.id && s.receipt.at >= s.read.at ? s.receipt : null; if (!r) return '読まれました。取り込みの結果は、まだ届いていません';
    if (r.status === 'failed') return 'PRIVATE STUDIO で取り込めませんでした' + (Object.hasOwn(WHY, r.error || '') ? '。' + WHY[r.error] : '') + (s.receivedAt ? '。前に取り込んだ費用は、そのまま残っています' : '');
    const n = k => ['events', 'trips', 'costs'].reduce((a, x) => a + ((r[x] || {})[k] || 0), 0);
    if (n('stale') && !n('to_check') && !n('rejected')) return '取り込みました。予備のファイルの方が新しい ' + n('stale') + '件は、そのまま残しています';
    return r.status === 'ok' ? '取り込み済みです（' + when(r.at) + '）' : '取り込みました。PRIVATE STUDIO で確かめることが ' + n('to_check') + '件' + (n('rejected') ? '、取り込めない行が ' + n('rejected') + '件' : '') + 'あります';
  }
  const PASS = '読まれるもの：大会・遠征の名前、日程、場所と、それに結び付いた費用の日付、区分、金額（全期間）。読まれないもの：支払先、メモ、カード、領収書、収入、残高、大会に結び付いていない費用。';
  const copyBtn = (id, value) => btn('コピー', { cls: 'sm', id, onclick: () => navigator.clipboard.writeText(value).then(() => toast('コピーしました', 'ok'), () => toast('コピーできませんでした。値を長押しして選んでください', 'err')) });
  function studioCard(s, refresh) {
    const box = inp('lk-hash', 'text', '', { placeholder: '英数字64文字', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
    const reg = label => btn(label, { cls: 'primary', id: 'lk-reg', onclick: act(async () => {
      const hash = box.value.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('照合用の値は、0〜9 と a〜f の64文字です。PRIVATE STUDIO の画面からもう一度コピーしてください');
      if (!(await confirmDlg('PRIVATE STUDIO が費用を読めるようにしますか？', { detail: PASS + 'いつでも切れます。', ok: 'つなぐ' }))) return;
      await owner(() => AI.call('/v1/link/studio/register', { hash }), 'PRIVATE STUDIO とつなぐために、もう一度本人確認をしてください。');
      box.value = ''; Drafts.saved(root); setStudio(true); const r = await CloudSync.syncNow(); toast(r.lastErrorCode ? 'つなぎました。同期が終わると、読めるようになります' : 'つなぎました', 'ok');
    }, refresh) });
    const kids = [h('h3', { class: 'sub', text: 'PRIVATE STUDIO' })], expired = !s.on && s.expiresAt && s.expiresAt <= Date.now();
    if (!CloudSync.status().signedIn) return [...kids, h('p', { class: 'note', id: 'lk-needsync', text: '先に「iPhone と Mac の同期」を始めると、つなげるようになります。' })];
    if (!s.on) {
      if (expired) kids.push(h('p', { class: 'note warn-note', id: 'lk-expired', text: '鍵の期限が切れています。PRIVATE STUDIO で新しい鍵を作り、表示された値を貼ってください。' }));
      const at = String(CloudSync.status().url || '').replace(/\/+$/, '') + '/studio-export/v1';
      return [...kids, h('p', { class: 'note', text: PASS }),
        h('p', { class: 'note', text: '受け口の場所（PRIVATE STUDIO のサーバーの設定 MY_FINANCE_EXPORT_URL に入れます）' }), h('code', { id: 'lk-url', class: 'wrap-any', text: at }), h('div', { class: 'btn-row' }, copyBtn('lk-url-copy', at)),
        field('照合用の値（PRIVATE STUDIO の設定画面に出ます）', box, '鍵ではないので、見られても費用は読めません'), h('div', { class: 'btn-row' }, reg('つなぐ'))];
    }
    const left = Math.ceil((s.expiresAt - Date.now()) / DAY);
    kids.push(h('div', { class: 'tx-list', id: 'lk-read' }, [['最後に読まれた日時', s.read ? when(s.read.at) : 'まだありません'], ['最後に取り込まれた日時', when(s.receivedAt)], ['件数', s.read ? countText(s.read.counts) : 'なし'], ['費用の合計', s.read ? yen(s.read.counts.costs_total_yen) : 'なし']].map(([k, v]) => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-main', text: k }), h('b', { text: v })))),
      h('p', { id: 'lk-receipt', class: 'note' + (s.receipt && s.receipt.status !== 'ok' ? ' warn-note' : ''), text: receiptText(s) }));
    if (late(s)) kids.push(h('p', { class: 'note warn-note', id: 'lk-late', text: '2日以上、PRIVATE STUDIO に取り込まれていません。PRIVATE STUDIO の画面で理由を確かめてください。急ぐときは、ファイルでも渡せます。' }));
    if (s.copy && s.copy.blocked) kids.push(h('p', { class: 'note warn-note', id: 'lk-blocked', text: '費用が 5,000行を超えたため、渡すのを止めています。古い内容のまま渡すことはしません。' }));
    else kids.push(h('p', { class: 'note', id: 'lk-copy', text: s.copy ? '次に渡す内容: ' + countText(s.copy.counts) + '・合計 ' + yen(s.copy.counts.costs_total_yen) + '（' + when(s.copy.at) + ' に準備）' : '渡す内容は、次の同期で準備します' }));
    if (left <= 30) kids.push(h('p', { class: 'note warn-note', id: 'lk-left', text: '鍵の期限まであと ' + left + '日です。下の「鍵を新しくする」で入れ替えてください。' }));
    if (s.switching) kids.push(h('p', { class: 'note', id: 'lk-switching', text: '新しい鍵が初めて使われるまで（最長1日）、前の鍵も使えます。すぐに止めたいときは「つながりを切る」を押してください。' }));
    kids.push(h('details', { class: 'more', id: 'lk-renew' }, h('summary', { text: '鍵を新しくする' }), field('新しい照合用の値', box), h('div', { class: 'btn-row' }, reg('新しい値を登録'))),
      h('div', { class: 'btn-row' }, btn('つながりを切る', { cls: 'sm danger-text', id: 'lk-off', onclick: act(async () => {
        if (!(await confirmDlg('PRIVATE STUDIO とのつながりを切りますか？', { detail: 'すぐに読めなくなります。MY FINANCE のデータと、PRIVATE STUDIO に入った費用は消えません。', ok: '切る' }))) return;
        await owner(() => AI.call('/v1/link/studio/off', {}), 'つながりを切るために、本人確認をしてください。'); setStudio(false); toast('つながりを切りました', 'ok');
      }, refresh) })));
    return kids;
  }
  function fencingCard(f, refresh) {
    const make = label => btn(label, { cls: f.hash ? 'sm' : 'primary', id: 'lk-f-key', onclick: act(() => owner(() => AI.call('/v1/link/fencing/key', {}), 'MY FENCING とつなぐために、もう一度本人確認をしてください。'), refresh) });
    const kids = [h('h3', { class: 'sub', text: 'MY FENCING' }), h('p', { class: 'note', text: '大会の名前・日程・場所を、ファイルなしで読みます。結果やメモは読みません。遠征は、選んでから作ります。' })];
    if (!f.hash) return [...kids, h('div', { class: 'btn-row' }, make('つなぐ準備をする'))];
    if (f.waiting) kids.push(h('p', { text: '下の値をコピーして、MY FENCING の設定画面に貼ってください。その後に「つながるか確かめる」を押します。' }), h('code', { id: 'lk-f-hash', class: 'wrap-any', text: f.hash }),
      h('div', { class: 'btn-row' }, copyBtn('lk-f-copy', f.hash)));
    kids.push(h('p', { class: 'note', id: 'lk-f-read', text: '最後に読んだ日時: ' + when(f.readAt) }));
    if (f.error) kids.push(h('p', { class: 'note warn-note', id: 'lk-f-error', text: when(f.errorAt) + ' ' + (FAIL[f.error] || FAIL.format) }));
    kids.push(h('div', { class: 'btn-row' }, btn(f.waiting ? 'つながるか確かめる' : 'いま読み込む', { cls: 'sm primary', id: 'lk-f-go', onclick: act(async () => { const r = await readFencing(true); if (r.message) throw new Error(r.message); toast('大会 ' + r.list.events.length + '件を読みました', 'ok'); }, refresh) }), make('新しい鍵を作る'),
      btn('つながりを切る', { cls: 'sm danger-text', id: 'lk-f-off', onclick: act(async () => {
        if (!(await confirmDlg('MY FENCING とのつながりを切りますか？', { detail: '作った遠征は消えません。', ok: '切る' }))) return;
        await owner(() => AI.call('/v1/link/fencing/off', {}), 'つながりを切るために、本人確認をしてください。'); set({ fencing: false, readAt: null }); write(LIST, null); toast('つながりを切りました', 'ok');
      }, refresh) })));
    return kids;
  }
  /* 受け口が開いていないサーバーでは、何も表示しない */
  let root = null, drawn = 0;
  function mount() {
    if (root && Date.now() - drawn < 60000) return root; // 同期の途中で設定画面が描き直されても、入力中の値を消さない・何度も問い合わせない
    root = h('div', { id: 'lk-root', hidden: true });
    const draw = async () => {
      drawn = Date.now();
      if (!ready() || navigator.onLine === false) return;
      let s; try { s = await AI.call('/v1/link/status'); } catch (e) { return; }
      if (!s.studio && !s.fencing) return;
      if (s.studio) setStudio(s.studio.on); if (s.fencing) keep(s.fencing);
      const old = root.querySelector('#lk-hash'), typed = old ? old.value : ''; // 読み直しの間に入れた値を消さない
      clear(root); root.hidden = false; Drafts.saved(root);
      root.append(section('ほかのアプリとのつながり', null, s.studio ? h('div', { class: 'stack', id: 'lk-studio' }, studioCard(s.studio, draw)) : null, s.fencing ? h('div', { class: 'stack', id: 'lk-fencing' }, fencingCard(s.fencing, draw)) : null));
      const box = root.querySelector('#lk-hash'), more = root.querySelector('#lk-renew');
      if (typed && box) { box.value = typed; Drafts.touch(root); if (more) more.open = true; }
    };
    draw();
    return root;
  }
  function start(f) { onNew = f; auto(); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') auto(); }); }
  return { studioOn, fencingOn, setStudio, copyDue, copy, readFencing, unseen, markSeen, mount, start };
})();
