import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { REFUND_ACCOUNT_TYPES, REFUND_LIMITS, type RefundAccountFields } from '../../../shared/books-claims.js';

// The members' refund accounts at rest (2026-12-03, 担当 A; the chair's decision: encrypted, the key outside the
// backup). Each account is one AES-256-GCM message, as the password book's entries are (vault/cipher.ts):
// - The key is derived (HKDF-SHA256) from the operator's key file (books-refund.json). A copy of books.sqlite3 alone
//   (the app's backup, a rescue copy) shows that a member has an account and how they take money back, nothing more.
// - Each message carries the id of the key that sealed it (an HMAC of the key, which tells nothing about it), so an
//   account sealed with another key reads as unreadable instead of producing garbage.
// - The additional data binds the message to its member: a row moved to another member fails to open.
// Nothing here logs, and no error message carries a value, the key or the stored bytes.

export interface SealedRefund {
  keyId: string;
  iv: string;
  tag: string;
  data: string;
}

const fieldsSchema = z.strictObject({
  bankCode: z.string().max(4),
  bankName: z.string().max(REFUND_LIMITS.bankName),
  branchCode: z.string().max(3),
  branchName: z.string().max(REFUND_LIMITS.branchName),
  accountType: z.union([z.literal(REFUND_ACCOUNT_TYPES[0]), z.literal(REFUND_ACCOUNT_TYPES[1]), z.literal(REFUND_ACCOUNT_TYPES[2])]),
  accountNumber: z.string().max(7),
  holder: z.string().max(REFUND_LIMITS.holder),
});

/** A stored account that cannot be opened (another key, another member, or changed bytes). */
export class RefundUnreadable extends Error {
  constructor() {
    super('refund account cannot be opened');
    this.name = 'RefundUnreadable';
  }
}

export class RefundCipher {
  readonly keyId: string;
  readonly #key: Buffer;

  constructor(master: Buffer) {
    this.#key = Buffer.from(hkdfSync('sha256', master, Buffer.from('iyakusai-books-refund'), Buffer.from('refund-accounts/v1'), 32));
    this.keyId = createHmac('sha256', master).update('iyakusai-books-refund-key-id/v1').digest('hex').slice(0, 16);
  }

  static #aad(userId: string): Buffer {
    return Buffer.from(`iyakusai-books-refund|v1|${userId}`, 'utf8');
  }

  seal(userId: string, fields: RefundAccountFields): SealedRefund {
    const plain = Buffer.from(JSON.stringify(fieldsSchema.parse(fields)), 'utf8');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv, { authTagLength: 16 });
    cipher.setAAD(RefundCipher.#aad(userId));
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { keyId: this.keyId, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  }

  open(userId: string, sealed: SealedRefund): RefundAccountFields {
    if (sealed.keyId !== this.keyId) throw new RefundUnreadable();
    const iv = Buffer.from(sealed.iv, 'base64');
    const tag = Buffer.from(sealed.tag, 'base64');
    // A full 128-bit tag only: a cut-down tag would weaken the check against changed bytes.
    if (iv.length !== 12 || tag.length !== 16) throw new RefundUnreadable();
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, iv, { authTagLength: 16 });
      decipher.setAAD(RefundCipher.#aad(userId));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
      return fieldsSchema.parse(JSON.parse(plain.toString('utf8')));
    } catch {
      throw new RefundUnreadable();
    }
  }
}

/**
 * The demo's key (SMM_AUTH_MODE=demo only): a fixed, public value, so the demo and the tests can save made-up accounts.
 * Never used with a real configuration (books-refund.json is read only with the Discord login).
 */
export const DEMO_REFUND_KEY = Buffer.from('iyakusai-demo-refund-key/not-a-secret/2026-12-03'.padEnd(64, '.'), 'utf8');
