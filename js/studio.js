/* studio.js — 大会・遠征ごとの費用を、本人の別のアプリ（PRIVATE STUDIO）用の JSON に書き出す（2026-12-22、K-41）
   - 読むだけ: 取引・遠征・領収書は変更しない。ファイルを端末に保存するだけで、外部には送信しない
   - StudioCore（DOM 非依存。Node でも単体テスト可能）と StudioExport（画面）
   - 書き出した費用の控え（misc _t:'stexp'、追記だけ）: 支出を完全に削除した・遠征から外した・遠征を削除したときに、
     同じ ID を 0円で書き出して、取り込み先に古い金額を残さないため。書き出すたびに、前回から変わった行だけを新しい控えに足す
     （上書きしないので、iPhone と Mac で別々に書き出しても同期で競合しない）
   - 費用の ID は常に取引の ID（連携仕様 v3）。金額・日付・結び付け先が変わっても変えない。
     遠征に結び付いていない費用は event_id を '#free' にする（取り込み先は前の結び付けを外し、大会・期間の合計に入れない） */
'use strict';
const StudioCore = (() => {
  const C = () => (typeof Calc !== 'undefined' ? Calc : require('./calc.js'));
  const B = () => (typeof Billing !== 'undefined' ? Billing : require('./billing.js'));
  const FORMAT = 'private-studio-common/1', FREE = '#free', MAX_ROWS = 5000, MAX_YEN = 100000000, CHUNK = 400, SEASON_MONTH = 8, SKEW = 5 * 60000;
  const KIND = { '大会': 'competition', '合宿': 'camp' };
  const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
  const p2 = n => String(n).padStart(2, '0');

  /* 競技シーズン（8月始まり）。開始年を返す: 2026-08-01〜2027-07-31 → 2026 */
  const seasonOf = d => +d.slice(0, 4) - (+d.slice(5, 7) < SEASON_MONTH ? 1 : 0);
  const seasonLabel = y => y + '-' + (y + 1);
  /* 期間 {type:'year'|'season'|'custom'|'all', y, from, to} → {from, to}（空は制限なし） */
  function range(p) {
    if (p.type === 'year') return { from: p.y + '-01-01', to: p.y + '-12-31' };
    if (p.type === 'season') return { from: p.y + '-' + p2(SEASON_MONTH) + '-01', to: (p.y + 1) + '-' + p2(SEASON_MONTH - 1) + '-31' };
    if (p.type === 'custom') return { from: p.from || '', to: p.to || '' };
    return { from: '', to: '' };
  }
  const inRange = (d, r) => (!r.from || d >= r.from) && (!r.to || d <= r.to);

  /* 控えの行: [費用のID, 遠征のID（空＝結び付いていない）, 利用日, カテゴリー, 金額, 1=対象から外れたので0円で出した, MY FENCING の大会 ID（結び付いた遠征だけ）] */
  /* 行の変更日時（updated_at）＝その費用・遠征をアプリで最後に保存した日時。メモだけの変更でも進める：
     同期は1件まるごと新しい方を残すので、渡す項目だけの日時にすると、取り込み先に残る内容がこのアプリと食い違うことがある。
     結び付け先の大会だけが変わったときは、結び付けた・外した日時（遠征の fencingAt） */
  const lastOf = (...v) => { const a = v.filter(s => typeof s === 'string' && !isNaN(Date.parse(s))).map(s => new Date(s).toISOString()).sort(); return a.length ? a[a.length - 1] : ''; };
  const savedAt = o => (o && (lastOf(o.updated) || lastOf(o.created))) || '';
  const costAt = (t, trip) => lastOf(savedAt(t), trip && trip.fencingAt);
  /* 対象から外れた日時：ごみ箱に入れた・遠征から外した・遠征を削除した。完全に消した費用は分からない（空） */
  const endedAt = (t, trip) => (t ? lastOf(savedAt(t), t.del, trip && trip.del) : '');
  const same = (a, b) => !!a && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && !!a[5] === !!b[5] && (a[6] || '') === (b[6] || '');
  function readLedger(docs) {
    const last = new Map(), trips = new Map(), count = new Map(), when = new Map();
    const list = (docs || []).filter(d => d && Array.isArray(d.rows)).sort((a, b) => (a.n || 0) - (b.n || 0) || String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)));
    for (const d of list) for (const r of d.rows) {
      last.set(r[0], r); when.set(r[0], d.at); count.set(r[0], (count.get(r[0]) || 0) + 1);
      if (r[1]) { if (!trips.has(r[1])) trips.set(r[1], new Set()); trips.get(r[1]).add(d.b); }
    }
    return { last, trips, count, when, n: list.reduce((m, d) => Math.max(m, d.n || 0), 0), at: list.reduce((m, d) => (String(d.at) > m ? String(d.at) : m), '') };
  }

  /* 書き出す内容を決める（何も保存しない）。
     txs: 取引（ごみ箱を含んでもよい）／misc: 遠征（同じ）／ledger: 控えの一覧／period・mode（'trip'＝遠征に結び付いた費用だけ、'all'＝すべての支出）。
     deltaOnly: 前回から変わった行だけを返す（ホームの「やること」用。遠征ごとの合計の計算を省く） */
  function plan({ txs, trips, ledger, period, mode, now, deltaOnly, held }) {
    // 両方の端末の直しが食い違い、本人の選択を待っている費用・遠征（K-46）。行を出さないので、取り込み先には前に渡した値が残る
    const wait = { tx: new Set((held && held.tx) || []), trip: new Set((held && held.trip) || []) };
    const r = range(period), led = readLedger(ledger), tripMap = new Map((trips || []).filter(t => t && !t.del).map(t => [t.id, t]));
    const usable = t => !!String(t.name || '').trim() && isDate(t.start);
    const live = new Map(), hold = new Set(), notes = { noStart: new Map(), missing: [], bad: [], conflict: [], provisional: 0, refundWait: 0, billDiff: [], late: [], zero: 0, free: 0, linked: 0 };
    const liveTxs = (txs || []).filter(t => t && !t.del && t.kind === 'exp');
    for (const t of liveTxs) {
      const trip = t.tripId ? tripMap.get(t.tripId) : null, key = t.id;
      // 開始日の無い遠征は取り込み先が受け付けない。その費用は「結び付け先が無い」扱いにして、本人に知らせる
      if (trip && !usable(trip)) { notes.noStart.set(trip.id, trip); continue; }
      const amt = Math.round(C().eff(t));
      if (wait.tx.has(t.id) || (t.tripId && wait.trip.has(t.tripId))) { hold.add(key); live.set(key, { t, trip, hold: 'conflict' }); continue; }
      if (C().isMissing(t)) { hold.add(key); live.set(key, { t, trip, hold: 'missing' }); continue; } // 分からない金額を 0円にしない
      if (!isDate(t.date) || amt > MAX_YEN) { hold.add(key); live.set(key, { t, trip, hold: 'bad' }); continue; }
      live.set(key, { t, trip, row: [key, trip ? trip.id : '', t.date, String(t.cat || 'その他').slice(0, 40), amt].concat(trip && trip.fencingId ? [0, trip.fencingId] : []) });
    }
    // 期間外でも、書き出し済みの遠征で前回から変わったもの（返金・修正・追加・紐付けの変更）は遠征ごと含める。
    // 前回のファイルを取り込んでいなくても漏れないように、一度変わった遠征は以後も含める
    const pick = new Set(), late = new Set(), changed = x => !same(led.last.get(x.row[0]), x.row);
    const known = x => led.trips.has(x.trip.id) || led.last.has(x.t.id);
    for (const t of tripMap.values()) if (usable(t) && inRange(t.start, r)) pick.add(t.id);
    for (const [id, batches] of led.trips) if (batches.size > 1 && tripMap.has(id) && usable(tripMap.get(id)) && !pick.has(id)) { pick.add(id); late.add(id); }
    for (const x of live.values()) if (x.row && x.trip && !pick.has(x.trip.id) && known(x) && changed(x)) { pick.add(x.trip.id); late.add(x.trip.id); }

    const rows = [], out = [], per = new Map();
    // 書き出し済みの費用を、前と同じ結び付け先のまま 0円にする
    const zero = l => { rows.push([l[0], l[1], l[2], l[3], 0, 1].concat(l[6] ? [l[6]] : [])); notes.zero++; };
    for (const id of pick) per.set(id, { trip: tripMap.get(id), n: 0, total: 0, hold: 0, late: late.has(id) });
    for (const [key, x] of live) {
      if (x.trip) {
        const p = per.get(x.trip.id); if (!p) continue;
        if (x.hold) { p.hold++; notes[x.hold].push(x.t); continue; }
        p.n++; p.total += x.row[4];
      } else {
        const l = led.last.get(key), want = mode === 'all' && (!isDate(x.t.date) || inRange(x.t.date, r));
        if (x.hold && want) notes[x.hold].push(x.t);
        if (x.hold || !want) {
          if (!l || x.hold === 'conflict') continue; // どちらの内容か決まっていないので、前に渡した値を 0円にも変えない
          if (l[1]) { zero(l); continue; } // 遠征から外した: 前の遠征に金額を残さない
          if (x.hold || !(changed(x) || led.count.get(key) > 1)) continue;
        }
        notes.free++;
      }
      if (C().isProvisional(x.t)) notes.provisional++;
      if (x.t.cardRefundPending || B().refundPending(x.t) > 0) notes.refundWait++;
      rows.push(x.row);
    }
    // 書き出し済みなのに、いまは対象でない費用（完全削除・ごみ箱・遠征から外した・遠征の削除）→ 同じ ID を 0円で。
    // 期間の外にあるだけの費用は live に残っているので、ここには入らない
    for (const [key, l] of led.last) if (!live.has(key) && !wait.tx.has(key) && !wait.trip.has(l[1])) zero(l);
    const delta = rows.filter(x => !same(led.last.get(x[0]), x));
    if (deltaOnly) return { delta, led, live };
    const allTx = new Map((txs || []).filter(Boolean).map(t => [t.id, t])), allTrip = new Map((trips || []).filter(Boolean).map(t => [t.id, t]));
    for (const row of rows) {
      const t = allTx.get(row[0]), trip = t && allTrip.get(t.tripId), up = row[5] ? endedAt(t, trip) : costAt(t, trip);
      out.push(Object.assign({ id: row[0], event_id: row[6] || row[1] || FREE, spent_on: row[2], category: row[3], amount_yen: row[4] }, up ? { updated_at: up } : {}));
    }
    const events = [];
    for (const p of per.values()) {
      const t = p.trip;
      // 費用が1件も無い遠征は出さない（取り込み先に空の記録を作らない）
      if (!p.n) { if (!p.hold) per.delete(t.id); continue; }
      // MY FENCING の大会と結び付いた遠征は、費用だけを大会の ID で出す。遠征として出すと、名前や移動日の違いで取り込み先に同じ大会が2件できるため
      if (t.fencingId) { notes.linked++; continue; }
      const e = { id: t.id, kind: KIND[t.kind] || 'other', title: String(t.name).trim().slice(0, 200), starts_on: t.start };
      if (isDate(t.end) && t.end >= t.start) e.ends_on = t.end;
      const place = [t.city, t.country].map(s => String(s || '').trim()).filter(Boolean).join(', ');
      if (place) e.place = place.slice(0, 120);
      if (savedAt(t)) e.updated_at = savedAt(t);
      events.push(e);
    }
    const totals = [...per.values()].map(p => {
      const st = B().tripStatus(p.trip, liveTxs);
      if (st.docDiff) notes.billDiff.push({ trip: p.trip, diff: st.docDiff });
      if (p.late) notes.late.push(p.trip);
      const app = Math.round(C().tripSummary(p.trip, liveTxs).total);
      return { id: p.trip.id, name: p.trip.name, n: p.n, total: p.total, app, ok: Math.abs(app - p.total) <= p.n * 0.5, hold: p.hold };
    });
    notes.noStart = [...notes.noStart.values()];
    // 書き出し日時は前回より後にする（端末ごとの時計の小さなずれで、取り込み先に「古いファイル」と判定されないため）。
    // 5分を超えるずれは追いかけない: 未来の日時のファイルは取り込み先が受け付けないので、今の日時のまま出して本人に知らせる
    const nowMs = Date.parse(now || new Date().toISOString()), lastMs = Date.parse(led.at) || 0;
    notes.clock = lastMs - nowMs > SKEW;
    const at = new Date(notes.clock ? nowMs : Math.max(nowMs, lastMs + 1)).toISOString();
    for (const c of [...out, ...events]) if (!c.updated_at) c.updated_at = at; // 完全に消した費用など、日時が残っていない行
    return { file: { format: FORMAT, source: 'my_finance', exported_at: at, events, costs: out }, seq: led.n + 1, totals, notes, delta, nRows: events.length + out.length, tooMany: events.length + out.length > MAX_ROWS };
  }
  /* 前回の書き出しの後に変わった費用の行（一度も書き出していなければ空）。
     書き出したことのない遠征の費用は、前回の書き出しより後に登録・変更したものだけ（昔の遠征を出さないと決めた本人に、ずっと知らせ続けない） */
  function pending({ txs, trips, ledger }) {
    if (!(ledger || []).length) return [];
    const { delta, led, live } = plan({ txs, trips, ledger, period: { type: 'all' }, mode: 'trip', deltaOnly: true });
    const newer = o => !!o && String(o.updated || '') > led.at;
    return delta.filter(r => { const x = live.get(r[0]); return led.last.has(r[0]) || led.trips.has(r[1]) || (!!x && (newer(x.t) || newer(x.trip))); });
  }
  /* PRIVATE STUDIO が直接読むための写しの材料（2026-12-24、K-47）。本人がつないだときだけ使う（js/links.js）。
     ファイルとの違い: いつも全期間。遠征に結び付いていない費用は渡さない。確認画面が無いので、金額を決められない費用は 0円にせず hold に入れ、
     サーバーが前に渡した金額のまま渡し続ける。前に渡した費用が無くなったときの 0円も、サーバーが覚えていて足す（worker/src/link.js） */
  function copyOf({ txs, trips, ledger, now, held: h0 }) {
    const p = plan({ txs, trips, ledger, held: h0, period: { type: 'all' }, mode: 'trip', now }), led = readLedger(ledger);
    const liveTrips = (trips || []).filter(t => t && !t.del), noStart = new Set(p.notes.noStart.map(t => t.id)), linked = new Set(liveTrips.map(t => t.id));
    const waiting = (txs || []).filter(t => t && !t.del && t.kind === 'exp' && noStart.has(t.tripId)), hTx = new Set((h0 && h0.tx) || []), hTrip = new Set((h0 && h0.trip) || []), since = id => (h0.at && h0.at[id]) || now;
    // 本人の選択を待っている費用（K-46）。遠征の方が決まっていないときは、その遠征の費用も前に渡した内容のままにする
    const undecided = (txs || []).filter(t => t && t.kind === 'exp' && (hTx.has(t.id) || hTrip.has(t.tripId)) && !(t.del && !hTx.has(t.id)));
    const held = [...new Set([...p.notes.missing, ...p.notes.bad].filter(t => linked.has(t.tripId)).concat(waiting, undecided))], ids = new Set(held.map(t => t.id));
    const all = new Map((txs || []).filter(Boolean).map(t => [t.id, t])), allTrip = new Map((trips || []).filter(Boolean).map(t => [t.id, t]));
    const ended = {}; for (const t of all.values()) if (t.kind === 'exp' && (t.del || !linked.has(t.tripId))) { const v = endedAt(t, allTrip.get(t.tripId)); if (v) ended[t.id] = v; }
    const live = liveTrips.filter(t => !t.fencingId || hTrip.has(t.id)).map(t => t.id), now2 = new Set(live);
    return {
      events: p.file.events, costs: p.file.costs.filter(c => c.event_id !== FREE && !ids.has(c.id)).map(c => (all.has(c.id) ? c : Object.assign({}, c, { updated_at: '' }))), ended, live, merged: liveTrips.filter(t => t.fencingId && !hTrip.has(t.id)).map(t => ({ id: t.id, into: t.fencingId })), gone: [...led.trips.keys()].filter(id => !now2.has(id)),
      hold: held.map(t => { const l = led.last.get(t.id); return l && l[1] ? { id: t.id, last: { event_id: l[6] || l[1], spent_on: l[2], category: l[3], amount_yen: l[4], updated_at: led.when.get(t.id) } } : { id: t.id }; }),
      on_hold: [...[...hTrip].filter(id => linked.has(id)).map(id => ({ kind: 'event', id, since: since(id) })), ...undecided.map(t => ({ kind: 'cost', id: t.id, since: since(hTx.has(t.id) ? t.id : t.tripId) }))],
      skipped: { rate_missing: p.notes.missing.length, bad_value: p.notes.bad.length, trip_no_start: waiting.length }, after: led.at,
    };
  }
  /* 控えに足す記録（分割して保存）。n は書き出しの順番（端末の時計が狂っていても、どれが最新か分かるように） */
  function ledgerDocs(p, batchId, newId) {
    const { delta, seq } = p, at = p.file.exported_at;
    const docs = [];
    for (let i = 0; i < delta.length; i += CHUNK) docs.push({ id: newId(docs.length), _t: 'stexp', b: batchId, n: seq, at, rows: delta.slice(i, i + CHUNK) });
    return docs;
  }
  return { FORMAT, MAX_ROWS, seasonOf, seasonLabel, range, readLedger, plan, pending, copyOf, ledgerDocs };
})();

const StudioExport = (() => {
  function held() {
    const o = { tx: [], trip: [], at: {} };
    if (typeof CloudSync !== 'undefined') for (const c of CloudSync.conflicts()) {
      const type = Merge.typeOf(c.kind, Store.st[c.kind].get(c.rid)), s = Merge.EXPORTED[type];
      if (s && c.groups.some(g => s.has(g.id))) { o[type].push(c.rid); o.at[c.rid] = c.at; }
    }
    return o;
  }
  const data = () => ({ txs: [...Store.st.tx.values()], trips: FencingImport.allTrips(), ledger: Store.all('stexp'), held: held() });
  const pending = () => StudioCore.pending(data());
  function make(period, mode) {
    const d = data(), p = StudioCore.plan(Object.assign({ period, mode, now: nowIso() }, d)), ids = new Set(p.file.costs.map(c => c.id));
    p.notes.outside = StudioCore.pending(d).filter(r => !ids.has(r[0])).map(r => d.trips.find(t => t.id === r[1])).filter(Boolean);
    return p;
  }
  /* 同期を使っているときは、書き出す前に同期を終わらせる。もう一方の端末の変更や控えが届いていないと、
     古い金額になったり、まだ届いていない費用を「削除された」と見なして 0円にしたりするため。同期が未設定なら何もしない */
  async function syncFirst() {
    const st = () => CloudSync.status();
    if (!st().configured) return true;
    if (st().signedIn && st().online) { toast('書き出す前に同期しています'); const s = await CloudSync.syncNow(); if (!s.lastErrorCode && s.signedIn) return true; }
    if (!st().lastSyncAt) { toast('最初の同期が終わっていないため、書き出せません。同期が終わってからもう一度お試しください', 'err'); return false; }
    return confirmDlg('同期できていません。もう一方の端末での変更が入っていない可能性があります。このまま書き出しますか？', { ok: 'このまま書き出す' });
  }
  /* 控えを先に保存してからファイルを作る（逆だと、控えの保存に失敗したときに、後で削除した費用を 0円にできない） */
  async function run(period, mode) {
    if (!(await syncFirst())) return null;
    const p = make(period, mode);
    if (p.tooMany) { toast('1つのファイルは' + StudioCore.MAX_ROWS + '行までです。期間を短くしてください', 'err'); return null; }
    if (!p.file.costs.length) { toast('書き出す費用がありません', 'err'); return null; }
    const b = uid('x'), docs = StudioCore.ledgerDocs(p, b, i => b + '_' + i);
    try { for (const d of docs) { Store.put('misc', d); await Store.written(d.id); } }
    catch (e) { toast('書き出しの記録を保存できなかったため、中止しました', 'err'); return null; }
    const d = new Date(), stamp = today().replace(/-/g, '') + '-' + [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => pad2(n)).join('');
    // 控えをすぐに送る（結果は待たない）。もう一方の端末で続けて削除・書き出しをしても、古い金額を 0円にできるように
    if (CloudSync.status().configured) CloudSync.syncNow().catch(() => {});
    return (await IO.save('private-studio-finance-' + stamp + '.json', JSON.stringify(p.file, null, 1))) ? p : null;
  }
  function noteLines(p) {
    const n = p.notes, names = a => a.slice(0, 3).map(t => t.name).join('、') + (a.length > 3 ? ' ほか' + (a.length - 3) + '件' : ''), L = [];
    if (n.clock) L.push(['clock', 'この端末の日時が、前回書き出した端末より遅れています。日時の設定を「自動」にしてから書き出してください。PRIVATE STUDIO で古いファイルと判定されることがあります', 1]);
    if (n.billDiff.length) L.push(['bill', '請求書の遠征費総額と、登録した支払いの合計が違います: ' + names(n.billDiff.map(x => x.trip)) + '。予納金の二重計上・登録漏れがないか、遠征の画面で確認してください', 1]);
    if (n.noStart.length) L.push(['nostart', '開始日が無い遠征は書き出せません: ' + names(n.noStart) + '。遠征の編集で開始日を入れてください', 1]);
    if (n.conflict.length) L.push(['conflict', '両方の端末で違う内容に直され、選択を待っている費用 ' + n.conflict.length + '件は書き出しません（以前に書き出した分は、前の金額が残ります）。ホームの「両方の端末で直したデータ」で選んでから、もう一度書き出してください', 1]);
    if (n.missing.length) L.push(['missing', '円換算未確定 ' + n.missing.length + '件は書き出しません（0円にはしません。以前に書き出した分は、確定するまで前の金額が残ります）', 1]);
    if (n.bad.length) L.push(['bad', '日付または金額を確認できない ' + n.bad.length + '件は書き出しません', 1]);
    if (p.totals.some(t => !t.ok)) L.push(['total', '総費用と一致しない遠征があります: ' + names(p.totals.filter(t => !t.ok)), 1]);
    if (n.provisional) L.push(['prov', '暫定の円換算 ' + n.provisional + '件を含みます。確定した後にもう一度書き出すと、金額が更新されます']);
    if (n.refundWait) L.push(['refund', 'まだ反映していない返金が ' + n.refundWait + '件あります。返金を記録した後に、もう一度書き出してください']);
    if (n.late.length) L.push(['late', '期間外でも、前回の書き出しから変更があった遠征を含みます: ' + names(n.late)]);
    if (n.outside && n.outside.length) L.push(['outside', '選んだ期間の外に、まだ書き出していない費用が ' + n.outside.length + '件あります: ' + names([...new Set(n.outside)]) + '。「全期間」を選ぶと入ります', 1]);
    if (n.linked) L.push(['linked', 'MY FENCING の大会に結び付いた遠征 ' + n.linked + '件は、同じ大会の費用として入ります。PRIVATE STUDIO では、先に MY FENCING のファイルを読み込んでください']);
    if (n.free) L.push(['free', '大会・遠征に結び付いていない費用 ' + n.free + '件を含みます。PRIVATE STUDIO では、大会や期間の合計に入りません']);
    if (n.zero) L.push(['zero', '削除した費用・遠征から外した費用 ' + n.zero + '件を 0円で書き出します（以前の金額を残さないため）']);
    return L.map(([id, text, warn]) => h('p', { class: 'note' + (warn ? ' warn-note' : ''), id: 'st-n-' + id, text }));
  }
  const totalList = p => h('div', { class: 'tx-list', id: 'st-totals' }, p.totals.map(t => h('div', { class: 'tx-row static' }, h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: t.name }), h('span', { class: 'tx-sub', text: '費用 ' + t.n + '件' })), h('span', { text: yen(t.total) }))));
  const countText = p => '大会・遠征 ' + p.totals.filter(t => t.n).length + '件・費用 ' + p.file.costs.length + '件';

  /* 取り込み先の確認画面の「合計」は、ファイルの全行の合計（遠征に結び付いていない費用も含む）。本人が足し算をせずに見比べられるように、同じ数字を出す */
  const sumLine = p => h('p', { id: 'st-sum' }, h('b', { text: '合計 ' + yen(p.file.costs.reduce((s, c) => s + c.amount_yen, 0)) }), h('span', { class: 'note', text: '　PRIVATE STUDIO の確認画面の「合計」と同じになります' }));

  function open() {
    const td = today(), starts = Store.all('trip').map(t => t.start).filter(Boolean);
    const years = f => [...new Set([f(td), ...starts.map(f)])].sort((a, b) => b - a);
    const period = { type: 'year', y: +td.slice(0, 4), from: '', to: '' };
    let mode = 'trip';
    const slot = h('div', { class: 'stack' }), pv = h('div', { class: 'stack', id: 'st-preview', 'aria-live': 'polite' });
    const go = btn('書き出す', { icon: 'down', cls: 'primary big', id: 'st-go', onclick: async () => {
      if (go.disabled) return; go.disabled = true;
      const p = await run(Object.assign({}, period), mode).catch(e => { console.error(e); toast('書き出せませんでした', 'err'); return null; });
      if (!p) { draw(); return; }
      sh.close();
      Sheet.open({ title: 'ファイルを作りました', body: h('div', { class: 'stack', id: 'st-done' },
        h('p', { text: countText(p) + 'のファイルを作りました。PRIVATE STUDIO にはまだ入っていません。' }),
        h('p', { class: 'note', text: 'PRIVATE STUDIO の「活動の記録 › MY FINANCE・MY FENCING から読み込む」で、このファイルを選んでください。いつも一番新しいファイルを使ってください。' }),
        sumLine(p), noteLines(p), totalList(p)) });
    } });
    const draw = () => {
      const p = make(period, mode), badRange = period.type === 'custom' && period.from && period.to && period.from > period.to;
      go.disabled = badRange || p.tooMany || !p.file.costs.length;
      clear(pv);
      if (badRange) { pv.append(h('p', { class: 'note warn-note', text: '終了日は開始日以降にしてください' })); return; }
      pv.append(h('p', { id: 'st-count', text: p.file.costs.length ? countText(p) + 'を書き出します' : 'この条件で書き出す費用はありません' }));
      if (p.tooMany) pv.append(h('p', { class: 'note warn-note', text: '1つのファイルは' + StudioCore.MAX_ROWS + '行までです。期間を短くしてください' }));
      if (p.file.costs.length) pv.append(sumLine(p));
      pv.append(...noteLines(p), totalList(p));
    };
    const drawPeriod = () => {
      clear(slot);
      if (period.type === 'year') { period.y = +td.slice(0, 4); slot.append(field('年', pickGrid('st-year', years(d => +d.slice(0, 4)).map(y => [y, y + '年']), period.y, { headCount: 4, onChange: v => { period.y = v; draw(); } }))); }
      if (period.type === 'season') { period.y = StudioCore.seasonOf(td); slot.append(field('シーズン', pickGrid('st-season', years(StudioCore.seasonOf).map(y => [y, StudioCore.seasonLabel(y)]), period.y, { headCount: 4, onChange: v => { period.y = v; draw(); } }), '8月1日〜翌年7月31日')); }
      if (period.type === 'custom') {
        const mk = (id, k) => { const i = inp(id, 'date', period[k]); i.addEventListener('change', () => { period[k] = i.value; draw(); }); return i; };
        slot.append(h('div', { class: 'grid2' }, field('開始日', mk('st-from', 'from')), field('終了日', mk('st-to', 'to'))));
      }
      draw();
    };
    const sh = Sheet.open({ title: 'PRIVATE STUDIO 用に書き出す', footer: [go], body: h('div', { class: 'form' },
      field('期間', seg('st-type', [['year', '暦年'], ['season', 'シーズン'], ['custom', '期間を指定'], ['all', '全期間']], 'year', v => { period.type = v; drawPeriod(); }), '大会・遠征の開始日で判定します。前の年に買った航空券なども、同じ遠征の費用として入ります'),
      slot,
      field('対象', seg('st-mode', [['trip', '大会・遠征の費用だけ'], ['all', 'すべての支出']], 'trip', v => { mode = v; draw(); })),
      pv,
      h('p', { class: 'note', text: '会社負担・立替・未払いの請求を含む総費用から、返金を引いた金額です。支払先・メモ・カード・領収書・収入は含みません。ファイルはこの端末に保存するだけで、送信しません。' })) });
    drawPeriod();
  }
  const auto = () => typeof Links !== 'undefined' && Links.studioOn();
  const card = () => section('PRIVATE STUDIO との連携', null, h('div', { class: 'btn-row' }, btn('PRIVATE STUDIO 用に書き出す', { icon: 'down', id: 'ex-studio', onclick: open })),
    h('p', { class: 'note', text: '大会・遠征ごとの費用を、PRIVATE STUDIO で読み込めるファイルにします。' + (auto() ? 'いまは自動で渡しているので、ふだんは不要です（予備）。' : '') }));
  return { open, run, make, pending, card, data };
})();
if (typeof module !== 'undefined') module.exports = StudioCore;
