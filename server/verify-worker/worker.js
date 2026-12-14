// Wood Empire — Google Play satın alma doğrulama (Cloudflare Worker)
// Gizli değişken: SERVICE_ACCOUNT_JSON = Google hizmet hesabı anahtar dosyasının TÜM içeriği.
// Bu anahtarı koda, GitHub'a ya da sohbete yazmayın.
const PACKAGE = 'com.woodempire.game';
const KNOWN = new Set(['gold_small', 'gold_medium', 'gold_large', 'boost_pack', 'truck_pack', 'worker_pack', 'skin_pack', 'no_ads']);
const INVALID = 6778003; // kesin ret
const UNREACHABLE = 6778002; // geçici hata: eklenti yeniden dener

let cached = null; // { token, expires, email }

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encode = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

async function accessToken(env) {
  const sa = JSON.parse(env.SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.email === sa.client_email && cached.expires > now + 60) return cached.token;
  const pem = sa.private_key.replace(/-----[^-]+-----|\s/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(signature)}` }),
  });
  if (!res.ok) throw new Error(`token ${res.status}`);
  const data = await res.json();
  cached = { token: data.access_token, expires: now + data.expires_in, email: sa.client_email };
  return cached.token;
}

async function playProduct(env, productId, purchaseToken) {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
  return fetch(url, { headers: { authorization: `Bearer ${await accessToken(env)}` } });
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });
const reject = (message) => send({ ok: false, code: INVALID, message });
const retry = (message) => send({ ok: false, status: 502, code: UNREACHABLE, message });

// Tarayıcıdan /health açılınca kurulumun doğru olup olmadığını söyler.
async function health(env) {
  if (!env.SERVICE_ACCOUNT_JSON) return send({ ok: false, adim: 'SERVICE_ACCOUNT_JSON tanımlı değil' });
  try {
    await accessToken(env);
  } catch {
    return send({ ok: false, adim: 'Anahtar hatalı: dosyanın tamamını yapıştırın' });
  }
  const res = await playProduct(env, 'gold_small', 'kurulum-denemesi');
  if (res.status === 401 || res.status === 403) {
    const detail = await res.json().catch(() => ({}));
    return send({ ok: false, adim: 'Play izni ya da API eksik', google: detail?.error?.message || res.status });
  }
  if (res.status >= 500) return send({ ok: false, adim: 'Google geçici hata, sonra tekrar deneyin' });
  return send({ ok: true, adim: 'Kurulum tamam', google: res.status });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS, 'access-control-allow-headers': request.headers.get('access-control-request-headers') || 'content-type' } });
    }
    if (request.method === 'GET' && path === '/health') return health(env);
    if (request.method !== 'POST' || path !== '/verify') return send({ ok: false, message: 'not found' }, 404);

    let body, tx, receipt;
    try {
      body = await request.json();
      tx = body.transaction || {};
      receipt = typeof tx.receipt === 'string' ? JSON.parse(tx.receipt) : tx.receipt || {};
    } catch {
      return reject('Geçersiz istek');
    }
    if (tx.type !== 'android-playstore') return reject('Desteklenmeyen platform');
    const productId = receipt.productId || (receipt.productIds || [])[0] || body.id;
    const token = tx.purchaseToken || receipt.purchaseToken;
    if (!KNOWN.has(productId) || !token) return reject('Geçersiz ürün');
    if (receipt.packageName && receipt.packageName !== PACKAGE) return reject('Paket uyuşmuyor');

    try {
      const res = await playProduct(env, productId, token);
      if (res.status === 400 || res.status === 404 || res.status === 410) return reject('Satın alma bulunamadı');
      if (!res.ok) {
        console.error('[verify] google', res.status, await res.text());
        return retry('Mağazaya ulaşılamadı');
      }
      const p = await res.json();
      if (p.purchaseState !== 0) return reject('Ödeme tamamlanmamış');
      return send({
        ok: true,
        data: {
          id: productId,
          latest_receipt: true,
          transaction: tx,
          collection: [{ id: productId, purchaseDate: new Date(Number(p.purchaseTimeMillis)).toISOString(), isExpired: false, transactionId: p.orderId }],
        },
      });
    } catch (e) {
      console.error('[verify]', e.message);
      return retry('Doğrulama hatası');
    }
  },
};
