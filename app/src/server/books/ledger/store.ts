import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fiscalYearOf } from '../../../shared/books.js';
import { txNumber, type Item, type ItemKind, type ItemOwner, type Tx, type TxKind, type TxSource } from '../../../shared/books-ledger.js';
import type { AccountRow, BooksStore } from '../store.js';
import { LedgerRefused } from './refusals.js';
import { LEDGER_SCHEMA } from './schema.js';

// The single-entry book (単式の帳簿, 2026-12-03) over the same books.sqlite3 connection as BooksStore. The features
// write through write.ts and count through read.ts only; this file holds the rows and the transaction.
// - Before the switch (the file's version '1'), the book takes no writes, except when opened for the conversion, the
//   tests or the demo (`beforeSwitch`): the books tab still shows the double-entry journals then, and a write here
//   would split the record in two places.

export type BookVersion = '1' | '2';

/** The books file's version: '1' the double-entry journals (until the switch), '2' this book. */
export function bookVersion(books: BooksStore): BookVersion {
  return books.meta('schema') === '2' ? '2' : '1';
}

export interface LedgerOptions {
  /** Writes before the switch: the conversion (P1), the tests and the demo only. */
  beforeSwitch?: boolean;
}

export interface OpeningRow {
  accountId: string;
  onDate: string;
  amountYen: number;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export interface LinkRow {
  id: number;
  lineKey: string;
  lineKind: 'statement' | 'payments_deposit';
  lineId: string;
  accountId: string | null;
  lineDate: string;
  direction: 'in' | 'out';
  lineAmountYen: number;
  txId: string | null;
  note: string;
  linkedAt: string;
  linkedBy: string;
  unlinkedAt: string | null;
}

export interface RevisionRow {
  id: number;
  subject: string;
  subjectId: string;
  at: string;
  actorId: string;
  action: string;
  reason: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

type Raw = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

const txOf = (r: Raw): Tx => ({
  id: String(r.id),
  number: txNumber(Number(r.fiscal_year), Number(r.seq)),
  fiscalYear: Number(r.fiscal_year),
  seq: Number(r.seq),
  ord: Number(r.ord),
  clientToken: str(r.client_token),
  kind: String(r.kind) as TxKind,
  date: String(r.date),
  accrualDate: String(r.accrual_date),
  amountYen: Number(r.amount_yen),
  accountId: str(r.account_id),
  toAccountId: str(r.to_account_id),
  categoryId: str(r.category_id),
  toCategoryId: str(r.to_category_id),
  counterparty: String(r.counterparty),
  memo: String(r.memo),
  department: String(r.department),
  source: String(r.source) as TxSource,
  sourceRef: str(r.source_ref),
  itemId: str(r.item_id),
  voided: Number(r.voided) === 1,
  voidReason: String(r.void_reason),
  voidedAt: str(r.voided_at),
  voidedBy: str(r.voided_by),
  version: Number(r.version),
  createdAt: String(r.created_at),
  createdBy: String(r.created_by),
  updatedAt: String(r.updated_at),
  updatedBy: String(r.updated_by),
});

const linkOf = (r: Raw): LinkRow => ({
  id: Number(r.id),
  lineKey: String(r.line_key),
  lineKind: String(r.line_kind) as LinkRow['lineKind'],
  lineId: String(r.line_id),
  accountId: str(r.account_id),
  lineDate: String(r.line_date),
  direction: String(r.direction) as LinkRow['direction'],
  lineAmountYen: Number(r.line_amount_yen),
  txId: str(r.tx_id),
  note: String(r.note),
  linkedAt: String(r.linked_at),
  linkedBy: String(r.linked_by),
  unlinkedAt: str(r.unlinked_at),
});

const cache = new WeakMap<BooksStore, { normal?: LedgerStore; beforeSwitch?: LedgerStore }>();

export const newLedgerId = (prefix: 'tx' | 'it') => `${prefix}_${randomBytes(8).toString('hex')}`;

export class LedgerStore {
  readonly db: DatabaseSync;
  private depth = 0;

  private constructor(
    readonly books: BooksStore,
    private readonly options: LedgerOptions,
  ) {
    this.db = books.db;
    this.db.exec(LEDGER_SCHEMA);
  }

  /** The book over these books (one each way of opening it; the tables are made the first time). */
  static of(books: BooksStore, options: LedgerOptions = {}): LedgerStore {
    const entry = cache.get(books) ?? {};
    const key = options.beforeSwitch ? 'beforeSwitch' : 'normal';
    let ledger = entry[key];
    if (!ledger) {
      ledger = new LedgerStore(books, { beforeSwitch: options.beforeSwitch === true });
      entry[key] = ledger;
      cache.set(books, entry);
    }
    return ledger;
  }

  version(): BookVersion {
    return bookVersion(this.books);
  }

  /** It takes writes: after the switch, or opened for the conversion, the tests or the demo. */
  writable(): boolean {
    return this.options.beforeSwitch === true || this.version() === '2';
  }

  assertWritable(): void {
    if (!this.writable()) throw new LedgerRefused('ledger_inactive');
  }

  /**
   * Runs `fn` in one SQLite transaction (BEGIN IMMEDIATE). Called inside a transaction of the caller (BooksStore.tx,
   * or another write of this book), it runs inside that one instead: a feature changes its own rows and the book's in
   * one go, all or nothing.
   */
  run<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    try {
      this.db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (err instanceof Error && /within a transaction/i.test(err.message)) return fn();
      throw err;
    }
    this.depth += 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth -= 1;
    }
  }

  // ---- settings and accounts (the books' own)

  startMonth(): number {
    return this.books.fiscalStartMonth();
  }

  yearOf(day: string): number {
    return fiscalYearOf(day, this.startMonth());
  }

  account(id: string | null): AccountRow | null {
    return id ? this.books.account(id) : null;
  }

  closedThrough(): string | null {
    return this.books.setting<string | null>('ledger.closedThrough', null);
  }

  // ---- revisions

  addRevision(subject: string, subjectId: string, actor: string, now: string, action: string, reason: string, before: unknown, after: unknown): void {
    this.db
      .prepare('INSERT INTO ledger_revisions(subject,subject_id,at,actor_id,action,reason,before_json,after_json) VALUES(?,?,?,?,?,?,?,?)')
      .run(subject, subjectId, now, actor, action, reason, before === null || before === undefined ? null : JSON.stringify(before), after === null || after === undefined ? null : JSON.stringify(after));
  }

  revisions(subject: string, subjectId: string, limit = 100): RevisionRow[] {
    const rows = this.db.prepare('SELECT * FROM ledger_revisions WHERE subject=? AND subject_id=? ORDER BY id DESC LIMIT ?').all(subject, subjectId, limit) as Raw[];
    return rows.map((r) => ({
      id: Number(r.id),
      subject: String(r.subject),
      subjectId: String(r.subject_id),
      at: String(r.at),
      actorId: String(r.actor_id),
      action: String(r.action),
      reason: String(r.reason),
      before: r.before_json ? (JSON.parse(String(r.before_json)) as Record<string, unknown>) : null,
      after: r.after_json ? (JSON.parse(String(r.after_json)) as Record<string, unknown>) : null,
    }));
  }

  /** Revisions of the book's records after a time (the switch back to version '1' checks there are none). */
  revisionsAfter(at: string): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM ledger_revisions WHERE at>? AND subject IN ('tx','item','link','opening')").get(at) as { n: number }).n);
  }

  // ---- transactions

  tx(id: string): Tx | null {
    const r = this.db.prepare('SELECT * FROM ledger_tx WHERE id=?').get(id) as Raw | undefined;
    return r ? txOf(r) : null;
  }

  txByToken(token: string): Tx | null {
    const r = this.db.prepare('SELECT * FROM ledger_tx WHERE client_token=?').get(token) as Raw | undefined;
    return r ? txOf(r) : null;
  }

  /** The live transaction made from a record (one at most). */
  txBySource(source: TxSource, ref: string): Tx | null {
    const r = this.db.prepare('SELECT * FROM ledger_tx WHERE source=? AND source_ref=? AND voided=0').get(source, ref) as Raw | undefined;
    return r ? txOf(r) : null;
  }

  /** Transactions, oldest first by the day the money moved. */
  txs(where = '', ...params: (string | number)[]): Tx[] {
    return (this.db.prepare(`SELECT * FROM ledger_tx ${where ? `WHERE ${where}` : ''} ORDER BY date, ord`).all(...params) as Raw[]).map(txOf);
  }

  liveTxs(): Tx[] {
    return this.txs('voided=0');
  }

  /** The live transactions that paid or received an item. */
  txsOfItem(itemId: string): Tx[] {
    return this.txs('item_id=? AND voided=0', itemId);
  }

  nextSeq(fiscalYear: number): number {
    return Number((this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM ledger_tx WHERE fiscal_year=?').get(fiscalYear) as { n: number }).n);
  }

  nextOrd(): number {
    return Number((this.db.prepare('SELECT COALESCE(MAX(ord),0)+1 AS n FROM ledger_tx').get() as { n: number }).n);
  }

  // ---- items

  private itemOf(r: Raw): Item {
    const amount = Number(r.amount_yen);
    const voided = Number(r.voided) === 1;
    const settled = voided ? 0 : this.settledYen(String(r.id));
    return {
      id: String(r.id),
      kind: String(r.kind) as Item['kind'],
      owner: String(r.owner) as ItemOwner,
      ownerRef: String(r.owner_ref),
      fiscalYear: Number(r.fiscal_year),
      accrualDate: String(r.accrual_date),
      dueDate: str(r.due_date),
      amountYen: amount,
      categoryId: String(r.category_id),
      counterparty: String(r.counterparty),
      memo: String(r.memo),
      department: String(r.department),
      settledYen: settled,
      openYen: voided ? 0 : amount - settled,
      state: voided ? 'voided' : amount - settled > 0 ? 'open' : 'settled',
      voided,
      voidReason: String(r.void_reason),
      version: Number(r.version),
      createdAt: String(r.created_at),
      createdBy: String(r.created_by),
      updatedAt: String(r.updated_at),
      updatedBy: String(r.updated_by),
    };
  }

  settledYen(itemId: string): number {
    return Number((this.db.prepare('SELECT COALESCE(SUM(amount_yen),0) AS n FROM ledger_tx WHERE item_id=? AND voided=0').get(itemId) as { n: number }).n);
  }

  item(id: string): Item | null {
    const r = this.db.prepare('SELECT * FROM ledger_items WHERE id=?').get(id) as Raw | undefined;
    return r ? this.itemOf(r) : null;
  }

  /** The live item of an owner's record (one at most). */
  itemByOwner(owner: ItemOwner, ref: string): Item | null {
    const r = this.db.prepare('SELECT * FROM ledger_items WHERE owner=? AND owner_ref=? AND voided=0').get(owner, ref) as Raw | undefined;
    return r ? this.itemOf(r) : null;
  }

  items(filter: { owner?: ItemOwner; kind?: ItemKind; includeVoided?: boolean } = {}): Item[] {
    const where: string[] = [];
    const params: string[] = [];
    if (!filter.includeVoided) where.push('voided=0');
    if (filter.owner) {
      where.push('owner=?');
      params.push(filter.owner);
    }
    if (filter.kind) {
      where.push('kind=?');
      params.push(filter.kind);
    }
    const rows = this.db.prepare(`SELECT * FROM ledger_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY accrual_date, id`).all(...params) as Raw[];
    return rows.map((r) => this.itemOf(r));
  }

  // ---- statement lines

  liveLinksOfKey(key: string): LinkRow[] {
    return (this.db.prepare('SELECT * FROM ledger_line_links WHERE line_key=? AND unlinked_at IS NULL ORDER BY id').all(key) as Raw[]).map(linkOf);
  }

  liveLinksOfLine(kind: string, id: string): LinkRow[] {
    return (this.db.prepare('SELECT * FROM ledger_line_links WHERE line_kind=? AND line_id=? AND unlinked_at IS NULL ORDER BY id').all(kind, id) as Raw[]).map(linkOf);
  }

  liveLinkOfTx(txId: string): LinkRow | null {
    const r = this.db.prepare('SELECT * FROM ledger_line_links WHERE tx_id=? AND unlinked_at IS NULL').get(txId) as Raw | undefined;
    return r ? linkOf(r) : null;
  }

  // ---- openings

  opening(accountId: string): OpeningRow | null {
    const r = this.db.prepare('SELECT * FROM ledger_openings WHERE account_id=?').get(accountId) as Raw | undefined;
    return r ? { accountId: String(r.account_id), onDate: String(r.on_date), amountYen: Number(r.amount_yen), version: Number(r.version), updatedAt: String(r.updated_at), updatedBy: String(r.updated_by) } : null;
  }

  openings(): OpeningRow[] {
    return (this.db.prepare('SELECT * FROM ledger_openings ORDER BY account_id').all() as Raw[]).map((r) => ({
      accountId: String(r.account_id),
      onDate: String(r.on_date),
      amountYen: Number(r.amount_yen),
      version: Number(r.version),
      updatedAt: String(r.updated_at),
      updatedBy: String(r.updated_by),
    }));
  }
}
