/* Tesseract.js ワーカーの薄いラッパー。
   言語データ(*.traineddata.gz)の取得を、同梱の base64 テキストファイルからの読み込みに差し替える
   （Artifact では .gz ファイルを配信できないため）。外部サーバーへは一切アクセスしない。 */
(function () {
  const realFetch = self.fetch.bind(self);
  self.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    if (/\.traineddata\.gz(\?|$)/.test(url)) {
      const r = await realFetch(url.replace(/\.traineddata\.gz/, '.traineddata.gz.b64.txt'), init);
      if (!r.ok) return r;
      const bin = atob((await r.text()).trim()), data = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
      return new Response(data.buffer, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    return realFetch(input, init);
  };
  importScripts(new URL('worker.min.js', self.location.href).href);
})();
