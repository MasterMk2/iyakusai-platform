import { BOOKS_LIMITS, BooksValidationError, isCalendarDate, oneLine } from '../../../shared/books.js';
import {
  ITEM_ID,
  LEDGER_LIMITS,
  TX_ID,
  validateItemInput,
  validateLineRef,
  validateReason,
  validateTxInput,
  type Item,
  type ItemInput,
  type ItemOwner,
  type LineRef,
  type Tx,
  type TxInput,
  type TxSource,
} from '../../../shared/books-ledger.js';
import type { AccountRow } from '../store.js';
import { LedgerRefused, type LedgerRefusal } from './refusals.js';
import { newLedgerId, type LedgerStore, type OpeningRow } from './store.js';

// The one way to write the single-entry book (書き込み口, 2026-12-03). Every feature writes its transactions, its
// items (未収・未払) and its statement links here, never into the tables. Each function runs in one SQLite
// transaction (or in the caller's), checks the version it was given (409), keeps the row as it was before in
// ledger_revisions with who, when and why (細則草案 第10条), and asks the master spreadsheet for a fresh copy.
// The design: _目録/設計/会計機能の拡張_20261203/書き込み口の形_v1.md §4.

export interface WriteOptions {
  actor: string;
  now: string;
  /** The switch's conversion (P1) writes what the old books already had: an account turned off since is still taken. */
  migrating?: boolean;
}

/** A write of a transaction: `by` is the feature that writes (it must be the one that made the transaction). */
export interface OwnedOptions extends WriteOptions {
  by: TxSource;
}

const refuse = (reason: LedgerRefusal): never => {
  throw new LedgerRefused(reason);
};

const invalid = (field: string | null, message: string): never => {
  throw new BooksValidationError(field, message);
};

/** The feature that made a transaction changes it; the books' own entry screen also changes the converted ones and 弥生's (as the old books let it void a journal from 弥生). */
const mayChange = (by: TxSource, source: TxSource) => by === source || (by === 'manual' && (source === 'migration' || source === 'yayoi'));

// ---- checks shared by the writes

function usable(ledger: LedgerStore, id: string | null, wasUsed: boolean): AccountRow {
  const a = ledger.account(id);
  if (!a) return refuse('account_unknown');
  if (a.active !== 1 && !wasUsed) return refuse('account_inactive');
  return a;
}

function moneyAccount(ledger: LedgerStore, id: string | null, wasUsed: boolean): AccountRow {
  const a = usable(ledger, id, wasUsed);
  if (a.money !== 1) return refuse('account_not_money');
  return a;
}

function category(ledger: LedgerStore, id: string | null, wasUsed: boolean): AccountRow {
  const a = usable(ledger, id, wasUsed);
  if (a.money === 1 || (a.kind !== 'income' && a.kind !== 'expense')) return refuse('category_kind');
  return a;
}

/** The accounts a transaction names exist, are of the right kind, and are in use (or were on it already). */
function checkAccounts(ledger: LedgerStore, v: TxInput, before: Pick<Tx, 'accountId' | 'toAccountId' | 'categoryId' | 'toCategoryId'> | null, migrating = false): void {
  const had = (id: string | null) => migrating || (before !== null && id !== null && [before.accountId, before.toAccountId, before.categoryId, before.toCategoryId].includes(id));
  if (v.kind === 'income' || v.kind === 'expense') {
    moneyAccount(ledger, v.accountId, had(v.accountId));
    category(ledger, v.categoryId, had(v.categoryId));
  } else if (v.kind === 'move') {
    moneyAccount(ledger, v.accountId, had(v.accountId));
    moneyAccount(ledger, v.toAccountId, had(v.toAccountId));
  } else {
    const from = category(ledger, v.categoryId, had(v.categoryId));
    const to = category(ledger, v.toCategoryId, had(v.toCategoryId));
    if (from.kind !== to.kind) refuse('reclass_kinds');
  }
}

/** Nothing on or before the closing day changes (締めの日, §9 の 13). */
function checkClosed(ledger: LedgerStore, days: (string | null | undefined)[]): void {
  const through = ledger.closedThrough();
  if (through && days.some((d) => typeof d === 'string' && d <= through)) refuse('closed_period');
}

/** A money account's transactions start on its opening day (期首・起点). */
function checkOpening(ledger: LedgerStore, v: Pick<TxInput, 'date' | 'accountId' | 'toAccountId'>): void {
  for (const id of [v.accountId, v.toAccountId]) {
    if (!id) continue;
    const opening = ledger.opening(id);
    if (opening && v.date < opening.onDate) refuse('before_opening');
  }
}

function checkVersion<T extends { version: number }>(row: T | null, expectedVersion: number): T {
  if (!row || row.version !== expectedVersion) return refuse('conflict');
  return row;
}

function bumpItem(ledger: LedgerStore, itemId: string, opts: WriteOptions): void {
  ledger.db.prepare('UPDATE ledger_items SET version=version+1, updated_at=?, updated_by=? WHERE id=?').run(opts.now, opts.actor, itemId);
}

function insertTx(ledger: LedgerStore, v: TxInput, itemId: string | null, clientToken: string | null, opts: WriteOptions): Tx {
  if (v.sourceRef && ledger.txBySource(v.source, v.sourceRef)) refuse('source_taken');
  const id = newLedgerId('tx');
  const year = ledger.yearOf(v.accrualDate);
  ledger.db
    .prepare(
      `INSERT INTO ledger_tx(id,fiscal_year,seq,ord,client_token,kind,date,accrual_date,amount_yen,account_id,to_account_id,category_id,to_category_id,
        counterparty,memo,department,source,source_ref,item_id,version,created_at,created_by,updated_at,updated_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`,
    )
    .run(
      id,
      year,
      ledger.nextSeq(year),
      ledger.nextOrd(),
      clientToken,
      v.kind,
      v.date,
      v.accrualDate,
      v.amountYen,
      v.accountId,
      v.toAccountId,
      v.categoryId,
      v.toCategoryId,
      v.counterparty,
      v.memo,
      v.department,
      v.source,
      v.sourceRef,
      itemId,
      opts.now,
      opts.actor,
      opts.now,
      opts.actor,
    );
  const tx = ledger.tx(id)!;
  ledger.addRevision('tx', id, opts.actor, opts.now, 'created', '', null, tx);
  return tx;
}

// ---- transactions

/** Makes a transaction. The second sending of the same `clientToken` gives back the first one. */
export function createTx(ledger: LedgerStore, input: TxInput, opts: OwnedOptions & { clientToken?: string | null; line?: LineRef | null }): Tx {
  return ledger.run(() => {
    ledger.assertWritable();
    if (opts.clientToken) {
      const again = ledger.txByToken(opts.clientToken);
      if (again) return again;
    }
    const v = validateTxInput(input);
    if (v.source !== opts.by) refuse('not_owner');
    checkAccounts(ledger, v, null, opts.migrating === true);
    checkClosed(ledger, [v.date, v.accrualDate]);
    checkOpening(ledger, v);
    const tx = insertTx(ledger, v, null, opts.clientToken ?? null, opts);
    if (opts.line) linkIn(ledger, validateLineRef(opts.line), [tx.id], '', opts);
    ledger.books.bumpRevision();
    return ledger.tx(tx.id)!;
  });
}

/** Changes a transaction (its source and record stay). The fiscal year of 発生日 does not change (the number is by it). */
export function updateTx(ledger: LedgerStore, id: string, expectedVersion: number, input: TxInput, reason: string, opts: OwnedOptions): Tx {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.tx(id), expectedVersion);
    if (before.voided) refuse('voided');
    if (!mayChange(opts.by, before.source)) refuse('not_owner');
    const v = validateTxInput({ ...input, source: before.source, sourceRef: before.sourceRef });
    if (v.accrualDate !== before.accrualDate && ledger.yearOf(v.accrualDate) !== ledger.yearOf(before.accrualDate)) refuse('year_change');
    const moneyChanged = v.kind !== before.kind || v.amountYen !== before.amountYen || v.date !== before.date || v.accountId !== before.accountId || v.toAccountId !== before.toAccountId;
    if (moneyChanged && ledger.liveLinkOfTx(id)) refuse('linked');
    const categoryChanged = v.categoryId !== before.categoryId || v.toCategoryId !== before.toCategoryId;
    if (before.itemId && (v.kind !== before.kind || v.amountYen !== before.amountYen || v.accrualDate !== before.accrualDate)) refuse('item_bound');
    checkAccounts(ledger, v, before);
    // A transaction that paid an item counts in its year only once the item is counted there (its money day matters).
    checkClosed(ledger, before.itemId && !categoryChanged ? [before.date, v.date] : [before.date, before.accrualDate, v.date, v.accrualDate]);
    checkOpening(ledger, v);
    ledger.db
      .prepare(
        `UPDATE ledger_tx SET kind=?,date=?,accrual_date=?,amount_yen=?,account_id=?,to_account_id=?,category_id=?,to_category_id=?,counterparty=?,memo=?,department=?,
         version=version+1,updated_at=?,updated_by=? WHERE id=?`,
      )
      .run(v.kind, v.date, v.accrualDate, v.amountYen, v.accountId, v.toAccountId, v.categoryId, v.toCategoryId, v.counterparty, v.memo, v.department, opts.now, opts.actor, id);
    const after = ledger.tx(id)!;
    ledger.addRevision('tx', id, opts.actor, opts.now, 'updated', why, before, after);
    if (before.itemId) bumpItem(ledger, before.itemId, opts);
    ledger.books.bumpRevision();
    return after;
  });
}

/**
 * Changes only the 科目 of a transaction (科目を直す, the old 振替's place: 要件 §1-2), whatever made it. 収入・支出:
 * `categoryId`; 付け替え: either side. To move a part of the amount, make a 付け替え instead.
 */
export function recategorizeTx(ledger: LedgerStore, id: string, expectedVersion: number, change: { categoryId?: string | null; toCategoryId?: string | null }, reason: string, opts: WriteOptions): Tx {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.tx(id), expectedVersion);
    if (before.voided) refuse('voided');
    if (before.kind === 'move') refuse('category_kind');
    const v = validateTxInput({
      ...before,
      categoryId: change.categoryId ?? before.categoryId,
      toCategoryId: before.kind === 'reclass' ? (change.toCategoryId ?? before.toCategoryId) : null,
    });
    if (v.categoryId === before.categoryId && v.toCategoryId === before.toCategoryId) return before;
    checkAccounts(ledger, v, before);
    checkClosed(ledger, [before.accrualDate]);
    ledger.db.prepare('UPDATE ledger_tx SET category_id=?, to_category_id=?, version=version+1, updated_at=?, updated_by=? WHERE id=?').run(v.categoryId, v.toCategoryId, opts.now, opts.actor, id);
    const after = ledger.tx(id)!;
    ledger.addRevision('tx', id, opts.actor, opts.now, 'recategorized', why, before, after);
    ledger.books.bumpRevision();
    return after;
  });
}

/** Withdraws a transaction (取り消し): it stays, marked, and counts nowhere. An item it paid is owed again. */
export function voidTx(ledger: LedgerStore, id: string, expectedVersion: number, reason: string, opts: OwnedOptions): Tx {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.tx(id), expectedVersion);
    if (before.voided) refuse('voided');
    if (!mayChange(opts.by, before.source)) refuse('not_owner');
    if (ledger.liveLinkOfTx(id)) refuse('linked');
    checkClosed(ledger, before.itemId ? [before.date] : [before.date, before.accrualDate]);
    ledger.db
      .prepare('UPDATE ledger_tx SET voided=1, void_reason=?, voided_at=?, voided_by=?, version=version+1, updated_at=?, updated_by=? WHERE id=?')
      .run(why, opts.now, opts.actor, opts.now, opts.actor, id);
    const after = ledger.tx(id)!;
    ledger.addRevision('tx', id, opts.actor, opts.now, 'voided', why, before, after);
    if (before.itemId) bumpItem(ledger, before.itemId, opts);
    ledger.books.bumpRevision();
    return after;
  });
}

/** Takes a withdrawal back (取り消しを戻す). Refused when the record or the item has been paid again meanwhile. */
export function restoreTx(ledger: LedgerStore, id: string, expectedVersion: number, reason: string, opts: OwnedOptions): Tx {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.tx(id), expectedVersion);
    if (!before.voided) refuse('not_voided');
    if (!mayChange(opts.by, before.source)) refuse('not_owner');
    if (before.sourceRef && ledger.txBySource(before.source, before.sourceRef)) refuse('source_taken');
    if (before.itemId) {
      const item = ledger.item(before.itemId);
      if (!item || item.voided) refuse('voided');
      else if (item.openYen < before.amountYen) refuse('item_overpaid');
    }
    checkClosed(ledger, before.itemId ? [before.date] : [before.date, before.accrualDate]);
    ledger.db.prepare("UPDATE ledger_tx SET voided=0, void_reason='', voided_at=NULL, voided_by=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(opts.now, opts.actor, id);
    const after = ledger.tx(id)!;
    ledger.addRevision('tx', id, opts.actor, opts.now, 'restored', why, before, after);
    if (before.itemId) bumpItem(ledger, before.itemId, opts);
    ledger.books.bumpRevision();
    return after;
  });
}

// ---- items (未収・未払)

function checkItemKind(input: unknown): void {
  const kind = typeof input === 'object' && input !== null ? (input as Record<string, unknown>).kind : undefined;
  if (kind === 'advance' || kind === 'held') refuse('kind_not_supported');
}

function insertItem(ledger: LedgerStore, v: ItemInput, opts: WriteOptions): Item {
  if (ledger.itemByOwner(v.owner, v.ownerRef)) refuse('owner_taken');
  const id = newLedgerId('it');
  ledger.db
    .prepare(
      `INSERT INTO ledger_items(id,kind,owner,owner_ref,fiscal_year,accrual_date,due_date,amount_yen,category_id,counterparty,memo,department,version,created_at,created_by,updated_at,updated_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`,
    )
    .run(id, v.kind, v.owner, v.ownerRef, ledger.yearOf(v.accrualDate), v.accrualDate, v.dueDate, v.amountYen, v.categoryId, v.counterparty, v.memo, v.department, opts.now, opts.actor, opts.now, opts.actor);
  const item = ledger.item(id)!;
  ledger.addRevision('item', id, opts.actor, opts.now, 'created', '', null, item);
  return item;
}

/** Puts an item on a list (承認した立替＝未払, 発行した請求＝未収…). One live item per owner and record. */
export function openItem(ledger: LedgerStore, input: ItemInput, opts: WriteOptions): Item {
  return ledger.run(() => {
    ledger.assertWritable();
    checkItemKind(input);
    const v = validateItemInput(input);
    category(ledger, v.categoryId, opts.migrating === true);
    checkClosed(ledger, [v.accrualDate]);
    const item = insertItem(ledger, v, opts);
    ledger.books.bumpRevision();
    return item;
  });
}

function changeItem(ledger: LedgerStore, before: Item, input: ItemInput, why: string, action: string, opts: WriteOptions): Item {
  const v = validateItemInput({ ...input, kind: before.kind, owner: before.owner, ownerRef: before.ownerRef });
  if (v.amountYen < before.settledYen) refuse('item_overpaid');
  // Once something was paid on it, its day and 科目 are those of the transactions made from it.
  if (before.settledYen > 0 && (v.accrualDate !== before.accrualDate || v.categoryId !== before.categoryId)) refuse('item_settled');
  category(ledger, v.categoryId, v.categoryId === before.categoryId);
  checkClosed(ledger, [before.accrualDate, v.accrualDate]);
  ledger.db
    .prepare(
      `UPDATE ledger_items SET fiscal_year=?,accrual_date=?,due_date=?,amount_yen=?,category_id=?,counterparty=?,memo=?,department=?,version=version+1,updated_at=?,updated_by=? WHERE id=?`,
    )
    .run(ledger.yearOf(v.accrualDate), v.accrualDate, v.dueDate, v.amountYen, v.categoryId, v.counterparty, v.memo, v.department, opts.now, opts.actor, before.id);
  const after = ledger.item(before.id)!;
  ledger.addRevision('item', before.id, opts.actor, opts.now, action, why, before, after);
  return after;
}

function dropItem(ledger: LedgerStore, before: Item, why: string, opts: WriteOptions): Item {
  if (before.settledYen > 0) refuse('item_settled');
  checkClosed(ledger, [before.accrualDate]);
  ledger.db.prepare('UPDATE ledger_items SET voided=1, void_reason=?, voided_at=?, voided_by=?, version=version+1, updated_at=?, updated_by=? WHERE id=?').run(why, opts.now, opts.actor, opts.now, opts.actor, before.id);
  const after = ledger.item(before.id)!;
  ledger.addRevision('item', before.id, opts.actor, opts.now, 'voided', why, before, after);
  return after;
}

/** Changes an item: amount, 発生日, 科目, 期日, 相手先, 摘要, 部局 (its kind, owner and record stay). */
export function updateItem(ledger: LedgerStore, id: string, expectedVersion: number, input: ItemInput, reason: string, opts: WriteOptions): Item {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.item(id), expectedVersion);
    if (before.voided) refuse('voided');
    const after = changeItem(ledger, before, input, why, 'updated', opts);
    ledger.books.bumpRevision();
    return after;
  });
}

/** Gives up what is left of an item (a deposit short of the bank's fee, for example): its amount becomes what was paid. */
export function closeItemRemainder(ledger: LedgerStore, id: string, expectedVersion: number, reason: string, opts: WriteOptions): Item {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.item(id), expectedVersion);
    if (before.voided) refuse('voided');
    const after = before.settledYen === 0 ? dropItem(ledger, before, why, opts) : changeItem(ledger, before, { ...before, amountYen: before.settledYen }, why, 'remainder_closed', opts);
    ledger.books.bumpRevision();
    return after;
  });
}

/** Withdraws an item (it stays, marked). Not while a live transaction paid on it. */
export function voidItem(ledger: LedgerStore, id: string, expectedVersion: number, reason: string, opts: WriteOptions): Item {
  return ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const before = checkVersion(ledger.item(id), expectedVersion);
    if (before.voided) refuse('voided');
    const after = dropItem(ledger, before, why, opts);
    ledger.books.bumpRevision();
    return after;
  });
}

export interface SettleEntry {
  itemId: string;
  expectedVersion: number;
  /** Omitted: all that is left. */
  amountYen?: number;
  /** The record the transaction is made from (J-000123#1 for a converted journal). */
  sourceRef?: string | null;
}

export interface SettlePayment {
  /** The day the money moved (返金日・入金日). */
  date: string;
  accountId: string;
  /** Omitted: the item's 摘要. */
  memo?: string;
  /** The statement line the money is on: linked in the same write. */
  line?: LineRef | null;
}

/**
 * Pays or receives items (返金・入金): one transaction each, 支出 for 未払 and 収入 for 未収, with the item's 科目, 発生日,
 * 相手先 and 部局, the payment's day and account. All or nothing. The second sending of the same `clientToken` gives
 * back the transactions of the first.
 */
export function settleItems(ledger: LedgerStore, entries: SettleEntry[], payment: SettlePayment, opts: OwnedOptions & { clientToken?: string | null }): Tx[] {
  return ledger.run(() => {
    ledger.assertWritable();
    const token = opts.clientToken ?? null;
    if (token) {
      const first = ledger.txByToken(token);
      if (first) {
        const out = [first];
        for (let i = 1; ; i += 1) {
          const next = ledger.txByToken(`${token}#${i}`);
          if (!next) break;
          out.push(next);
        }
        return out;
      }
    }
    if (!Array.isArray(entries) || entries.length === 0) return invalid('entries', '返金・入金する項目を選んでください。');
    if (entries.length > LEDGER_LIMITS.settleMax) refuse('too_many');
    if (typeof payment.date !== 'string' || !isCalendarDate(payment.date)) return invalid('date', '日付は 2026-11-30 の形（年-月-日）で入れてください。');
    moneyAccount(ledger, payment.accountId, opts.migrating === true);
    const memo = oneLine(payment.memo, BOOKS_LIMITS.memo, '摘要', 'memo');
    const line = payment.line ? validateLineRef(payment.line) : null;
    checkClosed(ledger, [payment.date]);
    const seen = new Set<string>();
    const made: Tx[] = [];
    entries.forEach((entry, i) => {
      if (typeof entry.itemId !== 'string' || !ITEM_ID.test(entry.itemId)) invalid('itemId', '項目を選び直してください。');
      if (seen.has(entry.itemId)) invalid('itemId', '同じ項目が 2 回あります。');
      seen.add(entry.itemId);
      const item = checkVersion(ledger.item(entry.itemId), entry.expectedVersion);
      if (item.voided) refuse('voided');
      const amount = entry.amountYen ?? item.openYen;
      if (!Number.isInteger(amount) || amount < 1) invalid('amountYen', '金額は 1 円以上の整数で入れてください。');
      if (amount > item.openYen) refuse('item_overpaid');
      const v = validateTxInput({
        kind: item.kind === 'receivable' ? 'income' : 'expense',
        date: payment.date,
        accrualDate: item.accrualDate,
        amountYen: amount,
        accountId: payment.accountId,
        toAccountId: null,
        categoryId: item.categoryId,
        toCategoryId: null,
        counterparty: item.counterparty,
        memo: memo || item.memo,
        department: item.department,
        source: opts.by,
        sourceRef: entry.sourceRef ?? null,
      } satisfies TxInput);
      // The item's 科目 was checked when it was listed; turned off since, it still takes its payment.
      category(ledger, v.categoryId, true);
      checkOpening(ledger, v);
      const tx = insertTx(ledger, v, item.id, token ? (i === 0 ? token : `${token}#${i}`) : null, opts);
      bumpItem(ledger, item.id, opts);
      ledger.addRevision('item', item.id, opts.actor, opts.now, 'settled', '', null, { tx: tx.id, amountYen: amount });
      made.push(tx);
    });
    if (line) linkIn(ledger, line, made.map((t) => t.id), '', opts);
    ledger.books.bumpRevision();
    return made.map((t) => ledger.tx(t.id)!);
  });
}

export interface SyncResult {
  created: number;
  updated: number;
  voided: number;
  /** Records left as they were, and why (paid on already, closed, a 科目 not usable…). */
  kept: { ownerRef: string; reason: LedgerRefusal }[];
}

/**
 * Makes an owner's live items match its own list, kept in another file (the payments screen's invoices: 未収).
 * Missing ones are listed, changed ones changed, gone ones withdrawn; what cannot change is left and named. Calling it
 * again with the same list changes nothing.
 */
export function syncItems(ledger: LedgerStore, owner: ItemOwner, rows: ItemInput[], opts: WriteOptions): SyncResult {
  return ledger.run(() => {
    ledger.assertWritable();
    const wanted = rows.map((r) => {
      checkItemKind(r);
      const v = validateItemInput(r);
      if (v.owner !== owner) invalid('owner', '一覧の持ち主が違います。');
      return v;
    });
    const refs = new Set<string>();
    for (const v of wanted) {
      if (refs.has(v.ownerRef)) invalid('ownerRef', `同じ番号（${v.ownerRef}）が 2 回あります。`);
      refs.add(v.ownerRef);
    }
    const result: SyncResult = { created: 0, updated: 0, voided: 0, kept: [] };
    const attempt = (ownerRef: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        if (err instanceof LedgerRefused) result.kept.push({ ownerRef, reason: err.reason });
        else throw err;
      }
    };
    const live = new Map(ledger.items({ owner }).map((i) => [i.ownerRef, i]));
    const why = '持ち主の一覧に合わせた';
    for (const v of wanted) {
      const have = live.get(v.ownerRef);
      if (!have) {
        attempt(v.ownerRef, () => {
          category(ledger, v.categoryId, false);
          checkClosed(ledger, [v.accrualDate]);
          insertItem(ledger, v, opts);
          result.created += 1;
        });
      } else if (have.kind !== v.kind) {
        result.kept.push({ ownerRef: v.ownerRef, reason: 'conflict' });
      } else if (
        have.amountYen !== v.amountYen ||
        have.accrualDate !== v.accrualDate ||
        have.dueDate !== v.dueDate ||
        have.categoryId !== v.categoryId ||
        have.counterparty !== v.counterparty ||
        have.memo !== v.memo ||
        have.department !== v.department
      ) {
        attempt(v.ownerRef, () => {
          changeItem(ledger, have, v, why, 'updated', opts);
          result.updated += 1;
        });
      }
    }
    for (const have of live.values()) {
      if (refs.has(have.ownerRef)) continue;
      attempt(have.ownerRef, () => {
        dropItem(ledger, have, why, opts);
        result.voided += 1;
      });
    }
    if (result.created + result.updated + result.voided > 0) ledger.books.bumpRevision();
    return result;
  });
}

// ---- statement lines (二重計上の禁止)

/** Which way a transaction moves the money of an account, as a statement line of it reads. */
function directionOn(t: Tx, accountId: string | null): 'in' | 'out' | null {
  if (t.kind === 'income') return accountId === null || t.accountId === accountId ? 'in' : null;
  if (t.kind === 'expense') return accountId === null || t.accountId === accountId ? 'out' : null;
  if (t.kind === 'move' && accountId !== null) {
    if (t.accountId === accountId) return 'out';
    if (t.toAccountId === accountId) return 'in';
  }
  return null;
}

function linkIn(ledger: LedgerStore, line: LineRef, txIds: string[], note: string, opts: WriteOptions): void {
  const sameKey = ledger.liveLinksOfKey(line.key);
  if (sameKey.length > 0) refuse(sameKey.some((r) => r.lineKind === line.kind && r.lineId === line.id) ? 'line_linked' : 'line_duplicate');
  if (ledger.liveLinksOfLine(line.kind, line.id).length > 0) refuse('line_linked');
  if (txIds.length > LEDGER_LIMITS.settleMax) refuse('too_many');
  let total = 0;
  for (const id of txIds) {
    const t = ledger.tx(id);
    if (!t) return refuse('conflict');
    if (t.voided) refuse('voided');
    if (ledger.liveLinkOfTx(id)) refuse('tx_linked');
    if (directionOn(t, line.accountId) !== line.direction) refuse('line_direction');
    total += t.amountYen;
  }
  if (txIds.length > 0 && total !== line.amountYen) refuse('line_amount');
  const insert = ledger.db.prepare(
    'INSERT INTO ledger_line_links(line_key,line_kind,line_id,account_id,line_date,direction,line_amount_yen,tx_id,note,linked_at,linked_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (const txId of txIds.length > 0 ? txIds : [null]) insert.run(line.key, line.kind, line.id, line.accountId, line.date, line.direction, line.amountYen, txId, note, opts.now, opts.actor);
  ledger.addRevision('link', line.key, opts.actor, opts.now, 'linked', note, null, { line, txIds });
}

/**
 * Ties a statement line to the transactions it is (their amounts add up to it), or marks it as in the books some other
 * way (no transactions: a note is needed). A line is tied once, a transaction to one line only.
 */
export function linkLine(ledger: LedgerStore, line: LineRef, txIds: string[], note: string, opts: WriteOptions): void {
  ledger.run(() => {
    ledger.assertWritable();
    const l = validateLineRef(line);
    if (!Array.isArray(txIds)) invalid('txIds', '取引の形式が正しくありません。');
    const ids = new Set<string>();
    for (const id of txIds) {
      if (typeof id !== 'string' || !TX_ID.test(id)) invalid('txIds', '取引を選び直してください。');
      if (ids.has(id)) invalid('txIds', '同じ取引が 2 回あります。');
      ids.add(id);
    }
    const text = oneLine(note, LEDGER_LIMITS.note, 'メモ', 'note');
    if (txIds.length === 0 && !text) invalid('note', '取引を結ばないときは、どこで記帳したかを書いてください。');
    linkIn(ledger, l, txIds, text, opts);
    ledger.books.bumpRevision();
  });
}

/** Unties a statement line (with the reason): its transactions can then be changed, and the line tied again. */
export function unlinkLine(ledger: LedgerStore, lineKey: string, reason: string, opts: WriteOptions): void {
  ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    const rows = ledger.liveLinksOfKey(lineKey);
    if (rows.length === 0) refuse('not_linked');
    ledger.db.prepare('UPDATE ledger_line_links SET unlinked_at=?, unlinked_by=?, unlink_reason=? WHERE line_key=? AND unlinked_at IS NULL').run(opts.now, opts.actor, why, lineKey);
    ledger.addRevision('link', lineKey, opts.actor, opts.now, 'unlinked', why, rows, null);
    ledger.books.bumpRevision();
  });
}

// ---- opening balances and the closing day

/**
 * Sets a money account's balance at the start of a day (期首・起点); its transactions start on that day.
 * `expectedVersion` 0: there is none yet. A change needs a reason.
 */
export function setOpening(ledger: LedgerStore, accountId: string, onDate: string, amountYen: number, expectedVersion: number, reason: string, opts: WriteOptions): OpeningRow {
  return ledger.run(() => {
    ledger.assertWritable();
    moneyAccount(ledger, accountId, true);
    if (typeof onDate !== 'string' || !isCalendarDate(onDate)) invalid('onDate', '期首の日は 2026-01-01 の形（年-月-日）で入れてください。');
    if (!Number.isSafeInteger(amountYen) || Math.abs(amountYen) > BOOKS_LIMITS.amountMax) invalid('amountYen', '期首の残高は円の整数で入れてください。');
    const before = ledger.opening(accountId);
    if ((before?.version ?? 0) !== expectedVersion) refuse('conflict');
    const why = before ? validateReason(reason) : oneLine(reason, LEDGER_LIMITS.reason, '理由', 'reason');
    const earlier = Number(
      (ledger.db.prepare('SELECT count(*) AS n FROM ledger_tx WHERE voided=0 AND date<? AND (account_id=? OR to_account_id=?)').get(onDate, accountId, accountId) as { n: number }).n,
    );
    if (earlier > 0) refuse('before_opening');
    checkClosed(ledger, [onDate, before?.onDate]);
    ledger.db
      .prepare('INSERT INTO ledger_openings(account_id,on_date,amount_yen,version,updated_at,updated_by) VALUES(?,?,?,1,?,?) ON CONFLICT(account_id) DO UPDATE SET on_date=excluded.on_date, amount_yen=excluded.amount_yen, version=ledger_openings.version+1, updated_at=excluded.updated_at, updated_by=excluded.updated_by')
      .run(accountId, onDate, amountYen, opts.now, opts.actor);
    const after = ledger.opening(accountId)!;
    ledger.addRevision('opening', accountId, opts.actor, opts.now, before ? 'updated' : 'created', why, before, after);
    ledger.books.bumpRevision();
    return after;
  });
}

/** Closes the book through a day (締めの日, §9 の 13): nothing on or before it changes. Null opens it again. */
export function setClosedThrough(ledger: LedgerStore, through: string | null, reason: string, opts: WriteOptions): void {
  ledger.run(() => {
    ledger.assertWritable();
    const why = validateReason(reason);
    if (through !== null && (typeof through !== 'string' || !isCalendarDate(through))) invalid('closedThrough', '締めの日は 2026-12-31 の形（年-月-日）で入れてください。');
    const before = ledger.closedThrough();
    ledger.books.setSetting('ledger.closedThrough', through);
    ledger.addRevision('closed', 'ledger', opts.actor, opts.now, through === null ? 'opened' : 'closed', why, { closedThrough: before }, { closedThrough: through });
    ledger.books.bumpRevision();
  });
}
