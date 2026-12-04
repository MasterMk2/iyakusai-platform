import { createHash } from 'node:crypto';
import type { YayoiHalf } from '../../../shared/books-yayoi.js';
import type { BooksStore } from '../store.js';

// The 弥生 journals an import met after the switch (P1y-3, 2026-12-04): yayoi_ledger_keys, by yayoi.ts's key. Read by
// the import (imported already? changed in 弥生?) and by the export (the list account of an item made from 弥生's
// accrual, so that its payment goes to 弥生 through the same account). Written by the import only (import.ts).

export type KeyWhat = 'imported' | 'ours' | 'matched';

/** What a key became or matched. */
export interface KeyRefs {
  /** imported: the transactions and items written. */
  txs?: string[];
  items?: string[];
  /** ours: the old books' journal (J-000123) or the single-entry book's transaction and the half sent. */
  journal?: string;
  tx?: string;
  half?: YayoiHalf | null;
  /** matched: the transactions it is the same money as, and the halves of each. */
  matched?: { tx: string; halves: YayoiHalf[] }[];
}

export interface KeptKey {
  key: string;
  ref: string;
  digest: string;
  what: KeyWhat;
  listAccountId: string | null;
  refs: KeyRefs;
  importId: string;
  at: string;
}

/**
 * The record the book keeps a 弥生 journal under (a transaction's sourceRef, an item's ownerRef, the decisions' ref):
 * its key when that is short printable ASCII (no:2026-01-15:123, dg:…), else kh:<the key's hash> (a 伝票No 弥生 wrote
 * in other characters). Room is left for the #n of the parts (sourceRef is ASCII, 80 at most).
 */
export function refOfKey(key: string): string {
  if (key.length <= 70 && /^[\x21-\x7e]+$/.test(key)) return key;
  return `kh:${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

function refsOf(json: unknown): KeyRefs {
  try {
    return JSON.parse(String(json)) as KeyRefs;
  } catch {
    return {};
  }
}

function keptOf(r: Record<string, unknown>): KeptKey {
  const refs = refsOf(r.refs_json);
  return {
    key: String(r.key),
    ref: String(r.ref),
    digest: String(r.digest),
    what: String(r.what) as KeyWhat,
    listAccountId: r.list_account_id === null || r.list_account_id === undefined ? null : String(r.list_account_id),
    refs,
    importId: String(r.import_id),
    at: String(r.at),
  };
}

/** The kept keys among these. */
export function keptKeys(books: BooksStore, keys: string[]): Map<string, KeptKey> {
  const out = new Map<string, KeptKey>();
  const unique = [...new Set(keys)];
  for (let i = 0; i < unique.length; i += 500) {
    const part = unique.slice(i, i + 500);
    const rows = books.db.prepare(`SELECT * FROM yayoi_ledger_keys WHERE key IN (${part.map(() => '?').join(',')})`).all(...part) as Record<string, unknown>[];
    for (const r of rows) out.set(String(r.key), keptOf(r));
  }
  return out;
}

/** The list account of each item made from 弥生's accrual (by the item's ownerRef): 立替金 for 旅費／立替金, … */
export function importedListAccounts(books: BooksStore): Map<string, string> {
  const rows = books.db.prepare("SELECT ref, list_account_id FROM yayoi_ledger_keys WHERE what='imported' AND list_account_id IS NOT NULL").all() as { ref: string; list_account_id: string }[];
  return new Map(rows.map((r) => [String(r.ref), String(r.list_account_id)]));
}

/** Keeps a key (an import's write). `orIgnore`: a key already kept stays as it was (ours met again). */
export function keepKey(books: BooksStore, k: KeptKey, orIgnore = false): void {
  books.db
    .prepare(`INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO yayoi_ledger_keys(key,ref,digest,what,list_account_id,refs_json,import_id,at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(k.key, k.ref, k.digest, k.what, k.listAccountId, JSON.stringify(k.refs), k.importId, k.at);
}
