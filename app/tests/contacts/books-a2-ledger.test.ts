import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { setBookVersion } from '../../src/server/books/ledger/mode.js';
import { balanceSheet, categoryTotals, openAt, txList, yearCheck } from '../../src/server/books/ledger/read.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 立替精算 in the single-entry book (版 '2', 2026-12-04, 担当 A-2): an approval puts the claim on the list of 未払 (no
// transaction), a payment back makes one 支出 (発生日 = the day spent, 日付 = the day paid back), and taking either back
// needs a reason and withdraws that item or transaction. Version '1' keeps the double-entry journals (books-http and the
// e2e are unchanged). Synthetic names and amounts only; the demo's personas.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
/** January of the next year: a claim of December 2026 is paid back after the year end. */
const NOW = '2027-01-20T00:00:00.000Z';
const EDITOR = 'u-editor-c';
const MEMBER = 'u-viewer-b';
const OLD = ['journals', 'lines'];

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-a2-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const countsOf = (books: BooksStore, tables: string[]) =>
  Object.fromEntries(tables.map((t) => [t, Number((books.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n)]));

async function demoApp(version: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW)!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  if (version === '2') setBookVersion(books, '2', '試験の切り替え', { actor: EDITOR, now: NOW });
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(NOW) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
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
  const accounts = (await call(EDITOR, 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
  const id = (name: string) => accounts.find((a) => a.name === name)!.id;
  let token = 0;
  const file = async (persona: string, claim: Record<string, unknown>) => {
    token += 1;
    const res = await call(persona, 'POST', '/api/books/claims', { clientToken: `synthetic-a2-token-${String(token).padStart(4, '0')}`, claim: { department: '', accountId: null, preapproval: '', payee: '合成商店', ...claim } });
    expect(res.status).toBe(201);
    return res.json.claim as { id: string; version: number; number: string; fiscalYear: number };
  };
  const claimOf = async (claimId: string) => (await call(EDITOR, 'GET', `/api/books/claims/${claimId}`)).json as { claim: { state: string; version: number }; history: { text: string }[] };
  return { books, ledger: LedgerStore.of(books), call, id, file, claimOf };
}

describe('books a-2: 立替精算 in the single-entry book', () => {
  it('owes a December claim at the year end and spends it once, in 2026, when it is paid back in January', async () => {
    const { books, ledger, call, id, file, claimOf } = await demoApp();
    const before = countsOf(books, OLD);
    const claim = await file(MEMBER, { spentOn: '2026-12-20', amountYen: 4_800, purpose: '合成の養生テープ' });
    expect(claim.fiscalYear).toBe(2026);

    const approved = await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: id('消耗品費') });
    expect(approved.status).toBe(200);
    expect(approved.json.claim.state).toBe('approved');
    // On the list of 未払, no transaction yet; counted in 2026 by its 発生日.
    const item = claimsStore(books).owedItem(claim.id)!;
    expect(item).toMatchObject({ kind: 'payable', owner: 'claim', ownerRef: claim.id, accrualDate: '2026-12-20', amountYen: 4_800, openYen: 4_800, categoryId: id('消耗品費'), fiscalYear: 2026 });
    expect(txList(ledger, { source: 'claim' })).toEqual([]);
    const supplies = () => categoryTotals(ledger, 2026).find((c) => c.categoryId === id('消耗品費'))!;
    expect(supplies()).toMatchObject({ fromTxYen: 0, fromItemsYen: 4_800, actualYen: 4_800 });
    // The sum owed on the claims' screen is the rest of the claims on the list of 未払.
    const owedOnList = () => openAt(ledger, '2099-12-31', { owner: 'claim' }).reduce((s, r) => s + r.openYen, 0);
    expect((await call(EDITOR, 'GET', '/api/books/summary?fiscalYear=2026')).json.owedYen).toBe(owedOnList());

    const paid = await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2027-01-15', moneyAccountId: id('普通預金'), claims: [{ id: claim.id, expectedVersion: approved.json.claim.version }] });
    expect(paid.status).toBe(200);
    expect(paid.json.claims[0].state).toBe('paid');
    const [tx] = txList(ledger, { source: 'claim' });
    expect(tx).toMatchObject({ kind: 'expense', date: '2027-01-15', accrualDate: '2026-12-20', amountYen: 4_800, accountId: id('普通預金'), categoryId: id('消耗品費'), source: 'claim', sourceRef: `${claim.id}:payment`, itemId: item.id, fiscalYear: 2026 });
    expect(tx!.number).toMatch(/^T-2026-\d{6}$/);
    // Once in 2026 (now from the transaction), nothing in 2027; owed at 12/31, not at 1/15.
    expect(supplies()).toMatchObject({ fromTxYen: 4_800, fromItemsYen: 0, actualYen: 4_800 });
    expect(categoryTotals(ledger, 2027).find((c) => c.categoryId === id('消耗品費'))?.actualYen ?? 0).toBe(0);
    expect(openAt(ledger, '2026-12-31', { owner: 'claim' }).map((r) => r.openYen)).toEqual([4_800]);
    expect(balanceSheet(ledger, '2026-12-31').payableYen).toBeGreaterThanOrEqual(4_800);
    expect(openAt(ledger, '2027-01-15', { owner: 'claim' })).toEqual([]);
    expect(yearCheck(ledger, 2026).unexplainedYen).toBe(0);
    expect((await call(EDITOR, 'GET', '/api/books/summary?fiscalYear=2026')).json.owedYen).toBe(owedOnList());

    const history = (await claimOf(claim.id)).history.map((h) => h.text);
    expect(history.slice(0, 2)).toEqual([`返金しました（2027-01-15・${tx!.number}）`, '承認して返金待ち（未払）に載せました']);
    // The double-entry journals are not written.
    expect(countsOf(books, OLD)).toEqual(before);
  });

  it('takes a payment and an approval back with a reason only, and approves and pays again', async () => {
    const { books, ledger, call, id, file, claimOf } = await demoApp();
    const claim = await file(MEMBER, { spentOn: '2027-01-05', amountYen: 1_200, purpose: '合成の電池' });
    const approved = (await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: id('消耗品費') })).json.claim;
    const paid = (await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2027-01-10', moneyAccountId: id('現金'), claims: [{ id: claim.id, expectedVersion: approved.version }] })).json.claims[0];

    // A reason is required in the single-entry book.
    const blank = await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/unpay`, { expectedVersion: paid.version, note: '' });
    expect(blank.status).toBe(422);
    expect(blank.json.message).toContain('取り消しの理由');
    const unpaid = await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/unpay`, { expectedVersion: paid.version, note: '返金先を間違えた' });
    expect(unpaid.status).toBe(200);
    expect(unpaid.json.claim.state).toBe('approved');
    const [voided] = txList(ledger, { source: 'claim', includeVoided: true });
    expect(voided).toMatchObject({ voided: true, voidReason: '返金先を間違えた' });
    expect(claimsStore(books).owedItem(claim.id)).toMatchObject({ openYen: 1_200 });

    // Paid again from the bank (a new 支出), then taken back once more and the approval too.
    const again = await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2027-01-12', moneyAccountId: id('普通預金'), claims: [{ id: claim.id, expectedVersion: unpaid.json.claim.version }] });
    expect(again.status).toBe(200);
    expect(txList(ledger, { source: 'claim' }).map((t) => [t.date, t.accountId])).toEqual([['2027-01-12', id('普通預金')]]);
    const unpaid2 = (await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/unpay`, { expectedVersion: again.json.claims[0].version, note: '二重の確認' })).json.claim;
    expect((await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/unapprove`, { expectedVersion: unpaid2.version, note: '' })).status).toBe(422);
    const unapproved = await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/unapprove`, { expectedVersion: unpaid2.version, note: '科目を選び直す' });
    expect(unapproved.status).toBe(200);
    expect(unapproved.json.claim.state).toBe('submitted');
    expect(claimsStore(books).owedItem(claim.id)).toBeNull();

    // Approved again with another 科目: a new item.
    const re = await call(EDITOR, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: unapproved.json.claim.version, accountId: id('会議費') });
    expect(re.status).toBe(200);
    expect(claimsStore(books).owedItem(claim.id)).toMatchObject({ categoryId: id('会議費'), openYen: 1_200 });
    const texts = (await claimOf(claim.id)).history.map((h) => h.text);
    expect(texts).toContain('承認を取り消しました（科目を選び直す）');
    expect(texts).toContain('返金を取り消しました（返金先を間違えた）');
  });

  it('keeps the own-claim rule, refuses a claim owed before the switch, and fits the longest words', async () => {
    const { books, call, id, file } = await demoApp('1');
    // Approved in version '1' (a journal), then the switch: it has no item until it is moved (A-3).
    const old = await file(MEMBER, { spentOn: '2027-01-03', amountYen: 900, purpose: '合成の封筒' });
    const oldApproved = (await call(EDITOR, 'POST', `/api/books/claims/${old.id}/approve`, { expectedVersion: old.version, accountId: id('消耗品費') })).json.claim;
    expect(oldApproved.state).toBe('approved');
    setBookVersion(books, '2', '試験の切り替え', { actor: EDITOR, now: NOW });
    const notMoved = await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2027-01-10', moneyAccountId: id('現金'), claims: [{ id: old.id, expectedVersion: oldApproved.version }] });
    expect(notMoved.status).toBe(409);
    expect(notMoved.json.message).toContain('まだ新しい帳簿に移していません');
    expect((await call(EDITOR, 'POST', `/api/books/claims/${old.id}/unapprove`, { expectedVersion: oldApproved.version, note: '合成' })).status).toBe(409);

    // The accountant's own claim: approved and paid back by someone else only.
    const own = await file(EDITOR, { spentOn: '2027-01-04', amountYen: 700, purpose: '合成の付箋' });
    expect((await call(EDITOR, 'POST', `/api/books/claims/${own.id}/approve`, { expectedVersion: own.version, accountId: id('消耗品費') })).status).toBe(403);

    // The longest words a claim takes still go on the list and come back as a 支出.
    const long = await file(MEMBER, { spentOn: '2027-01-06', amountYen: 2_500, purpose: '合'.repeat(200), payee: '店'.repeat(60), department: '部'.repeat(40) });
    const approved = await call(EDITOR, 'POST', `/api/books/claims/${long.id}/approve`, { expectedVersion: long.version, accountId: id('消耗品費') });
    expect(approved.status).toBe(200);
    const paid = await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2027-01-10', moneyAccountId: id('現金'), claims: [{ id: long.id, expectedVersion: approved.json.claim.version }] });
    expect(paid.status).toBe(200);
    // Not a 科目 of spending: the single-entry book refuses it (422), the claim still waits.
    const other = await file(MEMBER, { spentOn: '2027-01-07', amountYen: 300, purpose: '合成のメモ帳' });
    expect((await call(EDITOR, 'POST', `/api/books/claims/${other.id}/approve`, { expectedVersion: other.version, accountId: id('協賛金') })).status).toBe(422);
    expect((await call(EDITOR, 'GET', `/api/books/claims/${other.id}`)).json.claim.state).toBe('submitted');
  });

  it('keeps the double-entry journals in version 1 and needs no 立替金 account in version 2', async () => {
    const one = await demoApp('1');
    const c1 = await one.file(MEMBER, { spentOn: '2027-01-08', amountYen: 600, purpose: '合成のクリップ' });
    const before = countsOf(one.books, OLD);
    const a1 = await one.call(EDITOR, 'POST', `/api/books/claims/${c1.id}/approve`, { expectedVersion: c1.version, accountId: one.id('消耗品費') });
    expect(a1.status).toBe(200);
    expect(countsOf(one.books, OLD).journals).toBe(before.journals! + 1);
    expect(claimsStore(one.books).owedItem(c1.id)).toBeNull();
    expect((await one.claimOf(c1.id)).history[0]!.text).toMatch(/^承認して帳簿に入れました（J-\d{6}）$/);
    // Taking back in version '1' keeps its default reason.
    expect((await one.call(EDITOR, 'POST', `/api/books/claims/${c1.id}/unapprove`, { expectedVersion: a1.json.claim.version, note: '' })).status).toBe(200);
    await app?.close();
    app = null;
    rmSync(path.join(dir, 'demo'), { recursive: true, force: true });

    const two = await demoApp('2');
    two.books.setSetting('claimAccountId', null);
    const c2 = await two.file(MEMBER, { spentOn: '2027-01-08', amountYen: 600, purpose: '合成のクリップ' });
    expect((await two.call(EDITOR, 'POST', `/api/books/claims/${c2.id}/approve`, { expectedVersion: c2.version, accountId: two.id('消耗品費') })).status).toBe(200);
  });
});
