/* merge.js — 同じデータが iPhone と Mac の両方で直されたときの合わせ方（K-46。DOM・保存・通信に触れない）
   - 同期前の内容（base）・この端末の内容・もう一方の端末の内容を、項目の組ごとに比べる
     片方だけが直した組 … その直しを採用（両方の端末の直しが残る）
     両方が違う値に直した組 … 新しい方を仮に使い、もう一方の値をデータ自身の conf に残す → どちらの端末でも本人が選べる
   - base が分からないときは推測で合わせない（違う組はすべて conf に残す）
   - conf: { at: 最初に気づいた日時, g: { 組のid: [{ v: {項目: 値}, at }] } }。同期・バックアップの対象（データの一部なので、両方の端末に届く）
   - 前の版（v2.17.0 まで）は conf を知らないが、保存しても消さない */
'use strict';
const Merge = (() => {
  const IGNORE = new Set(['id', '_t', '_sync', 'schema', 'created', 'updated', 'hist', 'cloud', 'sample', 'conf']);
  /* 一緒に選ばないとつじつまが合わなくなる項目は1組にする（金額だけ・レートだけを混ぜない） */
  const GROUPS = {
    tx: [
      ['money', '金額', ['amount', 'cur', 'rate', 'rateMissing', 'jpy', 'billed', 'fee', 'fxSource', 'cardMatched']],
      ['date', '利用日', ['date', 'time']],
      ['payee', '支払先', ['payee', 'payeeAlt']],
      ['desc', '内容', ['desc']],
      ['cat', 'カテゴリー', ['cat']],
      ['method', '支払方法', ['method', 'card']],
      ['burden', '負担・精算', ['burden', 'selfJpy', 'settle', 'claimTo']],
      ['refund', '返金', ['refunds', 'refundJpy', 'cardRefundPending']],
      ['pay', '支払い・入金・請求', ['payStatus', 'dueDate', 'paidDate', 'paidVia', 'bill']],
      ['book', '経費計上日', ['bookDate']],
      ['tax', '確定申告の区分', ['tax', 'taxRatio', 'taxRate', 'taxAmt', 'incType', 'incCls']],
      ['trip', '遠征・大会', ['tripId']],
      ['proj', 'プロジェクト', ['projId']],
      ['scope', '管理区分', ['scope']],
      ['receipts', '領収書', ['receiptIds']],
      ['memo', 'メモ', ['memo']],
    ],
    rc: [
      ['link', '結び付いた取引', ['txId', 'txIds']],
      ['read', '読み取り結果', ['status', 'ocr', 'ocrErr', 'ai', 'aiPrev', 'aiErr', 'shot', 'shotRes'], true],
      ['keep', '保管のみ', ['keep']],
      ['send', '外部の AI へ送ってよいか', ['send']],
    ],
    trip: [['name', '名前', ['name']], ['kind', '種類', ['kind']], ['place', '国・都市', ['country', 'city']], ['days', '日程', ['start', 'end']], ['cur', '通貨', ['cur']], ['billDone', '最終精算', ['billDone']], ['fencing', 'MY FENCING の大会', ['fencingId']], ['memo', 'メモ', ['memo']]],
    proj: [['name', '名前', ['name']], ['type', '種類', ['type']], ['scope', '管理区分', ['scope']], ['budget', '予算', ['budget']], ['days', '期間', ['start', 'end']], ['memo', 'メモ', ['memo']]],
    sup: [['name', '名前', ['name']], ['contact', '連絡先', ['contact']], ['date', '申込日', ['date']], ['tickets', '金額・枚数・期限', ['amount', 'tickets', 'expiry']], ['pay', '入金', ['payStatus', 'paidDate']], ['memo', 'メモ', ['memo']]],
    use: [['use', '使った日・枚数', ['date', 'count', 'supId']], ['memo', 'メモ', ['memo']]],
    batch: [['title', '題名', ['title', 'target', 'claimTo']], ['txs', '含まれる取引と状況', ['txIds', 'filedDate', 'status', 'settledDate', 'amount', 'got']]],
  };
  const SETTINGS = { expCats: '支出カテゴリー', incCats: '収入カテゴリー', currencies: '通貨', methods: '支払い方法', projTypes: 'プロジェクトの種類', scopes: '管理区分', ticket: '応援チケットのルール', company: '所属企業名',
    cards: '登録カード', settleTemplates: '精算書のテンプレート', accountMap: '勘定科目の対応' };   // ここに無い設定（学習・レート・印など）は入力の補助なので、本人に選ばせない
  /* 項目が無いのと同じ意味の値。画面で開いて保存しただけで付く既定値を「直した」と数えない */
  const DEFAULTS = { tax: 'review', taxRatio: 100, burden: 'self', rateMissing: false, incType: 'cash', refundJpy: 0, scope: '個人' };
  /* PRIVATE STUDIO へ渡す内容（金額・日付・分類・結び付け先・削除）に関わる組。これが決まっていない費用は渡さない */
  const EXPORTED = { tx: new Set(['money', 'refund', 'date', 'cat', 'trip', 'del']), trip: new Set(['name', 'kind', 'place', 'days', 'fencing', 'del']) };

  const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
  function stable(v) {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (isMap(v)) return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }
  function norm1(k, v) {
    if (k === 'del') return v ? 1 : null;   // 削除した日時の違いは、違いとしない
    if (v == null || v === '' || v === DEFAULTS[k] || (Array.isArray(v) && !v.length) || (isMap(v) && !Object.keys(v).length)) return null;
    return v;
  }
  const sameKey = (k, a, b) => stable(norm1(k, a && a[k])) === stable(norm1(k, b && b[k]));
  const eq = (g, a, b) => g.keys.every(k => sameKey(k, a, b));
  const pick = (g, d) => { const o = {}; for (const k of g.keys) if (d && d[k] !== undefined) o[k] = d[k]; return o; };
  const typeOf = (kind, doc) => (kind === 'misc' ? (doc && (doc.id === 'settings' ? 'settings' : doc._t)) || '' : kind);

  /* 比べる組の一覧。決めていない項目は1つずつの組にする（minor＝本人が直接入力しない記録。食い違ったら新しい方） */
  function groupsOf(type, ...docs) {
    const out = [{ id: 'del', label: '削除', keys: ['del'] }], used = new Set(['del']);
    if (type !== 'settings') for (const [id, label, keys, minor] of GROUPS[type] || []) { keys.forEach(k => used.add(k)); out.push({ id, label, keys, minor: !!minor }); }
    for (const k of new Set([].concat(...docs.map(d => Object.keys(d || {}))))) {
      if (IGNORE.has(k) || used.has(k)) continue;
      const s = type === 'settings' && SETTINGS[k];
      out.push({ id: s ? k : 'k:' + k, label: s || '内部の記録', keys: [k], minor: !s });
    }
    return out;
  }
  const altsOf = (d, id) => (d && d.conf && d.conf.g && Array.isArray(d.conf.g[id]) ? d.conf.g[id] : []);
  const sameAlt = (g, a, b) => eq(g, a.v, b.v);
  const altKey = l => l.map(a => stable(a.v)).sort().join('|');

  /* ---- 設定の一覧の三者比較（追加・変更・削除を、要素ごとに合わせる） ---- */
  const keyFn = v => (v.every(x => isMap(x) && x.id) ? x => x.id : v.every(x => isMap(x) && x.name) ? x => x.name : v.every(x => typeof x === 'string') ? x => x : null);
  function mergeValue(b, l, r, newerLocal) {
    const win = newerLocal ? l : r, lose = newerLocal ? r : l;
    if (isMap(l) && isMap(r)) {
      const out = {}; let lost = false; const B = isMap(b) ? b : {};
      for (const k of new Set([...Object.keys(win), ...Object.keys(lose)])) {
        const L = stable(l[k]), R = stable(r[k]), O = stable(B[k]);
        const v = L === R || R === O ? l[k] : L === O ? r[k] : (lost = true, win[k] !== undefined ? win[k] : lose[k]);
        if (v !== undefined) out[k] = v;
      }
      return { v: out, lost };
    }
    if (Array.isArray(l) && Array.isArray(r) && (b == null || Array.isArray(b))) {
      const all = l.concat(r, b || []), key = keyFn(all);
      if (key && new Set(l.map(key)).size === l.length && new Set(r.map(key)).size === r.length) {
        const m = a => Object.fromEntries((a || []).map(x => ['k' + key(x), x]));
        const x = mergeValue(m(b), m(l), m(r), newerLocal), order = [...new Set([...win, ...lose].map(i => 'k' + key(i)))];
        return { v: order.filter(k => k in x.v).map(k => x.v[k]), lost: x.lost };
      }
    }
    return { v: win, lost: true };
  }

  /* 履歴（hist）は両方の端末の分をまとめる */
  function mergeHist(a, b) {
    const all = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])], seen = new Set();
    return all.filter(x => { const k = stable(x); if (seen.has(k)) return false; seen.add(k); return true; }).sort((x, y) => String(x.at).localeCompare(String(y.at))).slice(-20);
  }
  /* 片方が金額、もう片方が精算・返金・請求を直したときは、自動で合わせると計算が合わなくなることがある */
  const settled = d => !!d && (d.selfJpy != null || (!!d.settle && ((d.settle.status || 'unfiled') !== 'unfiled' || d.settle.amount != null)));
  const RISKY = { tx: [['money', 'refund', () => true], ['money', 'burden', (l, r) => settled(l) || settled(r)], ['money', 'pay', (l, r) => stable(l.bill) !== stable(r.bill)]] };

  /* 合わせる。戻り値 { doc, flagged: 本人が選ぶ組, rows: 前後の内容（記録用） } */
  function merge3({ kind, base, local, remote, newerLocal, now }) {
    if (!!local.del !== !!remote.del) newerLocal = !local.del;   // 削除と編集がぶつかったら、残す方（編集した方）を仮に使う
    const type = typeOf(kind, remote), groups = groupsOf(type, base, local, remote), win = newerLocal ? local : remote;
    const doc = Object.assign({}, newerLocal ? remote : local, win), conf = {}, flagged = [], rows = [], st = {};
    const put = (g, src) => { for (const k of g.keys) { if (src[k] === undefined) delete doc[k]; else doc[k] = src[k]; } };
    for (const g of groups) {
      const aL = altsOf(local, g.id), aR = altsOf(remote, g.id), aB = altsOf(base, g.id), same = eq(g, local, remote);
      const L = !base || !eq(g, local, base) || altKey(aL) !== altKey(aB), R = !base || !eq(g, remote, base) || altKey(aR) !== altKey(aB);
      st[g.id] = { g, L, R, aL, aR, aB, same };
    }
    const others = id => Object.values(st).filter(x => x.g.id !== id && !x.g.minor);
    for (const x of Object.values(st)) {
      const { g, L, R, aL, aR, aB, same } = x;
      if (g.id === 'del' && !same) {
        // 片方が削除、もう片方がほかの項目を直した → 消さずに残し、本人が選ぶ
        const gone = local.del ? 'local' : 'remote', other = gone === 'local' ? 'R' : 'L';
        if (!base || others('del').some(o => o[other] && !o.same)) { x.clash = true; continue; }
      }
      if (same) {
        let a = !base ? aL.concat(aR) : L === R ? (!L ? aL : !aL.length || !aR.length ? (aB.length ? [] : aL.concat(aR)) : aL.concat(aR)) : L ? aL : aR;
        x.alts = a; x.from = newerLocal ? local : remote;
      } else if (L !== R) { x.from = L ? local : remote; x.alts = L ? aL : aR; }
      else x.clash = true;
    }
    if (base) for (const [a, b, when] of RISKY[type] || []) {
      const x = st[a], y = st[b];
      if (!x || !y || x.same || y.same || x.clash || y.clash || x.from === y.from || !when(local, remote)) continue;
      x.clash = y.clash = true;
    }
    for (const x of Object.values(st)) {
      const { g, aL, aR, aB } = x;
      let alts = x.alts || [], from = x.from || win;
      if (x.clash) {
        const lose = from === local ? remote : local;
        if (g.id === 'del') { from = local.del ? remote : local; alts = aL.concat(aR, [{ v: pick(g, local.del ? local : remote), at: now }]); }
        else if (g.id === 'receipts') {
          // 領収書は、両方の端末で付けた分をどちらも残す（外した分は外す）
          const has = (d, id) => ((d && d.receiptIds) || []).includes(id), ids = [...new Set([...(local.receiptIds || []), ...(remote.receiptIds || [])])];
          from = { receiptIds: ids.filter(id => (has(local, id) && has(remote, id)) || !has(base, id)) }; alts = [];
        } else if (type === 'settings') {
          const k = g.keys[0], one = local[k] == null || remote[k] == null;
          // 保存したことのない設定は、アプリの初期値から直したと考える
          const b = base ? (base[k] !== undefined ? base[k] : typeof DEFAULT_SETTINGS !== 'undefined' ? DEFAULT_SETTINGS[k] : null) : null;
          const m = one ? { v: local[k] == null ? remote[k] : local[k], lost: false } : mergeValue(b, local[k], remote[k], newerLocal);
          from = { [k]: k === 'lastBackup' && !one ? (((local[k].at || '') > (remote[k].at || '')) ? local[k] : remote[k]) : m.v };
          alts = m.lost && !g.minor ? aL.concat(aR, [{ v: pick(g, lose), at: now }]) : [];
        } else alts = g.minor ? [] : aL.concat(aR, [{ v: pick(g, lose), at: now }]);
        // すでに本人が選び終えた値は、もう一度出さない
        const done = aB.filter(a => !aL.some(z => sameAlt(g, a, z)) || !aR.some(z => sameAlt(g, a, z)));
        alts = alts.filter(a => !done.some(z => sameAlt(g, a, z)));
      }
      put(g, from);
      const keep = []; for (const a of alts) if (!eq(g, a.v, from) && !keep.some(z => sameAlt(g, a, z))) keep.push(a);
      if (keep.length) { conf[g.id] = keep; if (x.clash) flagged.push(g.id); }
      if (!x.same) {
        const row = { g: g.id, label: g.label, local: pick(g, local), remote: pick(g, remote), result: pick(g, from) };
        if (base) row.base = pick(g, base);
        if (type !== 'settings' || !g.minor) rows.push(row);
      }
    }
    if (Object.keys(conf).length) doc.conf = { at: [local, remote].map(d => d.conf && d.conf.at).filter(Boolean).sort()[0] || now, g: conf }; else delete doc.conf;
    if (kind === 'tx' && (local.hist || remote.hist)) doc.hist = mergeHist(local.hist, remote.hist);
    return { doc, flagged, rows };
  }

  /* 本人の選択を待っている組。いまの値と同じになったもの（手で直した場合）は数えない */
  function open(kind, d) {
    if (!d || !d.conf || !d.conf.g) return [];
    const type = typeOf(kind, d), by = new Map(groupsOf(type, d, ...Object.values(d.conf.g).map(l => (l[0] || {}).v)).map(g => [g.id, g])), out = [];
    for (const id of Object.keys(d.conf.g)) {
      const g = by.get(id); if (!g) continue;
      const alts = altsOf(d, id).filter(a => a && a.v && !eq(g, a.v, d));
      if (alts.length) out.push({ id, label: g.label, keys: g.keys, alts });
    }
    return out;
  }
  /* 組の値を入れ替える。設定の一覧は重ねる（いまの内容にだけあるカード・分類を消さない） */
  function setGroup(kind, d, g, v) {
    const out = Object.assign({}, d), settings = typeOf(kind, d) === 'settings';
    for (const k of g.keys) {
      const a = d[k], b = v[k];
      if (settings && isMap(a) && isMap(b)) out[k] = Object.assign({}, a, b);
      else if (settings && Array.isArray(a) && Array.isArray(b) && keyFn(a.concat(b))) { const key = keyFn(a.concat(b)), ids = new Set(b.map(key)); out[k] = b.concat(a.filter(x => !ids.has(key(x)))); }
      else if (b === undefined) delete out[k];
      else out[k] = b;
    }
    if (g.id === 'fencing') out.fencingAt = new Date().toISOString();   // 費用の結び付け先が変わった日時（js/studio.js）
    return out;
  }
  /* picks: { 組のid: 'cur' か、選んだ値の番号 } → 選んだ後の内容。選んでいない組は conf に残す */
  function choose(kind, d, picks) {
    let out = Object.assign({}, d); const g2 = Object.assign({}, d.conf && d.conf.g), items = open(kind, d);
    for (const it of items) {
      const p = picks[it.id]; if (p == null) continue;
      if (p !== 'cur') out = setGroup(kind, out, it, it.alts[p].v);
      delete g2[it.id];
    }
    for (const id of Object.keys(g2)) if (!items.some(x => x.id === id)) delete g2[id];
    if (Object.keys(g2).length) out.conf = Object.assign({}, d.conf, { g: g2 }); else delete out.conf;
    return out;
  }
  /* いまの内容 cur と、別の版 other の違い（記録から戻すとき・前の版の控えを開くとき） */
  function diff(kind, cur, other) {
    if (!other || !cur) return [];
    const type = typeOf(kind, other);
    return groupsOf(type, cur, other).filter(g => !(type === 'settings' && (g.minor || other[g.keys[0]] === undefined)) && !eq(g, cur, other));
  }
  /* 渡す内容が決まっていない費用・遠征か */
  function held(kind, d) { const s = EXPORTED[typeOf(kind, d)]; return !!s && open(kind, d).some(x => s.has(x.id)); }
  return { GROUPS, SETTINGS, EXPORTED, IGNORE, stable, isMap, typeOf, groupsOf, eq, pick, merge3, open, choose, setGroup, diff, held };
})();
if (typeof module !== 'undefined') module.exports = Merge;
