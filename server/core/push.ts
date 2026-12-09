// Web Push (RFC 8030/8291/8292) with Web Crypto only: runs in Node (local dev) and on Cloudflare Workers.
// Lets the admin get a system notification on their Mac for every new comment, even with the tab closed.

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (what the browser needs as applicationServerKey). */
  publicKey: string;
  privateJwk: JsonWebKey;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** App path to open when the notification is clicked. */
  url: string;
  /** Notifications with the same tag replace each other. */
  tag?: string;
}

const enc = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;
const utf8 = (s: string) => enc.encode(s) as Bytes;

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (s: string): Bytes => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const concat = (...parts: Bytes[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  return { publicKey: b64url(raw), privateJwk: (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey };
}

/** VAPID JWT (ES256) for the push service's origin. */
async function vapidAuth(endpoint: string, keys: VapidKeys, subject: string) {
  const header = b64url(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(
    utf8(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })),
  );
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${keys.publicKey}`;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** RFC 8291 "aes128gcm" payload encryption for one subscription. */
async function encrypt(sub: PushSubscriptionRecord, payload: Bytes) {
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  const local = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey('raw', local.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  // Node's and Workers' typings name `public` differently; both runtimes accept it.
  const ecdhParams = { name: 'ECDH', public: uaKey } as unknown as { name: string };
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams, local.privateKey, 256));

  const ikm = await hkdf(authSecret, ecdh, concat(utf8('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);

  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(payload, new Uint8Array([2]))));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/**
 * Sends one message to every subscription. Returns the endpoints that are gone for good
 * (browser unsubscribed or permission revoked) so the caller can forget them.
 */
export async function sendPush(subs: PushSubscriptionRecord[], msg: PushMessage, keys: VapidKeys, subject: string) {
  const payload = utf8(JSON.stringify(msg));
  const gone: string[] = [];
  await Promise.all(
    subs.map(async (sub) => {
      try {
        const r = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            authorization: await vapidAuth(sub.endpoint, keys, subject),
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            ttl: String(24 * 3600),
            urgency: 'high',
            ...(msg.tag ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
          },
          body: await encrypt(sub, payload),
          signal: AbortSignal.timeout(10000),
        });
        if (r.status === 404 || r.status === 410) gone.push(sub.endpoint);
        else if (!r.ok) console.warn(`Push failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
        await r.body?.cancel().catch(() => {});
      } catch (err) {
        console.warn('Push failed:', err);
      }
    }),
  );
  return gone;
}
