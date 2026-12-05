import { BOOKS_LIMITS, type ReceiptType } from '../../../shared/books.js';
import type { FileboxFields, FileboxFilter, FileboxKind, FileboxState, FileboxTarget } from '../../../shared/books-filebox.js';
import { bookMode } from '../ledger/mode.js';
import { LedgerStore } from '../ledger/store.js';
import { journalNumber, newId, type BooksStore, type ReceiptRow } from '../store.js';

// The box of 証憑 (2026-12-04): its rows (filebox_items) beside the receipts. A file is put in as a receipt of owner
// 'box'; attaching moves that receipt to a journal (版 '1') or a transaction (版 '2') and taking it off brings it back,
// in one SQLite transaction with the history of both sides. The state is read from the receipt, not kept twice:
// - 未処理 (open): the receipt is in the box;
// - 対象外 (ignored): in the box and set aside, or taken off the books by an earlier version of the app (it marks the
//   receipt removed instead of bringing it back);
// - 添付済み (attached): the receipt belongs to a journal or a transaction.

export type FileboxRefusal = 'version' | 'not_open' | 'not_attached' | 'not_ignored' | 'attached_elsewhere' | 'target_missing' | 'target_voided' | 'wrong_book' | 'target_full';

export class FileboxRefused extends Error {
  constructor(readonly reason: FileboxRefusal) {
    super(reason);
  }
}

export interface FileboxRow {
  id: string;
  no: number;
  receipt_id: string;
  kind: FileboxKind | null;
  doc_date: string | null;
  amount_yen: number | null;
  partner: string;
  memo: string;
  thumb_type: string | null;
  /** Where the intake took the file from (one file a place: a second call is a duplicate); null for the screen's. */
  origin_ref: string | null;
  ignored_at: string | null;
  ignored_by: string | null;
  version: number;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  /** The receipt's owner now (box, journal, tx), its file and whether it was taken off the books. */
  owner_kind: string;
  owner_id: string;
  file_name: string;
  file_type: ReceiptType;
  file_bytes: number;
  file_removed_at: string | null;
  state: FileboxState;
}

const STATE_SQL = `CASE WHEN r.removed_at IS NOT NULL THEN 'ignored' WHEN r.owner_kind='box' AND f.ignored_at IS NOT NULL THEN 'ignored' WHEN r.owner_kind='box' THEN 'open' ELSE 'attached' END`;
// thumb itself is read on its own (thumbOf), not with every row.
const ROWS = `SELECT f.id, f.no, f.receipt_id, f.kind, f.doc_date, f.amount_yen, f.partner, f.memo, f.thumb_type, f.origin_ref, f.ignored_at, f.ignored_by, f.version, f.created_at, f.created_by, f.updated_at, f.updated_by, r.owner_kind AS owner_kind, r.owner_id AS owner_id, r.name AS file_name, r.type AS file_type, r.bytes AS file_bytes, r.removed_at AS file_removed_at, ${STATE_SQL} AS state FROM filebox_items f JOIN receipts r ON r.id=f.receipt_id`;

const rowOf = (raw: unknown): FileboxRow => {
  const r = raw as Record<string, unknown>;
  for (const k of ['no', 'version', 'file_bytes']) r[k] = Number(r[k]);
  if (r.amount_yen !== null && r.amount_yen !== undefined) r.amount_yen = Number(r.amount_yen);
  return r as unknown as FileboxRow;
};

/** The rows of a filter; `by`: only the files this member put in (a member without 会計を見る). */
const where = (filter: FileboxFilter, by: string | null = null) => {
  const parts: string[] = [];
  const params: string[] = [];
  if (filter !== 'all') {
    parts.push('state=?');
    params.push(filter);
  }
  if (by) {
    parts.push('created_by=?');
    params.push(by);
  }
  return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
};

/** The columns added after the table was first made (a file an earlier build of this part wrote). */
const ADDED_COLUMNS: [string, string][] = [
  ['thumb', 'BLOB'],
  ['thumb_type', 'TEXT'],
  ['origin_ref', 'TEXT'], // the intake (2026-12-04)
];

export class FileboxStore {
  constructor(readonly books: BooksStore) {
    const have = new Set((books.db.prepare('PRAGMA table_info(filebox_items)').all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of ADDED_COLUMNS) if (have.size > 0 && !have.has(name)) books.db.exec(`ALTER TABLE filebox_items ADD COLUMN ${name} ${type}`);
    // After the columns (a table made before origin_ref has none until the line above): one file a place.
    if (have.size > 0) books.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS filebox_items_origin ON filebox_items(origin_ref) WHERE origin_ref IS NOT NULL');
  }

  itemOfOrigin(ref: string): FileboxRow | null {
    const raw = this.db.prepare(`SELECT * FROM (${ROWS}) WHERE origin_ref=?`).get(ref);
    return raw ? rowOf(raw) : null;
  }

  private get db() {
    return this.books.db;
  }

  item(id: string): FileboxRow | null {
    const raw = this.db.prepare(`SELECT * FROM (${ROWS}) WHERE id=?`).get(id);
    return raw ? rowOf(raw) : null;
  }

  itemOfReceipt(receiptId: string): FileboxRow | null {
    const raw = this.db.prepare(`SELECT * FROM (${ROWS}) WHERE receipt_id=?`).get(receiptId);
    return raw ? rowOf(raw) : null;
  }

  /** The newest first (the order the screen lists and steps through). */
  list(filter: FileboxFilter, offset: number, limit: number, by: string | null = null): FileboxRow[] {
    const w = where(filter, by);
    return this.db.prepare(`SELECT * FROM (${ROWS}) ${w.sql} ORDER BY no DESC LIMIT ? OFFSET ?`).all(...w.params, limit, offset).map(rowOf);
  }

  counts(by: string | null = null): Record<FileboxFilter, number> {
    const out: Record<FileboxFilter, number> = { open: 0, attached: 0, ignored: 0, all: 0 };
    const w = where('all', by);
    for (const r of this.db.prepare(`SELECT state, COUNT(*) AS n FROM (${ROWS}) ${w.sql} GROUP BY state`).all(...w.params) as { state: FileboxState; n: number }[]) {
      out[r.state] = Number(r.n);
      out.all += Number(r.n);
    }
    return out;
  }

  /** The rows before and after one in the list of a filter (newest first), for ‹ and ›. */
  around(id: string, filter: FileboxFilter, by: string | null = null): { previous: string | null; next: string | null } {
    const row = this.item(id);
    if (!row) return { previous: null, next: null };
    const w = where(filter, by);
    const and = w.sql ? `${w.sql} AND` : 'WHERE';
    const previous = this.db.prepare(`SELECT id FROM (${ROWS}) ${and} no>? ORDER BY no ASC LIMIT 1`).get(...w.params, row.no) as { id: string } | undefined;
    const next = this.db.prepare(`SELECT id FROM (${ROWS}) ${and} no<? ORDER BY no DESC LIMIT 1`).get(...w.params, row.no) as { id: string } | undefined;
    return { previous: previous?.id ?? null, next: next?.id ?? null };
  }

  thumbOf(id: string): { data: Buffer; type: string } | null {
    const raw = this.db.prepare('SELECT thumb, thumb_type FROM filebox_items WHERE id=? AND thumb IS NOT NULL').get(id) as { thumb: Uint8Array; thumb_type: string } | undefined;
    return raw ? { data: Buffer.from(raw.thumb), type: raw.thumb_type } : null;
  }

  /**
   * The list's small picture of a file that has none (2026-12-05: a PDF's first page, drawn by a screen afterwards).
   * Only where there is none, so a picture is never replaced; the version and 更新 stay as they are (it is not what a
   * person wrote, and an open screen's save must not fail on it). False when there already was one.
   */
  fillThumb(id: string, thumb: { data: Buffer; type: string }): boolean {
    return this.db.prepare('UPDATE filebox_items SET thumb=?, thumb_type=? WHERE id=? AND thumb IS NULL').run(thumb.data, thumb.type, id).changes === 1;
  }

  /** Puts a file in the box: its receipt and its row together (with the list's small picture, if one came). */
  add(file: { name: string; type: ReceiptType; data: Buffer }, fields: FileboxFields | null, actor: string, now: string, thumb: { data: Buffer; type: string } | null = null, originRef: string | null = null): FileboxRow {
    const id = newId('fb');
    this.books.addReceipt('box', id, file, 1, actor, now, (receipt: ReceiptRow) => {
      const no = Number((this.db.prepare('SELECT COALESCE(MAX(no),0)+1 AS n FROM filebox_items').get() as { n: number }).n);
      this.db
        .prepare('INSERT INTO filebox_items(id,no,receipt_id,kind,doc_date,amount_yen,partner,memo,thumb,thumb_type,origin_ref,version,created_at,created_by,updated_at,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)')
        .run(id, no, receipt.id, fields?.kind ?? null, fields?.docDate ?? null, fields?.amountYen ?? null, fields?.partner ?? '', fields?.memo ?? '', thumb?.data ?? null, thumb?.type ?? null, originRef, now, actor, now, actor);
    });
    return this.item(id)!;
  }

  private current(id: string, expectedVersion: number): FileboxRow | null {
    const row = this.item(id);
    if (!row) return null;
    if (row.version !== expectedVersion) throw new FileboxRefused('version');
    return row;
  }

  private touch(id: string, actor: string, now: string, set = '', ...params: (string | number | null)[]): void {
    this.db.prepare(`UPDATE filebox_items SET ${set ? `${set},` : ''} version=version+1, updated_at=?, updated_by=? WHERE id=?`).run(...params, now, actor, id);
    this.books.bumpRevision();
  }

  update(id: string, expectedVersion: number, fields: FileboxFields, actor: string, now: string): FileboxRow | null {
    return this.books.tx(() => {
      const row = this.current(id, expectedVersion);
      if (!row) return null;
      this.touch(id, actor, now, 'kind=?, doc_date=?, amount_yen=?, partner=?, memo=?', fields.kind, fields.docDate, fields.amountYen, fields.partner, fields.memo);
      this.books.addHistory('box', id, actor, now, 'filebox_updated', { amountYen: fields.amountYen, partner: fields.partner });
      return this.item(id);
    });
  }

  ignore(id: string, expectedVersion: number, actor: string, now: string): FileboxRow | null {
    return this.books.tx(() => {
      const row = this.current(id, expectedVersion);
      if (!row) return null;
      if (row.state !== 'open') throw new FileboxRefused('not_open');
      this.touch(id, actor, now, 'ignored_at=?, ignored_by=?', now, actor);
      this.books.addHistory('box', id, actor, now, 'filebox_ignored', null);
      return this.item(id);
    });
  }

  /** Back to 未処理: from 対象外, or a receipt an earlier version marked removed on the books. */
  restore(id: string, expectedVersion: number, actor: string, now: string): FileboxRow | null {
    return this.books.tx(() => {
      const row = this.current(id, expectedVersion);
      if (!row) return null;
      if (row.state !== 'ignored') throw new FileboxRefused('not_ignored');
      if (row.file_removed_at !== null || row.owner_kind !== 'box') {
        this.db.prepare("UPDATE receipts SET owner_kind='box', owner_id=?, removed_at=NULL, removed_by=NULL WHERE id=?").run(id, row.receipt_id);
      }
      this.touch(id, actor, now, 'ignored_at=NULL, ignored_by=NULL');
      this.books.addHistory('box', id, actor, now, 'filebox_restored', null);
      return this.item(id);
    });
  }

  /** The number of a journal or a transaction, and whether it can take this receipt. */
  private checkTarget(target: FileboxTarget): string {
    const mode = bookMode(this.books);
    if ((target.kind === 'journal') !== (mode === 'journals')) throw new FileboxRefused('wrong_book');
    let number: string;
    if (target.kind === 'journal') {
      const j = this.books.journal(target.id);
      if (!j) throw new FileboxRefused('target_missing');
      if (j.voided) throw new FileboxRefused('target_voided');
      number = journalNumber(j.seq);
    } else {
      const t = LedgerStore.of(this.books).tx(target.id);
      if (!t) throw new FileboxRefused('target_missing');
      if (t.voided) throw new FileboxRefused('target_voided');
      number = t.number;
    }
    if (this.books.receipts(target.kind, target.id).length >= BOOKS_LIMITS.receipts) throw new FileboxRefused('target_full');
    return number;
  }

  /**
   * Attaches a file in the box to a journal (版 '1') or a transaction (版 '2'). The same attachment sent again (a
   * screen that did not hear the answer) changes nothing and answers the row; another one is refused.
   */
  attach(id: string, expectedVersion: number, target: FileboxTarget, actor: string, now: string): FileboxRow | null {
    return this.books.tx(() => {
      const row = this.item(id);
      if (!row) return null;
      if (row.state === 'attached' && row.owner_kind === target.kind && row.owner_id === target.id) return row;
      if (row.version !== expectedVersion) throw new FileboxRefused('version');
      if (row.state === 'attached') throw new FileboxRefused('attached_elsewhere');
      if (row.state !== 'open') throw new FileboxRefused('not_open');
      const number = this.checkTarget(target);
      this.db.prepare('UPDATE receipts SET owner_kind=?, owner_id=? WHERE id=?').run(target.kind, target.id, row.receipt_id);
      this.books.addHistory(target.kind, target.id, actor, now, 'receipt_added', { name: row.file_name, filebox: row.no });
      this.touch(id, actor, now);
      this.books.addHistory('box', id, actor, now, 'filebox_attached', { number });
      return this.item(id);
    });
  }

  /** Takes an attached file off its journal or transaction, back into the box (未処理). */
  detach(id: string, expectedVersion: number | null, actor: string, now: string): FileboxRow | null {
    return this.books.tx(() => {
      const row = this.item(id);
      if (!row) return null;
      if (expectedVersion !== null && row.version !== expectedVersion) throw new FileboxRefused('version');
      if (row.state !== 'attached') throw new FileboxRefused('not_attached');
      const number = row.owner_kind === 'journal' ? journalNumber(this.books.journal(row.owner_id)?.seq ?? 0) : (LedgerStore.of(this.books).tx(row.owner_id)?.number ?? '');
      this.db.prepare("UPDATE receipts SET owner_kind='box', owner_id=? WHERE id=?").run(id, row.receipt_id);
      this.books.addHistory(row.owner_kind, row.owner_id, actor, now, 'receipt_removed', { name: row.file_name, filebox: row.no });
      this.touch(id, actor, now);
      this.books.addHistory('box', id, actor, now, 'filebox_detached', { number });
      return this.item(id);
    });
  }
}

export const fileboxStore = (books: BooksStore) => new FileboxStore(books);
