import type { RefundAccountFields, RefundMethod } from '../../../shared/books-claims.js';
import { BooksRefused, type BooksStore } from '../store.js';
import { RefundUnreadable, type RefundCipher, type SealedRefund } from './refund-cipher.js';

// The members' refund accounts (返金先, 2026-12-03, 担当 A) in books.sqlite3: one row a member, the way of taking the
// money back in clear (会計を見る sees it), the account itself sealed (refund-cipher.ts). The table has the claims'
// prefix (claim_) and is made here, the first time the part is used, with "CREATE TABLE IF NOT EXISTS": the file's
// version stays '1', an earlier image opens the file and leaves the table alone.
// The history keeps that an account was set and the way of taking the money, never the account.

export const CLAIM_REFUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS claim_refund_accounts(
  user_id TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  key_id TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  data TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
`;

export interface RefundAccountRow {
  user_id: string;
  method: RefundMethod;
  sealed: SealedRefund;
  version: number;
  updated_at: string;
  updated_by: string;
}

/** A member's account as the server reads it: the fields, or null when the key cannot open them. */
export interface OpenedRefund {
  method: RefundMethod;
  fields: RefundAccountFields | null;
  version: number;
  updatedAt: string;
}

const row = (raw: unknown): RefundAccountRow => {
  const r = raw as Record<string, unknown>;
  return {
    user_id: String(r.user_id),
    method: (r.method === 'cash' ? 'cash' : 'transfer') as RefundMethod,
    sealed: { keyId: String(r.key_id), iv: String(r.iv), tag: String(r.tag), data: String(r.data) },
    version: Number(r.version),
    updated_at: String(r.updated_at),
    updated_by: String(r.updated_by),
  };
};

export class RefundAccountsStore {
  constructor(readonly books: BooksStore) {
    books.db.exec(CLAIM_REFUND_SCHEMA);
  }

  private get db() {
    return this.books.db;
  }

  row(userId: string): RefundAccountRow | null {
    const raw = this.db.prepare('SELECT * FROM claim_refund_accounts WHERE user_id=?').get(userId);
    return raw ? row(raw) : null;
  }

  /** The member's account opened with the cipher (fields null when it cannot open them), or null when there is none. */
  opened(userId: string, cipher: RefundCipher): OpenedRefund | null {
    const r = this.row(userId);
    if (!r) return null;
    let fields: RefundAccountFields | null = null;
    try {
      fields = cipher.open(userId, r.sealed);
    } catch (err) {
      if (!(err instanceof RefundUnreadable)) throw err;
    }
    return { method: r.method, fields, version: r.version, updatedAt: r.updated_at };
  }

  /** Sets a member's account. expectedVersion 0: there is none yet. Refused as 'conflict' when it changed. */
  set(userId: string, expectedVersion: number, method: RefundMethod, fields: RefundAccountFields, cipher: RefundCipher, actor: string, now: string): RefundAccountRow {
    return this.books.tx(() => {
      const before = this.row(userId);
      if ((before?.version ?? 0) !== expectedVersion) throw new BooksRefused('conflict');
      const s = cipher.seal(userId, fields);
      if (before) {
        this.db
          .prepare('UPDATE claim_refund_accounts SET method=?, key_id=?, iv=?, tag=?, data=?, version=version+1, updated_at=?, updated_by=? WHERE user_id=?')
          .run(method, s.keyId, s.iv, s.tag, s.data, now, actor, userId);
      } else {
        this.db
          .prepare('INSERT INTO claim_refund_accounts(user_id, method, key_id, iv, tag, data, version, updated_at, updated_by) VALUES(?,?,?,?,?,?,1,?,?)')
          .run(userId, method, s.keyId, s.iv, s.tag, s.data, now, actor);
      }
      this.books.addHistory('refund_account', userId, actor, now, before ? 'refund_account_changed' : 'refund_account_set', { method });
      return this.row(userId)!;
    });
  }
}

const opened = new WeakMap<BooksStore, RefundAccountsStore>();

/** The refund accounts of an open book (one store per BooksStore; the table is made on the first use). */
export function refundAccountsStore(books: BooksStore): RefundAccountsStore {
  let store = opened.get(books);
  if (!store) opened.set(books, (store = new RefundAccountsStore(books)));
  return store;
}
