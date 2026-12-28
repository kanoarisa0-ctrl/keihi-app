/* fencing.js — MY FENCING が書き出した大会のファイル（private-studio-common/1、source: my_fencing）から、遠征・大会の候補を作る（2026-12-24、K-44）
   - 同じ大会の名前・日付・開催地を、もう一度手で入力しなくてよいようにするため。ファイルを読むだけで、外部とは通信しない
   - 既存の遠征は自動で上書きしない。重なりそうなときは、結び付けるか・別に作るか・何もしないかを本人が選ぶ
   - 遠征の fencingId（MY FENCING の大会 ID）は、PRIVATE STUDIO への書き出しで費用の結び付け先に使う（js/studio.js）
   - FencingCore（DOM 非依存。Node でも単体テスト可能）と FencingImport（画面） */
'use strict';
const FencingCore = (() => {
  const FORMAT = 'private-studio-common/1', MAX_BYTES = 5 * 1024 * 1024, NEAR = 3, SAME_NAME = 31, RECENT = 60, FIELDS = ['name', 'start', 'end', 'city', 'country'];
  const day = s => Math.round(Date.parse(s + 'T00:00:00Z') / 86400000);
  const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(day(s)) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
  const text = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const key = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

  /* MY FENCING で中止・削除された大会の ID（団体戦だけの取り消しは、大会そのものが残っていれば数えない） */
  const removedOf = (j, map) => [...new Set((Array.isArray(j.removed) ? j.removed : []).map(r => (r && typeof r.id === 'string' ? r.id.trim().replace(/#team$/, '') : '')).filter(id => id && !map.has(id)))];
  /* ファイルの文字列 → {items, bad}。読めないファイルは例外（本人に見せる文） */
  function parse(raw) {
    if (raw.length > MAX_BYTES) throw new Error('ファイルが大きすぎます。MY FENCING で期間を短くして書き出してください');
    let j; try { j = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (e) { throw new Error('ファイルを読めませんでした。MY FENCING で書き出した JSON ファイルを選んでください'); }
    if (j && j.format === FORMAT && j.source === 'my_finance') throw new Error('これは MY FINANCE の費用のファイルです。MY FENCING で書き出したファイルを選んでください');
    if (!j || j.format !== FORMAT || j.source !== 'my_fencing' || !Array.isArray(j.events)) throw new Error('MY FENCING で書き出したファイルではありません');
    // MY FENCING で、日程などの食い違いを本人がまだ選んでいない大会。届いた日程は後で変わることがある
    const held = new Set((Array.isArray(j.on_hold) ? j.on_hold : []).map(x => (x && x.kind === 'event' && typeof x.id === 'string' ? x.id.trim().replace(/#team$/, '') : '')));
    const map = new Map(); let bad = 0;
    for (const e of j.events) {
      // 個人戦 <id> と団体戦 <id>#team は同じ大会（費用は大会全体の共通）なので、遠征は1つにする
      const id = e && typeof e.id === 'string' ? e.id.trim().replace(/#team$/, '') : '', name = text(e && e.title, 200);
      if (!id || id.length > 200 || id.includes('#') || !name || !isDate(e.starts_on)) { bad++; continue; }
      const end = isDate(e.ends_on) && e.ends_on >= e.starts_on ? e.ends_on : '', old = map.get(id);
      if (old) { if (e.starts_on < old.start) old.start = e.starts_on; if ((end || e.starts_on) > (old.end || old.start)) old.end = end || e.starts_on; continue; }
      // 開催地は「都市, 国」の表示用の文字。区切りが無ければ都市として扱い、国は国内大会のときだけ補う
      const p = text(e.place, 120).split(/[,、，]/).map(s => s.trim()).filter(Boolean), country = p.length > 1 ? p.pop() : e.scope === 'domestic' ? '日本' : '';
      map.set(id, { id, name, start: e.starts_on, end, city: p.join(', ') === country ? '' : p.join(', '), country, ...(held.has(id) ? { hold: true } : {}) });
    }
    return { items: [...map.values()].sort((a, b) => a.start.localeCompare(b.start)), bad, at: Date.parse(j.exported_at) || 0, removed: removedOf(j, map) };
  }

  /* 重なりそうな遠征（まだ結び付いていないもの）。日程が近いか、名前が同じもの */
  function candidates(it, trips) {
    const s = day(it.start), e = day(it.end || it.start), out = [];
    for (const t of trips) {
      if (t.del || t.fencingId) continue;
      const same = key(t.name) === key(it.name);
      if (!isDate(t.start)) { if (same) out.push({ t, exact: false, d: 0 }); continue; }
      const ts = day(t.start), te = isDate(t.end) && t.end >= t.start ? day(t.end) : ts;
      if (!(ts <= e + NEAR && te >= s - NEAR) && !(same && Math.abs(ts - s) <= SAME_NAME)) continue;
      out.push({ t, exact: same && ts === s, d: Math.abs(ts - s) + (same ? 0 : 100) });
    }
    return out.sort((a, b) => a.d - b.d);
  }
  /* MY FENCING 側で前回から変わった項目だけ（本人が MY FINANCE で移動日に合わせて直した日程などを、毎回「違う」と出さない） */
  function changes(it, trip) {
    const seen = trip.fencingSeen || {};
    return FIELDS.filter(k => it[k] && it[k] !== (seen[k] || '') && it[k] !== (trip[k] || ''));
  }
  /* 大会ごとの状態: linked（登録済み）／changed（MY FENCING で変わった）／trashed（遠征がごみ箱）／similar（重なりそう。本人が選ぶ）／new
     pick は最初の選択。similar は、名前も開始日も同じ遠征が1つだけのときを除いて空（本人が選ぶまで何もしない） */
  function review(items, trips, today) {
    const linked = new Map(); for (const t of trips) if (t.fencingId && (!linked.has(t.fencingId) || linked.get(t.fencingId).del)) linked.set(t.fencingId, t);
    return items.map(it => {
      const past = day(it.end || it.start) < day(today) - RECENT, t = linked.get(it.id);
      if (t && t.del) return { it, past, status: 'trashed', trip: t, pick: 'skip' };
      if (t) { const diff = changes(it, t); return { it, past, status: diff.length ? 'changed' : 'linked', trip: t, diff, pick: diff.length ? 'keep' : '' }; }
      const c = candidates(it, trips);
      if (c.length) return { it, past, status: 'similar', cands: c.map(x => x.t), pick: c.filter(x => x.exact).length === 1 ? 'link:' + c.find(x => x.exact).t.id : '' };
      return { it, past, status: 'new', pick: past || it.hold ? 'skip' : 'new' }; // 確認中の大会は、本人が選ばない限り作らない
    });
  }
  const seenOf = it => Object.fromEntries(FIELDS.map(k => [k, it[k] || '']));
  /* 選んだ内容から、保存する遠征を作る（保存はしない）。trips は保存の直前の内容（画面を開いている間に同期で変わっていてもよいように）。
     stamp: 新しい遠征の作成日時（ファイルの書き出し日時）。同じファイルを2台で取り込んだとき、中身がまったく同じになり、同期で競合の記録が残らない */
  function apply(rows, trips, newId, stamp, now) {
    const by = new Map(trips.map(t => [t.id, t])), used = new Set(trips.filter(t => t.fencingId && !t.del).map(t => t.fencingId)), puts = [], n = { made: 0, linked: 0, updated: 0, restored: 0, unpicked: 0, stale: 0 };
    for (const { it, pick, status, trip } of rows) {
      if (pick === '') { if (status === 'similar') n.unpicked++; continue; }
      if (pick === 'skip') continue;
      const link = { fencingId: it.id, fencingSeen: seenOf(it) };
      if (pick === 'keep' || pick === 'apply') {
        const t = by.get(trip.id); if (!t || t.del || t.fencingId !== it.id) { n.stale++; continue; }
        const o = Object.assign({}, t, { fencingSeen: seenOf(it) });
        if (pick === 'apply') { for (const k of changes(it, t)) o[k] = it[k]; if (o.end && o.end < o.start) o.end = it.end; n.updated++; }
        puts.push(o); continue;
      }
      if (used.has(it.id)) { n.stale++; continue; } // 別の端末で先に登録された
      if (pick === 'new') {
        // ID を大会から決める: iPhone と Mac で同じファイルを別々に取り込んでも、同期で1件になる
        const id = 'pf_' + it.id, ok = /^[\w.:@+-]{1,200}$/.test(id) && !by.has(id);
        const o = Object.assign({ id: ok ? id : newId(), _t: 'trip', kind: '大会', memo: '', created: stamp, updated: stamp }, seenOf(it), link);
        puts.push(o); by.set(o.id, o); n.made++;
      } else {
        const t = by.get(pick.replace(/^(link|restore):/, '')), back = pick.startsWith('restore:');
        if (!t || (back ? t.fencingId !== it.id : t.del || t.fencingId)) { n.stale++; continue; }
        const o = Object.assign({}, t, link, { fencingAt: now || stamp }); delete o.del; // 費用の結び付け先が大会に変わった日時（js/studio.js）
        if (back) n.restored++;
        else { // 本人が入れた内容は変えず、空いている項目だけ補う
          if (!o.start) { o.start = it.start; o.end = o.end || it.end; }
          if (!o.city && !o.country) { o.city = it.city; o.country = it.country; }
          n.linked++;
        }
        puts.push(o); by.set(o.id, o);
      }
      used.add(it.id);
    }
    return { puts, n };
  }
  return { parse, candidates, changes, review, apply, MAX_BYTES };
})();

const FencingImport = (() => {
  const LABEL = { name: '名前', start: '開始日', end: '終了日', city: '都市', country: '国' };
  const allTrips = () => [...Store.st.misc.values()].filter(d => d._t === 'trip'); // ごみ箱の遠征も含める（同じ大会を黙って2つ作らない）
  /* 「今のまま」を選んだだけ（本人の内容は変わらない）なら、更新日時を変えない。2台で同じように選んでも、同期で競合の控えを作らない */
  const onlySeen = o => { const f = x => JSON.stringify(Object.entries(Object.assign({}, x, { fencingSeen: 0 })).sort()); return f(o) === f(Store.st.misc.get(o.id)); };
  const when = o => (o.start ? fmtDate(o.start) + (o.end && o.end !== o.start ? ' 〜 ' + fmtDate(o.end) : '') : '日程未設定');
  const place = o => [o.city, o.country].filter(Boolean).join(', ');
  /* つないであるときは MY FENCING から直接読む（js/links.js）。読めないときは、いままでどおりファイルから */
  async function start() {
    if (typeof Links === 'undefined' || !Links.fencingOn()) return fromFile();
    const r = await Links.readFencing(true);
    if (r.list) { try { open(FencingCore.parse(JSON.stringify(r.list))); Links.markSeen(); return; } catch (e) { r.message = e.message; } }
    const s = Sheet.open({ title: 'MY FENCING から読み込めませんでした', body: h('div', { class: 'stack', id: 'fi-fail' }, h('p', { text: r.message }), h('p', { class: 'note', text: '登録済みの遠征は変わりません。急ぐときは、MY FENCING で書き出したファイルも使えます。' }),
      h('div', { class: 'btn-row' }, btn('もう一度読む', { cls: 'primary', id: 'fi-retry', onclick: () => { s.close(); start(); } }), btn('ファイルから読み込む', { id: 'fi-file', onclick: () => { s.close(); fromFile(); } }))) });
  }
  async function fromFile() {
    const [f] = await pickFile('.json,application/json'); if (!f) return;
    try {
      if (f.size > FencingCore.MAX_BYTES) throw new Error('ファイルが大きすぎます。MY FENCING で期間を短くして書き出してください');
      open(FencingCore.parse(await f.text()));
    } catch (e) { toast(e.message || 'ファイルを読めませんでした', 'err'); }
  }
  function open({ items, bad, at, removed }) {
    const cut = allTrips().filter(t => !t.del && t.fencingId && (removed || []).includes(t.fencingId));
    const rows = FencingCore.review(items, allTrips(), today()), done = rows.filter(r => r.status === 'linked'), act = rows.filter(r => r.status !== 'linked');
    const count = k => rows.filter(r => r.pick.split(':')[0] === k).length;
    const go = btn('反映する', { cls: 'primary big', id: 'fi-go', onclick: () => {
      if (go.disabled) return;
      const links = rows.map(r => r.pick).filter(p => p.startsWith('link:'));
      if (new Set(links).size < links.length) { toast('1つの遠征に結び付けられる大会は1つです。もう一方は「登録しない」を選んでください', 'err'); return; }
      go.disabled = true; save();
    } });
    const save = async () => {
      const { puts, n } = FencingCore.apply(rows, allTrips(), () => uid('p'), at && at < Date.now() ? new Date(at).toISOString() : nowIso(), nowIso());
      try { for (const o of puts) { if (Store.st.misc.has(o.id) && !onlySeen(o)) Store.put('misc', o); else Store.putRaw('misc', o); await Store.written(o.id); } }
      catch (e) { toast('この端末に保存できませんでした。容量を確認してください', 'err'); go.disabled = false; return; }
      sh.close();
      const L = [n.made && '遠征を' + n.made + '件作りました', n.linked && n.linked + '件を結び付けました', n.updated && n.updated + '件を更新しました', n.restored && n.restored + '件をごみ箱から戻しました'].filter(Boolean);
      const rest = [n.unpicked && '選んでいない' + n.unpicked + '件は登録していません', n.stale && n.stale + '件は、その間に内容が変わったため飛ばしました'].filter(Boolean);
      toast([...L, ...rest].join('。') || '変更はありません', rest.length ? 'warn' : 'ok');
    };
    const label = () => {
      const p = [['作る', count('new')], ['結び付ける', count('link')], ['更新', count('apply')], ['戻す', count('restore')]].filter(x => x[1]).map(x => x[0] + x[1] + '件');
      go.querySelector('span').textContent = '反映する' + (p.length ? '（' + p.join('・') + '）' : ''); go.disabled = !p.length && !count('keep');
    };
    const row = (r, i) => {
      const { it } = r, opts = [], kids = it.hold ? [h('p', { class: 'note warn-note fi-hold', text: 'MY FENCING で日程などを確認中です。先に MY FENCING で選ぶと、決まった内容が届きます' })] : [];
      if (r.status === 'similar') { for (const t of r.cands) opts.push(['link:' + t.id, '「' + t.name + '」（' + when(t) + '）と同じ']); opts.push(['new', '別の遠征として作る'], ['skip', '登録しない']); kids.push(h('p', { class: 'note warn-note', text: '日程か名前が近い遠征があります。どれと同じか選んでください（既存の内容は変えません）' })); }
      else if (r.status === 'changed') { opts.push(['keep', '今のまま'], ['apply', 'MY FENCING に合わせる']); kids.push(h('p', { class: 'note warn-note', text: 'MY FENCING で変わった項目: ' + r.diff.map(k => LABEL[k] + ' ' + (r.trip[k] || '（空）') + ' を ' + it[k] + ' に').join('、') })); }
      else if (r.status === 'trashed') { opts.push(['skip', '登録しない'], ['restore:' + r.trip.id, 'ごみ箱から戻す']); kids.push(h('p', { class: 'note', text: 'この大会の遠征は、ごみ箱にあります' })); }
      else opts.push(['new', '遠征を作る'], ['skip', '登録しない']);
      return h('div', { class: 'card fi-row', 'data-id': it.id, 'data-status': r.status }, h('b', { text: it.name }), h('small', { class: 'muted', text: [when(it), place(it)].filter(Boolean).join(' / ') }), ...kids,
        pickGrid('fi-' + i, opts, r.pick, { headCount: opts.length, onChange: v => { r.pick = v || ''; label(); } }));
    };
    const list = f => act.map((r, i) => (f(r) ? row(r, i) : null)).filter(Boolean), nowRows = list(r => !r.past || r.status !== 'new'), old = list(r => r.past && r.status === 'new');
    const sh = Sheet.open({ title: 'MY FENCING の大会から追加', footer: [go], body: h('div', { class: 'stack', id: 'fi-body' },
      h('p', { id: 'fi-count', text: '大会 ' + items.length + '件' + (done.length ? '（うち登録済み ' + done.length + '件）' : '') }),
      bad ? h('p', { class: 'note warn-note', id: 'fi-bad', text: '名前か開始日を確認できない ' + bad + '件は読み込みませんでした' }) : null,
      cut.length ? h('p', { class: 'note warn-note', id: 'fi-removed', text: 'MY FENCING で中止または削除された大会: ' + cut.map(t => t.name).join('、') + '。遠征と費用は残しています。不要なら、遠征の画面で削除してください' }) : null,
      act.length ? null : h('p', { class: 'note', text: '新しく登録する大会はありません。' }),
      nowRows, old.length ? h('details', { id: 'fi-old' }, h('summary', { text: '終わってから2か月以上たった大会（' + old.length + '件）' }), h('div', { class: 'stack' }, old)) : null,
      h('p', { class: 'note', text: '遠征の名前・日程・開催地だけを使います。取引や領収書は変わりません。日程は、作った後に移動日に合わせて直せます。' })) });
    label();
  }
  return { start, open, allTrips };
})();
if (typeof module !== 'undefined') module.exports = FencingCore;
