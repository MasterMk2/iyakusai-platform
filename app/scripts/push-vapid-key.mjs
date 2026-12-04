// Makes the server's key for push notifications (2026-12-04): an EC P-256 private key in PEM, readable by its owner
// only. Point push.json's keyFile at it (src/server/push/config.ts).
//
//   node scripts/push-vapid-key.mjs <file>
//
// Refuses to overwrite: browsers tie every device's subscription to the key's public half, so a new key means every
// member turns notifications on again.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('使い方: node scripts/push-vapid-key.mjs <鍵のファイル>');
  process.exit(2);
}
if (existsSync(file)) {
  console.error(`${file} はもうあります。上書きしません（鍵を替えると全員が通知を入れ直すことになります）。`);
  process.exit(1);
}
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
console.log(`通知の鍵を作りました: ${file}`);
