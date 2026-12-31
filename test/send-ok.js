/* 読み取り・取り込みの試験の準備：領収書はすべて「個人のもの」と本人が確かめた後、という状態にする。
   確かめる前の動き（会社のもの・未確認は送らない）は sendguard-e2e.js で試す。 */
module.exports = ctx => ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
  if (typeof SendGuard === 'undefined') return; // 前の版を開くとき
  const put = Store.put; Store.put = (k, d, ...a) => put(k, k === 'rc' && d && !('send' in d) ? Object.assign({}, d, { send: 'personal' }) : d, ...a);
  const clear = SendGuard.clear; SendGuard.clear = ids => { SendGuard.mark(SendGuard.split(ids).unknown, 'personal'); return clear(ids); };
  SendGuard.statement = async () => true;
}));
