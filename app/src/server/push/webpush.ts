import { createCipheriv, createECDH, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';

// Web Push (2026-12-04) with node:crypto only: the message encryption of RFC 8291 (the "aes128gcm" content coding of
// RFC 8188) and the application server's identification of RFC 8292 (VAPID). tests/unit/push-webpush.test.ts checks the
// encryption against the example of RFC 8291 §5 and Appendix A.
//
// The browser gives each device an endpoint (a URL at its push service) and two keys. The message is encrypted for that
// device; the push service sees only the length, the time and the endpoint, never the text.

/** The push services of the browsers people use: Chrome, Android, Samsung Internet and Opera (Google), Firefox,
 *  Safari on Apple devices, and Edge on Windows. An endpoint elsewhere is refused: the server would POST to it. */
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const PUSH_HOST_SUFFIXES = ['.notify.windows.com'];
export const ENDPOINT_MAX = 1024;
/** A record of 4096 octets holds the text, its delimiter and the tag (RFC 8188); keep well inside it. */
export const PAYLOAD_MAX = 3000;
const RECORD_SIZE = 4096;

export interface PushKeys {
  privateKey: KeyObject;
  /** The uncompressed point (65 octets), as the browser's applicationServerKey and the `k` of the header. */
  publicKey: Buffer;
}

export interface PushTarget {
  endpoint: string;
  /** The device's P-256 public key, base64url (65 octets). */
  p256dh: string;
  /** The device's authentication secret, base64url (16 octets). */
  auth: string;
}

/** Why the browser's endpoint is not acceptable, or null. */
export function endpointProblem(endpoint: string): string | null {
  if (endpoint.length > ENDPOINT_MAX) return '通知の宛先が長すぎます。';
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return '通知の宛先の形が正しくありません。';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return '通知の宛先の形が正しくありません。';
  const host = url.hostname.toLowerCase();
  if (!PUSH_HOSTS.has(host) && !PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return 'このブラウザの通知サービスには対応していません。';
  return null;
}

/** Why the device's keys are not acceptable, or null. */
export function keysProblem(p256dh: string, auth: string): string | null {
  const point = /^[A-Za-z0-9_-]+$/.test(p256dh) ? Buffer.from(p256dh, 'base64url') : Buffer.alloc(0);
  const secret = /^[A-Za-z0-9_-]+$/.test(auth) ? Buffer.from(auth, 'base64url') : Buffer.alloc(0);
  if (point.length !== 65 || point[0] !== 4 || secret.length !== 16) return '通知の鍵の形が正しくありません。';
  try {
    // Throws for a point that is not on the curve.
    const probe = createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(point);
  } catch {
    return '通知の鍵の形が正しくありません。';
  }
  return null;
}

/** The server's key pair from a PEM file's text (an EC P-256 private key, PKCS #8 or SEC 1). */
export function pushKeysFromPem(pem: string): PushKeys {
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('P-256 の EC 秘密鍵ではありません。');
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  return { privateKey, publicKey };
}

/**
 * The body of one push message for one device (RFC 8291 §3–4): the header (salt, record size, the sender's ephemeral
 * public key) and one record. `fixed` is for the test vector only.
 */
export function encryptPayload(plaintext: Buffer, target: Pick<PushTarget, 'p256dh' | 'auth'>, fixed?: { salt: Buffer; ephemeralPrivateKey: Buffer }): Buffer {
  if (plaintext.length > PAYLOAD_MAX) throw new Error('通知の中身が大きすぎます。');
  const uaPublic = Buffer.from(target.p256dh, 'base64url');
  const authSecret = Buffer.from(target.auth, 'base64url');
  const ecdh = createECDH('prime256v1');
  if (fixed) ecdh.setPrivateKey(fixed.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const salt = fixed?.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // The last (and only) record ends with the delimiter 0x02, without padding.
  const record = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, record]);
}

/** The Authorization header (RFC 8292 §3): a JWT for the push service's origin, valid for 12 hours. */
export function vapidAuthorization(endpoint: string, keys: PushKeys, subject: string, nowMs: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject })}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${keys.publicKey.toString('base64url')}`;
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface SendResult {
  /** 201 (or another 2xx): accepted by the push service. */
  ok: boolean;
  /** 404 or 410: the device unsubscribed or the subscription expired; forget it. */
  gone: boolean;
  /** The HTTP status, or 0 when the push service could not be reached. */
  status: number;
}

/** Hands one message to the device's push service. Never follows a redirect; gives up after 10 seconds. */
export async function sendPush(target: PushTarget, plaintext: Buffer, keys: PushKeys, subject: string, options: { fetch: Fetch; nowMs: number; ttlSeconds: number; urgency: 'normal' | 'high' }): Promise<SendResult> {
  const problem = endpointProblem(target.endpoint);
  if (problem) return { ok: false, gone: true, status: 0 };
  let response: Response;
  try {
    response = await options.fetch(target.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization(target.endpoint, keys, subject, options.nowMs),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(options.ttlSeconds),
        Urgency: options.urgency,
      },
      body: new Uint8Array(encryptPayload(plaintext, target)),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, gone: false, status: 0 };
  }
  await response.body?.cancel().catch(() => {});
  return { ok: response.ok, gone: response.status === 404 || response.status === 410, status: response.status };
}
