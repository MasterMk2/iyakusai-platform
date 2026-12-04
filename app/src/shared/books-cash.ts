// 現金出納帳・金庫 (担当 B, 2026-12-04; the chair's decision of 2026-12-03: the app is the cash book, the paper book
// stops). After the switch to the single-entry book (版 '2'), the cash that goes in or out of the safe is put in on the
// spot from a phone: each movement is a transaction of the book at once (source 'cash'), and one of 100,000 yen or
// more (the line is a setting) waits for the person who watched (立ち会った人) to check it in the app. A count of the
// safe (実査) keeps the pieces of each note and coin, the book's balance of that day and the reason of a difference.
// The rules shared by the server and the screens. Synthetic data only in tests; no personal data in this file.

import { ACCOUNT_ID, BOOKS_LIMITS, BooksValidationError, isCalendarDate, oneLine } from './books.js';

export const CASH_ENTRY_ID = /^ce_[0-9a-f]{16}$/;
export const CASH_COUNT_ID = /^cc_[0-9a-f]{16}$/;
/** A member's id as the app keeps it (the person who watched). */
export const CASH_PERSON_ID = /^[\x21-\x7e]{1,80}$/;

/** The notes and coins of a count, the largest first. */
export const CASH_DENOMINATIONS = [10000, 5000, 2000, 1000, 500, 100, 50, 10, 5, 1] as const;

export const CASH_LIMITS = {
  /** Pieces of one note or coin in a count. */
  pieces: 99_999,
  /** The reason of a difference, a sending back or a withdrawal. */
  reason: 200,
  /** Cash accounts chosen in the settings. */
  accounts: 50,
  /** Movements and counts of a year on the screen (the newest). */
  shown: 500,
} as const;

/** The line of the second person's check when the settings say nothing (要件 §4 B: 10 万円以上). */
export const CASH_DEFAULT_CHECK_YEN = 100_000;

/** 入金 (収入), 出金 (支出), 移動 (between the safe and another money account, or between two cash accounts). */
export const CASH_ENTRY_KINDS = ['income', 'expense', 'move'] as const;
export type CashEntryKind = (typeof CASH_ENTRY_KINDS)[number];
export const CASH_KIND_LABELS: Record<CashEntryKind, string> = { income: '入金', expense: '出金', move: '移動' };

export interface CashEntryInput {
  kind: CashEntryKind;
  /** The day the cash moved (日付; 発生日 is the same day). */
  date: string;
  amountYen: number;
  /** 入金・出金: the cash account. 移動: where the money comes from. */
  accountId: string;
  /** 移動: where it goes (one of the two is a cash account). Otherwise null. */
  toAccountId: string | null;
  /** 入金・出金: the 科目 (income or spending). 移動: null. */
  categoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  /** The member who watched (立ち会った人). Needed from the line on; that person checks it in the app. */
  witnessId: string | null;
}

/**
 * pending: waits for the second person's check (the money is in the book already); confirmed: checked; recorded: under
 * the line, no check needed; returned: the person who watched sent it back (the transaction is withdrawn); voided:
 * withdrawn by 会計の確定.
 */
export const CASH_ENTRY_STATES = ['pending', 'confirmed', 'recorded', 'returned', 'voided'] as const;
export type CashEntryState = (typeof CASH_ENTRY_STATES)[number];
export const CASH_STATE_LABELS: Record<CashEntryState, string> = {
  pending: '確認待ち',
  confirmed: '確認済み',
  recorded: '記録済み',
  returned: '差し戻し',
  voided: '取り消し',
};

export interface CashEntryView {
  id: string;
  txId: string;
  /** The transaction's number (T-2026-000123). */
  number: string;
  kind: CashEntryKind;
  date: string;
  amountYen: number;
  accountId: string | null;
  accountTitle: string;
  toAccountId: string | null;
  toAccountTitle: string;
  categoryId: string | null;
  categoryTitle: string;
  counterparty: string;
  memo: string;
  department: string;
  enteredById: string;
  enteredByName: string;
  enteredAt: string;
  witnessId: string | null;
  witnessName: string;
  /** The amount was on or over the line when it was put in (the line of that time). */
  needsCheck: boolean;
  checkYen: number;
  state: CashEntryState;
  checkedAt: string | null;
  checkedByName: string;
  voidReason: string;
  voidedAt: string | null;
  voidedByName: string;
  version: number;
  /** What the person reading may do with it. */
  canConfirm: boolean;
  canVoid: boolean;
}

export interface CashCountInput {
  accountId: string;
  countedOn: string;
  /** Pieces of each note and coin ("10000": 3), or null when only the total was put in. */
  denominations: Record<string, number> | null;
  /** The total counted (the sum of the pieces when they were put in). */
  countedYen: number;
  witnessId: string | null;
  /** Why the count and the book differ (needed when they do). */
  reason: string;
}

export interface CashCountView {
  id: string;
  accountId: string;
  accountTitle: string;
  countedOn: string;
  countedYen: number;
  denominations: Record<string, number> | null;
  /** The book's balance of the account at the end of that day, when the count was kept (ledger/read.ts). */
  bookYen: number;
  /** countedYen − bookYen: more cash than the book is positive. */
  differenceYen: number;
  reason: string;
  countedByName: string;
  witnessName: string;
  createdAt: string;
}

export interface CashSettings {
  /** The line of the second person's check (yen, inclusive). */
  checkYen: number;
  /** The money accounts that are cash (the safe, the change…). null: those whose 科目名 holds 現金. */
  accountIds: string[] | null;
  version: number;
}

export interface CashAccountView {
  accountId: string;
  title: string;
  active: boolean;
  /** The book's balance at the end of today. */
  balanceYen: number;
}

export interface CashPerson {
  id: string;
  name: string;
}

/** GET /api/books/ledger/cash: everything the 現金 section shows. */
export interface CashScreen {
  fiscalYear: number;
  today: string;
  me: { id: string; canEdit: boolean };
  settings: CashSettings;
  cashAccounts: CashAccountView[];
  /** Every active money account (the other side of a 移動). */
  moneyAccounts: { accountId: string; title: string }[];
  /** The active 科目 of income and spending. */
  categories: { id: string; title: string; kind: 'income' | 'expense' }[];
  /** Who may be named as the person who watched: the members with 会計を見る. */
  witnesses: CashPerson[];
  /** Every movement waiting for its check, of any year, oldest first. */
  pending: CashEntryView[];
  /** The year's movements, newest first (at most CASH_LIMITS.shown). */
  entries: CashEntryView[];
  /** The year's counts, newest first. */
  counts: CashCountView[];
  closedThrough: string | null;
}

/** GET /api/books/ledger/cash/balance: the book's balance of a cash account at the end of a day (for a count). */
export interface CashBalance {
  accountId: string;
  date: string;
  bookYen: number;
  /** Movements on that account by that day still waiting for their check (in the balance already). */
  pendingCount: number;
}

// ---- checks of the input

const fail = (field: string | null, message: string): never => {
  throw new BooksValidationError(field, message);
};

const none = (v: unknown) => v === null || v === undefined || v === '';

function day(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || !isCalendarDate(value)) return fail(field, `${label}は 2026-11-30 の形（年-月-日）で入れてください。`);
  return value;
}

function accountRef(value: unknown, field: string, message: string): string {
  if (typeof value !== 'string' || !ACCOUNT_ID.test(value)) return fail(field, message);
  return value;
}

function person(value: unknown, field: string): string | null {
  if (none(value)) return null;
  if (typeof value !== 'string' || !CASH_PERSON_ID.test(value)) return fail(field, '立ち会った人を選び直してください。');
  return value;
}

export function validateCashEntry(input: unknown): CashEntryInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '現金の出し入れの形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const kind = o.kind;
  if (typeof kind !== 'string' || !(CASH_ENTRY_KINDS as readonly string[]).includes(kind)) return fail('kind', '入金・出金・移動のどれかを選んでください。');
  const k = kind as CashEntryKind;
  const amount = o.amountYen;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > BOOKS_LIMITS.amountMax) return fail('amountYen', '金額は 1 円以上の整数で入れてください。');
  const out: CashEntryInput = {
    kind: k,
    date: day(o.date, 'date', '日付'),
    amountYen: amount,
    accountId: accountRef(o.accountId, 'accountId', k === 'move' ? '移す元の口座を選んでください。' : '現金の口座を選んでください。'),
    toAccountId: null,
    categoryId: null,
    counterparty: oneLine(o.counterparty, BOOKS_LIMITS.counterparty, '相手先', 'counterparty'),
    memo: oneLine(o.memo, BOOKS_LIMITS.memo, '摘要', 'memo'),
    department: oneLine(o.department, BOOKS_LIMITS.department, '部局', 'department'),
    witnessId: person(o.witnessId, 'witnessId'),
  };
  if (k === 'move') {
    out.toAccountId = accountRef(o.toAccountId, 'toAccountId', '移す先の口座を選んでください。');
    if (out.toAccountId === out.accountId) fail('toAccountId', '移す元と先に同じ口座は選べません。');
    if (!none(o.categoryId)) fail('categoryId', '移動には科目を入れません。');
  } else {
    out.categoryId = accountRef(o.categoryId, 'categoryId', '科目を選んでください。');
    if (!none(o.toAccountId)) fail('toAccountId', `${CASH_KIND_LABELS[k]}には移す先の口座を入れません。`);
  }
  return out;
}

export function validateCashCount(input: unknown): CashCountInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '実査の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const accountId = accountRef(o.accountId, 'accountId', '数えた口座（現金）を選んでください。');
  const countedOn = day(o.countedOn, 'countedOn', '数えた日');
  let denominations: Record<string, number> | null = null;
  let countedYen = 0;
  if (!none(o.denominations)) {
    if (typeof o.denominations !== 'object' || Array.isArray(o.denominations)) return fail('denominations', '金種ごとの枚数の形式が正しくありません。');
    denominations = {};
    for (const [key, value] of Object.entries(o.denominations as Record<string, unknown>)) {
      const face = Number(key);
      if (!(CASH_DENOMINATIONS as readonly number[]).includes(face)) return fail('denominations', `${key} 円という金種はありません。`);
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > CASH_LIMITS.pieces) {
        return fail('denominations', `${face.toLocaleString('ja-JP')} 円の枚数は 0 から ${CASH_LIMITS.pieces.toLocaleString('ja-JP')} までの整数で入れてください。`);
      }
      if (value > 0) denominations[String(face)] = value;
      countedYen += face * value;
    }
  } else {
    const v = o.countedYen;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > BOOKS_LIMITS.amountMax) return fail('countedYen', '数えた金額を 0 以上の整数で入れてください。');
    countedYen = v;
  }
  if (countedYen > BOOKS_LIMITS.amountMax) return fail('countedYen', '数えた金額が大きすぎます。');
  return { accountId, countedOn, denominations, countedYen, witnessId: person(o.witnessId, 'witnessId'), reason: oneLine(o.reason, CASH_LIMITS.reason, '差の理由', 'reason') };
}

export function validateCashSettings(input: unknown): { checkYen: number; accountIds: string[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '設定の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const checkYen = o.checkYen;
  if (typeof checkYen !== 'number' || !Number.isInteger(checkYen) || checkYen < 1 || checkYen > BOOKS_LIMITS.amountMax) return fail('checkYen', '確認が要る金額の境目を 1 円以上の整数で入れてください。');
  if (!Array.isArray(o.accountIds) || o.accountIds.length === 0) return fail('accountIds', '現金の口座を 1 つ以上選んでください。');
  if (o.accountIds.length > CASH_LIMITS.accounts) return fail('accountIds', `現金の口座は ${CASH_LIMITS.accounts} までです。`);
  const ids = o.accountIds.map((id) => accountRef(id, 'accountIds', '現金の口座を選び直してください。'));
  return { checkYen, accountIds: [...new Set(ids)] };
}
