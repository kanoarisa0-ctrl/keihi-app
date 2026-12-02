/* WebAuthn（パスキー：Face ID / Touch ID）の検証。外部ライブラリを使わず、Web Crypto で署名を検証する。
   対応アルゴリズムは ES256（P-256 / SHA-256。Apple・Google のパスキーはこれ）。
   参考: W3C Web Authentication Level 2（§7.1 登録の検証 / §7.2 認証の検証） */

const enc = new TextEncoder();
export const b64u = {
  enc(buf) { const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec(str) { const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(s + '='.repeat((4 - s.length % 4) % 4)); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; },
};
const sha256 = async data => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/* 最小限の CBOR デコーダ（COSE公開鍵・attestationObject の読み取り用） */
export function cborDecode(bytes) {
  let p = 0;
  const u = n => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + bytes[p++]; return v; };
  function item() {
    const ib = bytes[p++], mt = ib >> 5, ai = ib & 31;
    let len = ai < 24 ? ai : ai === 24 ? u(1) : ai === 25 ? u(2) : ai === 26 ? u(4) : ai === 27 ? u(8) : -1;
    if (len < 0) throw new Error('CBOR: 未対応の長さ');
    switch (mt) {
      case 0: return len;
      case 1: return -1 - len;
      case 2: { const v = bytes.slice(p, p + len); p += len; return v; }
      case 3: { const v = new TextDecoder().decode(bytes.slice(p, p + len)); p += len; return v; }
      case 4: { const a = []; for (let i = 0; i < len; i++) a.push(item()); return a; }
      case 5: { const m = new Map(); for (let i = 0; i < len; i++) { const k = item(); m.set(k, item()); } return m; }
      case 7: return ai === 20 ? false : ai === 21 ? true : null;
      default: throw new Error('CBOR: 未対応の型 ' + mt);
    }
  }
  const v = item();
  return { value: v, length: p };
}

function parseAuthData(ad) {
  if (ad.length < 37) throw new Error('authenticatorData が短すぎます');
  const flags = ad[32];
  const out = { rpIdHash: ad.slice(0, 32), flags, up: !!(flags & 1), uv: !!(flags & 4), at: !!(flags & 0x40), signCount: (ad[33] << 24 | ad[34] << 16 | ad[35] << 8 | ad[36]) >>> 0 };
  if (out.at) {
    const idLen = ad[53] << 8 | ad[54];
    out.credentialId = ad.slice(55, 55 + idLen);
    out.cose = cborDecode(ad.slice(55 + idLen)).value;
  }
  return out;
}

function coseToJwk(cose) {
  // EC2 / P-256 / ES256 のみ: kty(1)=2, alg(3)=-7, crv(-1)=1, x(-2), y(-3)
  if (!(cose instanceof Map) || cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw new Error('対応していない鍵の種類です（ES256のみ）');
  return { kty: 'EC', crv: 'P-256', x: b64u.enc(cose.get(-2)), y: b64u.enc(cose.get(-3)), ext: true };
}

/* DER形式のECDSA署名 → Web Crypto 用の r||s（64バイト） */
function derToRaw(der) {
  if (der[0] !== 0x30) throw new Error('署名の形式が正しくありません');
  let p = 2;
  const part = () => { if (der[p++] !== 0x02) throw new Error('署名の形式が正しくありません'); const len = der[p++]; let v = der.slice(p, p + len); p += len; while (v.length > 32 && v[0] === 0) v = v.slice(1); const out = new Uint8Array(32); out.set(v, 32 - v.length); return out; };
  const r = part(), s = part();
  const raw = new Uint8Array(64); raw.set(r, 0); raw.set(s, 32); return raw;
}

function checkClientData(clientDataJSON, type, challenge, origins) {
  const cd = JSON.parse(new TextDecoder().decode(clientDataJSON));
  if (cd.type !== type) throw new Error('種類が違います');
  if (cd.challenge !== challenge) throw new Error('チャレンジが一致しません');
  if (!origins.includes(cd.origin)) throw new Error('送信元が許可されていません: ' + cd.origin);
  if (cd.crossOrigin) throw new Error('クロスオリジンでの利用は許可されていません');
  return cd;
}

/* 登録（navigator.credentials.create の結果）を検証し、保存する公開鍵を返す */
export async function verifyRegistration({ credential, challenge, rpId, origins }) {
  const clientDataJSON = b64u.dec(credential.response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.create', challenge, origins);
  const att = cborDecode(b64u.dec(credential.response.attestationObject)).value;
  const ad = parseAuthData(att.get('authData'));
  if (!eq(ad.rpIdHash, await sha256(rpId))) throw new Error('RP ID が一致しません');
  if (!ad.up || !ad.uv) throw new Error('本人確認（Face ID / Touch ID）が行われていません');
  if (!ad.at || !ad.credentialId) throw new Error('認証情報が含まれていません');
  if (b64u.enc(ad.credentialId) !== credential.id) throw new Error('認証情報IDが一致しません');
  const jwk = coseToJwk(ad.cose);
  await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']); // 鍵として有効か確認
  return { id: credential.id, jwk, signCount: ad.signCount };
}

/* 認証（navigator.credentials.get の結果）を検証する */
export async function verifyAssertion({ credential, challenge, rpId, origins, stored }) {
  if (credential.id !== stored.id) throw new Error('登録されていない認証情報です');
  const clientDataJSON = b64u.dec(credential.response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.get', challenge, origins);
  const authData = b64u.dec(credential.response.authenticatorData);
  const ad = parseAuthData(authData);
  if (!eq(ad.rpIdHash, await sha256(rpId))) throw new Error('RP ID が一致しません');
  if (!ad.up || !ad.uv) throw new Error('本人確認（Face ID / Touch ID）が行われていません');
  const data = new Uint8Array(authData.length + 32);
  data.set(authData, 0); data.set(await sha256(clientDataJSON), authData.length);
  const key = await crypto.subtle.importKey('jwk', stored.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(b64u.dec(credential.response.signature)), data);
  if (!ok) throw new Error('署名を検証できませんでした');
  // 同期パスキー（iCloudキーチェーン）は signCount が常に0。0以外の場合のみ巻き戻りを検出する
  if (ad.signCount !== 0 && stored.signCount !== 0 && ad.signCount <= stored.signCount) throw new Error('認証器の複製の疑いがあります');
  return { signCount: ad.signCount };
}

export const randomB64u = n => b64u.enc(crypto.getRandomValues(new Uint8Array(n)));
export const hashToken = async t => b64u.enc(await sha256(String(t)));
