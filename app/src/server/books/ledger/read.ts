import { accountTitle, BooksValidationError, fiscalRange, isCalendarDate } from '../../../shared/books.js';
import { LEDGER_LIMITS, type Item, type ItemOwner, type OpenItemKind, type Tx, type TxSource } from '../../../shared/books-ledger.js';
import type { AccountRow } from '../store.js';
import type { LedgerStore } from './store.js';

// How the single-entry book counts (数え方の定義, 2026-12-03). Every feature reads its figures here; none counts on
// its own (要件 §3-2). In short:
// - a money account's balance and book go by 日付 (the day the money moved);
// - income and spending of a fiscal year go by 発生日: the live transactions of the year, and what is still left of
//   the live items (未収・未払) of the year. A payment turns the item into a transaction, so it counts once;
// - on a day D, 未収・未払 are the items arisen by D and not paid by D, and the transactions arisen by D whose money
//   moved after D without an item; 前払・前受 are the transactions whose money moved by D and that arise after D;
// - the balance sheet of D: money + 未収 + 前払 − 未払 − 前受. Its change over a year equals the year's surplus.
// The design: _目録/設計/会計機能の拡張_20261203/書き込み口の形_v1.md §5.

const DAY = 86_400_000;

export function addDays(day: string, n: number): string {
  const t = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) + n * DAY;
  return new Date(t).toISOString().slice(0, 10);
}

const checkDay = (value: string, field: string) => {
  if (typeof value !== 'string' || !isCalendarDate(value)) throw new BooksValidationError(field, '日付は 2026-11-30 の形（年-月-日）で入れてください。');
};

/** The money of an account a transaction moves: + in, − out, 0 when it does not touch the account. */
export function flowOn(t: Pick<Tx, 'kind' | 'amountYen' | 'accountId' | 'toAccountId'>, accountId: string): number {
  if (t.kind === 'income') return t.accountId === accountId ? t.amountYen : 0;
  if (t.kind === 'expense') return t.accountId === accountId ? -t.amountYen : 0;
  if (t.kind === 'move') return (t.toAccountId === accountId ? t.amountYen : 0) - (t.accountId === accountId ? t.amountYen : 0);
  return 0;
}

/** The opening balance (balance at the start of its day) is in the balance at the end of D from the day before. */
const openingIn = (onDate: string, day: string) => addDays(onDate, -1) <= day;

function moneyAccounts(ledger: LedgerStore): AccountRow[] {
  return ledger.books.accounts().filter((a) => a.money === 1);
}

// ---- money (日付で数える)

/** A money account's balance at the end of a day. */
export function moneyBalance(ledger: LedgerStore, accountId: string, asOf: string): number {
  checkDay(asOf, 'asOf');
  const opening = ledger.opening(accountId);
  let n = opening && openingIn(opening.onDate, asOf) ? opening.amountYen : 0;
  for (const t of ledger.txs('voided=0 AND date<=? AND (account_id=? OR to_account_id=?)', asOf, accountId, accountId)) n += flowOn(t, accountId);
  return n;
}

export interface MoneyBalanceRow {
  accountId: string;
  title: string;
  balanceYen: number;
}

/** Every money account in use (or with a balance or a transaction) at the end of a day. */
export function moneyBalances(ledger: LedgerStore, asOf: string): MoneyBalanceRow[] {
  checkDay(asOf, 'asOf');
  const sums = new Map<string, number>();
  const touched = new Set<string>();
  for (const o of ledger.openings()) {
    touched.add(o.accountId);
    if (openingIn(o.onDate, asOf)) sums.set(o.accountId, (sums.get(o.accountId) ?? 0) + o.amountYen);
  }
  for (const t of ledger.liveTxs()) {
    for (const id of [t.accountId, t.toAccountId]) if (id) touched.add(id);
    if (t.date > asOf) continue;
    for (const id of new Set([t.accountId, t.toAccountId])) if (id) sums.set(id, (sums.get(id) ?? 0) + flowOn(t, id));
  }
  return moneyAccounts(ledger)
    .filter((a) => a.active === 1 || touched.has(a.id))
    .map((a) => ({ accountId: a.id, title: accountTitle(a), balanceYen: sums.get(a.id) ?? 0 }));
}

export interface YearMoneyRow {
  accountId: string;
  title: string;
  /** The balance at the end of the day before the year. */
  openingYen: number;
  inYen: number;
  outYen: number;
  closingYen: number;
}

/** Each money account over a fiscal year (残高と予算): the year's opening, money in, money out and closing. */
export function yearMoney(ledger: LedgerStore, fiscalYear: number): YearMoneyRow[] {
  const { from, to } = fiscalRange(fiscalYear, ledger.startMonth());
  const start = addDays(from, -1);
  const opening = new Map(moneyBalances(ledger, start).map((r) => [r.accountId, r.balanceYen]));
  const closing = moneyBalances(ledger, to);
  const ins = new Map<string, number>();
  const outs = new Map<string, number>();
  for (const t of ledger.txs('voided=0 AND date>=? AND date<=?', from, to)) {
    for (const id of new Set([t.accountId, t.toAccountId])) {
      if (!id) continue;
      const f = flowOn(t, id);
      if (f > 0) ins.set(id, (ins.get(id) ?? 0) + f);
      if (f < 0) outs.set(id, (outs.get(id) ?? 0) - f);
    }
  }
  return closing.map((c) => ({ accountId: c.accountId, title: c.title, openingYen: opening.get(c.accountId) ?? 0, inYen: ins.get(c.accountId) ?? 0, outYen: outs.get(c.accountId) ?? 0, closingYen: c.balanceYen }));
}

export interface CashbookRow {
  tx: Tx;
  changeYen: number;
  balanceYen: number;
}

/** A money account's book (出納帳) between two days: by 日付, then the order put in; the balance after each row. */
export function cashbook(ledger: LedgerStore, accountId: string, from: string, to: string): { openingYen: number; rows: CashbookRow[]; closingYen: number } {
  checkDay(from, 'from');
  checkDay(to, 'to');
  // An account that starts inside the range (its opening day there) starts with its opening balance: its transactions
  // all come on or after that day (the writes refuse earlier ones).
  const opening = ledger.opening(accountId);
  const startsInside = opening !== null && from <= addDays(opening.onDate, -1) && addDays(opening.onDate, -1) <= to;
  const openingYen = moneyBalance(ledger, accountId, addDays(from, -1)) + (startsInside ? opening.amountYen : 0);
  let balance = openingYen;
  const rows: CashbookRow[] = [];
  for (const t of ledger.txs('voided=0 AND date>=? AND date<=? AND (account_id=? OR to_account_id=?)', from, to, accountId, accountId)) {
    const change = flowOn(t, accountId);
    balance += change;
    rows.push({ tx: t, changeYen: change, balanceYen: balance });
  }
  return { openingYen, rows, closingYen: moneyBalance(ledger, accountId, to) };
}

/** A money account's balance at the end of each day between two days (to check it against the bank's). */
export function dailyBalances(ledger: LedgerStore, accountId: string, from: string, to: string): { date: string; balanceYen: number }[] {
  checkDay(from, 'from');
  checkDay(to, 'to');
  if (to < from || addDays(from, LEDGER_LIMITS.dailyDays) < to) throw new BooksValidationError('to', `日ごとの残高は ${LEDGER_LIMITS.dailyDays} 日までです。`);
  const opening = ledger.opening(accountId);
  const openingDay = opening ? addDays(opening.onDate, -1) : null;
  let balance = moneyBalance(ledger, accountId, addDays(from, -1));
  const byDay = new Map<string, number>();
  for (const t of ledger.txs('voided=0 AND date>=? AND date<=? AND (account_id=? OR to_account_id=?)', from, to, accountId, accountId)) byDay.set(t.date, (byDay.get(t.date) ?? 0) + flowOn(t, accountId));
  const out: { date: string; balanceYen: number }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (opening && openingDay === d && d >= from) balance += opening.amountYen;
    balance += byDay.get(d) ?? 0;
    out.push({ date: d, balanceYen: balance });
  }
  return out;
}

// ---- income and spending (発生日で数える)

export interface CategoryTotal {
  categoryId: string;
  name: string;
  sub: string;
  title: string;
  kind: 'income' | 'expense';
  group: string;
  /** From the year's live transactions (income: received, spending: spent). */
  fromTxYen: number;
  /** From what is left of the year's live items (未収・未払). */
  fromItemsYen: number;
  actualYen: number;
}

/** The surplus effect of a transaction on its 科目 (+ income, − spending; a 付け替え moves the amount). */
function effects(t: Tx, accounts: Map<string, AccountRow>): [string, number][] {
  if (t.kind === 'income' && t.categoryId) return [[t.categoryId, t.amountYen]];
  if (t.kind === 'expense' && t.categoryId) return [[t.categoryId, -t.amountYen]];
  if (t.kind === 'reclass' && t.categoryId && t.toCategoryId) {
    const income = accounts.get(t.categoryId)?.kind === 'income';
    // The amount leaves the first 科目 and goes to the second, in the way each grows.
    return income
      ? [
          [t.categoryId, -t.amountYen],
          [t.toCategoryId, t.amountYen],
        ]
      : [
          [t.categoryId, t.amountYen],
          [t.toCategoryId, -t.amountYen],
        ];
  }
  return [];
}

/** Income and spending of a fiscal year per 科目 (補助科目 apart), as 数え方の定義 4 says. */
export function categoryTotals(ledger: LedgerStore, fiscalYear: number, opts: { department?: string } = {}): CategoryTotal[] {
  const accounts = new Map(ledger.books.accounts().map((a) => [a.id, a]));
  const sums = new Map<string, { tx: number; items: number }>();
  const add = (id: string, n: number, part: 'tx' | 'items') => {
    const s = sums.get(id) ?? { tx: 0, items: 0 };
    s[part] += n;
    sums.set(id, s);
  };
  for (const t of ledger.liveTxs()) {
    if (ledger.yearOf(t.accrualDate) !== fiscalYear) continue;
    if (opts.department !== undefined && t.department !== opts.department) continue;
    for (const [id, n] of effects(t, accounts)) add(id, n, 'tx');
  }
  for (const i of ledger.items()) {
    if (ledger.yearOf(i.accrualDate) !== fiscalYear || i.openYen <= 0) continue;
    if (opts.department !== undefined && i.department !== opts.department) continue;
    add(i.categoryId, i.kind === 'receivable' ? i.openYen : -i.openYen, 'items');
  }
  const out: CategoryTotal[] = [];
  for (const [id, s] of sums) {
    const a = accounts.get(id);
    const kind = a?.kind === 'income' ? 'income' : 'expense';
    const sign = kind === 'income' ? 1 : -1;
    if (s.tx === 0 && s.items === 0) continue;
    out.push({
      categoryId: id,
      name: a?.name ?? '（不明な科目）',
      sub: a?.sub ?? '',
      title: a ? accountTitle(a) : '（不明な科目）',
      kind,
      group: a?.grp ?? '',
      // `+ 0` turns the -0 of `-1 * 0` into 0 (a figure is never "minus zero" on a screen or in a sheet).
      fromTxYen: sign * s.tx + 0,
      fromItemsYen: sign * s.items + 0,
      actualYen: sign * (s.tx + s.items) + 0,
    });
  }
  const order = (r: CategoryTotal) => (r.kind === 'income' ? 0 : 1);
  return out.sort((x, y) => order(x) - order(y) || x.group.localeCompare(y.group, 'ja') || x.name.localeCompare(y.name, 'ja') || x.sub.localeCompare(y.sub, 'ja'));
}

export interface BudgetStatusRow {
  accountName: string;
  kind: 'income' | 'expense';
  group: string;
  budgetYen: number | null;
  actualYen: number;
  /** Approved and not bought yet (購入申請, given by E). */
  committedYen: number;
  /** budget − actual − committed; null without a budget. */
  remainingYen: number | null;
}

/** The budget of each 科目 name (補助科目 together) against the year's actual figures and what is committed. */
export function budgetStatus(ledger: LedgerStore, fiscalYear: number, opts: { committedByName?: Record<string, number> } = {}): BudgetStatusRow[] {
  const committed = opts.committedByName ?? {};
  const rows = new Map<string, BudgetStatusRow>();
  const named = (name: string): BudgetStatusRow | null => {
    let row = rows.get(name);
    if (row) return row;
    const a = ledger.books.accounts().find((x) => x.name === name && (x.kind === 'income' || x.kind === 'expense') && x.money !== 1);
    if (!a) return null;
    row = { accountName: name, kind: a.kind as 'income' | 'expense', group: a.grp, budgetYen: null, actualYen: 0, committedYen: 0, remainingYen: null };
    rows.set(name, row);
    return row;
  };
  for (const t of categoryTotals(ledger, fiscalYear)) {
    const row = named(t.name);
    if (row) row.actualYen += t.actualYen;
  }
  for (const b of ledger.books.budget(fiscalYear)) {
    const row = named(b.account_name);
    if (row) row.budgetYen = b.amount_yen;
  }
  for (const [name, yen] of Object.entries(committed)) {
    const row = named(name);
    if (row && Number.isFinite(yen)) row.committedYen += yen;
  }
  const out = [...rows.values()].filter((r) => r.budgetYen !== null || r.actualYen !== 0 || r.committedYen !== 0);
  for (const r of out) r.remainingYen = r.budgetYen === null ? null : r.budgetYen - r.actualYen - r.committedYen;
  const order = (r: BudgetStatusRow) => (r.kind === 'income' ? 0 : 1);
  return out.sort((x, y) => order(x) - order(y) || x.group.localeCompare(y.group, 'ja') || x.accountName.localeCompare(y.accountName, 'ja'));
}

/** A fiscal year's income, spending and surplus (収支差額). */
export function surplus(ledger: LedgerStore, fiscalYear: number): { incomeYen: number; expenseYen: number; surplusYen: number } {
  let incomeYen = 0;
  let expenseYen = 0;
  for (const t of categoryTotals(ledger, fiscalYear)) {
    if (t.kind === 'income') incomeYen += t.actualYen;
    else expenseYen += t.actualYen;
  }
  return { incomeYen, expenseYen, surplusYen: incomeYen - expenseYen };
}

// ---- what is owed on a day (ある日の未払・未収) and the balance sheet

export interface OpenRow {
  kind: OpenItemKind;
  /** item: an item's rest; tx: a transaction arisen by the day whose money moved after it, without an item. */
  via: 'item' | 'tx';
  id: string;
  owner: ItemOwner | null;
  ownerRef: string | null;
  accrualDate: string;
  openYen: number;
  categoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
}

/** 未収・未払 on a day (数え方の定義 6): including what was paid or received after it. */
export function openAt(ledger: LedgerStore, day: string, opts: { kinds?: OpenItemKind[]; owner?: ItemOwner } = {}): OpenRow[] {
  checkDay(day, 'date');
  const live = ledger.liveTxs();
  const paidBy = new Map<string, number>();
  for (const t of live) if (t.itemId && t.date <= day) paidBy.set(t.itemId, (paidBy.get(t.itemId) ?? 0) + t.amountYen);
  const out: OpenRow[] = [];
  const items: Item[] = ledger.items(opts.owner ? { owner: opts.owner } : {});
  for (const i of items) {
    if (i.accrualDate > day) continue;
    const open = i.amountYen - (paidBy.get(i.id) ?? 0);
    if (open <= 0) continue;
    out.push({ kind: i.kind, via: 'item', id: i.id, owner: i.owner, ownerRef: i.ownerRef, accrualDate: i.accrualDate, openYen: open, categoryId: i.categoryId, counterparty: i.counterparty, memo: i.memo, department: i.department });
  }
  if (!opts.owner) {
    for (const t of live) {
      if (t.itemId || (t.kind !== 'income' && t.kind !== 'expense')) continue;
      if (!(t.accrualDate <= day && day < t.date)) continue;
      out.push({ kind: t.kind === 'income' ? 'receivable' : 'payable', via: 'tx', id: t.id, owner: null, ownerRef: null, accrualDate: t.accrualDate, openYen: t.amountYen, categoryId: t.categoryId, counterparty: t.counterparty, memo: t.memo, department: t.department });
    }
  }
  return opts.kinds ? out.filter((r) => opts.kinds!.includes(r.kind)) : out;
}

export interface PrepaidRow {
  /** prepaid 前払 (spending paid before it arises: an asset), deferred 前受 (income received before: a liability). */
  kind: 'prepaid' | 'deferred';
  txId: string;
  number: string;
  date: string;
  accrualDate: string;
  amountYen: number;
  categoryId: string | null;
  counterparty: string;
  memo: string;
}

/** 前払・前受 on a day (数え方の定義 7): money moved by the day for income or spending that arises after it. */
export function prepaidAt(ledger: LedgerStore, day: string): PrepaidRow[] {
  checkDay(day, 'date');
  return ledger
    .liveTxs()
    .filter((t) => (t.kind === 'income' || t.kind === 'expense') && t.date <= day && day < t.accrualDate)
    .map((t) => ({ kind: t.kind === 'expense' ? 'prepaid' : 'deferred', txId: t.id, number: t.number, date: t.date, accrualDate: t.accrualDate, amountYen: t.amountYen, categoryId: t.categoryId, counterparty: t.counterparty, memo: t.memo }));
}

export interface BalanceSheet {
  date: string;
  moneyYen: number;
  receivableYen: number;
  prepaidYen: number;
  assetsYen: number;
  payableYen: number;
  deferredYen: number;
  liabilitiesYen: number;
  /** 正味財産 = assets − liabilities. */
  netYen: number;
  byAccount: MoneyBalanceRow[];
}

/** The balance sheet of a day, single-entry (数え方の定義 8). 仮払・預り come when they can be entered. */
export function balanceSheet(ledger: LedgerStore, day: string): BalanceSheet {
  const byAccount = moneyBalances(ledger, day);
  const open = openAt(ledger, day);
  const prepaid = prepaidAt(ledger, day);
  const sum = (xs: number[]) => xs.reduce((s, n) => s + n, 0);
  const moneyYen = sum(byAccount.map((r) => r.balanceYen));
  const receivableYen = sum(open.filter((r) => r.kind === 'receivable').map((r) => r.openYen));
  const payableYen = sum(open.filter((r) => r.kind === 'payable').map((r) => r.openYen));
  const prepaidYen = sum(prepaid.filter((r) => r.kind === 'prepaid').map((r) => r.amountYen));
  const deferredYen = sum(prepaid.filter((r) => r.kind === 'deferred').map((r) => r.amountYen));
  const assetsYen = moneyYen + receivableYen + prepaidYen;
  const liabilitiesYen = payableYen + deferredYen;
  return { date: day, moneyYen, receivableYen, prepaidYen, assetsYen, payableYen, deferredYen, liabilitiesYen, netYen: assetsYen - liabilitiesYen, byAccount };
}

export interface YearCheck {
  fiscalYear: number;
  from: string;
  to: string;
  netStartYen: number;
  netEndYen: number;
  surplusYen: number;
  /** netEnd − netStart − surplus. */
  differenceYen: number;
  /** Opening balances set inside the year (a new account): they change the net without being income. */
  openingsAddedYen: number;
  /** difference − openingsAdded: 0 unless something is wrong. */
  unexplainedYen: number;
}

/** The check of a fiscal year (検算, 数え方の定義 9): the change of the net equals the year's surplus. */
export function yearCheck(ledger: LedgerStore, fiscalYear: number): YearCheck {
  const { from, to } = fiscalRange(fiscalYear, ledger.startMonth());
  const start = addDays(from, -1);
  const netStartYen = balanceSheet(ledger, start).netYen;
  const netEndYen = balanceSheet(ledger, to).netYen;
  const surplusYen = surplus(ledger, fiscalYear).surplusYen;
  const openingsAddedYen = ledger
    .openings()
    .filter((o) => openingIn(o.onDate, to) && !openingIn(o.onDate, start))
    .reduce((s, o) => s + o.amountYen, 0);
  const differenceYen = netEndYen - netStartYen - surplusYen;
  return { fiscalYear, from, to, netStartYen, netEndYen, surplusYen, differenceYen, openingsAddedYen, unexplainedYen: differenceYen - openingsAddedYen };
}

// ---- lists

export interface TxFilter {
  /** By 発生日's fiscal year. */
  fiscalYear?: number;
  /** 日付 from and to. */
  from?: string;
  to?: string;
  accountId?: string;
  categoryId?: string;
  source?: TxSource;
  /** Words in 相手先・摘要・部局 or the number. */
  q?: string;
  includeVoided?: boolean;
}

/** Transactions by 日付, then the order put in. */
export function txList(ledger: LedgerStore, filter: TxFilter = {}): Tx[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (!filter.includeVoided) where.push('voided=0');
  if (filter.fiscalYear !== undefined) {
    where.push('fiscal_year=?');
    params.push(filter.fiscalYear);
  }
  if (filter.from) {
    where.push('date>=?');
    params.push(filter.from);
  }
  if (filter.to) {
    where.push('date<=?');
    params.push(filter.to);
  }
  if (filter.accountId) {
    where.push('(account_id=? OR to_account_id=?)');
    params.push(filter.accountId, filter.accountId);
  }
  if (filter.categoryId) {
    where.push('(category_id=? OR to_category_id=?)');
    params.push(filter.categoryId, filter.categoryId);
  }
  if (filter.source) {
    where.push('source=?');
    params.push(filter.source);
  }
  let rows = ledger.txs(where.join(' AND '), ...params);
  const q = filter.q?.normalize('NFC').trim();
  if (q) rows = rows.filter((t) => [t.number, t.counterparty, t.memo, t.department].some((s) => s.includes(q)));
  return rows;
}

export interface LineLinkView {
  lineKind: 'statement' | 'payments_deposit';
  lineId: string;
  txIds: string[];
  note: string;
  linkedAt: string;
  linkedBy: string;
}

/** The live links of statement lines, by their keys (lines not tied are not in the map). */
export function lineLinks(ledger: LedgerStore, keys: string[]): Map<string, LineLinkView> {
  const out = new Map<string, LineLinkView>();
  for (const key of new Set(keys)) {
    const rows = ledger.liveLinksOfKey(key);
    const first = rows[0];
    if (!first) continue;
    out.set(key, { lineKind: first.lineKind, lineId: first.lineId, txIds: rows.map((r) => r.txId).filter((id): id is string => id !== null), note: first.note, linkedAt: first.linkedAt, linkedBy: first.linkedBy });
  }
  return out;
}
