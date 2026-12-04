import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { PushService } from '../src/server/push/service.js';
import type { PushStore } from '../src/server/push/store.js';
import { pushKeysFromPem } from '../src/server/push/webpush.js';
import type { PushMessage } from '../src/shared/push.js';

// Push notifications in tests (2026-12-04): browsers' subscriptions with real keys, and a stand-in for the push
// services that decrypts what it is given, as the browser would (RFC 8291 from the receiving side).

export interface FakeDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  privateKey: Buffer;
  auth: Buffer;
}

export function fakeDevice(name: string): FakeDevice {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = Buffer.from(name.padEnd(16, '#').slice(0, 16));
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') }, privateKey: ecdh.getPrivateKey(), auth };
}

export function decryptPush(device: FakeDevice, body: Buffer): PushMessage {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(device.privateKey);
  const salt = body.subarray(0, 16);
  const asPublic = body.subarray(21, 21 + body[20]!);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(asPublic), device.auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));
  const record = body.subarray(21 + body[20]!);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8')) as PushMessage;
}

/**
 * A push service whose push services are a stand-in: what reaches each device is pushed to `delivered`, decrypted; an
 * endpoint in `answers` gets that HTTP status instead of 201.
 */
export function fakePushService(store: PushStore, devices: Map<string, FakeDevice>, options: { now?: () => number } = {}) {
  const delivered: { endpoint: string; message: PushMessage }[] = [];
  const answers = new Map<string, number>();
  const keys = pushKeysFromPem(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
  const service = new PushService({
    store,
    keys,
    subject: 'https://app.example.test',
    ...(options.now ? { now: options.now } : {}),
    fetch: async (url, init) => {
      const status = answers.get(url) ?? 201;
      const device = [...devices.values()].find((d) => d.endpoint === url);
      if (status === 201 && device) delivered.push({ endpoint: url, message: decryptPush(device, Buffer.from(init.body as Uint8Array)) });
      return new Response(null, { status });
    },
  });
  return { service, delivered, answers };
}
