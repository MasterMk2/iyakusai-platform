import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptPayload, endpointProblem, keysProblem, PAYLOAD_MAX, pushKeysFromPem, sendPush, vapidAuthorization } from '../../src/server/push/webpush.js';

// RFC 8291 §5 and Appendix A: the example message, its keys and its body.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const b = (s: string) => Buffer.from(s, 'base64url');

/** What the browser does with a message (RFC 8291 §3 from the receiving side). */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(asPublic), auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));
  const record = body.subarray(21 + idlen);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  expect(padded[padded.length - 1]).toBe(2);
  return padded.subarray(0, padded.length - 1).toString('utf8');
}

const pem = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

describe('Web Push encryption (RFC 8291)', () => {
  it('gives the example of RFC 8291 octet for octet', () => {
    const body = encryptPayload(Buffer.from(RFC.plaintext), { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: b(RFC.salt), ephemeralPrivateKey: b(RFC.asPrivate) });
    expect(body.toString('base64url')).toBe(RFC.body);
  });

  it('is read back by the device with its private key, a fresh salt and key each time', () => {
    const text = JSON.stringify({ title: '公式LINE の新着', body: '○○団体（2 件）', url: '/#/line' });
    const one = encryptPayload(Buffer.from(text), { p256dh: RFC.uaPublic, auth: RFC.auth });
    const two = encryptPayload(Buffer.from(text), { p256dh: RFC.uaPublic, auth: RFC.auth });
    expect(one.subarray(0, 16).equals(two.subarray(0, 16))).toBe(false);
    expect(decrypt(one, b(RFC.uaPrivate), b(RFC.auth))).toBe(text);
    expect(() => encryptPayload(Buffer.alloc(PAYLOAD_MAX + 1), { p256dh: RFC.uaPublic, auth: RFC.auth })).toThrow();
  });
});

describe('VAPID (RFC 8292)', () => {
  it('signs a JWT for the push service origin that the server public key verifies', () => {
    const keys = pushKeysFromPem(pem());
    expect(keys.publicKey).toHaveLength(65);
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 'https://app.example.test', Date.parse('2026-12-04T00:00:00Z'));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(JSON.parse(b(m[1]!).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(b(m[2]!).toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: Date.parse('2026-12-04T12:00:00Z') / 1000, sub: 'https://app.example.test' });
    expect(m[4]).toBe(keys.publicKey.toString('base64url'));
    const publicKey = { key: { kty: 'EC', crv: 'P-256', x: keys.publicKey.subarray(1, 33).toString('base64url'), y: keys.publicKey.subarray(33).toString('base64url') }, format: 'jwk' as const, dsaEncoding: 'ieee-p1363' as const };
    expect(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), publicKey, b(m[3]!))).toBe(true);
  });

  it('refuses a key that is not P-256', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    expect(() => pushKeysFromPem(rsa)).toThrow();
  });
});

describe('what the server accepts from the browser', () => {
  it('accepts the push services of the major browsers only, over https on the default port', () => {
    for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://web.push.apple.com/abc', 'https://wns2-par02p.notify.windows.com/w/?token=abc']) expect(endpointProblem(ok), ok).toBeNull();
    for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://notify.windows.com.evil.test/x', 'https://evilnotify.windows.com/x', 'not a url', `https://fcm.googleapis.com/${'a'.repeat(1100)}`]) expect(endpointProblem(bad), bad).not.toBeNull();
  });

  it('accepts a real point and a 16-octet secret only', () => {
    expect(keysProblem(RFC.uaPublic, RFC.auth)).toBeNull();
    expect(keysProblem(RFC.uaPublic.slice(0, -4), RFC.auth)).not.toBeNull();
    expect(keysProblem(RFC.uaPublic, 'short')).not.toBeNull();
    expect(keysProblem(`BA${'A'.repeat(85)}`, RFC.auth)).not.toBeNull();
  });
});

describe('sending', () => {
  const keys = pushKeysFromPem(pem());
  const target = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: RFC.uaPublic, auth: RFC.auth };
  const options = (fetch: (url: string, init: RequestInit) => Promise<Response>) => ({ fetch, nowMs: Date.parse('2026-12-04T00:00:00Z'), ttlSeconds: 3600, urgency: 'normal' as const });

  it('posts the encrypted body with the headers of RFC 8030, never following a redirect', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const result = await sendPush(target, Buffer.from('{"title":"t"}'), keys, 'https://app.example.test', options(async (url, init) => {
      seen = { url, init };
      return new Response(null, { status: 201 });
    }));
    expect(result).toEqual({ ok: true, gone: false, status: 201 });
    const headers = seen!.init.headers as Record<string, string>;
    expect(seen!.url).toBe(target.endpoint);
    expect(seen!.init.redirect).toBe('error');
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers.TTL).toBe('3600');
    expect(headers.Authorization).toMatch(/^vapid t=.+, k=/);
    expect(decrypt(Buffer.from(seen!.init.body as Uint8Array), b(RFC.uaPrivate), b(RFC.auth))).toBe('{"title":"t"}');
  });

  it('reports a device that is gone (404, 410), a refusal, and an unreachable service', async () => {
    for (const status of [404, 410]) expect(await sendPush(target, Buffer.from('x'), keys, 's', options(async () => new Response(null, { status })))).toEqual({ ok: false, gone: true, status });
    expect(await sendPush(target, Buffer.from('x'), keys, 's', options(async () => new Response(null, { status: 429 })))).toEqual({ ok: false, gone: false, status: 429 });
    expect(await sendPush(target, Buffer.from('x'), keys, 's', options(async () => { throw new TypeError('fetch failed'); }))).toEqual({ ok: false, gone: false, status: 0 });
  });

  it('never posts to an endpoint outside the push services', async () => {
    let called = false;
    const result = await sendPush({ ...target, endpoint: 'https://127.0.0.1/steal' }, Buffer.from('x'), keys, 's', options(async () => { called = true; return new Response(null, { status: 201 }); }));
    expect(called).toBe(false);
    expect(result.gone).toBe(true);
  });
});
