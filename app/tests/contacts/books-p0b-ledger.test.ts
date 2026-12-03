import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BooksValidationError, type AccountInput } from '../../src/shared/books.js';
import { depositKey } from '../../src/shared/payments.js';
import type { ItemInput, LineRef, TxInput } from '../../src/shared/books-ledger.js';
import {
  balanceSheet,
  bookMode,
  budgetStatus,
  cashbook,
  categoryTotals,
  closeItemRemainder,
  createTx,
  dailyBalances,
  LEDGER_TABLES,
  LedgerRefused,
  LedgerStore,
  lineKey,
  lineLinks,
  linkLine,
  moneyBalance,
  openAt,
  openItem,
  prepaidAt,
  recategorizeTx,
  restoreTx,
  setBookVersion,
  setClosedThrough,
  setOpening,
  settleItems,
  surplus,
  syncItems,
  txList,
  unlinkLine,
  updateItem,
  updateTx,
  voidItem,
  voidTx,
  yearCheck,
  yearMoney,
} from '../../src/server/books/ledger/index.js';
import { BooksStore } from '../../src/server/books/store.js';

// The single-entry book's write gate and its counting (P0b, 2026-12-03): every figure is counted as 数え方の定義 says,
// nothing is counted twice, and nothing is lost when a transaction is withdrawn or changed. Synthetic data only.

const NOW = '2026-12-03T10:00:00.000Z';
const W = { actor: 'u_accountant', now: NOW };

let dir: string;
let books: BooksStore;
let ledger: LedgerStore;
let a: Record<'cash' | 'bank' | 'meeting' | 'supplies' | 'sponsor' | 'misc' | 'owed', string>;

const account = (name: string, kind: AccountInput['kind'], money = false) =>
  books.createAccount({ name, sub: '', kind, group: kind === 'income' ? '収入' : kind === 'expense' ? '支出' : '現金・預金', money, label: '', taxClass: '対象外', active: true }, W.actor, NOW).id;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p0b-'));
  books = new BooksStore(dir);
  a = {
    cash: account('現金', 'asset', true),
    bank: account('普通預金', 'asset', true),
    meeting: account('会議費', 'expense'),
    supplies: account('消耗品費', 'expense'),
    sponsor: account('協賛金', 'income'),
    misc: account('雑収入', 'income'),
    owed: account('立替金', 'asset'),
  };
  ledger = LedgerStore.of(books, { beforeSwitch: true });
});

afterEach(() => {
  books.close();
  rmSync(dir, { recursive: true, force: true });
});

const tx = (over: Partial<TxInput> = {}): TxInput => ({
  kind: 'expense',
  date: '2026-06-01',
  accrualDate: '2026-06-01',
  amountYen: 1_000,
  accountId: a.cash,
  toAccountId: null,
  categoryId: a.meeting,
  toCategoryId: null,
  counterparty: '',
  memo: '',
  department: '',
  source: 'manual',
  sourceRef: null,
  ...over,
});

const item = (over: Partial<ItemInput> = {}): ItemInput => ({
  kind: 'payable',
  owner: 'claim',
  ownerRef: 'cl_0000000000000001',
  accrualDate: '2026-12-20',
  dueDate: null,
  amountYen: 3_000,
  categoryId: a.supplies,
  counterparty: '合成 太郎',
  memo: '文具',
  department: '総務部',
  ...over,
});

const bankLine = (over: Partial<LineRef> & { description?: string } = {}): LineRef => {
  const { description = 'フリコミ ゴウセイ', ...rest } = over;
  const base = { kind: 'statement' as const, id: 'st_1', accountId: a.bank, date: '2026-07-10', direction: 'in' as const, amountYen: 6_000, ...rest };
  return { ...base, key: rest.key ?? lineKey({ direction: base.direction, date: base.date, description, amountYen: base.amountYen, balanceYen: null }) };
};

/** The reason a write stopped: a refusal's name, 'validation:<field>' for an input error, 'none' when it went through. */
function stop(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof LedgerRefused) return err.reason;
    if (err instanceof BooksValidationError) return `validation:${err.field}`;
    throw err;
  }
  return 'none';
}

const opening = (accountId: string, amountYen: number, onDate = '2026-01-01') => setOpening(ledger, accountId, onDate, amountYen, ledger.opening(accountId)?.version ?? 0, '', W);

describe('the tables and the version', () => {
  it('adds its tables beside the journals, keeps the file at version 1 and takes no writes before the switch', () => {
    const names = (books.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of LEDGER_TABLES) expect(names).toContain(t);
    expect(names).toContain('journals');
    expect(books.meta('schema')).toBe('1');
    expect(bookMode(books)).toBe('journals');
    const plain = LedgerStore.of(books);
    expect(plain.writable()).toBe(false);
    expect(stop(() => createTx(plain, tx(), { by: 'manual', ...W }))).toBe('ledger_inactive');
    expect(stop(() => createTx(ledger, tx(), { by: 'manual', ...W }))).toBe('none');
  });

  it('switches to version 2 (the book takes writes) and back only while nothing was written after the switch', () => {
    setBookVersion(books, '2', '切り替え', { actor: W.actor, now: '2026-12-25T00:00:00.000Z' });
    expect(bookMode(books)).toBe('ledger');
    const plain = LedgerStore.of(books);
    expect(plain.writable()).toBe(true);
    setBookVersion(books, '1', '当日の戻し', { actor: W.actor, now: '2026-12-25T01:00:00.000Z' });
    expect(bookMode(books)).toBe('journals');
    setBookVersion(books, '2', '切り替え', { actor: W.actor, now: '2026-12-25T02:00:00.000Z' });
    createTx(plain, tx({ date: '2026-12-25', accrualDate: '2026-12-25' }), { by: 'manual', actor: W.actor, now: '2026-12-25T03:00:00.000Z' });
    expect(stop(() => setBookVersion(books, '1', '戻したい', { actor: W.actor, now: '2026-12-25T04:00:00.000Z' }))).toBe('ledger_has_new');
    setBookVersion(books, '1', '委員長の承認で戻す', { actor: W.actor, now: '2026-12-25T05:00:00.000Z', force: true });
    expect(bookMode(books)).toBe('journals');
  });

  it('writes inside the caller’s transaction: all or nothing', () => {
    expect(() =>
      books.tx(() => {
        openItem(ledger, item(), W);
        throw new Error('the feature’s own write failed');
      }),
    ).toThrow();
    expect(ledger.items()).toHaveLength(0);
    books.tx(() => openItem(ledger, item(), W));
    expect(ledger.items()).toHaveLength(1);
  });
});

describe('数え方の定義', () => {
  it('counts a claim spent in December and paid back in January once, in its year, and the money on the day it moved', () => {
    opening(a.cash, 50_000);
    const owed = openItem(ledger, item({ accrualDate: '2026-12-20' }), W);
    expect(surplus(ledger, 2026).expenseYen).toBe(3_000);
    expect(categoryTotals(ledger, 2026).find((r) => r.categoryId === a.supplies)).toMatchObject({ fromTxYen: 0, fromItemsYen: 3_000, actualYen: 3_000 });

    const [paid] = settleItems(ledger, [{ itemId: owed.id, expectedVersion: owed.version }], { date: '2027-01-15', accountId: a.cash }, { by: 'claim', ...W });
    expect(paid).toMatchObject({ number: 'T-2026-000001', kind: 'expense', date: '2027-01-15', accrualDate: '2026-12-20', categoryId: a.supplies, counterparty: '合成 太郎', itemId: owed.id });
    expect(ledger.item(owed.id)).toMatchObject({ state: 'settled', openYen: 0, settledYen: 3_000 });
    expect(surplus(ledger, 2026).expenseYen).toBe(3_000);
    expect(categoryTotals(ledger, 2026).find((r) => r.categoryId === a.supplies)).toMatchObject({ fromTxYen: 3_000, fromItemsYen: 0 });
    expect(surplus(ledger, 2027).expenseYen).toBe(0);

    expect(openAt(ledger, '2026-12-31')).toEqual([expect.objectContaining({ kind: 'payable', via: 'item', id: owed.id, openYen: 3_000 })]);
    expect(openAt(ledger, '2027-01-15')).toEqual([]);
    expect(moneyBalance(ledger, a.cash, '2027-01-14')).toBe(50_000);
    expect(moneyBalance(ledger, a.cash, '2027-01-15')).toBe(47_000);
    const book = cashbook(ledger, a.cash, '2027-01-01', '2027-01-31');
    expect(book.openingYen).toBe(50_000);
    expect(book.rows.map((r) => [r.tx.number, r.changeYen, r.balanceYen])).toEqual([['T-2026-000001', -3_000, 47_000]]);
    expect(balanceSheet(ledger, '2026-12-31')).toMatchObject({ moneyYen: 50_000, payableYen: 3_000, netYen: 47_000 });
    expect(yearCheck(ledger, 2026)).toMatchObject({ netStartYen: 50_000, netEndYen: 47_000, surplusYen: -3_000, unexplainedYen: 0 });
    expect(yearCheck(ledger, 2027).unexplainedYen).toBe(0);
  });

  it('numbers by the year of 発生日 and shows a manual December cost paid in January as owed at the year end', () => {
    opening(a.bank, 100_000);
    const late = createTx(ledger, tx({ date: '2027-01-05', accrualDate: '2026-12-28', accountId: a.bank, amountYen: 2_200 }), { by: 'manual', ...W });
    const next = createTx(ledger, tx({ date: '2027-01-06', accrualDate: '2027-01-06', accountId: a.bank }), { by: 'manual', ...W });
    expect([late.number, next.number]).toEqual(['T-2026-000001', 'T-2027-000001']);
    expect(openAt(ledger, '2026-12-31')).toEqual([expect.objectContaining({ kind: 'payable', via: 'tx', id: late.id, openYen: 2_200 })]);
    expect(yearCheck(ledger, 2026).unexplainedYen).toBe(0);
    expect(yearCheck(ledger, 2027).unexplainedYen).toBe(0);
  });

  it('shows money received before its year as 前受 (and paid before as 前払) at the year end', () => {
    opening(a.bank, 0);
    createTx(ledger, tx({ kind: 'income', date: '2026-12-10', accrualDate: '2027-03-01', accountId: a.bank, categoryId: a.sponsor, amountYen: 50_000 }), { by: 'manual', ...W });
    createTx(ledger, tx({ date: '2026-12-15', accrualDate: '2027-02-01', accountId: a.bank, amountYen: 8_000 }), { by: 'manual', ...W });
    expect(prepaidAt(ledger, '2026-12-31').map((r) => [r.kind, r.amountYen])).toEqual([
      ['deferred', 50_000],
      ['prepaid', 8_000],
    ]);
    expect(balanceSheet(ledger, '2026-12-31')).toMatchObject({ moneyYen: 42_000, prepaidYen: 8_000, deferredYen: 50_000, netYen: 0 });
    expect(surplus(ledger, 2026).surplusYen).toBe(0);
    expect(surplus(ledger, 2027).surplusYen).toBe(42_000);
    expect(yearCheck(ledger, 2026).unexplainedYen).toBe(0);
    expect(yearCheck(ledger, 2027).unexplainedYen).toBe(0);
  });

  it('takes an income back from its own 科目 (協賛金を返した) and a refund back from its spending', () => {
    opening(a.bank, 100_000);
    createTx(ledger, tx({ kind: 'income', accountId: a.bank, categoryId: a.sponsor, amountYen: 30_000 }), { by: 'manual', ...W });
    createTx(ledger, tx({ kind: 'expense', accountId: a.bank, categoryId: a.sponsor, amountYen: 10_000 }), { by: 'manual', ...W });
    createTx(ledger, tx({ kind: 'expense', accountId: a.bank, categoryId: a.meeting, amountYen: 4_000 }), { by: 'manual', ...W });
    createTx(ledger, tx({ kind: 'income', accountId: a.bank, categoryId: a.meeting, amountYen: 500 }), { by: 'manual', ...W });
    expect(surplus(ledger, 2026)).toEqual({ incomeYen: 20_000, expenseYen: 3_500, surplusYen: 16_500 });
  });

  it('counts deposits in parts, and a deposit short of the fee once its rest is given up', () => {
    const invoice = openItem(ledger, item({ kind: 'receivable', owner: 'payments', ownerRef: 'iv_a', categoryId: a.sponsor, accrualDate: '2026-07-01', amountYen: 10_000 }), W);
    settleItems(ledger, [{ itemId: invoice.id, expectedVersion: invoice.version, amountYen: 6_000 }], { date: '2026-07-10', accountId: a.bank }, { by: 'payments', ...W });
    const half = ledger.item(invoice.id)!;
    expect(half).toMatchObject({ state: 'open', openYen: 4_000 });
    settleItems(ledger, [{ itemId: half.id, expectedVersion: half.version }], { date: '2026-07-20', accountId: a.bank }, { by: 'payments', ...W });
    expect(ledger.item(invoice.id)).toMatchObject({ state: 'settled', openYen: 0 });

    const short = openItem(ledger, item({ kind: 'receivable', owner: 'payments', ownerRef: 'iv_b', categoryId: a.sponsor, accrualDate: '2026-07-01', amountYen: 10_000 }), W);
    settleItems(ledger, [{ itemId: short.id, expectedVersion: short.version, amountYen: 9_560 }], { date: '2026-07-25', accountId: a.bank }, { by: 'payments', ...W });
    expect(surplus(ledger, 2026).incomeYen).toBe(20_000);
    const left = ledger.item(short.id)!;
    expect(stop(() => closeItemRemainder(ledger, left.id, left.version, '', W))).toBe('validation:reason');
    closeItemRemainder(ledger, left.id, left.version, '振込手数料を引かれた', W);
    expect(ledger.item(short.id)).toMatchObject({ amountYen: 9_560, state: 'settled' });
    expect(surplus(ledger, 2026).incomeYen).toBe(19_560);
  });

  it('gives the budget left after the actual figures and what is committed', () => {
    books.setBudget(2026, [{ accountName: '消耗品費', amountYen: 10_000 }], W.actor, NOW);
    openItem(ledger, item({ accrualDate: '2026-06-01' }), W);
    const [row] = budgetStatus(ledger, 2026, { committedByName: { 消耗品費: 2_000 } });
    expect(row).toEqual({ accountName: '消耗品費', kind: 'expense', group: '支出', budgetYen: 10_000, actualYen: 3_000, committedYen: 2_000, remainingYen: 5_000 });
  });

  it('lists each money account over a year and its balance day by day', () => {
    opening(a.cash, 10_000);
    createTx(ledger, tx({ kind: 'move', date: '2026-03-01', accrualDate: '2026-03-01', accountId: a.cash, toAccountId: a.bank, categoryId: null, amountYen: 4_000 }), { by: 'manual', ...W });
    createTx(ledger, tx({ date: '2026-03-02', accrualDate: '2026-03-02', amountYen: 1_000 }), { by: 'manual', ...W });
    expect(yearMoney(ledger, 2026)).toEqual([
      { accountId: a.cash, title: '現金', openingYen: 10_000, inYen: 0, outYen: 5_000, closingYen: 5_000 },
      { accountId: a.bank, title: '普通預金', openingYen: 0, inYen: 4_000, outYen: 0, closingYen: 4_000 },
    ]);
    expect(dailyBalances(ledger, a.cash, '2026-02-28', '2026-03-03').map((d) => d.balanceYen)).toEqual([10_000, 6_000, 5_000, 5_000]);
  });

  it('keeps the check of every year at 0 over many mixed synthetic writes (seeded)', () => {
    let seed = 20261203;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const day = (from: string, spanDays: number) => {
      const t = Date.parse(`${from}T00:00:00Z`) + Math.floor(rand() * spanDays) * 86_400_000;
      return new Date(t).toISOString().slice(0, 10);
    };
    const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    opening(a.cash, 100_000, '2025-01-01');
    opening(a.bank, 500_000, '2025-01-01');
    const money = [a.cash, a.bank];
    const categories = [a.meeting, a.supplies, a.sponsor, a.misc];
    for (let i = 0; i < 400; i += 1) {
      const r = rand();
      const date = day('2025-01-01', 3 * 365);
      const amountYen = 1 + Math.floor(rand() * 30_000);
      if (r < 0.35) {
        const offset = Math.floor(rand() * 121) - 60;
        createTx(ledger, tx({ kind: rand() < 0.5 ? 'income' : 'expense', date, accrualDate: shift(date, offset), amountYen, accountId: pick(money), categoryId: pick(categories) }), { by: 'manual', ...W });
      } else if (r < 0.45) {
        createTx(ledger, tx({ kind: 'move', date, accrualDate: date, amountYen, accountId: a.cash, toAccountId: a.bank, categoryId: null }), { by: 'manual', ...W });
      } else if (r < 0.5) {
        createTx(ledger, tx({ kind: 'reclass', date, accrualDate: date, amountYen, accountId: null, categoryId: a.meeting, toCategoryId: a.supplies }), { by: 'manual', ...W });
      } else if (r < 0.7) {
        openItem(ledger, item({ kind: rand() < 0.5 ? 'receivable' : 'payable', owner: 'bill', ownerRef: `bill-${i}`, accrualDate: shift(date, -30), amountYen, categoryId: pick(categories) }), W);
      } else if (r < 0.9) {
        const open = ledger.items().filter((x) => x.openYen > 0);
        if (open.length === 0) continue;
        const it = pick(open);
        const part = Math.max(1, Math.floor(it.openYen * (0.3 + rand() * 0.7)));
        settleItems(ledger, [{ itemId: it.id, expectedVersion: it.version, amountYen: Math.min(part, it.openYen) }], { date, accountId: pick(money) }, { by: 'claim', ...W });
      } else {
        const live = txList(ledger).filter((t) => t.source === 'manual' || t.source === 'claim');
        if (live.length === 0) continue;
        const t = pick(live);
        voidTx(ledger, t.id, t.version, '合成の取り消し', { by: t.source, ...W });
      }
    }
    for (const year of [2024, 2025, 2026, 2027, 2028]) expect(yearCheck(ledger, year).unexplainedYen).toBe(0);
    expect(yearCheck(ledger, 2024).openingsAddedYen).toBe(600_000);
  });
});

describe('二重計上の禁止', () => {
  it('ties a statement line once, and a transaction to one line', () => {
    const t = createTx(ledger, tx({ kind: 'income', date: '2026-07-10', accrualDate: '2026-07-10', accountId: a.bank, categoryId: a.sponsor, amountYen: 6_000, source: 'statement' }), { by: 'statement', ...W });
    linkLine(ledger, bankLine(), [t.id], '', W);
    expect(stop(() => linkLine(ledger, bankLine(), [t.id], '', W))).toBe('line_linked');
    expect(stop(() => linkLine(ledger, bankLine({ kind: 'payments_deposit', id: 'dp_1', accountId: null }), [], '入金確認で確定済み', W))).toBe('line_duplicate');
    expect(stop(() => linkLine(ledger, bankLine({ id: 'st_2', description: '別の行' }), [t.id], '', W))).toBe('tx_linked');
    expect(lineLinks(ledger, [bankLine().key]).get(bankLine().key)).toMatchObject({ lineKind: 'statement', lineId: 'st_1', txIds: [t.id] });
  });

  it('gives the payments screen’s deposit and the statement line of the same bank row the same key', () => {
    const fields = { date: '2026-07-10', description: 'フリコミ ゴウセイ', amountYen: 6_000, balanceYen: 106_000 };
    expect(lineKey({ direction: 'in', ...fields })).toBe(`in\u001f${depositKey({ bookedOn: fields.date, description: fields.description, amountYen: fields.amountYen, balanceYen: fields.balanceYen })}`);
    expect(lineKey({ direction: 'in', ...fields }, 2)).not.toBe(lineKey({ direction: 'in', ...fields }));
    expect(lineKey({ direction: 'out', ...fields })).not.toBe(lineKey({ direction: 'in', ...fields }));
  });

  it('ties one line of a bulk transfer to the refunds it pays when their total matches it, else refuses', () => {
    const owed = [1_200, 3_400, 500].map((amountYen, i) => openItem(ledger, item({ ownerRef: `cl_000000000000000${i}`, amountYen }), W));
    const line = bankLine({ id: 'st_9', direction: 'out', amountYen: 5_000, date: '2027-01-15', description: 'ソウゴウフリコミ' });
    expect(
      stop(() => settleItems(ledger, owed.map((o) => ({ itemId: o.id, expectedVersion: o.version })), { date: '2027-01-15', accountId: a.bank, line }, { by: 'claim', ...W })),
    ).toBe('line_amount');
    expect(ledger.items().every((o) => o.openYen > 0)).toBe(true);
    const made = settleItems(ledger, owed.map((o) => ({ itemId: o.id, expectedVersion: o.version })), { date: '2027-01-15', accountId: a.bank, line: { ...line, amountYen: 5_100 } }, { by: 'claim', ...W });
    expect(made).toHaveLength(3);
    expect(lineLinks(ledger, [line.key]).get(line.key)?.txIds).toEqual(made.map((t) => t.id));
  });

  it('refuses a line of the wrong way, more than is owed, and the same record twice', () => {
    const t = createTx(ledger, tx({ date: '2026-07-10', accrualDate: '2026-07-10', accountId: a.bank, amountYen: 6_000 }), { by: 'manual', ...W });
    expect(stop(() => linkLine(ledger, bankLine(), [t.id], '', W))).toBe('line_direction');
    const owed = openItem(ledger, item(), W);
    expect(stop(() => settleItems(ledger, [{ itemId: owed.id, expectedVersion: owed.version, amountYen: 3_001 }], { date: '2027-01-15', accountId: a.cash }, { by: 'claim', ...W }))).toBe('item_overpaid');
    expect(stop(() => openItem(ledger, item(), W))).toBe('owner_taken');
    createTx(ledger, tx({ source: 'cash', sourceRef: 'cash_1' }), { by: 'cash', ...W });
    expect(stop(() => createTx(ledger, tx({ source: 'cash', sourceRef: 'cash_1' }), { by: 'cash', ...W }))).toBe('source_taken');
  });

  it('makes one transaction for the same sending twice (clientToken)', () => {
    const first = createTx(ledger, tx(), { by: 'manual', clientToken: 'token-0000000000000001', ...W });
    const again = createTx(ledger, tx({ amountYen: 9_999 }), { by: 'manual', clientToken: 'token-0000000000000001', ...W });
    expect(again.id).toBe(first.id);
    const owed = [openItem(ledger, item({ ownerRef: 'cl_a' }), W), openItem(ledger, item({ ownerRef: 'cl_b' }), W)];
    const paid = settleItems(ledger, owed.map((o) => ({ itemId: o.id, expectedVersion: o.version })), { date: '2027-01-15', accountId: a.cash }, { by: 'claim', clientToken: 'token-0000000000000002', ...W });
    const replay = settleItems(ledger, owed.map((o) => ({ itemId: o.id, expectedVersion: o.version })), { date: '2027-01-15', accountId: a.cash }, { by: 'claim', clientToken: 'token-0000000000000002', ...W });
    expect(replay.map((t) => t.id)).toEqual(paid.map((t) => t.id));
    expect(txList(ledger)).toHaveLength(3);
  });
});

describe('取り消し・戻す・直す', () => {
  it('withdraws a refund (the claim is owed again), keeps why, and does not restore it over a new refund', () => {
    const owed = openItem(ledger, item(), W);
    const [paid] = settleItems(ledger, [{ itemId: owed.id, expectedVersion: owed.version }], { date: '2027-01-15', accountId: a.cash }, { by: 'claim', ...W });
    expect(stop(() => voidTx(ledger, paid!.id, paid!.version, '', { by: 'claim', ...W }))).toBe('validation:reason');
    expect(stop(() => voidTx(ledger, paid!.id, paid!.version, '誤り', { by: 'manual', ...W }))).toBe('not_owner');
    const voided = voidTx(ledger, paid!.id, paid!.version, '口座を間違えた', { by: 'claim', ...W });
    expect(voided).toMatchObject({ voided: true, voidReason: '口座を間違えた' });
    expect(ledger.item(owed.id)).toMatchObject({ state: 'open', openYen: 3_000 });
    expect(surplus(ledger, 2026).expenseYen).toBe(3_000);
    const [rev] = ledger.revisions('tx', paid!.id);
    expect(rev).toMatchObject({ action: 'voided', reason: '口座を間違えた', actorId: W.actor });
    expect(rev!.before).toMatchObject({ voided: false, amountYen: 3_000 });

    const fresh = ledger.item(owed.id)!;
    settleItems(ledger, [{ itemId: fresh.id, expectedVersion: fresh.version }], { date: '2027-01-16', accountId: a.bank }, { by: 'claim', ...W });
    expect(stop(() => restoreTx(ledger, voided.id, voided.version, '戻す', { by: 'claim', ...W }))).toBe('item_overpaid');
    expect(stop(() => voidItem(ledger, fresh.id, ledger.item(fresh.id)!.version, '取り下げ', W))).toBe('item_settled');
  });

  it('changes the 科目 with the old one kept, moves a part by 付け替え, and refuses a change of the year', () => {
    const t = createTx(ledger, tx({ amountYen: 5_000 }), { by: 'manual', ...W });
    const moved = recategorizeTx(ledger, t.id, t.version, { categoryId: a.supplies }, '会議費ではなく消耗品', W);
    expect(moved).toMatchObject({ categoryId: a.supplies, version: 2 });
    expect(ledger.revisions('tx', t.id)[0]).toMatchObject({ action: 'recategorized', before: expect.objectContaining({ categoryId: a.meeting }) });
    createTx(ledger, tx({ kind: 'reclass', accountId: null, categoryId: a.supplies, toCategoryId: a.meeting, amountYen: 1_500 }), { by: 'manual', ...W });
    const totals = new Map(categoryTotals(ledger, 2026).map((r) => [r.categoryId, r.actualYen]));
    expect([totals.get(a.supplies), totals.get(a.meeting)]).toEqual([3_500, 1_500]);
    expect(stop(() => updateTx(ledger, t.id, moved.version, tx({ amountYen: 5_000, categoryId: a.supplies, accrualDate: '2027-01-02', date: '2027-01-02' }), '日付の誤り', { by: 'manual', ...W }))).toBe('year_change');
    const fixed = updateTx(ledger, t.id, moved.version, tx({ amountYen: 5_500, categoryId: a.supplies }), '金額の誤り', { by: 'manual', ...W });
    expect(fixed).toMatchObject({ amountYen: 5_500, version: 3 });
    expect(stop(() => updateTx(ledger, t.id, moved.version, tx(), '古い画面', { by: 'manual', ...W }))).toBe('conflict');
  });

  it('keeps a linked transaction’s money as it is until the line is untied', () => {
    const t = createTx(ledger, tx({ kind: 'income', date: '2026-07-10', accrualDate: '2026-07-10', accountId: a.bank, categoryId: a.sponsor, amountYen: 6_000, source: 'statement' }), { by: 'statement', line: bankLine(), ...W });
    expect(stop(() => voidTx(ledger, t.id, t.version, '誤り', { by: 'statement', ...W }))).toBe('linked');
    expect(stop(() => updateTx(ledger, t.id, t.version, tx({ kind: 'income', date: '2026-07-10', accrualDate: '2026-07-10', accountId: a.bank, categoryId: a.sponsor, amountYen: 6_100 }), '誤り', { by: 'statement', ...W }))).toBe('linked');
    expect(recategorizeTx(ledger, t.id, t.version, { categoryId: a.misc }, '科目の誤り', W).categoryId).toBe(a.misc);
    unlinkLine(ledger, bankLine().key, '結び先の誤り', W);
    const now = ledger.tx(t.id)!;
    expect(voidTx(ledger, t.id, now.version, '誤り', { by: 'statement', ...W }).voided).toBe(true);
  });

  it('refuses what the kinds do not take', () => {
    expect(stop(() => createTx(ledger, tx({ kind: 'income', toAccountId: a.bank }), { by: 'manual', ...W }))).toBe('validation:toAccountId');
    expect(stop(() => createTx(ledger, tx({ kind: 'move', toAccountId: a.bank }), { by: 'manual', ...W }))).toBe('validation:categoryId');
    expect(stop(() => createTx(ledger, tx({ kind: 'reclass', accountId: null, categoryId: a.meeting, toCategoryId: a.sponsor }), { by: 'manual', ...W }))).toBe('reclass_kinds');
    expect(stop(() => createTx(ledger, tx({ accountId: a.owed }), { by: 'manual', ...W }))).toBe('account_not_money');
    expect(stop(() => createTx(ledger, tx({ categoryId: a.owed }), { by: 'manual', ...W }))).toBe('category_kind');
    expect(stop(() => createTx(ledger, tx({ source: 'claim' }), { by: 'manual', ...W }))).toBe('not_owner');
    expect(stop(() => openItem(ledger, { ...item(), kind: 'advance' as never }, W))).toBe('kind_not_supported');
    opening(a.cash, 1_000, '2026-04-01');
    expect(stop(() => createTx(ledger, tx({ date: '2026-03-31', accrualDate: '2026-03-31' }), { by: 'manual', ...W }))).toBe('before_opening');
  });

  it('changes an item until something is paid on it, then only its amount (not below what was paid)', () => {
    const owed = openItem(ledger, item(), W);
    const changed = updateItem(ledger, owed.id, owed.version, { ...item(), amountYen: 3_300, accrualDate: '2026-12-21' }, '領収書の額', W);
    settleItems(ledger, [{ itemId: changed.id, expectedVersion: changed.version, amountYen: 1_000 }], { date: '2027-01-15', accountId: a.cash }, { by: 'claim', ...W });
    const part = ledger.item(owed.id)!;
    expect(stop(() => updateItem(ledger, part.id, part.version, { ...item(), amountYen: 3_300, accrualDate: '2026-12-22' }, '日付', W))).toBe('item_settled');
    expect(stop(() => updateItem(ledger, part.id, part.version, { ...item(), amountYen: 900, accrualDate: '2026-12-21' }, '減額', W))).toBe('item_overpaid');
  });
});

describe('締めの日', () => {
  it('keeps a closed year as it is, while its owed claims can still be paid back after it', () => {
    const owed = openItem(ledger, item({ accrualDate: '2026-12-20' }), W);
    const t = createTx(ledger, tx({ date: '2026-12-10', accrualDate: '2026-12-10' }), { by: 'manual', ...W });
    setClosedThrough(ledger, '2026-12-31', '2026 年度の締め', W);
    expect(stop(() => createTx(ledger, tx({ date: '2026-12-30', accrualDate: '2026-12-30' }), { by: 'manual', ...W }))).toBe('closed_period');
    expect(stop(() => createTx(ledger, tx({ date: '2027-01-05', accrualDate: '2026-12-30' }), { by: 'manual', ...W }))).toBe('closed_period');
    expect(stop(() => recategorizeTx(ledger, t.id, t.version, { categoryId: a.supplies }, '直したい', W))).toBe('closed_period');
    expect(stop(() => openItem(ledger, item({ ownerRef: 'cl_late', accrualDate: '2026-12-31' }), W))).toBe('closed_period');
    const before = surplus(ledger, 2026);
    const [paid] = settleItems(ledger, [{ itemId: owed.id, expectedVersion: owed.version }], { date: '2027-01-15', accountId: a.cash }, { by: 'claim', ...W });
    expect(paid!.number).toBe('T-2026-000002');
    expect(surplus(ledger, 2026)).toEqual(before);
    setClosedThrough(ledger, null, '直すために開ける', W);
    expect(recategorizeTx(ledger, t.id, t.version, { categoryId: a.supplies }, '直す', W).categoryId).toBe(a.supplies);
  });
});

describe('syncItems', () => {
  it('makes the payments’ invoices the list of 未収, again and again with the same result', () => {
    const invoice = (ref: string, amountYen: number): ItemInput => item({ kind: 'receivable', owner: 'payments', ownerRef: ref, categoryId: a.sponsor, accrualDate: '2026-08-01', amountYen });
    expect(syncItems(ledger, 'payments', [invoice('iv_1', 10_000), invoice('iv_2', 20_000)], W)).toEqual({ created: 2, updated: 0, voided: 0, kept: [] });
    expect(syncItems(ledger, 'payments', [invoice('iv_1', 10_000), invoice('iv_2', 20_000)], W)).toEqual({ created: 0, updated: 0, voided: 0, kept: [] });
    const paid = ledger.itemByOwner('payments', 'iv_2')!;
    settleItems(ledger, [{ itemId: paid.id, expectedVersion: paid.version }], { date: '2026-08-20', accountId: a.bank }, { by: 'payments', ...W });
    expect(syncItems(ledger, 'payments', [invoice('iv_1', 12_000)], W)).toEqual({ created: 0, updated: 1, voided: 0, kept: [{ ownerRef: 'iv_2', reason: 'item_settled' }] });
    expect(syncItems(ledger, 'payments', [], W)).toMatchObject({ voided: 1 });
    expect(openAt(ledger, '2026-12-31', { owner: 'payments' })).toEqual([]);
  });
});
