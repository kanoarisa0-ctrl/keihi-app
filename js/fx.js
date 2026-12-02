/* fx.js — 為替レート自動取得（オンライン時）とキャッシュ（オフライン時のフォールバック）
   利用するAPI: Frankfurter（https://www.frankfurter.app/ ECB公表レート、無料・APIキー不要・CORS対応）
   オフライン時・API障害時は、端末に保存された「直近に取得できたレート」を暫定レートとして使う。
   それも無ければ null を返し、呼び出し側はレート未確定のまま保存できるようにする（登録自体は妨げない）。 */
'use strict';
const FX = (() => {
  const CACHE_KEY = 'kh_fx_cache_v1';
  const TIMEOUT_MS = 6000;

  function loadCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch (e) { return {}; } }
  function saveCache(c) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch (e) { /* ignore */ } }

  async function fetchWithTimeout(url) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try { return await fetch(url, { signal: ctrl.signal }); }
    finally { clearTimeout(t); }
  }

  /* 指定日・通貨の「1通貨あたり円」レートをAPIから取得。取得できたらこの端末にも記録する */
  async function fetchRate(date, cur) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : today();
    const url = 'https://api.frankfurter.app/' + d + '?from=' + encodeURIComponent(cur) + '&to=JPY';
    const res = await fetchWithTimeout(url);
    if (!res.ok) throw new Error('rate api http ' + res.status);
    const j = await res.json();
    const rate = j && j.rates && j.rates.JPY;
    if (!(rate > 0)) throw new Error('unsupported currency: ' + cur);
    return rate;
  }

  /* 戻り値: { rate, provisional, asOf } | null（未確定・保存済みキャッシュなし） */
  async function getRate(date, cur) {
    if (!cur || cur === 'JPY') return { rate: 1, provisional: false, asOf: date };
    try {
      const rate = await fetchRate(date, cur);
      const c = loadCache(); c[cur] = { rate, date, fetchedAt: nowIso() }; saveCache(c);
      return { rate, provisional: false, asOf: date };
    } catch (e) {
      const c = loadCache();
      if (c[cur] && c[cur].rate > 0) return { rate: c[cur].rate, provisional: true, asOf: c[cur].date };
      return null;
    }
  }
  function cachedRate(cur) { const c = loadCache(); return (c[cur] && c[cur].rate) || null; }

  return { getRate, cachedRate };
})();
if (typeof module !== 'undefined') module.exports = FX;
