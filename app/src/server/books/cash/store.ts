import type { DatabaseSync } from 'node:sqlite';
import { CASH_DEFAULT_CHECK_YEN, CASH_LIMITS, type CashCountInput } from '../../../shared/books-cash.js';
import { newId, type BooksStore } from '../store.js';

// The rows of 現金出納帳・金庫 (cash_entries, cash_counts; schema.ts) and its settings (books' settings table, keys
// cash.*). The money itself is in the single-entry book: the routes write it through ledger/index.ts in the same
// SQLite transaction as these rows (BooksStore.tx).

export interface CashEntryRow {
  id: string;
  clientToken: string | null;
  txId: string;
  date: string;
  enteredBy: string;
  enteredAt: string;
  witnessId: string | null;
  needsCheck: boolean;
  checkYen: number;
  checkedBy: string | null;
  checkedAt: string | null;
  voided: boolean;
  voidKind: 'returned' | 'voided' | null;
  voidReason: string;
  voidedBy: string | null;
  voidedAt: string | null;
  version: number;
}

export interface CashCountRow {
  id: string;
  accountId: string;
  countedOn: string;
  countedYen: number;
  denominations: Record<string, number> | null;
  bookYen: number;
  reason: string;
  countedBy: string;
  witnessId: string | null;
  createdAt: string;
}

type Raw = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

const entryOf = (r: Raw): CashEntryRow => ({
  id: String(r.id),
  clientToken: str(r.client_token),
  txId: String(r.tx_id),
  date: String(r.date),
  enteredBy: String(r.entered_by),
  enteredAt: String(r.entered_at),
  witnessId: str(r.witness_id),
  needsCheck: Number(r.needs_check) === 1,
  checkYen: Number(r.check_yen),
  checkedBy: str(r.checked_by),
  checkedAt: str(r.checked_at),
  voided: Number(r.voided) === 1,
  voidKind: (str(r.void_kind) as CashEntryRow['voidKind']) ?? null,
  voidReason: String(r.void_reason ?? ''),
  voidedBy: str(r.voided_by),
  voidedAt: str(r.voided_at),
  version: Number(r.version),
});

const countOf = (r: Raw): CashCountRow => ({
  id: String(r.id),
  accountId: String(r.account_id),
  countedOn: String(r.counted_on),
  countedYen: Number(r.counted_yen),
  denominations: r.denominations_json ? (JSON.parse(String(r.denominations_json)) as Record<string, number>) : null,
  bookYen: Number(r.book_yen),
  reason: String(r.reason ?? ''),
  countedBy: String(r.counted_by),
  witnessId: str(r.witness_id),
  createdAt: String(r.created_at),
});

/** A movement waits for its check: it needed one, nobody checked it, and it is not withdrawn. */
const WAITING = 'needs_check=1 AND checked_at IS NULL AND voided=0';

export class CashStore {
  readonly db: DatabaseSync;

  constructor(readonly books: BooksStore) {
    this.db = books.db;
  }

  // ---- settings (books' settings table)

  checkYen(): number {
    const v = this.books.setting<unknown>('cash.checkYen', CASH_DEFAULT_CHECK_YEN);
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : CASH_DEFAULT_CHECK_YEN;
  }

  /** The cash accounts chosen in the settings (null: not chosen, the money accounts named 現金 are). */
  savedAccountIds(): string[] | null {
    const v = this.books.setting<unknown>('cash.accountIds', null);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;
  }

  /** The money accounts that are cash: the chosen ones, or those whose 科目名 holds 現金. */
  cashAccountIds(): string[] {
    const money = this.books.accounts().filter((a) => a.money === 1);
    const saved = this.savedAccountIds();
    if (saved) return money.filter((a) => saved.includes(a.id)).map((a) => a.id);
    return money.filter((a) => a.name.includes('現金')).map((a) => a.id);
  }

  settingsVersion(): number {
    return this.books.setting<number>('cash.settingsVersion', 1);
  }

  saveSettings(checkYen: number, accountIds: string[]): void {
    this.books.setSetting('cash.checkYen', checkYen);
    this.books.setSetting('cash.accountIds', accountIds);
    this.books.setSetting('cash.settingsVersion', this.settingsVersion() + 1);
  }

  // ---- movements

  entry(id: string): CashEntryRow | null {
    const r = this.db.prepare('SELECT * FROM cash_entries WHERE id=?').get(id) as Raw | undefined;
    return r ? entryOf(r) : null;
  }

  entryByToken(token: string): CashEntryRow | null {
    const r = this.db.prepare('SELECT * FROM cash_entries WHERE client_token=?').get(token) as Raw | undefined;
    return r ? entryOf(r) : null;
  }

  insertEntry(e: { id: string; clientToken: string; txId: string; date: string; enteredBy: string; enteredAt: string; witnessId: string | null; needsCheck: boolean; checkYen: number }): CashEntryRow {
    this.db
      .prepare('INSERT INTO cash_entries(id,client_token,tx_id,date,entered_by,entered_at,witness_id,needs_check,check_yen,version) VALUES(?,?,?,?,?,?,?,?,?,1)')
      .run(e.id, e.clientToken, e.txId, e.date, e.enteredBy, e.enteredAt, e.witnessId, e.needsCheck ? 1 : 0, e.checkYen);
    return this.entry(e.id)!;
  }

  markChecked(id: string, actor: string, now: string): void {
    this.db.prepare('UPDATE cash_entries SET checked_by=?, checked_at=?, version=version+1 WHERE id=?').run(actor, now, id);
  }

  markVoided(id: string, kind: 'returned' | 'voided', reason: string, actor: string, now: string): void {
    this.db.prepare('UPDATE cash_entries SET voided=1, void_kind=?, void_reason=?, voided_by=?, voided_at=?, version=version+1 WHERE id=?').run(kind, reason, actor, now, id);
  }

  /** Every movement waiting for its check, oldest first. */
  waiting(): CashEntryRow[] {
    return (this.db.prepare(`SELECT * FROM cash_entries WHERE ${WAITING} ORDER BY date, entered_at`).all() as Raw[]).map(entryOf);
  }

  waitingCount(): number {
    return Number((this.db.prepare(`SELECT count(*) AS n FROM cash_entries WHERE ${WAITING}`).get() as { n: number }).n);
  }

  /** The movements of the days between two days, newest first. */
  entriesBetween(from: string, to: string, limit: number = CASH_LIMITS.shown): CashEntryRow[] {
    return (this.db.prepare('SELECT * FROM cash_entries WHERE date>=? AND date<=? ORDER BY date DESC, entered_at DESC LIMIT ?').all(from, to, limit) as Raw[]).map(entryOf);
  }

  // ---- counts (実査)

  countByToken(token: string): CashCountRow | null {
    const r = this.db.prepare('SELECT * FROM cash_counts WHERE client_token=?').get(token) as Raw | undefined;
    return r ? countOf(r) : null;
  }

  count(id: string): CashCountRow | null {
    const r = this.db.prepare('SELECT * FROM cash_counts WHERE id=?').get(id) as Raw | undefined;
    return r ? countOf(r) : null;
  }

  addCount(input: CashCountInput, bookYen: number, token: string, actor: string, now: string): CashCountRow {
    const id = newId('cc');
    this.db
      .prepare('INSERT INTO cash_counts(id,client_token,account_id,counted_on,counted_yen,denominations_json,book_yen,reason,counted_by,witness_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, token, input.accountId, input.countedOn, input.countedYen, input.denominations ? JSON.stringify(input.denominations) : null, bookYen, input.reason, actor, input.witnessId, now);
    return this.count(id)!;
  }

  /** The counts of the days between two days, newest first. */
  countsBetween(from: string, to: string, limit: number = CASH_LIMITS.shown): CashCountRow[] {
    return (this.db.prepare('SELECT * FROM cash_counts WHERE counted_on>=? AND counted_on<=? ORDER BY counted_on DESC, created_at DESC LIMIT ?').all(from, to, limit) as Raw[]).map(countOf);
  }
}

export const newCashEntryId = () => newId('ce');
