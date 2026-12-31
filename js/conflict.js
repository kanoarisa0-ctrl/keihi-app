/* conflict.js — 同じデータが両方の端末で直されたとき、本人が違う項目ごとに選ぶ画面と、直しの記録（K-46）
   合わせ方は js/merge.js、保存と同期は js/cloud.js（conflicts・resolveConflict・restoreFrom・logs）。ここは表示と操作だけ */
'use strict';
const Conflicts = (() => {
  const list = () => (typeof CloudSync !== 'undefined' && typeof Store !== 'undefined' ? CloudSync.conflicts() : []);
  const KIND = { tx: '取引', rc: '領収書', settings: '設定', trip: '遠征・大会', proj: 'プロジェクト', sup: '支援者', use: 'チケット利用', batch: '精算申請', imp: '取り込みの記録', cardimp: 'カード明細の取り込みの記録', stexp: 'PRIVATE STUDIO 書き出しの控え' };
  const nameOf = (type, id) => { const d = id && Store.st.misc.get(id); return id ? (d && d.name) || '（見つかりません）' : 'なし'; };
  const day = d => (d ? fmtDate(d) : 'なし');

  function title(kind, d) {
    const type = Merge.typeOf(kind, d);
    if (type === 'tx') return [d.date ? fmtDate(d.date) : '', d.payee || d.desc || '（支払先なし）'].join(' ').trim();
    if (type === 'settings') return '設定';
    return ((KIND[type] || 'データ') + ' ' + (d.name || d.title || '')).trim();
  }
  /* 項目の値を、本人が見て分かる言葉にする */
  function text(type, g, d, vs, kindOf) {
    if (g.id === 'del') return d.del ? '削除（ごみ箱）' : '残す';
    if (type === 'settings') return settingsText(d[g.keys[0]], vs[g.keys[0]]);
    if (g.id.startsWith('k:') || g.id === 'read') return '内部の記録';
    if (g.id === 'memo' || g.id === 'desc' || g.id === 'payee' || g.id === 'name' || g.id === 'contact') return d[g.keys[0]] || '（空欄）';
    const parts = [], add = (l, v) => { if (v != null && v !== '') parts.push(l + v); };
    if (type === 'tx') {
      if (g.id === 'money') {
        parts.push(money(d.amount, d.cur));
        if (d.cur && d.cur !== 'JPY') parts.push('円換算 ' + (Calc.isMissing(d) ? '未確定' : yen(d.jpy)));
        if (d.billed > 0) add('カード請求額 ', yen(d.billed));
        if (d.cardMatched) parts.push('カード明細と照合済み');
      } else if (g.id === 'date') { parts.push(fmtDate(d.date)); add('', d.time); }
      else if (g.id === 'cat') parts.push(d.cat || '（未設定）');
      else if (g.id === 'method') { parts.push(d.method || '（未設定）'); if (d.card) add('', ((Store.st.settings.cards || []).find(x => x.id === d.card) || {}).name); }
      else if (g.id === 'burden') { parts.push(BURDEN_LABEL[d.burden || 'self'] || d.burden); add('精算先 ', d.claimTo); if (d.settle) add('', SETTLE_LABEL[d.settle.status]); if (d.settle && d.settle.amount != null) add('精算額 ', yen(d.settle.amount)); if (d.selfJpy != null) add('自己負担 ', yen(d.selfJpy)); }
      else if (g.id === 'refund') parts.push(d.refundJpy > 0 ? '返金 ' + yen(d.refundJpy) : d.cardRefundPending ? '返金あり（未反映）' : 'なし');
      else if (g.id === 'pay') { parts.push(d.payStatus === 'unpaid' ? (kindOf === 'inc' ? '未入金' : '未払い') : d.payStatus === 'paid' ? (kindOf === 'inc' ? '入金済み' : '支払済み') : '記録なし'); if (d.dueDate) add('期限・予定 ', fmtDate(d.dueDate)); if (d.paidDate) add('', fmtDate(d.paidDate)); if (d.bill) parts.push('請求書の情報あり'); }
      else if (g.id === 'book') parts.push(d.bookDate ? fmtDate(d.bookDate) : '利用日と同じ');
      else if (g.id === 'tax') { parts.push(TAX_LABEL[d.tax || 'review'] || d.tax); if (kindOf === 'inc') { add('', (INC_CLS.find(x => x[0] === d.incCls) || [])[1]); if (d.incType === 'inkind') parts.push('現物支援'); } else parts.push('経費 ' + (d.taxRatio == null ? 100 : d.taxRatio) + '%'); if (d.taxRate != null) add('税率 ', d.taxRate + '%'); }
      else if (g.id === 'trip') parts.push(nameOf('trip', d.tripId)); else if (g.id === 'proj') parts.push(nameOf('proj', d.projId));
      else if (g.id === 'scope') parts.push(d.scope || '個人');
      else if (g.id === 'receipts') parts.push((d.receiptIds || []).length + '枚');
    } else if (type === 'rc') {
      if (g.id === 'link') { const t = d.txId && Store.st.tx.get(d.txId); parts.push(d.txId ? (t ? fmtDate(t.date) + ' ' + (t.payee || '') : '（見つかりません）') : 'なし'); }
      else if (g.id === 'keep') parts.push(d.keep ? '保管のみ' : '通常');
    } else if (g.id === 'days') parts.push(day(d.start) + ' 〜 ' + day(d.end));
    else if (g.id === 'place') parts.push([d.country, d.city].filter(Boolean).join(' ') || '（空欄）');
    else if (g.id === 'billDone') parts.push(d.billDone ? '完了' : '未完了');
    else if (g.id === 'tickets') { parts.push(yen(d.amount)); parts.push((d.tickets || 0) + '枚'); if (d.expiry) add('期限 ', fmtDate(d.expiry)); }
    else if (g.id === 'use') { parts.push(day(d.date)); parts.push((d.count || 0) + '枚'); }
    else if (g.id === 'txs') { parts.push((d.txIds || []).length + '件'); parts.push(d.status === 'settled' ? '精算済み' : '申請済み'); add('', d.status === 'settled' ? (d.settledDate && fmtDate(d.settledDate)) : (d.filedDate && fmtDate(d.filedDate))); if (d.amount != null) add('', yen(d.amount)); }
    else if (type === 'sup' && g.id === 'pay') { parts.push(d.payStatus === 'paid' ? '入金済み' : '未入金'); if (d.paidDate) add('', fmtDate(d.paidDate)); }
    else if (g.id === 'date') parts.push(day(d.date));
    else parts.push(d[g.keys[0]] || '（未設定）');
    return parts.filter(Boolean).join('・');
  }
  /* 設定の一覧は、もう一方と違うものの名前だけを出す（全部並べると読めない） */
  function settingsText(v, vs) {
    if (v == null || v === '') return '（空欄）';
    if (Array.isArray(v)) {
      const has = new Set((Array.isArray(vs) ? vs : []).map(Merge.stable));
      const only = v.filter(x => !(x && x.del) && !has.has(Merge.stable(x))).map(x => (Merge.isMap(x) ? x.name || '名前なし' : String(x)));
      return v.filter(x => !(x && x.del)).length + '件' + (only.length ? '（違うもの：' + only.slice(0, 3).join('、') + (only.length > 3 ? ' ほか' + (only.length - 3) + '件' : '') + '）' : '');
    }
    if (Merge.isMap(v)) {
      const n = Object.keys(v).filter(k => !Merge.isMap(vs) || Merge.stable(v[k]) !== Merge.stable(vs[k])).length;
      return '違うもの ' + n + '件';
    }
    return String(v);
  }

  const when = iso => { const d = new Date(iso); return isNaN(d) ? '' : fmtDate(localDate(iso)) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };

  /* 項目ごとの選択肢（いまの内容と、ほかの値）。opts: [[値の名前, 見出し, 内容]]、picks に選んだ名前を入れる */
  function chooser(kind, cur, g, opts, picks) {
    const type = Merge.typeOf(kind, cur), box = h('div', { class: 'cf-choices', role: 'radiogroup', 'aria-label': g.label });
    const mark = () => { for (const b of box.children) { const on = b.dataset.v === String(picks[g.id]); b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); } };
    const row = h('div', { class: 'cf-row', id: 'cf-row-' + g.id }, h('h3', { text: g.label }), box);
    for (const [v, head, d] of opts) box.append(h('button', { type: 'button', role: 'radio', class: 'choice-btn', id: 'cf-' + g.id + '-' + v, 'data-v': String(v), onclick: () => { picks[g.id] = v; row.classList.remove('miss'); mark(); } },
      h('small', { text: head }), h('b', { text: text(type, g, d, v === 'cur' ? opts[1][2] : cur, cur.kind) })));
    mark(); row.mark = mark; return row;
  }

  /* 1件ずつ見て選ぶ画面。onlyId があればその1件だけ */
  function open(onlyId) {
    const body = h('div', { class: 'stack', id: 'cf-body' }), foot = h('div', { class: 'cf-foot' }), skipped = new Set();
    let picks = {}, at = null, shown = '';
    const sheet = Sheet.open({ title: '両方の端末で直したデータ', body, footer: foot });
    const queue = () => list().filter(c => !skipped.has(c.id) && (!onlyId || c.id === onlyId));
    const curOf = c => Store.st[c.kind].get(c.rid);
    const sig = c => Merge.stable([curOf(c), c.groups]);
    function draw() {
      const q = queue(), c = q.find(x => x.id === at) || q[0];
      if (!c) { sheet.close(); return; }
      if (c.id !== at) picks = {};
      at = c.id; shown = sig(c); clear(body); clear(foot);
      const cur = curOf(c);
      body.append(h('p', { class: 'cf-title', id: 'cf-title' }, h('b', { text: title(c.kind, cur) }), q.length > 1 ? h('small', { text: 'のこり ' + q.length + '件' }) : null),
        h('p', { class: 'note', text: '同じ項目が、iPhone と Mac で違う内容に直されていました。項目ごとに、使う方を選んでください。' }));
      for (const g of c.groups) body.append(chooser(c.kind, cur, g, [['cur', 'いまの内容', cur], ...g.alts.map((a, i) => [i, 'もう一方の内容' + (g.alts.length > 1 ? (i + 1) : ''), a.v])], picks));
      body.append(h('p', { class: 'note', text: '迷ったら「あとで」を押し、領収書やカード明細を確かめてから選んでください。選ばなかった内容も、設定の「直しの記録」から戻せます。' }));
      foot.append(btn('あとで', { cls: 'big', id: 'cf-later', onclick: () => { skipped.add(c.id); draw(); } }),
        btn('この内容で保存', { cls: 'primary big', id: 'cf-save', onclick: e => save(c, e.currentTarget) }));
    }
    async function save(c, b) {
      const live = queue().find(x => x.id === c.id);
      if (!live) { draw(); return; }                                  // 別のタブ・別の端末で先に選んでいた
      if (sig(live) !== shown) { picks = {}; draw(); toast('もう一方の端末から新しい内容が届きました。もう一度選んでください', 'warn'); return; }
      const miss = c.groups.find(g => picks[g.id] == null);
      if (miss) {
        const row = document.getElementById('cf-row-' + miss.id);
        row.classList.add('miss'); row.scrollIntoView({ block: 'center' });
        toast('「' + miss.label + '」を選んでください', 'warn'); return;
      }
      b.disabled = true;
      try { await CloudSync.resolveConflict(c.id, picks); }
      catch (e) { b.disabled = false; toast('保存できませんでした。どちらの内容も消していません', 'err'); return; }
      toast('保存しました', 'ok'); picks = {}; at = null; draw();
    }
    draw();
  }

  /* 直しの記録（合わせる前後・選ぶ前後の内容）。この端末だけに残る */
  const HOW = { auto: '両方の直しを残しました', ask: '選択待ちにしました', pick: '選んで保存しました', back: '記録から戻しました' };
  function openLogs() {
    const l = CloudSync.logs();
    const box = h('div', { class: 'tx-list', id: 'cf-logs' }, l.slice(0, 100).map(x => h('button', { type: 'button', class: 'tx-row static cs-conflict', 'data-id': x.id, onclick: () => openLog(x) }, h('span', { class: 'tx-main' },
      h('span', { class: 'tx-payee', text: x.title || KIND[x.kind] || 'データ' }), h('span', { class: 'tx-sub', text: when(x.at) + '　' + (HOW[x.how] || '') + '：' + x.rows.map(r => r.label).join('・') })))));
    Sheet.open({ title: '直しの記録', body: h('div', { class: 'stack' }, h('p', { class: 'note', text: '両方の端末の直しを合わせたとき・選んだときの、前後の内容です。この端末で合わせた分だけが出ます。押すと、項目ごとに前の内容へ戻せます。' }), l.length ? box : h('p', { class: 'note', text: 'まだ記録はありません。' }),
      l.length > 100 ? h('p', { class: 'note', text: '新しい100件を表示しています（全部で ' + l.length + '件）。' }) : null) });
  }
  function openLog(x) {
    const cur = Store.st[x.kind].get(x.rid);
    if (!cur) { toast('このデータは完全に削除されているため、戻せません', 'warn'); return; }
    const picks = {}, body = h('div', { class: 'stack', id: 'cf-log' }), opts = {}, G = new Map();
    for (const r of x.rows) {
      const vs = [['local', 'この端末の内容', r.local], ['remote', 'もう一方の内容', r.remote], ['before', '選ぶ前の内容', r.before], ...(r.alts || []).map((v, i) => ['alt' + i, '選ばれていなかった内容', v]), ['base', '直す前の内容', r.base], ['result', '合わせた後の内容', r.result]].filter(v => v[2]);
      const keys = [...new Set(vs.flatMap(v => Object.keys(v[2])))], known = Merge.groupsOf(Merge.typeOf(x.kind, cur), cur).find(g => g.id === r.g), g = known || { id: r.g, label: r.label, keys };
      const uniq = []; for (const v of vs) if (!Merge.eq(g, v[2], cur) && !uniq.some(u => Merge.eq(g, u[2], v[2]))) uniq.push(v);
      if (!uniq.length) { body.append(h('p', { class: 'note', text: r.label + '：いまの内容と同じです' })); continue; }
      picks[g.id] = 'cur'; G.set(g.id, g); opts[g.id] = uniq;
      body.append(chooser(x.kind, cur, g, [['cur', 'いまの内容', cur], ...uniq], picks));
    }
    const sh = Sheet.open({ title: x.title || '直しの記録', body, footer: G.size ? [btn('選んだ内容に戻す', { cls: 'primary big', id: 'cf-back', onclick: async e => {
      const parts = [...G.values()].filter(g => picks[g.id] !== 'cur').map(g => ({ g, v: opts[g.id].find(o => o[0] === picks[g.id])[2] }));
      if (!parts.length) { toast('戻す内容を選んでください', 'warn'); return; }
      const b = e.currentTarget; b.disabled = true;
      try { await CloudSync.restoreFrom(x.kind, x.rid, parts); } catch (err) { b.disabled = false; toast('保存できませんでした', 'err'); return; }
      sh.close(); toast('戻しました', 'ok');
    } })] : null });
  }

  /* ホームの「やること」の項目。無ければ null */
  function todoItem() {
    const l = list(); if (!l.length) return null;
    const m = l.filter(c => c.groups.some(g => g.id === 'money')).length;
    return { id: 'conflict', icon: 'alert', label: '両方の端末で直したデータ', count: l.length, tone: 'warn', onclick: () => open(),
      hint: (m ? '金額が違うもの ' + m + '件。' : '') + 'どちらの内容を使うか選んでください' };
  }
  const summary = c => '違う項目：' + c.groups.map(g => g.label).join('・');
  return { list, open, openLogs, todoItem, title, summary };
})();
