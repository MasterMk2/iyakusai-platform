import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, moneyBalance, setClosedThrough } from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 現金出納帳・金庫 (担当 B): the routes under /api/books/ledger/cash on the demo's books after the switch (版 '2').
// The order of the checks (the switch 404, the permission 403, the version 409), a movement written as a transaction
// of the book at once (source 'cash'), the second person's check from the line on (a setting; the line of the time
// is kept), not by the person who put it in, a sending back and a withdrawal (the transaction is withdrawn with the
// reason), and a count of the safe against moneyBalance with the reason of a difference. Synthetic names and amounts
// only; the demo's personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: a member without either).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const TODAY = '2026-10-01';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-b-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string, sub = '') => {
  const a = books.accounts().find((x) => x.name === name && x.sub === sub);
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

let tokens = 0;
const newToken = () => `cash-test-token-${String(++tokens).padStart(6, '0')}`;

async function demoApp(opts: { version?: '1' | '2'; on?: boolean } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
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
  const switchOn = async () => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    const res = await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'cash', enabled: true });
    expect(res.status).toBe(200);
  };
  if (opts.on !== false) await switchOn();
  const cash = idOf(books, '現金');
  const bank = idOf(books, '普通預金');
  const ledger = LedgerStore.of(books);
  const balance = (accountId = cash, day = TODAY) => moneyBalance(ledger, accountId, day);
  const entry = (persona: string, e: Record<string, unknown>, clientToken = newToken()) =>
    call(persona, 'POST', '/api/books/ledger/cash/entries', {
      clientToken,
      entry: { kind: 'income', date: TODAY, accountId: cash, toAccountId: null, categoryId: idOf(books, '雑収入'), counterparty: '合成の相手先', memo: '合成の摘要', department: '', witnessId: null, ...e },
    });
  return { books, ledger, call, switchOn, cash, bank, balance, entry };
}

describe('the order of the checks', () => {
  it('answers 404 while the part is off, 403 without the permission, 409 before the switch', async () => {
    const off = await demoApp({ on: false });
    expect((await off.call(VIEWER, 'GET', '/api/books/ledger/cash')).status).toBe(404);
    expect((await off.entry(EDITOR, { amountYen: 1_000 })).status).toBe(404);
    expect((await off.call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 1, settings: { checkYen: 1, accountIds: [off.cash] } })).status).toBe(404);
    // The switch's own list says it is there and off.
    expect((await off.call(VIEWER, 'GET', '/api/books/me')).json.features).toMatchObject({ cash: false });
    await off.switchOn();
    expect((await off.call(MEMBER, 'GET', '/api/books/ledger/cash')).status).toBe(403);
    expect((await off.entry(VIEWER, { amountYen: 1_000 })).status).toBe(403);
    expect((await off.call(VIEWER, 'POST', '/api/books/ledger/cash/counts', { clientToken: newToken(), count: { accountId: off.cash, countedOn: TODAY, countedYen: 1, denominations: null, witnessId: null, reason: '' } })).status).toBe(403);
    expect((await off.call(VIEWER, 'GET', '/api/books/ledger/cash')).status).toBe(200);
    await app!.close();
    app = null;

    const before = await demoApp({ version: '1' });
    const read = await before.call(VIEWER, 'GET', '/api/books/ledger/cash');
    expect(read.status).toBe(409);
    expect(read.json.message).toContain('まだ単式に切り替わっていません');
    expect((await before.entry(EDITOR, { amountYen: 1_000 })).status).toBe(409);
    expect((await before.call(EDITOR, 'POST', '/api/books/ledger/cash/counts', { clientToken: newToken(), count: { accountId: before.cash, countedOn: TODAY, countedYen: 1, denominations: null, witnessId: null, reason: 'x' } })).status).toBe(409);
    expect((await before.call(VIEWER, 'GET', `/api/books/ledger/cash/balance?accountId=${before.cash}&date=${TODAY}`)).status).toBe(409);
    expect(Number((before.books.db.prepare('SELECT count(*) AS n FROM cash_entries').get() as { n: number }).n)).toBe(0);
    expect(Number((before.books.db.prepare('SELECT count(*) AS n FROM ledger_tx').get() as { n: number }).n)).toBe(0);
  });
});

describe('a movement of cash', () => {
  it('is a transaction of the book at once, once for the same sending, with who put it in', async () => {
    const { call, entry, ledger, balance, books } = await demoApp();
    const start = balance();
    const token = newToken();
    const res = await entry(EDITOR, { amountYen: 99_999, counterparty: '合成の販売', memo: '模擬店の売上' }, token);
    expect(res.status).toBe(201);
    const e = res.json.entry;
    expect(e).toMatchObject({ state: 'recorded', needsCheck: false, checkYen: 100_000, amountYen: 99_999, enteredById: EDITOR, kind: 'income', categoryTitle: '雑収入' });
    const tx = ledger.tx(e.txId)!;
    expect(tx).toMatchObject({ source: 'cash', sourceRef: e.id, kind: 'income', amountYen: 99_999, date: TODAY, accrualDate: TODAY, createdBy: EDITOR, voided: false });
    expect(e.number).toBe(tx.number);
    expect(balance()).toBe(start + 99_999);
    // The same sending again: the first one, nothing more.
    const again = await entry(EDITOR, { amountYen: 99_999 }, token);
    expect(again.status).toBe(200);
    expect(again.json.entry.id).toBe(e.id);
    expect(balance()).toBe(start + 99_999);
    expect(Number((books.db.prepare("SELECT count(*) AS n FROM ledger_tx WHERE source='cash'").get() as { n: number }).n)).toBe(1);
    // An expense from the safe; the screen lists both, the newest first.
    const out = await entry(EDITOR, { kind: 'expense', amountYen: 1_200, categoryId: idOf(books, '消耗品費'), counterparty: '合成文具店', memo: '養生テープ', department: '当日運営課' });
    expect(out.status).toBe(201);
    expect(balance()).toBe(start + 99_999 - 1_200);
    const screen = await call(VIEWER, 'GET', '/api/books/ledger/cash?fiscalYear=2026');
    expect(screen.status).toBe(200);
    expect(screen.json.entries.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([e.id, out.json.entry.id]));
    expect(screen.json.cashAccounts).toEqual([expect.objectContaining({ title: '現金', balanceYen: balance() })]);
    expect(screen.json.settings).toMatchObject({ checkYen: 100_000, accountIds: null, version: 1 });
    expect(screen.json.witnesses.map((p: { id: string }) => p.id).sort()).toEqual([EDITOR, VIEWER].sort());
    expect(screen.json.me).toEqual({ id: VIEWER, canEdit: false });
    // The book's own 出納帳 (P1-5) shows the movement on the day it was put in, from the source 現金.
    const book = await call(VIEWER, 'GET', `/api/books/ledger/cashbook?fiscalYear=2026&accountId=${tx.accountId}`);
    expect(book.json.rows.some((r: { txId: string; sourceLabel: string }) => r.txId === tx.id && r.sourceLabel === '現金')).toBe(true);
  });

  it('refuses a day to come, an account that is not cash, a move to the same account, and other input errors', async () => {
    const { entry, cash, bank, balance } = await demoApp();
    const start = balance();
    const future = await entry(EDITOR, { amountYen: 1_000, date: '2026-10-02' });
    expect([future.status, future.json.details?.field]).toEqual([422, 'date']);
    const notCash = await entry(EDITOR, { amountYen: 1_000, accountId: bank });
    expect([notCash.status, notCash.json.details?.field]).toEqual([422, 'accountId']);
    const same = await entry(EDITOR, { kind: 'move', amountYen: 1_000, accountId: cash, toAccountId: cash, categoryId: null });
    expect([same.status, same.json.details?.field]).toEqual([422, 'toAccountId']);
    const noCategory = await entry(EDITOR, { amountYen: 1_000, categoryId: null });
    expect([noCategory.status, noCategory.json.details?.field]).toEqual([422, 'categoryId']);
    const zero = await entry(EDITOR, { amountYen: 0 });
    expect([zero.status, zero.json.details?.field]).toEqual([422, 'amountYen']);
    // A money account as the 科目 is refused by the book's write (the same words as the other screens).
    expect((await entry(EDITOR, { amountYen: 1_000, categoryId: bank })).status).toBe(422);
    // To the bank and back: a move from or to the safe.
    const deposit = await entry(EDITOR, { kind: 'move', amountYen: 10_000, accountId: cash, toAccountId: bank, categoryId: null, memo: '預け入れ' });
    expect(deposit.status).toBe(201);
    expect(deposit.json.entry).toMatchObject({ kind: 'move', accountTitle: '現金', toAccountTitle: '普通預金' });
    expect(balance()).toBe(start - 10_000);
  });
});

describe('the second person’s check', () => {
  it('waits from the line on for the person who watched, not the person who put it in', async () => {
    const { call, entry, ledger, balance, books } = await demoApp();
    const start = balance();
    // Under the line (99,999): no one has to watch. On the line (100,000): someone must, and not oneself.
    const noWitness = await entry(EDITOR, { amountYen: 100_000 });
    expect([noWitness.status, noWitness.json.details?.field]).toEqual([422, 'witnessId']);
    expect(noWitness.json.message).toContain('100,000円以上');
    const self = await entry(EDITOR, { amountYen: 100_000, witnessId: EDITOR });
    expect([self.status, self.json.details?.field]).toEqual([422, 'witnessId']);
    const cannotSee = await entry(EDITOR, { amountYen: 100_000, witnessId: MEMBER });
    expect([cannotSee.status, cannotSee.json.details?.field]).toEqual([422, 'witnessId']);
    expect(balance()).toBe(start);

    const res = await entry(EDITOR, { amountYen: 100_000, witnessId: VIEWER, counterparty: '合成協賛会', memo: '協賛金を現金で' });
    expect(res.status).toBe(201);
    const e = res.json.entry;
    expect(e).toMatchObject({ state: 'pending', needsCheck: true, witnessId: VIEWER, canConfirm: false });
    // The money is in the book from the moment it was put in (the safe has it), marked 確認待ち here.
    expect(ledger.tx(e.txId)).toMatchObject({ voided: false, amountYen: 100_000 });
    expect(balance()).toBe(start + 100_000);
    const summary = await call(VIEWER, 'GET', '/api/books/summary?fiscalYear=2026');
    expect(summary.json.sectionCounts.cash).toBe(1);
    const seen = await call(VIEWER, 'GET', '/api/books/ledger/cash');
    expect(seen.json.pending).toEqual([expect.objectContaining({ id: e.id, canConfirm: true, canVoid: false })]);

    // The person who put it in cannot check it (本人以外の確認), nor can anyone but the person named.
    const own = await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version });
    expect(own.status).toBe(403);
    expect(own.json.message).toContain('自分で入れた出し入れ');
    expect((await call(MEMBER, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version })).status).toBe(403);
    expect((await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version + 1 })).status).toBe(409);
    const ok = await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version });
    expect(ok.status).toBe(200);
    expect(ok.json.entry).toMatchObject({ state: 'confirmed', checkedByName: '閲覧担当B', canConfirm: false });
    expect((await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: ok.json.entry.version })).status).toBe(409);
    expect((await call(VIEWER, 'GET', '/api/books/summary?fiscalYear=2026')).json.sectionCounts.cash).toBe(0);
    // The check wrote nothing in the book; the history says who did what.
    expect(ledger.tx(e.txId)!.version).toBe(1);
    const actions = (books.db.prepare("SELECT action, actor_id FROM history WHERE subject='cash' AND subject_id=? ORDER BY id").all(e.id) as { action: string; actor_id: string }[]).map((h) => `${h.action}:${h.actor_id}`);
    expect(actions).toEqual([`cash_entered:${EDITOR}`, `cash_confirmed:${VIEWER}`]);
  });

  it('takes the line from the settings, and keeps the line of the time on each movement', async () => {
    const { call, entry, cash } = await demoApp();
    const before = await entry(EDITOR, { amountYen: 60_000 });
    expect(before.json.entry).toMatchObject({ state: 'recorded', checkYen: 100_000 });
    // Only 会計の確定 changes the settings, with the version it read.
    expect((await call(VIEWER, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 1, settings: { checkYen: 50_000, accountIds: [cash] } })).status).toBe(403);
    const bad = await call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 1, settings: { checkYen: 0, accountIds: [cash] } });
    expect([bad.status, bad.json.details?.field]).toEqual([422, 'checkYen']);
    const set = await call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 1, settings: { checkYen: 50_000, accountIds: [cash] } });
    expect(set.status).toBe(200);
    expect(set.json.settings).toEqual({ checkYen: 50_000, accountIds: [cash], version: 2 });
    expect((await call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 1, settings: { checkYen: 70_000, accountIds: [cash] } })).status).toBe(409);
    // From now on 50,000 needs a check; 49,999 does not; the movement of before keeps its line.
    expect((await entry(EDITOR, { amountYen: 49_999 })).json.entry).toMatchObject({ state: 'recorded', checkYen: 50_000 });
    expect((await entry(EDITOR, { amountYen: 50_000 })).json.details?.field).toBe('witnessId');
    expect((await entry(EDITOR, { amountYen: 50_000, witnessId: VIEWER })).json.entry).toMatchObject({ state: 'pending', checkYen: 50_000 });
    const list = (await call(VIEWER, 'GET', '/api/books/ledger/cash')).json.entries as { id: string; state: string; checkYen: number }[];
    expect(list.find((x) => x.id === before.json.entry.id)).toMatchObject({ state: 'recorded', checkYen: 100_000 });
  });

  it('is sent back by the person who watched, with a reason: the transaction is withdrawn', async () => {
    const { call, entry, ledger, balance } = await demoApp();
    const start = balance();
    const e = (await entry(EDITOR, { amountYen: 120_000, witnessId: VIEWER })).json.entry;
    expect(balance()).toBe(start + 120_000);
    const noReason = await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/return`, { expectedVersion: e.version, reason: ' ' });
    expect([noReason.status, noReason.json.details?.field]).toEqual([422, 'reason']);
    expect((await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${e.id}/return`, { expectedVersion: e.version, reason: '本人' })).status).toBe(403);
    const back = await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/return`, { expectedVersion: e.version, reason: '金額が違う（合成）' });
    expect(back.status).toBe(200);
    expect(back.json.entry).toMatchObject({ state: 'returned', voidReason: '金額が違う（合成）', voidedByName: '閲覧担当B' });
    expect(ledger.tx(e.txId)).toMatchObject({ voided: true, voidReason: '金額が違う（合成）', voidedBy: VIEWER });
    expect(balance()).toBe(start);
    expect((await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: back.json.entry.version })).status).toBe(409);
  });

  it('is checked even after the period is closed: the check writes nothing in the book', async () => {
    const { call, entry, ledger } = await demoApp();
    const e = (await entry(EDITOR, { amountYen: 150_000, witnessId: VIEWER, date: '2026-09-30' })).json.entry;
    setClosedThrough(ledger, '2026-09-30', '月の締め（合成）', { actor: EDITOR, now: T0 });
    const ok = await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version });
    expect(ok.status).toBe(200);
    expect(ok.json.entry.state).toBe('confirmed');
    // A movement in the closed period cannot be put in (the book refuses, with its words).
    const closed = await entry(EDITOR, { amountYen: 1_000, date: '2026-09-15' });
    expect(closed.status).toBe(409);
    expect(closed.json.message).toContain('締めた期間');
  });
});

describe('withdrawing a movement', () => {
  it('is for 会計の確定, with a reason; the transaction stays in the book, marked', async () => {
    const { call, entry, ledger, balance, books } = await demoApp();
    const start = balance();
    const e = (await entry(EDITOR, { kind: 'expense', amountYen: 3_000, categoryId: idOf(books, '消耗品費') })).json.entry;
    expect(balance()).toBe(start - 3_000);
    expect((await call(VIEWER, 'POST', `/api/books/ledger/cash/entries/${e.id}/void`, { expectedVersion: e.version, reason: '打ち間違い' })).status).toBe(403);
    const noReason = await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${e.id}/void`, { expectedVersion: e.version, reason: '' });
    expect([noReason.status, noReason.json.details?.field]).toEqual([422, 'reason']);
    expect((await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${e.id}/void`, { expectedVersion: e.version + 1, reason: '打ち間違い' })).status).toBe(409);
    const done = await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${e.id}/void`, { expectedVersion: e.version, reason: '打ち間違い（合成）' });
    expect(done.status).toBe(200);
    expect(done.json.entry).toMatchObject({ state: 'voided', voidReason: '打ち間違い（合成）', canVoid: false });
    expect(ledger.tx(e.txId)).toMatchObject({ voided: true, voidReason: '打ち間違い（合成）', voidedBy: EDITOR });
    expect(balance()).toBe(start);
    expect((await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${e.id}/void`, { expectedVersion: done.json.entry.version, reason: 'もう一度' })).status).toBe(409);
    // A movement waiting for its check can be withdrawn too (put in by mistake, the wrong person named).
    const w = (await entry(EDITOR, { amountYen: 200_000, witnessId: VIEWER })).json.entry;
    const gone = await call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${w.id}/void`, { expectedVersion: w.version, reason: '立ち会った人の選び間違い' });
    expect(gone.json.entry.state).toBe('voided');
    expect((await call(VIEWER, 'GET', '/api/books/summary?fiscalYear=2026')).json.sectionCounts.cash).toBe(0);
    // Only this section changes its transactions (the book's own entry screen cannot withdraw them).
    expect(ledger.tx(e.txId)!.source).toBe('cash');
  });
});

describe('more than one cash account', () => {
  it('lets each be chosen, moves between them, and keeps the bank out unless chosen', async () => {
    const { call, entry, books, cash, bank, balance } = await demoApp();
    const change = books.insertAccount({ name: '現金', sub: '釣り銭', kind: 'asset', group: '現金・預金', money: true, label: '', taxClass: '対象外', active: true }, EDITOR, T0).id;
    // Without a choice, the money accounts named 現金 are cash (both); the bank is not.
    const screen = await call(VIEWER, 'GET', '/api/books/ledger/cash');
    expect(screen.json.cashAccounts.map((a: { accountId: string }) => a.accountId).sort()).toEqual([cash, change].sort());
    const move = await entry(EDITOR, { kind: 'move', amountYen: 30_000, accountId: cash, toAccountId: change, categoryId: null, memo: '当日の釣り銭' });
    expect(move.status).toBe(201);
    expect(balance(change)).toBe(30_000);
    expect((await entry(EDITOR, { amountYen: 500, accountId: change })).status).toBe(201);
    // Choosing only 釣り銭 as cash: the safe is then like the bank (a move between the two is not the cash's).
    const set = await call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 1, settings: { checkYen: 100_000, accountIds: [change] } });
    expect(set.status).toBe(200);
    const notCash = await entry(EDITOR, { kind: 'move', amountYen: 1_000, accountId: cash, toAccountId: bank, categoryId: null });
    expect([notCash.status, notCash.json.details?.field]).toEqual([422, 'toAccountId']);
    // The settings take money accounts only.
    const wrong = await call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 2, settings: { checkYen: 100_000, accountIds: [idOf(books, '消耗品費')] } });
    expect([wrong.status, wrong.json.details?.field]).toEqual([422, 'accountIds']);
  });
});

describe('counting the safe (実査)', () => {
  it('compares the pieces with the book’s balance of the day, and asks the reason of a difference', async () => {
    const { call, cash, bank, balance } = await demoApp();
    const book = balance();
    const count = (persona: string, c: Record<string, unknown>, clientToken = newToken()) =>
      call(persona, 'POST', '/api/books/ledger/cash/counts', { clientToken, count: { accountId: cash, countedOn: TODAY, denominations: null, countedYen: 0, witnessId: null, reason: '', ...c } });
    const at = await call(VIEWER, 'GET', `/api/books/ledger/cash/balance?accountId=${cash}&date=${TODAY}`);
    expect(at.json).toEqual({ accountId: cash, date: TODAY, bookYen: book, pendingCount: 0 });

    // The pieces add up to 1,000 yen less than the book: refused without a reason, kept with it.
    const tenThousands = Math.floor((book - 1_000) / 10_000);
    const rest = book - 1_000 - tenThousands * 10_000;
    const pieces = { '10000': tenThousands, '1': rest };
    const short = await count(EDITOR, { denominations: pieces });
    expect([short.status, short.json.details?.field]).toEqual([422, 'reason']);
    expect(short.json.message).toContain('1,000円 違います');
    const token = newToken();
    const kept = await count(EDITOR, { denominations: { ...pieces, '500': 0 }, witnessId: VIEWER, reason: '原因を調べる（合成）' }, token);
    expect(kept.status).toBe(201);
    expect(kept.json.count).toMatchObject({ countedYen: book - 1_000, bookYen: book, differenceYen: -1_000, reason: '原因を調べる（合成）', countedByName: '編集担当C', witnessName: '閲覧担当B', denominations: pieces });
    expect((await count(EDITOR, { countedYen: 1 }, token)).json.count.id).toBe(kept.json.count.id);
    // The same as the book: no reason needed.
    const even = await count(EDITOR, { countedYen: book });
    expect(even.status).toBe(201);
    expect(even.json.count.differenceYen).toBe(0);
    // A day to come, the bank, a piece that is not money, a witness who is oneself: refused.
    expect((await count(EDITOR, { countedYen: book, countedOn: '2026-10-02' })).json.details?.field).toBe('countedOn');
    expect((await count(EDITOR, { countedYen: 1, accountId: bank, reason: 'x' })).json.details?.field).toBe('accountId');
    expect((await count(EDITOR, { denominations: { '3000': 1 }, reason: 'x' })).json.details?.field).toBe('denominations');
    expect((await count(EDITOR, { countedYen: book, witnessId: EDITOR })).json.details?.field).toBe('witnessId');
    // The year's counts, the newest first; a count of an earlier day takes the balance of that day.
    const earlier = await count(EDITOR, { countedOn: '2026-07-14', countedYen: balance(cash, '2026-07-14') });
    expect(earlier.json.count.differenceYen).toBe(0);
    const list = (await call(VIEWER, 'GET', '/api/books/ledger/cash?fiscalYear=2026')).json.counts as { id: string }[];
    expect(list.map((c) => c.id)).toEqual([even.json.count.id, kept.json.count.id, earlier.json.count.id]);
  });

  it('says how many movements on the account still wait for their check', async () => {
    const { call, entry, cash } = await demoApp();
    await entry(EDITOR, { amountYen: 100_000, witnessId: VIEWER });
    await entry(EDITOR, { amountYen: 100_000, witnessId: VIEWER, date: '2026-09-01' });
    expect((await call(VIEWER, 'GET', `/api/books/ledger/cash/balance?accountId=${cash}&date=${TODAY}`)).json.pendingCount).toBe(2);
    expect((await call(VIEWER, 'GET', `/api/books/ledger/cash/balance?accountId=${cash}&date=2026-09-15`)).json.pendingCount).toBe(1);
  });
});
