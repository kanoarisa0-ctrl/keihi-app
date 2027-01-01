/* shots.js — スクリーンショット・領収書のまとめ取り込み（2026-12-17〜）の画面と保存
   紙の領収書・電子領収書・決済履歴（Alipay・WeChat Pay など）・カード利用明細の画像を混ぜたまま選ぶ →
   画像はすぐ端末に保存（証憑）→ Claude API（1回1枚）か ChatGPT（番号付きの写しを共有）で読み取る →
   ShotCore で重複をまとめて候補にする → 要確認だけ本人が確認し、私的利用・負担区分・カテゴリー・遠征をまとめて設定して登録 →
   カード明細の行は既存のカード明細の照合画面（views3.js）へ渡す（照合・逆算レート・複数の領収書と1件の決済・後日の再照合は既存の仕組み）。
   進行状況は localStorage（kh_shots）。読み取り結果は画像ごとに保存するので、アプリを閉じても続きから再開できる。 */
'use strict';
const Shots = (() => {
  const KEY = 'kh_shots';
  const load = () => { try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); return s && Array.isArray(s.rcIds) ? s : null; } catch (e) { return null; } };
  const save = s => { try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch (e) { toast('読み取りの途中経過を保存できませんでした（容量不足の可能性）', 'warn'); } };
  const newId = () => 'M' + today().replace(/-/g, '').slice(2) + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const alive = id => { const rc = Store.st.rc.get(id); return rc && !rc.del; };
  const ensure = () => { let s = load(); if (!s) { s = { id: newId(), created: nowIso(), rcIds: [], res: {}, batches: [], done: [], stmtDone: [] }; save(s); } return s; };
  const held = s => SendGuard.split(s.rcIds).company.filter(id => !s.res[id]); // 会社のもの（外部の AI へ送らない）
  const unread = s => { const no = new Set(held(s)); return s.rcIds.filter(id => alive(id) && !s.res[id] && !no.has(id)); };
  const waiting = s => s.batches.filter(b => !b.imported && !b.discarded);
  /* 読み取り結果を画像（領収書のデータ）にも残す。まとめ取り込みを終えた後も、元の画像と一緒に読み取り結果・修正の記録を確認できる */
  const keepRes = (id, im) => { const rc = Store.st.rc.get(id); if (!rc || !im) return; Store.put('rc', Object.assign({}, rc, { shotRes: { at: im.at || nowIso(), via: im.via || '', docType: im.docType, service: im.service || null, card4: im.card4 || null, entries: im.entries || [] } })); };
  const apiReady = () => typeof AI !== 'undefined' && AI.apiConfigured() && navigator.onLine !== false;
  let mainSheet = null;

  /* ---- 1. 画像を選ぶ・保存する ---- */
  async function addImages() {
    const files = await pickFile('image/*,application/pdf', true);
    if (!files.length) return;
    const s = ensure();
    toast('画像を保存しています…');
    const saved = await Receipts.addFiles(files, { noOcr: true, shot: { sess: s.id, at: nowIso() } });
    const cur = load() || s;
    saved.forEach(rc => { if (!cur.rcIds.includes(rc.id)) cur.rcIds.push(rc.id); });
    save(cur);
    toast(saved.length + '枚を保存しました（画像は証憑として残ります）', 'ok');
    open();
  }

  /* ---- 2a. Claude API で読み取る（1回1枚。上限・本人確認は中継サーバー） ---- */
  async function readApi() {
    const s = load(); if (!s) return;
    const ids = await SendGuard.clear(unread(s));
    if (!ids.length) { open(); return; }
    if (!AI.loggedIn()) { AI.openLogin(); return; }
    const est = AiPrompt.estimate((AI.cfg().model) || 'claude-haiku-5-5') || AiPrompt.estimate('claude-haiku-5-5');
    if (!(await confirmDlg(ids.length + '枚を Claude で読み取りますか？', { detail: '画像（決済の内容・カード番号の下4桁を含む）を中継サーバー経由で Claude API に送ります。費用の目安は1枚 約' + (est ? Math.ceil(est.perReceiptJpyHigh * 1.5 * 10) / 10 : 0.3) + '円まで（今月の上限に達すると止まり、残りは画像のまま残ります）。', ok: '読み取る' }))) return;
    const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {};
    let done = 0, failed = 0, err = '', cost = 0, last = null;
    try {
      for (let i = 0; i < ids.length; i++) {
        toast('読み取り中… ' + (i + 1) + '／' + ids.length);
        try {
          const rc = Store.st.rc.get(ids[i]); if (!rc) continue;
          const im = await AI.imageFor(rc);
          const c = AI.ctx();
          const resp = await AI.call('/v1/extract-shots', { items: [{ label: 'R1', mime: im.mime, data: await AI.blobToB64(im.blob) }], context: { categories: c.categories } });
          cost += resp.costUsd || 0; last = resp;
          const p = AiPrompt.parseShots({ images: resp.shots ? resp.shots.images : [] }, Object.assign({ labels: ['R1'] }, c));
          if (!p.ok) { failed++; continue; }
          const cur = load(); if (!cur) return;
          cur.res[ids[i]] = Object.assign(p.images[0], { via: 'claude', at: nowIso() }); save(cur); keepRes(ids[i], cur.res[ids[i]]); done++;
        } catch (e) {
          failed++; err = e.message;
          if (['budget_exceeded', 'daily_limit', 'login_required', 'locked', 'rate_limited', 'not_configured', 'upstream_auth', 'upstream_billing', 'upstream_rate_limit', 'forbidden_origin'].includes(e.code)) break; // 続けても失敗する
        }
      }
    } finally { rel(); }
    toast(done + '枚を読み取りました' + (failed ? '（' + failed + '枚は読み取れず画像のまま残っています' + (err ? '：' + err : '') + '）' : '') + (AI.spentNote ? AI.spentNote(last) : ''), failed ? 'warn' : 'ok');
    open();
  }

  /* ---- 2b. ChatGPT で読み取る（番号付きの写しを少しずつ共有し、回答を貼り付ける） ---- */
  const chunk = () => { const v = Number(AI.cfg().gptChunk); return v >= 1 && v <= 10 ? v : 3; };
  async function sendGpt() {
    const s = load(); if (!s) return;
    if (!(await AI.ensureGptConsent())) return;
    const inBatch = new Set(waiting(s).flatMap(b => b.rcIds));
    const free = unread(s).filter(id => !inBatch.has(id));
    const ids = (free.length ? await SendGuard.clear(free) : []).slice(0, chunk());
    if (free.length && !ids.length) { open(); return; }
    if (!ids.length) { toast('送る画像はありません（回答待ちの画像は「回答を取り込む」から）', 'warn'); return; }
    const batchId = newId(), labels = ids.map((_, i) => 'R' + (i + 1));
    toast('ChatGPT 用の画像を準備しています…');
    const files = [];
    for (let i = 0; i < ids.length; i++) {
      try { files.push(await AI.labeledFile(Store.st.rc.get(ids[i]), labels[i], batchId)); } catch (e) { toast('画像を準備できませんでした（' + e.message + '）', 'err'); return; }
    }
    const prompt = AiPrompt.shotsPrompt(Object.assign({ batchId, labels }, AI.ctx()));
    const cur = load(); cur.batches.push({ id: batchId, rcIds: ids, labels, created: nowIso() }); save(cur);
    const canShare = navigator.canShare && (() => { try { return navigator.canShare({ files }); } catch (e) { return false; } })();
    const copy = () => navigator.clipboard && navigator.clipboard.writeText(prompt).then(() => true, () => false);
    const body = h('div', { class: 'stack', id: 'shots-send' },
      h('p', { text: ids.length + '枚を ChatGPT に送ります（バッチ ' + batchId + '）。画像の種類（領収書・決済履歴・カード明細）は ChatGPT が見分けます。' }),
      h('ol', { class: 'steps' }, h('li', { text: '「ChatGPTに送る」を押し、共有先で ChatGPT を選ぶ（指示文は自動でコピーされます）' }), h('li', { text: 'ChatGPT の入力欄に貼り付けて送信' }), h('li', { text: '回答の「コピー」を押してこのアプリに戻り、「回答を取り込む」' })),
      canShare ? btn('ChatGPTに送る（' + ids.length + '枚）', { cls: 'primary big', id: 'shots-share', icon: 'spark', onclick: async () => { if (!SendGuard.still(files)) return; copy(); try { await navigator.share({ files, text: prompt, title: 'まとめ取り込み ' + batchId }); } catch (e) { /* キャンセル */ } } }) : null,
      h('div', { class: 'btn-row' },
        canShare ? null : btn('画像を保存（' + ids.length + '枚）', { cls: 'sm', id: 'shots-download', onclick: () => SendGuard.still(files) && files.forEach((f, i) => setTimeout(() => { const a = h('a', { href: URL.createObjectURL(f), download: batchId + '_' + f.name }); document.body.appendChild(a); a.click(); a.remove(); }, i * 300)) }),
        btn('指示文をコピー', { cls: 'sm', id: 'shots-copy', onclick: async () => toast((await copy()) ? '指示文をコピーしました' : 'コピーできませんでした', 'ok') }),
        h('a', { class: 'btn sm', href: 'https://chatgpt.com/', target: '_blank', rel: 'noopener', text: 'ChatGPTを開く' })),
      h('details', {}, h('summary', { text: '指示文を表示' }), h('pre', { class: 'prompt-text', id: 'shots-prompt', text: prompt })));
    const sh = Sheet.open({ title: 'ChatGPTで読み取る', body, footer: h('div', { class: 'btn-row' }, btn('回答を取り込む', { cls: 'primary', id: 'shots-goto-answer', onclick: () => { sh.close(); openAnswer(); } })) });
  }
  function openAnswer() {
    let o;
    o = answerSheet({ title: 'ChatGPTの回答を取り込む', taId: 'shots-answer', errId: 'shots-answer-err', pasteId: 'shots-paste', importId: 'shots-import',
      intro: 'ChatGPT の回答の「コピー」を押してから、下のボタンを押してください。', run: (t, showErr) => { const e = importAnswer(t, () => o.sheet.close()); if (e) showErr(e); } });
  }
  /* ChatGPT の回答（バッチ M…）を取り込む。成功なら null、失敗なら理由。どの取り込み画面に貼り付けてもここへ来る */
  function importAnswer(text, onOk) {
    const k = AiPrompt.classifyAnswer(text);
    if (k.type !== 'shots') return 'まとめ取り込みの回答ではありません（バッチ番号が M で始まる回答を貼り付けてください）。';
    const s = load();
    const b = s && (k.batch ? s.batches.find(x => x.id === k.batch) : (waiting(s).length === 1 ? waiting(s)[0] : null));
    if (!b) return k.batch ? 'この回答（バッチ ' + k.batch + '）に対応する依頼がこの端末にありません。送った端末で取り込んでください。' : '回答にバッチ番号が無く、どの画像の回答か判定できません。ChatGPT に「batch を含めた JSON で答え直して」と頼んでください。';
    if (b.imported) return 'この回答（バッチ ' + b.id + '）はすでに取り込み済みです。二重登録を防ぐため、もう一度は取り込みません。';
    const p = AiPrompt.parseShots(k.obj, Object.assign({ labels: b.labels }, AI.ctx()));
    if (!p.ok) return p.error;
    let n = 0, mis = 0;
    for (const im of p.images) {
      if (im.imageBatch && /^M\d{6}-[0-9A-Z]{4}$/.test(im.imageBatch) && im.imageBatch !== b.id) { mis++; continue; } // 別の回の画像が添付された
      const id = b.rcIds[b.labels.indexOf(im.label)];
      if (id && alive(id) && !s.res[id]) { s.res[id] = Object.assign(im, { via: 'chatgpt', at: nowIso() }); keepRes(id, s.res[id]); n++; }
    }
    if (!n) return mis ? '添付された画像が別のバッチのものでした。帯に「' + b.id + '」と書かれた画像で読み取り直してください。' : '取り込める結果がありませんでした。';
    b.imported = nowIso(); save(s);
    if (onOk) onOk();
    toast(n + '枚の読み取り結果を取り込みました' + (p.missing.length ? '（' + p.missing.join(', ') + ' は結果なし。次の回で送り直します）' : ''), p.missing.length ? 'warn' : 'ok');
    open();
    return null;
  }

  /* ---- 1〜2 の画面（進み具合） ---- */
  function open() {
    if (mainSheet) mainSheet.close();
    const s = load();
    const body = h('div', { class: 'stack', id: 'shots' });
    if (!s || !s.rcIds.filter(alive).length) {
      body.append(h('p', { text: '紙の領収書・電子領収書・Alipay や WeChat Pay の決済履歴・カード利用明細のスクリーンショットを、混ぜたまままとめて選んでください。' }),
        h('ul', { class: 'note' }, h('li', { text: '画像の種類は AI が見分け、1枚に写った複数の決済も1件ずつ取り出します' }), h('li', { text: '同じ決済が複数の画像に写っていても1件にまとめます（決済履歴と紙の領収書も1件に）' }), h('li', { text: '確信度の低いものだけ確認し、私的利用・負担区分・遠征はまとめて設定できます' }), h('li', { text: 'カード明細の行は、登録した経費とカード明細の照合画面で照合します' })),
        btn('画像を選ぶ（複数）', { cls: 'primary big', id: 'shots-pick', icon: 'image', onclick: () => { mainSheet.close(); addImages(); } }));
    } else {
      const ids = s.rcIds.filter(alive), nRead = ids.filter(id => s.res[id]).length, un = unread(s), w = waiting(s);
      const inW = new Set(w.flatMap(b => b.rcIds));
      body.append(h('p', { id: 'shots-status', text: '画像 ' + ids.length + '枚（読み取り済み ' + nRead + '枚' + (inW.size ? '・ChatGPT の回答待ち ' + inW.size + '枚' : '') + (un.length - inW.size > 0 ? '・未読み取り ' + (un.length - inW.size) + '枚' : '') + '）' }),
        held(s).length ? h('p', { class: 'note', id: 'shots-held', text: '会社の画像 ' + held(s).length + '枚は、外部の AI へ送りません。「終える」と「領収書」の未処理に残るので、そこから手入力してください。' }) : null,
        h('div', { class: 'shot-thumbs' }, ids.slice(0, 60).map(id => { const rc = Store.st.rc.get(id); const r = s.res[id]; return h('button', { type: 'button', class: 'cm-rcbtn', title: r ? ShotCore.DOC_LABEL[r.docType] : '未読み取り', onclick: () => Receipts.view(rc) }, Receipts.thumb(rc)); })),
        h('div', { class: 'stack' },
          un.length && apiReady() ? btn('Claude で読み取る（' + un.length + '枚）', { cls: 'primary', id: 'shots-api', icon: 'spark', onclick: () => { mainSheet.close(); readApi(); } }) : null,
          un.length - inW.size > 0 ? btn('ChatGPT で読み取る（次の ' + Math.min(chunk(), un.length - inW.size) + '枚）', { cls: apiReady() ? '' : 'primary', id: 'shots-gpt', icon: 'spark', onclick: () => { mainSheet.close(); sendGpt(); } }) : null,
          w.length ? btn('ChatGPTの回答を取り込む', { id: 'shots-answer-open', onclick: () => { mainSheet.close(); openAnswer(); } }) : null,
          nRead ? btn('読み取り結果を確認して登録', { cls: un.length ? '' : 'primary', id: 'shots-review', onclick: () => { mainSheet.close(); openReview(); } }) : null,
          h('div', { class: 'btn-row' },
            btn('画像を追加', { cls: 'sm', id: 'shots-add', onclick: () => { mainSheet.close(); addImages(); } }),
            btn('終える', { cls: 'sm', id: 'shots-end', onclick: () => finish() }))));
    }
    mainSheet = Sheet.open({ title: 'スクショ・領収書をまとめて取り込む', body, onClose: () => { mainSheet = null; } });
  }
  /* 終える: 登録しなかった画像は消さず、通常の「未処理の領収書」に戻す（あとで1枚ずつでも登録できる） */
  async function finish() {
    const s = load(); if (!s) { if (mainSheet) mainSheet.close(); return; }
    const left = s.rcIds.filter(id => { const rc = Store.st.rc.get(id); return rc && !rc.del && !rc.txId && !rc.keep; });
    if (!(await confirmDlg('まとめ取り込みを終えますか？', { detail: left.length ? '登録していない画像 ' + left.length + '枚は削除せず、「領収書」の未処理に残します。' : '画像はすべて登録・保管済みです。', ok: '終える' }))) return;
    left.forEach(id => { const rc = Store.st.rc.get(id); if (rc) { const o = Object.assign({}, rc); delete o.shot; Store.put('rc', o); } });
    save(null); if (mainSheet) mainSheet.close();
    toast('まとめ取り込みを終えました', 'ok');
  }

  /* ---- 3. 確認・一括設定・登録 ---- */
  function buildNow(s) {
    const S = Store.st.settings;
    const shots = s.rcIds.filter(id => alive(id) && s.res[id]).map(id => ({ rcId: id, image: s.res[id] }));
    return ShotCore.build(shots, { txs: Store.txs(), privateFps: S.shotPrivate || {},
      tripFor: d => { const tr = typeof tripActiveOn === 'function' ? tripActiveOn(Store.all('trip'), d) : null; return tr ? tr.id : null; },
      cardBy4: l4 => Fin.cards(S).find(c => c.last4 === l4) || null });
  }
  function pickSheet(title, options, value, onPick) { const sh = Sheet.open({ title, body: pickGrid('shots-pick-' + Math.random().toString(36).slice(2, 6), options, value, { onChange: v => { sh.close(); onPick(v); } }) }); }
  /* 支払い方法: AI が読み取った手がかり（カード番号・決済サービス・現金）がある場合だけ、登録済みの支払い方法から選ぶ（推測で決めない） */
  function methodFor(c) {
    const S = Store.st.settings, ms = S.methods || [];
    if (c.cardId) { const card = Fin.cards(S).find(x => x.id === c.cardId); if (card) return card.name; }
    const find = re => ms.find(m => re.test(m)) || '';
    if (c.service === 'alipay') return find(/alipay|支付宝|アリペイ/i) || find(/QR|電子/i);
    if (c.service === 'wechat') return find(/wechat|微信|ウィーチャット/i) || find(/QR|電子/i);
    if (c.method === 'card') return find(/クレジット|カード/i);
    if (c.method === 'emoney') return find(/QR|電子/i);
    if (c.method === 'cash') return find(/現金/);
    return '';
  }
  function openReview() {
    const s = load(); if (!s) return;
    const S = Store.st.settings, cats = (S.expCats || []).map(c => c.name), trips = Store.all('trip').filter(t => !t.del);
    let b = buildNow(s), onlyLow = false;
    const st = new Map(); // key → { on, priv, cat, burden, tripId }
    const init = () => {
      const done = new Set(s.done || []);
      b.cands = b.cands.filter(c => !c.rids.every(r => done.has(r)));
      b.cands.forEach(c => { if (!st.has(c.key)) st.set(c.key, { on: c.conf === 'high' && !c.prevPrivate, priv: c.prevPrivate, cat: c.cat || '', burden: 'self', tripId: c.tripId || null, refundTo: c.refundTo || null }); });
    };
    init();
    const box = h('div', { class: 'stack', id: 'shots-rv' }), countEl = h('span');
    const picked = () => b.cands.filter(c => st.get(c.key).on);
    const bulk = (k, v) => { const ps = picked(); if (!ps.length) { toast('先に行を選んでください', 'warn'); return; } ps.forEach(c => { st.get(c.key)[k] = v; }); redraw(); };
    const tripName = id => (trips.find(t => t.id === id) || {}).name || '';
    const row = c => {
      const x = st.get(c.key);
      const chips = [].concat(c.docTypes.map(d => pill(ShotCore.DOC_LABEL[d], '')), c.service ? [pill(ShotCore.SVC_LABEL[c.service] || c.service, '')] : [], c.card4 ? [pill('カード ****' + c.card4, '')] : [],
        c.rcIds.length > 1 ? [pill(c.rcIds.length + '枚を1件に', 'ok')] : [], c.existing ? [pill('登録済みの支出に紐付け', 'ok')] : [], x.priv ? [pill('私的利用（登録しない）', 'warn')] : [],
        c.disc > 0 ? [pill('割引 ' + money(c.disc, c.cur || 'JPY') + ' 差し引き後', '')] : [], c.fee > 0 ? [pill('手数料 ' + money(c.fee, c.cur || 'JPY') + ' 込み', '')] : [],
        c.edited ? [pill('修正済み', 'ok')] : [], c.refund && x.refundTo ? [pill('返金先: ' + refundLabel(x.refundTo), 'ok')] : [],
        c.reasons.map(r => pill('要確認: ' + r, 'warn')));
      return h('div', { class: 'shot-row' + (c.conf === 'low' ? ' low' : ''), 'data-key': c.key },
        h('input', { type: 'checkbox', class: 'shot-check', checked: x.on, 'aria-label': '選択', onchange: e => { x.on = e.target.checked; updateCount(); } }),
        h('div', { class: 'shot-main' },
          h('div', { class: 'shot-line' }, h('b', { text: (c.payee || '（店名なし）') }), h('span', { class: 'shot-amt', text: c.cur ? money(c.amount, c.cur) : String(c.amount) + '（通貨不明）' })),
          h('div', { class: 'tx-sub', text: fmtDate(c.date) + (c.time ? ' ' + c.time : '') + (c.alts.length ? ' · ' + c.alts.slice(0, 3).join(' / ') : '') + (x.cat ? ' · ' + x.cat : '') + (x.burden !== 'self' ? ' · ' + BURDEN_LABEL[x.burden] : '') + (x.tripId ? ' · ' + tripName(x.tripId) : '') }),
          h('div', { class: 'cm-tags' }, chips),
          h('div', { class: 'btn-row' }, c.rcIds.map(id => { const rc = Store.st.rc.get(id); return rc ? h('button', { type: 'button', class: 'cm-rcbtn', 'aria-label': '画像を表示', onclick: () => Receipts.view(rc) }, Receipts.thumb(rc)) : null; }),
            btn(x.priv ? '経費に戻す' : '私的利用', { cls: 'sm', onclick: () => { x.priv = !x.priv; if (x.priv) x.on = true; redraw(); } }),
            btn('修正', { cls: 'sm shot-edit', onclick: () => editCand(c) }),
            c.refund && c.refundCands.length ? btn('返金の元を選ぶ', { cls: 'sm shot-refund', onclick: () => pickSheet('返金の元の支出', c.refundCands.map(id => [id, refundLabel(id)]), x.refundTo || '', v => { x.refundTo = v || null; if (v) x.on = true; redraw(); }) }) : null)));
    };
    function refundLabel(id) { const t = Store.st.tx.get(id); return t ? fmtDate(t.date) + ' ' + (t.payee || '') + ' ' + money(t.amount, t.cur || 'JPY') : id; }
    /* 読み取り結果の修正（利用日・時刻・店名・金額・通貨・返金）。元の値は読み取り結果の orig に残り、画像の shotRes にも反映する */
    function editCand(c) {
      const curs = [...new Set(['JPY', 'CNY', 'USD', 'EUR', 'HKD', 'TWD'].concat(Store.st.settings.currencies || []).concat(c.cur ? [c.cur] : []))];
      const di = inp('shots-fix-date', 'date', c.date || ''), ti = inp('shots-fix-time', 'time', c.time || ''), pi = inp('shots-fix-payee', 'text', c.payee || ''), ai = inp('shots-fix-amount', 'number', c.amount != null ? c.amount : '', { inputmode: 'decimal', step: 'any', min: 0 });
      let cur = c.cur || '', refund = !!c.refund;
      const cg = pickGrid('shots-fix-cur', curs.map(x => [x, x]), cur, { onChange: v => { cur = v; } });
      const rg = pickGrid('shots-fix-refund', [['n', '支払い'], ['y', '返金・取消']], refund ? 'y' : 'n', { onChange: v => { refund = v === 'y'; } });
      const body = h('div', { class: 'stack' }, field('利用日', di), field('時刻', ti), field('店名', pi), field('金額（現地通貨）', ai), field('通貨', cg), field('種類', rg),
        h('p', { class: 'note', text: '同じ決済としてまとめた ' + c.rids.length + '件の読み取り結果をまとめて直します。元の読み取り結果は残ります。' }));
      const sv = btn('保存', { cls: 'primary', id: 'shots-fix-save' });
      const sh2 = Sheet.open({ title: '読み取り結果を修正', body, footer: h('div', { class: 'btn-row' }, sv) });
      sv.onclick = () => {
        const amt = num(ai.value);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(di.value) || !(amt > 0) || !/^[A-Z]{3}$/.test(cur)) { toast('利用日・金額・通貨を入れてください', 'err'); return; }
        const cs = load(); if (!cs) { sh2.close(); return; }
        const at = nowIso();
        const ids = ShotCore.applyFix(cs.res, c.rids, { date: di.value, time: /^\d{2}:\d{2}/.test(ti.value) ? ti.value.slice(0, 5) : null, payee: pi.value.trim().slice(0, 60), amount: Math.round(amt * 100) / 100, cur, refund }, at);
        save(cs); ids.forEach(id => keepRes(id, cs.res[id]));
        Object.assign(s, { res: cs.res });
        const old = st.get(c.key); b = buildNow(cs); init();
        const nc = b.cands.find(y => c.rids.every(r => y.rids.includes(r)));
        if (nc && old) { const nx = st.get(nc.key); Object.assign(nx, { on: true, priv: old.priv, cat: old.cat || nx.cat, burden: old.burden, tripId: old.tripId }); if (!nx.refundTo) nx.refundTo = nc.refundTo || null; }
        sh2.close(); redraw(); toast('読み取り結果を修正しました', 'ok');
      };
    }
    function updateCount() { const ps = picked(); countEl.textContent = '選んだ ' + ps.length + '件を登録' + (ps.some(c => st.get(c.key).priv) ? '（私的利用は除外）' : ''); }
    function redraw() {
      clear(box);
      const ct = b.counts, bt = ct.byType;
      box.append(h('p', { class: 'note', id: 'shots-sum', text: '画像 ' + ct.images + '枚（' + Object.keys(bt).map(k => (ShotCore.DOC_LABEL[k] || '未読み取り') + ' ' + bt[k]).join('・') + '）から決済 ' + b.cands.length + '件' + (ct.merged ? '（同じ決済 ' + ct.merged + '件をまとめました）' : '') + '。要確認 ' + b.cands.filter(c => c.conf === 'low').length + '件は選択していません。撮影日を利用日にすることはありません。' }));
      box.append(h('div', { class: 'ai-bulk', id: 'shots-bulk' },
        h('span', { class: 'field-label', text: '選択中の行にまとめて設定' }),
        h('div', { class: 'pick-grid' },
          h('button', { type: 'button', class: 'pick-btn', id: 'shots-bulk-private', onclick: () => bulk('priv', true) }, '私的利用にする'),
          h('button', { type: 'button', class: 'pick-btn', id: 'shots-bulk-exp', onclick: () => bulk('priv', false) }, '経費に戻す'),
          h('button', { type: 'button', class: 'pick-btn', id: 'shots-bulk-burden', onclick: () => pickSheet('負担区分（経費区分）', BURDENS.map(x => [x[0], x[1]]), 'self', v => bulk('burden', v)) }, '負担区分'),
          h('button', { type: 'button', class: 'pick-btn', id: 'shots-bulk-cat', onclick: () => pickSheet('カテゴリー', cats.map(c => [c, c]), '', v => bulk('cat', v)) }, 'カテゴリー'),
          h('button', { type: 'button', class: 'pick-btn', id: 'shots-bulk-trip', onclick: () => pickSheet('大会・遠征', [['', 'なし']].concat(trips.map(t => [t.id, t.name])), '', v => bulk('tripId', v || null)) }, '大会・遠征'),
          h('button', { type: 'button', class: 'pick-btn', id: 'shots-all', onclick: () => { const on = !b.cands.every(c => st.get(c.key).on); b.cands.forEach(c => { st.get(c.key).on = on; }); redraw(); } }, 'すべて選択／解除')),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'shots-only-low', checked: onlyLow, onchange: e => { onlyLow = e.target.checked; redraw(); } }), h('span', { text: '要確認の行だけ表示' }))));
      const list = b.cands.filter(c => !onlyLow || c.conf === 'low');
      box.append(list.length ? h('div', { class: 'stack', id: 'shots-list' }, list.map(row)) : empty(b.cands.length ? '要確認の行はありません' : '登録する決済はありません', ''));
      if (b.incoming.length) box.append(section('受け取ったお金（経費にしません）', null,
        h('p', { class: 'note', text: '送金の受け取り・立替の精算金などは経費として登録しません（支払った経費と区別します）。精算金を受け取った立替は、精算書の画面で「精算済み」にしてください。画像は保管されます。' }),
        h('div', { class: 'stack', id: 'shots-incoming' }, b.incoming.map(r => h('div', { class: 'tx-sub', text: fmtDate(r.date) + (r.time ? ' ' + r.time : '') + ' · ' + (r.payee || '（相手の名前なし）') + ' · ' + (r.cur ? money(r.amount, r.cur) : String(r.amount)) + (r.service ? ' · ' + (ShotCore.SVC_LABEL[r.service] || r.service) : '') })))));
      const groups = b.stmt.groups.filter(g => !(s.stmtDone || []).includes(stmtKey(g)));
      if (groups.length) box.append(section('カード明細の行', null,
        h('p', { class: 'note', text: 'カード明細 ' + b.counts.stmtLines + '行' + (b.stmt.dup ? '（重なって写った ' + b.stmt.dup + '行を除外）' : '') + '。先に上の決済を登録してから照合すると、決済履歴・領収書とカード明細が1件の経費にまとまり、円の請求額から実質の為替レートが入ります。' }),
        h('div', { class: 'stack' }, groups.map(g => btn((g.card4 ? 'カード ****' + g.card4 : 'カード') + ' の明細 ' + g.lines.length + '行を照合する', { cls: 'sm', id: 'shots-stmt-' + (g.card4 || 'x'), onclick: () => handStatement(g) })))));
      updateCount();
    }
    const footer = h('div', { class: 'btn-row' }, btn('', { cls: 'primary big', id: 'shots-register', onclick: () => register() }));
    footer.querySelector('#shots-register').append(countEl);
    const sh = Sheet.open({ title: '確認して登録', body: box, footer, wide: true });
    redraw();

    async function register() {
      const ps = picked(); if (!ps.length) { toast('登録する行を選んでください', 'err'); return; }
      const regBtn = footer.querySelector('#shots-register'); regBtn.disabled = true;
      const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {};
      let n = 0, nLink = 0, nPriv = 0, nMiss = 0, nRf = 0, nRfMiss = 0, nRfOver = 0;
      try {
        const cur = load() || s, doneSet = new Set(cur.done || []), privFps = Object.assign({}, Store.st.settings.shotPrivate || {});
        for (const c of ps) {
          const x = st.get(c.key);
          if (x.priv) { privFps[ShotCore.fpOf(c)] = today(); c.rids.forEach(r => doneSet.add(r)); nPriv++; continue; }
          if (!(c.amount > 0) || !c.date) continue;
          if (c.refund) { // 返金・取消: 新しい支出は作らず、元の支出に返金額を記録する（元の金額は変えない。申請済みなら反映待ちにする）
            const t = x.refundTo && Store.st.tx.get(x.refundTo);
            if (!t || t.del) { nRfMiss++; continue; }
            const jpy = ShotCore.refundJpy(c, t);
            if (!(jpy > 0) || jpy > Calc.eff(t) + 1) { nRfOver++; continue; } // 返金済みの分と合わせて支払額を超える返金は記録しない（二重の返金の防止）
            const line = { date: c.date, payee: c.payee || '', amount: -jpy, foreign: c.cur && c.cur !== 'JPY' ? c.amount : undefined, cur: c.cur && c.cur !== 'JPY' ? c.cur : undefined };
            const dup = (t.refunds || []).concat(t.cardRefundPending ? [t.cardRefundPending] : []).some(r => r.imp === cur.id && r.line && r.line.date === line.date && r.line.amount === line.amount);
            if (!dup && jpy > 0) {
              const rf = { date: c.date, jpy, at: nowIso(), imp: cur.id, line };
              if (Fin.locked(t)) Store.put('tx', Object.assign({}, t, { cardRefundPending: rf }));
              else { const refunds = (t.refunds || []).concat([rf]); Store.put('tx', Object.assign({}, t, { refunds, refundJpy: refunds.reduce((m, r) => m + r.jpy, 0) })); }
            }
            for (const id of c.rcIds) { const rc = Store.st.rc.get(id); if (!rc) continue; Store.put('rc', Object.assign({}, rc, { txId: rc.txId || t.id, txIds: [...new Set((rc.txIds || []).concat(t.id))], status: 'review' })); }
            c.rids.forEach(r => doneSet.add(r)); nRf++; continue;
          }
          const o = Object.assign(txDefaults('exp'), ShotCore.txOf(c, { cat: x.cat, burden: x.burden, tripId: x.tripId, method: methodFor(c), importId: cur.id }), { id: uid('t') });
          if (o.cur !== 'JPY') {
            const fx = await FX.getRate(o.date, o.cur).catch(() => null);
            const rate = (fx && fx.rate) || (Store.st.settings.rates || {})[o.cur] || 0;
            o.rate = rate; o.jpy = rate > 0 ? Math.round(o.amount * rate) : 0;
            if (!(rate > 0)) { o.rateMissing = true; nMiss++; }
            o.fxSource = fx ? { src: 'frankfurter.app (ECB)', asOf: fx.asOf, provisional: !!fx.provisional, at: nowIso() } : rate > 0 ? { src: '前回の入力値', provisional: true, at: nowIso() } : undefined;
          } else { o.rate = 1; o.jpy = o.amount; }
          if (Calc.isAdv(o)) o.settle = { status: 'unfiled' };
          // 二重登録の防止: 登録済みの同じ支出（確認画面を開いた後に登録されたものを含む）には、画像と空欄だけを足す
          const exId = c.existing || ((ShotCore.findExisting(c, Store.txs()).filter((y, i, a) => a.length === 1 || i === 0 && a[0].score - a[1].score >= 15)[0]) || {}).id;
          const ex = exId && Store.st.tx.get(exId);
          const twin = ex && !ex.del ? ex : Fin.findCardTwin(o, Store.txs());
          const saved = twin ? Fin.mergeTwin(twin, o) : o;
          Store.put('tx', saved);
          for (const id of c.rcIds) { const rc = Store.st.rc.get(id); if (!rc) continue; const own = rc.txId && Store.st.tx.get(rc.txId); Store.put('rc', Object.assign({}, rc, { txId: own && !own.del ? rc.txId : saved.id, txIds: [...new Set((rc.txIds || []).concat(saved.id))], status: 'review' })); }
          c.rids.forEach(r => doneSet.add(r));
          if (twin) nLink++; else n++;
        }
        cur.done = [...doneSet]; save(cur); s.done = cur.done;
        Store.saveSettings({ shotPrivate: trimFps(privFps) });
        // 経費にしなかった画像（私的利用だけ・カード明細・その他）は「保管のみ」にして、未処理に残さない（画像は消さない）
        for (const id of cur.rcIds) {
          const rc = Store.st.rc.get(id), r = cur.res[id]; if (!rc || rc.del || rc.txId || rc.keep || !r) continue;
          const rids = r.entries.map((_, i) => id + '#' + i).filter((_, i) => !r.entries[i].incoming); // 受け取ったお金の行は登録の対象外
          if (r.docType === 'other' || r.docType === 'card_statement' || ((rids.length || r.entries.length) && rids.every(x => doneSet.has(x)))) Store.put('rc', Object.assign({}, rc, { keep: nowIso() }));
        }
      } finally { rel(); regBtn.disabled = false; }
      toast(n + '件を登録しました' + (nLink ? '・' + nLink + '件は登録済みの支出に画像を紐付けました（二重登録なし）' : '') + (nPriv ? '・私的利用 ' + nPriv + '件は除外' : '') + (nRf ? '・返金 ' + nRf + '件を元の支出に反映' : '') + (nRfMiss ? '・返金 ' + nRfMiss + '件は元の支出を選んでいないため登録していません' : '') + (nRfOver ? '・返金 ' + nRfOver + '件は元の支出の残りの金額を超えるため記録していません' : '') + (nMiss ? '（' + nMiss + '件は為替レート未確定）' : ''), nMiss || nRfMiss || nRfOver ? 'warn' : 'ok');
      b = buildNow(load() || s); init(); redraw();
      if (!b.cands.length && !b.stmt.groups.filter(g => !(s.stmtDone || []).includes(stmtKey(g))).length) { sh.close(); toast('すべて処理しました。「終える」で完了します', 'ok'); open(); }
    }
  }
  const trimFps = o => { const k = Object.keys(o); if (k.length > 500) k.sort((a, b) => String(o[a]).localeCompare(String(o[b]))).slice(0, k.length - 500).forEach(x => delete o[x]); return o; };
  const stmtKey = g => (g.card4 || '') + ':' + g.lines.length + ':' + (g.lines[0] ? g.lines[0].date + g.lines[0].amount_jpy : '');
  /* カード明細の行を、既存のカード明細の照合画面に渡す（カードは下4桁から自動で選ばれる。照合・確定・逆算レートは既存の画面） */
  function handStatement(g) {
    const s = load(); if (s) { s.stmtDone = (s.stmtDone || []).concat(stmtKey(g)); save(s); }
    Sheet.closeAll();
    if (typeof CardUI === 'undefined') return;
    CardUI.pendingAnswer = JSON.stringify({ kind: 'card_statement', batch: null, card_last4: g.card4 || null, lines: g.lines });
    if (location.hash.replace(/\?.*/, '') === '#card' && typeof route === 'function') route(true); else location.hash = 'card';
  }
  const active = () => { const s = load(); return !!(s && s.rcIds.some(alive)); };

  return { open, addImages, importAnswer, openReview, readApi, sendGpt, finish, active, methodFor };
})();
