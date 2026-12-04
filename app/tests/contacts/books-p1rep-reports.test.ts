import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  balanceSheet,
  budgetStatus,
  cashbook,
  categoryTotals,
  createTx,
  LedgerRefused,
  LedgerStore,
  moneyBalances,
  openAt,
  openItem,
  prepaidAt,
  settleItems,
  surplus,
  voidTx,
  yearCheck,
  yearMoney,
} from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 残高と予算・出納帳・未収未払・貸借対照表・期首と締め of the single-entry book (版 '2', 担当 P1-5): the routes only name
// what ledger/read.ts counts, so every figure is compared with the read function called on the same book. While the
// books are at version '1' every route answers 409 ledger_inactive. Synthetic names and amounts only; the demo's
// personas (u-viewer-b: 会計を見る, u-editor-c: 会計の確定, u-editor-a: a member without either).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const W = { actor: EDITOR, now: '2026-10-01T09:00:00.000Z' };

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-p1rep-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

/** The demo after the switch, with a claim of December paid back in January, a 前払, a cancelled transaction. */
function addRows(books: BooksStore) {
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const cash = idOf(books, '現金');
  const tx = (kind: 'expense' | 'income', date: string, accrualDate: string, amountYen: number, accountId: string, category: string, counterparty: string) =>
    createTx(ledger, { kind, date, accrualDate, amountYen, accountId, toAccountId: null, categoryId: idOf(books, category), toCategoryId: null, counterparty, memo: '合成の取引', department: '総務課', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  const claim = openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl-synthetic-0001', accrualDate: '2026-12-20', dueDate: null, amountYen: 12_000, categoryId: idOf(books, '消耗品費'), counterparty: '合成の委員', memo: '年末の立替', department: '当日運営課' }, W);
  const [refund] = settleItems(ledger, [{ itemId: claim.id, expectedVersion: claim.version }], { date: '2027-01-15', accountId: bank }, { ...W, by: 'claim' });
  const prepaid = tx('expense', '2026-09-25', '2027-02-01', 5_000, bank, '会議費', '合成会館');
  const wrong = tx('expense', '2026-09-10', '2026-09-10', 7_000, cash, '雑費', '合成商店');
  voidTx(ledger, wrong.id, wrong.version, '入力の誤り（合成）', { ...W, by: 'manual' });
  return { ledger, bank, cash, claim, refund: refund!, prepaid };
}

async function demoApp(version: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any };
  };
  return { books, call };
}

const READS = [
  '/api/books/ledger/report?fiscalYear=2026',
  '/api/books/ledger/cashbook?fiscalYear=2026',
  '/api/books/ledger/open-items?fiscalYear=2026',
  '/api/books/ledger/balance-sheet?fiscalYear=2026',
  '/api/books/ledger/openings',
];

describe('before the switch (version 1)', () => {
  it('answers 409 ledger_inactive to every read and write, and changes nothing', async () => {
    const { books, call } = await demoApp('1');
    for (const url of READS) {
      const res = await call(VIEWER, 'GET', url);
      expect(res.status, url).toBe(409);
      expect(res.json.message).toContain('まだ単式に切り替わっていません');
    }
    const bank = idOf(books, '普通預金');
    expect((await call(EDITOR, 'PUT', `/api/books/ledger/openings/${bank}`, { expectedVersion: 0, onDate: '2026-01-01', amountYen: 1, reason: '' })).status).toBe(409);
    expect((await call(EDITOR, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-03-31', expected: null, reason: '試験' })).status).toBe(409);
    expect(LedgerStore.of(books).openings()).toEqual([]);
    expect(books.setting('ledger.closedThrough', null)).toBeNull();
    // Who may not see the books still hears so first.
    expect((await call(MEMBER, 'GET', READS[0]!)).status).toBe(403);
  });
});

describe('after the switch (version 2)', () => {
  it('lets 会計を見る read and 会計の確定 write, and nobody else', async () => {
    const { books, call } = await demoApp();
    for (const url of READS) {
      expect((await call(MEMBER, 'GET', url)).status, url).toBe(403);
      expect((await call(VIEWER, 'GET', url)).status, url).toBe(200);
    }
    const bank = idOf(books, '普通預金');
    const version = LedgerStore.of(books).opening(bank)!.version;
    expect((await call(VIEWER, 'PUT', `/api/books/ledger/openings/${bank}`, { expectedVersion: version, onDate: '2026-01-01', amountYen: 1, reason: '試験' })).status).toBe(403);
    expect((await call(VIEWER, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-03-31', expected: null, reason: '試験' })).status).toBe(403);
    expect((await call(MEMBER, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-03-31', expected: null, reason: '試験' })).status).toBe(403);
    expect(LedgerStore.of(books).closedThrough()).toBeNull();
  });

  it('shows the balances, the year and the budget as read.ts counts them', async () => {
    const { books, call } = await demoApp();
    const { ledger } = addRows(books);
    const res = await call(VIEWER, 'GET', '/api/books/ledger/report?fiscalYear=2026&asOf=2026-09-30');
    expect(res.status).toBe(200);
    const r = res.json;
    expect(r).toMatchObject({ fiscalYear: 2026, from: '2026-01-01', to: '2026-12-31', asOf: '2026-09-30', closedThrough: null });
    expect(r.balances).toEqual(moneyBalances(ledger, '2026-09-30'));
    expect(r.balancesTotalYen).toBe(balanceSheet(ledger, '2026-09-30').moneyYen);
    expect(r.yearMoney).toEqual(yearMoney(ledger, 2026));
    expect(r.surplus).toEqual(surplus(ledger, 2026));
    expect(r.budget).toEqual(budgetStatus(ledger, 2026));
    expect(r.categories).toEqual(categoryTotals(ledger, 2026).map(({ categoryId, title, kind, group, fromTxYen, fromItemsYen, actualYen }) => ({ categoryId, title, kind, group, fromTxYen, fromItemsYen, actualYen })));
    // The claim of December counts once, in 2026 (paid back in January 2027), and not in 2027.
    const supplies = r.categories.find((c: { title: string }) => c.title === '消耗品費');
    expect(supplies.fromTxYen).toBeGreaterThanOrEqual(12_000);
    const next = (await call(VIEWER, 'GET', '/api/books/ledger/report?fiscalYear=2027&asOf=2027-01-31')).json;
    expect(next.categories.find((c: { title: string }) => c.title === '消耗品費')).toBeUndefined();
    expect(next.balances).toEqual(moneyBalances(ledger, '2027-01-31'));
    // The budget as entered, for the editor.
    expect(r.budgetLines).toEqual(books.budget(2026).map((l) => ({ accountName: l.account_name, amountYen: l.amount_yen })));
    expect(r.budgetNames.map((n: { name: string }) => n.name)).toEqual(expect.arrayContaining(['協賛金', '消耗品費']));
    expect(r.budgetNames.map((n: { name: string }) => n.name)).not.toContain('普通預金');
    // Without a day: inside the year asked for.
    const plain = (await call(VIEWER, 'GET', '/api/books/ledger/report?fiscalYear=2026')).json;
    expect(plain.asOf >= '2026-01-01' && plain.asOf <= '2026-12-31').toBe(true);
    expect((await call(VIEWER, 'GET', '/api/books/ledger/report?fiscalYear=2026&asOf=2026-02-30')).status).toBe(422);
  });

  it('gives the cash book of an account by 日付 with the balance after each row, as read.ts counts it', async () => {
    const { books, call } = await demoApp();
    const { ledger, bank, refund, prepaid } = addRows(books);
    const res = await call(VIEWER, 'GET', `/api/books/ledger/cashbook?fiscalYear=2026&accountId=${bank}&from=2026-01-01&to=2027-03-31`);
    expect(res.status).toBe(200);
    const b = res.json;
    const book = cashbook(ledger, bank, '2026-01-01', '2027-03-31');
    expect(b.account).toMatchObject({ accountId: bank, title: '普通預金', active: true });
    expect(b.openingYen).toBe(book.openingYen);
    expect(b.closingYen).toBe(book.closingYen);
    expect(b.rows.map((r: { txId: string; inYen: number; outYen: number; balanceYen: number }) => [r.txId, r.inYen - r.outYen, r.balanceYen])).toEqual(book.rows.map((r) => [r.tx.id, r.changeYen, r.balanceYen]));
    // The last row's balance is the closing balance.
    expect(b.rows[b.rows.length - 1].balanceYen).toBe(b.closingYen);
    // A claim of 2026 paid back in 2027 is on the day the money moved, with its 発生日.
    const back = b.rows.find((r: { txId: string }) => r.txId === refund.id);
    expect(back).toMatchObject({ date: '2027-01-15', accrualDate: '2026-12-20', outYen: 12_000, what: '消耗品費', kindLabel: '支出', sourceLabel: '立替精算' });
    expect(back.number).toMatch(/^T-2026-\d{6}$/);
    expect(b.rows.find((r: { txId: string }) => r.txId === prepaid.id)).toMatchObject({ date: '2026-09-25', accrualDate: '2027-02-01' });
    // A move names both accounts.
    expect(b.rows.find((r: { kind: string }) => r.kind === 'move')?.what).toBe('普通預金 → 現金');
    // The accounts to choose from, and the account chosen by default.
    expect(b.accounts.map((a: { title: string }) => a.title)).toEqual(expect.arrayContaining(['普通預金', '現金']));
    const plain = (await call(VIEWER, 'GET', '/api/books/ledger/cashbook?fiscalYear=2026&from=2026-01-01&to=2026-12-31')).json;
    expect(plain.account).not.toBeNull();
    expect(plain.rows.length).toBe(cashbook(ledger, plain.account.accountId, '2026-01-01', '2026-12-31').rows.length);
    // Days the wrong way round, too long a range, an account that is no money account.
    expect((await call(VIEWER, 'GET', `/api/books/ledger/cashbook?accountId=${bank}&from=2026-05-01&to=2026-04-01`)).status).toBe(422);
    expect((await call(VIEWER, 'GET', `/api/books/ledger/cashbook?accountId=${bank}&from=2024-01-01&to=2026-12-31`)).status).toBe(422);
    expect((await call(VIEWER, 'GET', `/api/books/ledger/cashbook?accountId=${idOf(books, '会議費')}&from=2026-01-01&to=2026-12-31`)).status).toBe(422);
  });

  it('lists 未収・未払 on a day with who keeps them, and the balance sheet with the year’s check', async () => {
    const { books, call } = await demoApp();
    const { ledger, claim, prepaid } = addRows(books);
    const o = (await call(VIEWER, 'GET', '/api/books/ledger/open-items?fiscalYear=2026&date=2026-12-31')).json;
    const open = openAt(ledger, '2026-12-31');
    expect([...o.receivable, ...o.payable].map((r: { via: string; id: string; openYen: number }) => [r.via, r.id, r.openYen]).sort()).toEqual(open.map((r) => [r.via, r.id, r.openYen]).sort());
    const sheet = balanceSheet(ledger, '2026-12-31');
    expect(o.receivableYen).toBe(sheet.receivableYen);
    expect(o.payableYen).toBe(sheet.payableYen);
    // The claim of December is 未払 at the year end although it was paid back in January.
    expect(o.payable.find((r: { id: string }) => r.id === claim.id)).toMatchObject({ kindLabel: '未払', ownerLabel: '立替精算', accrualDate: '2026-12-20', openYen: 12_000, categoryTitle: '消耗品費' });
    expect(o.prepaid.map((p: { txId: string; kindLabel: string }) => [p.txId, p.kindLabel])).toEqual(prepaidAt(ledger, '2026-12-31').map((p) => [p.txId, p.kind === 'prepaid' ? '前払' : '前受']));
    expect(o.prepaid.find((p: { txId: string }) => p.txId === prepaid.id)).toMatchObject({ kindLabel: '前払', amountYen: 5_000 });
    // Once paid back, it is not owed any more.
    const after = (await call(VIEWER, 'GET', '/api/books/ledger/open-items?fiscalYear=2027&date=2027-01-31')).json;
    expect(after.payable.find((r: { id: string }) => r.id === claim.id)).toBeUndefined();

    const s = (await call(VIEWER, 'GET', '/api/books/ledger/balance-sheet?fiscalYear=2026&date=2026-12-31')).json;
    expect(s).toMatchObject({ ...sheet, date: '2026-12-31', fiscalYear: 2026 });
    const check = yearCheck(ledger, 2026);
    expect(s.check).toEqual(check);
    expect(s.check.unexplainedYen).toBe(0);
    expect(s.payableYen).toBeGreaterThanOrEqual(12_000);
  });

  it('sets and changes a 期首 with a reason and its version, and keeps the record', async () => {
    const { books, call } = await demoApp();
    const ledger = LedgerStore.of(books);
    const bank = idOf(books, '普通預金');
    const list = (await call(VIEWER, 'GET', '/api/books/ledger/openings')).json;
    const row = list.accounts.find((a: { accountId: string }) => a.accountId === bank);
    const before = ledger.opening(bank)!;
    expect(row).toMatchObject({ title: '普通預金', onDate: before.onDate, amountYen: before.amountYen, version: before.version, active: true });
    expect(row.firstTxDate).toBe(ledger.txs('voided=0 AND (account_id=? OR to_account_id=?)', bank, bank)[0]!.date);
    const url = `/api/books/ledger/openings/${bank}`;
    // Changing one that is there needs a reason.
    const blank = await call(EDITOR, 'PUT', url, { expectedVersion: before.version, onDate: before.onDate, amountYen: before.amountYen + 1_000, reason: '  ' });
    expect(blank.status).toBe(422);
    expect(blank.json.message).toContain('理由');
    // A version someone else already replaced.
    expect((await call(EDITOR, 'PUT', url, { expectedVersion: before.version + 5, onDate: before.onDate, amountYen: 1, reason: '試験' })).status).toBe(409);
    // A day after the account's first transaction.
    const late = await call(EDITOR, 'PUT', url, { expectedVersion: before.version, onDate: '2026-12-01', amountYen: 1, reason: '試験' });
    expect(late.status).toBe(422);
    expect(late.json.message).toContain('期首');
    const ok = await call(EDITOR, 'PUT', url, { expectedVersion: before.version, onDate: before.onDate, amountYen: before.amountYen + 1_000, reason: '通帳と照らして直した（合成）' });
    expect(ok.status).toBe(200);
    const now = ok.json.accounts.find((a: { accountId: string }) => a.accountId === bank);
    expect(now).toMatchObject({ amountYen: before.amountYen + 1_000, version: before.version + 1 });
    expect(now.history[0]).toMatchObject({ reason: '通帳と照らして直した（合成）' });
    expect(now.history[0].text).toContain('直しました');
    expect(ledger.opening(bank)!.amountYen).toBe(before.amountYen + 1_000);
    // A new money account: the first 期首 needs no reason, and can be below zero (never refused).
    const fresh = books.createAccount({ name: '普通預金', sub: '合成の口座', kind: 'asset', group: '現金・預金', money: true, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
    const first = await call(EDITOR, 'PUT', `/api/books/ledger/openings/${fresh}`, { expectedVersion: 0, onDate: '2026-04-01', amountYen: -300, reason: '' });
    expect(first.status).toBe(200);
    expect(first.json.accounts.find((a: { accountId: string }) => a.accountId === fresh)).toMatchObject({ onDate: '2026-04-01', amountYen: -300, version: 1, firstTxDate: null });
    // Not a money account.
    expect((await call(EDITOR, 'PUT', `/api/books/ledger/openings/${idOf(books, '会議費')}`, { expectedVersion: 0, onDate: '2026-01-01', amountYen: 1, reason: '' })).status).toBe(422);
  });

  it('closes the books through a day with a reason; nothing on or before it is written until it is opened again', async () => {
    const { books, call } = await demoApp();
    const ledger = LedgerStore.of(books);
    const bank = idOf(books, '普通預金');
    const cash = idOf(books, '現金');
    const url = '/api/books/ledger/closed-through';
    expect((await call(EDITOR, 'PUT', url, { closedThrough: '2026-08-31', expected: null, reason: '' })).status).toBe(422);
    // What the person saw was not the day kept: someone else changed it.
    expect((await call(EDITOR, 'PUT', url, { closedThrough: '2026-08-31', expected: '2026-03-31', reason: '試験' })).status).toBe(409);
    const closed = await call(EDITOR, 'PUT', url, { closedThrough: '2026-08-31', expected: null, reason: '8 月までを締める（合成）' });
    expect(closed.status).toBe(200);
    expect(closed.json.closedThrough).toBe('2026-08-31');
    expect(closed.json.closedHistory[0]).toMatchObject({ text: '2026-08-31 まで締めました', reason: '8 月までを締める（合成）' });
    expect((await call(VIEWER, 'GET', '/api/books/ledger/report?fiscalYear=2026&asOf=2026-09-30')).json.closedThrough).toBe('2026-08-31');
    // A 期首 on or before the day is refused…
    const o = ledger.opening(cash)!;
    const refused = await call(EDITOR, 'PUT', `/api/books/ledger/openings/${cash}`, { expectedVersion: o.version, onDate: o.onDate, amountYen: o.amountYen + 1, reason: '試験' });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('締め');
    expect(ledger.opening(cash)!.amountYen).toBe(o.amountYen);
    // …and so is every other write of a day in the closed period (the entry screens use the same write functions).
    const input = { kind: 'expense' as const, date: '2026-08-10', accrualDate: '2026-08-10', amountYen: 500, accountId: bank, toAccountId: null, categoryId: idOf(books, '雑費'), toCategoryId: null, counterparty: '合成商店', memo: '', department: '', source: 'manual' as const, sourceRef: null };
    expect(() => createTx(ledger, input, { ...W, by: 'manual' })).toThrowError(LedgerRefused);
    expect(() => createTx(ledger, input, { ...W, by: 'manual' })).toThrow('closed_period');
    // After the day it is written.
    expect(createTx(ledger, { ...input, date: '2026-09-02', accrualDate: '2026-09-02' }, { ...W, by: 'manual' }).voided).toBe(false);
    // Opened again (with a reason), the closed days take writes again.
    const opened = await call(EDITOR, 'PUT', url, { closedThrough: null, expected: '2026-08-31', reason: '直すために外す（合成）' });
    expect(opened.status).toBe(200);
    expect(opened.json.closedThrough).toBeNull();
    expect(opened.json.closedHistory[0].text).toBe('締めを外しました（前は 2026-08-31 まで）');
    expect(createTx(ledger, input, { ...W, by: 'manual' }).date).toBe('2026-08-10');
  });
});
