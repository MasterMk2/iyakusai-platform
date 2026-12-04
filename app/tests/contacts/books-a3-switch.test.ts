import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaimInput } from '../../src/shared/books.js';
import { claimItemInput, claimsStore, type ClaimRow } from '../../src/server/books/claims/store.js';
import { claimsSwitchStep, planClaimsMove } from '../../src/server/books/claims/switch-step.js';
import { claimAccrualJournal, claimPaymentJournal } from '../../src/server/books/claims/views.js';
import { categoryTotals, openAt, txList, yearCheck } from '../../src/server/books/ledger/read.js';
import { LedgerRefused } from '../../src/server/books/ledger/refusals.js';
import { bookVersion, LedgerStore } from '../../src/server/books/ledger/store.js';
import { BOOKS_SWITCH_STEPS, conversionPreview, revertSwitch, switchToLedger } from '../../src/server/books/ledger/switch.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks, type DemoBooks } from '../../src/server/payments/demo.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 立替精算 moved to the single-entry book at the switch (A-3, 2026-12-04): approved claims become items on the list of
// 未払 and claims paid back become those items paid by a 支出, inside the switch's transaction (claims/switch-step.ts).
// The claims are made through the screens' own API in version '1' (approve, pay, take back, withdraw, turn down), the
// switch runs with the registered steps (BOOKS_SWITCH_STEPS), and the moved claims go on in version '2'.
// Synthetic names and amounts only; the demo's personas.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
/** The switch is made in December; the claims' payments back of January come after it. */
const DECEMBER = '2026-12-15T00:00:00.000Z';
const JANUARY = '2027-01-20T00:00:00.000Z';
const EDITOR = 'u-editor-c';
/** A second 会計の確定 (given in the test), who checks the first one's own claim. */
const EDITOR2 = 'u-editor-a';
const MEMBER = 'u-viewer-b';
const SWITCHER = 'u-switch-runner';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-a3-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const countOf = (books: BooksStore, table: string) => Number((books.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
const ledgerRows = (books: BooksStore) => ['ledger_tx', 'ledger_items', 'ledger_line_links', 'ledger_openings'].reduce((n, t) => n + countOf(books, t), 0);
const claimRows = (books: BooksStore) => books.db.prepare('SELECT * FROM claims ORDER BY id').all();
/** The old books' figure of an account in a year (debit positive), from the journals that are not voided. */
const oldFigure = (books: BooksStore, accountId: string, year: number) =>
  Number(
    (
      books.db
        .prepare(
          "SELECT COALESCE(SUM(CASE l.side WHEN 'debit' THEN l.amount_yen ELSE -l.amount_yen END),0) AS n FROM lines l JOIN journals j ON j.id=l.journal_id WHERE j.voided=0 AND l.account_id=? AND j.date BETWEEN ? AND ?",
        )
        .get(accountId, `${year}-01-01`, `${year}-12-31`) as { n: number }
    ).n,
  );

async function demoApp() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, DECEMBER)!;
  expect(demo).not.toBeNull();
  // A second accountant, so that the first one's own claim can be approved in version '1'.
  expect(demo.payments.setAccess(demo.payments.accessRevision(), { kind: 'user', id: EDITOR2 }, 'accounting.confirm', true, EDITOR, DECEMBER)).not.toBe('conflict');
  const books = demo.ledger;
  let base = Date.parse(DECEMBER);
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(base + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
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
  /** Files a claim and takes it through the version '1' steps given; gives back its id. */
  const claim = async (persona: string, input: { spentOn: string; amountYen: number; purpose: string }) => {
    token += 1;
    const res = await call(persona, 'POST', '/api/books/claims', { clientToken: `synthetic-a3-token-${String(token).padStart(4, '0')}`, claim: { department: '合成課', accountId: null, preapproval: '', payee: '合成商店', ...input } });
    expect(res.status).toBe(201);
    return res.json.claim as { id: string; version: number; number: string };
  };
  const step = async (persona: string, url: string, body: Record<string, unknown>, status = 200) => {
    const res = await call(persona, 'POST', url, body);
    expect(res.status, `${url} ${JSON.stringify(res.json)}`).toBe(status);
    return res.json;
  };
  const approve = async (claimId: string, version: number, account = '消耗品費', by = EDITOR) => (await step(by, `/api/books/claims/${claimId}/approve`, { expectedVersion: version, accountId: id(account) })).claim as { version: number };
  const pay = async (claimId: string, version: number, paidOn: string, money = '普通預金', by = EDITOR, status = 200) =>
    (await step(by, '/api/books/claims/pay', { paidOn, moneyAccountId: id(money), claims: [{ id: claimId, expectedVersion: version }] }, status)).claims?.[0] as { version: number; state: string };
  const version = async (claimId: string) => (await call(EDITOR, 'GET', `/api/books/claims/${claimId}`)).json.claim as { version: number; state: string };
  return { demo, books, call, id, claim, step, approve, pay, version, toJanuary: () => (base = Date.parse(JANUARY)) };
}

/** The claims of every state, made through the API in version '1'. */
async function claimsOfEveryState(t: Awaited<ReturnType<typeof demoApp>>) {
  const { claim, step, approve, pay, version } = t;
  // 確認待ち
  const waiting = await claim(MEMBER, { spentOn: '2026-12-01', amountYen: 700, purpose: '合成の付箋' });
  // 返金待ち: approved in December, paid back after the switch (in January)
  const owed = await claim(MEMBER, { spentOn: '2026-12-10', amountYen: 4_800, purpose: '合成の養生テープ' });
  await approve(owed.id, owed.version);
  // 返金済み: approved and paid back from the cash box
  const paid = await claim(MEMBER, { spentOn: '2026-11-20', amountYen: 2_300, purpose: '合成の電池' });
  const paidA = await approve(paid.id, paid.version, '会議費');
  await pay(paid.id, paidA.version, '2026-12-05', '現金');
  // 承認の取り消し: back to 確認待ち, nothing to move
  const unapproved = await claim(MEMBER, { spentOn: '2026-11-25', amountYen: 1_100, purpose: '合成の封筒' });
  const unA = await approve(unapproved.id, unapproved.version);
  await step(EDITOR, `/api/books/claims/${unapproved.id}/unapprove`, { expectedVersion: unA.version, note: '科目の選び直し' });
  // 返金の取り消し: back to 返金待ち (its first payment journal is voided)
  const unpaid = await claim(MEMBER, { spentOn: '2026-11-26', amountYen: 950, purpose: '合成のクリップ' });
  const upA = await approve(unpaid.id, unpaid.version);
  const upP = await pay(unpaid.id, upA.version, '2026-12-02');
  await step(EDITOR, `/api/books/claims/${unpaid.id}/unpay`, { expectedVersion: upP.version, note: '口座の選び間違い' });
  // 取り下げ and 差し戻し
  const withdrawn = await claim(MEMBER, { spentOn: '2026-11-27', amountYen: 400, purpose: '合成のメモ帳' });
  await step(MEMBER, `/api/books/claims/${withdrawn.id}/withdraw`, { expectedVersion: withdrawn.version });
  const rejected = await claim(MEMBER, { spentOn: '2026-11-28', amountYen: 600, purpose: '合成の画用紙' });
  await step(EDITOR, `/api/books/claims/${rejected.id}/reject`, { expectedVersion: rejected.version, note: '領収書がない' });
  // The first accountant's own claim, approved by the second one.
  const own = await claim(EDITOR, { spentOn: '2026-12-03', amountYen: 1_500, purpose: '合成のペン' });
  await approve(own.id, own.version, '消耗品費', EDITOR2);
  expect((await version(unpaid.id)).state).toBe('approved');
  expect((await version(unapproved.id)).state).toBe('submitted');
  return { waiting, owed, paid, unapproved, unpaid, withdrawn, rejected, own };
}

describe('books a-3: 立替精算 moved at the switch', () => {
  it('moves approved and paid claims into the single-entry book, the same money as the old journals', async () => {
    const t = await demoApp();
    const { books, id } = t;
    const c = await claimsOfEveryState(t);
    const claimsBefore = claimRows(books);
    const oldCounts = { journals: countOf(books, 'journals'), lines: countOf(books, 'lines') };

    // Without A-3's step the claims' journals stop the switch; with the registered steps nothing does.
    expect(conversionPreview(books, []).blockers.map((b) => b.key)).toEqual(['claims']);
    expect(BOOKS_SWITCH_STEPS.map((s) => [s.key, s.owner])).toContainEqual(['claims', 'A']);
    const p = conversionPreview(books);
    expect(p.claimJournals.length).toBeGreaterThan(0);
    expect(p.blockers).toEqual([]);
    expect(planClaimsMove(books).moves.map((m) => [m.claim.id, m.payment !== null])).toEqual([
      [c.owed.id, false],
      [c.paid.id, true],
      [c.unpaid.id, false],
      [c.own.id, false],
    ]);

    const r = switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: SWITCHER, now: DECEMBER });
    expect(r.steps).toContain('claims');
    expect(bookVersion(books)).toBe('2');
    const ledger = LedgerStore.of(books);

    // Each owed claim is the item an approval of version '2' makes; nothing for the others.
    const rowOf = (claimId: string) => claimsStore(books).claim(claimId) as ClaimRow;
    for (const x of [c.owed, c.paid, c.unpaid, c.own]) {
      const row = rowOf(x.id);
      expect(claimsStore(books).owedItem(x.id)).toMatchObject({ ...claimItemInput(row, row.account_id!), fiscalYear: 2026, voided: false });
    }
    for (const x of [c.waiting, c.unapproved, c.withdrawn, c.rejected]) expect(ledger.items({ owner: 'claim', includeVoided: true }).some((it) => it.ownerRef === x.id)).toBe(false);
    expect(claimsStore(books).owedItem(c.owed.id)).toMatchObject({ openYen: 4_800, categoryId: id('消耗品費'), accrualDate: '2026-12-10' });
    // The claim paid back: its item paid by one 支出 of its day and money account.
    const paidItem = claimsStore(books).owedItem(c.paid.id)!;
    expect(paidItem).toMatchObject({ openYen: 0, state: 'settled', categoryId: id('会議費') });
    expect(txList(ledger, { source: 'claim' })).toEqual([
      expect.objectContaining({ kind: 'expense', date: '2026-12-05', accrualDate: '2026-11-20', amountYen: 2_300, accountId: id('現金'), categoryId: id('会議費'), sourceRef: `${c.paid.id}:payment`, itemId: paidItem.id, fiscalYear: 2026 }),
    ]);
    // The claims, the old journals and their lines are as they were.
    expect(claimRows(books)).toEqual(claimsBefore);
    expect({ journals: countOf(books, 'journals'), lines: countOf(books, 'lines') }).toEqual(oldCounts);
    // The year's figures of each 科目 are the old books' (the approvals counted by their 発生日).
    for (const name of ['消耗品費', '会議費']) expect(categoryTotals(ledger, 2026).find((x) => x.categoryId === id(name))?.actualYen ?? 0).toBe(oldFigure(books, id(name), 2026));
    expect(yearCheck(ledger, 2026).unexplainedYen).toBe(0);
    expect(openAt(ledger, '2026-12-31', { owner: 'claim' }).reduce((s, x) => s + x.openYen, 0)).toBe(4_800 + 950 + 1_500);
  });

  it('goes back on the day with the claims as they were, and the same switch moves them again the same way', async () => {
    const t = await demoApp();
    const { books, step, version } = t;
    const c = await claimsOfEveryState(t);
    const claimsBefore = claimRows(books);
    const moved = (ledger: LedgerStore) => ({
      items: ledger.items({ owner: 'claim' }).map((it) => [it.ownerRef, it.amountYen, it.openYen, it.categoryId, it.accrualDate]).sort(),
      txs: txList(ledger, { source: 'claim' }).map((x) => [x.number, x.sourceRef, x.date, x.accountId, x.amountYen]),
    });
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: SWITCHER, now: DECEMBER });
    const first = moved(LedgerStore.of(books));
    expect(first.items).toHaveLength(4);

    revertSwitch(books, { reason: '合成の当日の戻し', actor: SWITCHER, now: DECEMBER });
    expect(bookVersion(books)).toBe('1');
    expect(ledgerRows(books)).toBe(0);
    expect(claimRows(books)).toEqual(claimsBefore);
    // Version '1' works on the claims as before (a payment back is a journal again)…
    const journals = countOf(books, 'journals');
    await step(EDITOR, `/api/books/claims/${c.paid.id}/unpay`, { expectedVersion: (await version(c.paid.id)).version, note: '合成の取り消し' });
    await t.pay(c.paid.id, (await version(c.paid.id)).version, '2026-12-05', '現金');
    expect(countOf(books, 'journals')).toBe(journals + 1);

    // …and the switch moves them again: the same items and the same transactions, numbers too.
    const again = conversionPreview(books);
    expect(again.blockers).toEqual([]);
    switchToLedger(books, { planHash: again.planHash, reason: '合成の切り替え（二度目）', actor: SWITCHER, now: DECEMBER });
    expect(moved(LedgerStore.of(books))).toEqual(first);
  });

  it.each(['unpay', 'unapprove'] as const)('refuses the way back on the day once a moved claim was taken back in version 2 (%s)', async (action) => {
    const t = await demoApp();
    const { books, step, version } = t;
    const c = await claimsOfEveryState(t);
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: SWITCHER, now: DECEMBER });
    // Taking back only withdraws a moved row (no new row): still something written after the switch.
    const target = action === 'unpay' ? c.paid.id : c.owed.id;
    await step(EDITOR, `/api/books/claims/${target}/${action}`, { expectedVersion: (await version(target)).version, note: '合成の取り消し' });
    try {
      revertSwitch(books, { reason: '合成の当日の戻し', actor: SWITCHER, now: DECEMBER });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerRefused);
      expect((err as LedgerRefused).reason).toBe('ledger_has_new');
    }
    expect(bookVersion(books)).toBe('2');
  });

  it('goes on with the moved claims in version 2: pay back, take a payment and an approval back, the own-claim rule', async () => {
    const t = await demoApp();
    const { books, call, id, step, pay, version } = t;
    const c = await claimsOfEveryState(t);
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: SWITCHER, now: DECEMBER });
    t.toJanuary();
    const ledger = LedgerStore.of(books);
    const supplies = () => categoryTotals(ledger, 2026).find((x) => x.categoryId === id('消耗品費'))!;
    const before2026 = supplies().actualYen;

    // A December claim moved as owed, paid back in January: a 支出 of 2026, once.
    const paid = await pay(c.owed.id, (await version(c.owed.id)).version, '2027-01-15');
    expect(paid.state).toBe('paid');
    expect(ledger.txBySource('claim', `${c.owed.id}:payment`)).toMatchObject({ kind: 'expense', date: '2027-01-15', accrualDate: '2026-12-10', amountYen: 4_800, fiscalYear: 2026, itemId: claimsStore(books).owedItem(c.owed.id)!.id });
    expect(supplies().actualYen).toBe(before2026);
    expect(categoryTotals(ledger, 2027).find((x) => x.categoryId === id('消耗品費'))?.actualYen ?? 0).toBe(0);
    expect(openAt(ledger, '2026-12-31', { owner: 'claim' }).map((x) => x.ownerRef)).toContain(c.owed.id);
    expect(openAt(ledger, '2027-01-15', { owner: 'claim' }).map((x) => x.ownerRef)).not.toContain(c.owed.id);

    // The claim paid back before the switch: its payment is taken back (with a reason) and made again.
    expect((await call(EDITOR, 'POST', `/api/books/claims/${c.paid.id}/unpay`, { expectedVersion: (await version(c.paid.id)).version, note: '' })).status).toBe(422);
    const unpaid = (await step(EDITOR, `/api/books/claims/${c.paid.id}/unpay`, { expectedVersion: (await version(c.paid.id)).version, note: '合成の返金の取り消し' })).claim;
    expect(unpaid.state).toBe('approved');
    expect(txList(ledger, { source: 'claim', includeVoided: true }).find((x) => x.sourceRef === `${c.paid.id}:payment`)).toMatchObject({ voided: true, voidReason: '合成の返金の取り消し' });
    expect(claimsStore(books).owedItem(c.paid.id)).toMatchObject({ openYen: 2_300 });
    await pay(c.paid.id, unpaid.version, '2027-01-16', '普通預金');
    expect(ledger.txBySource('claim', `${c.paid.id}:payment`)).toMatchObject({ date: '2027-01-16', accountId: id('普通預金'), voided: false });

    // The claim whose payment was taken back in version '1' (owed): its approval is taken back.
    const unapproved = (await step(EDITOR, `/api/books/claims/${c.unpaid.id}/unapprove`, { expectedVersion: (await version(c.unpaid.id)).version, note: '合成の承認の取り消し' })).claim;
    expect(unapproved.state).toBe('submitted');
    expect(claimsStore(books).owedItem(c.unpaid.id)).toBeNull();
    expect(ledger.items({ owner: 'claim', includeVoided: true }).find((it) => it.ownerRef === c.unpaid.id)).toMatchObject({ voided: true, voidReason: '合成の承認の取り消し' });

    // The accountant's own claim, moved: still paid back by someone else only.
    const own = (await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2027-01-15', moneyAccountId: id('現金'), claims: [{ id: c.own.id, expectedVersion: (await version(c.own.id)).version }] }));
    expect(own.status).toBe(403);
    await pay(c.own.id, (await version(c.own.id)).version, '2027-01-15', '現金', EDITOR2);
    expect(yearCheck(ledger, 2026).unexplainedYen).toBe(0);
    expect(yearCheck(ledger, 2027).unexplainedYen).toBe(0);
  });
});

describe('books a-3: what stops the move', () => {
  const NOW = DECEMBER;
  let demo: DemoBooks;
  let books: BooksStore;

  beforeEach(async () => {
    const seed = await seedState();
    demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW)!;
    books = demo.ledger;
  });
  afterEach(() => {
    for (const s of Object.values(demo)) s.close();
  });

  const acc = (name: string) => books.accounts().find((a) => a.name === name)!;
  let token = 0;
  /** A claim through the store (version '1'): approved with `account`, paid back on `paidOn` when given. */
  function v1Claim(input: Partial<ClaimInput> & { spentOn: string; amountYen: number }, account = '消耗品費', paidOn?: string, money = '現金'): ClaimRow {
    const store = claimsStore(books);
    token += 1;
    const year = Number(input.spentOn.slice(0, 4));
    let row = store.createClaim({ payee: '合成商店', purpose: '合成の品', department: '', accountId: null, preapproval: '', ...input }, year, { id: MEMBER, name: '合成 委員' }, `synthetic-a3-store-${String(token).padStart(4, '0')}`, NOW);
    const owed = acc('立替金');
    row = store.approveClaim(row.id, row.version, acc(account).id, (x) => claimAccrualJournal(x, acc(account), owed, year), EDITOR, NOW)!;
    if (paidOn) row = store.payClaims([{ id: row.id, expectedVersion: row.version }], paidOn, acc(money).id, (x) => claimPaymentJournal(x, owed, acc(money), paidOn, Number(paidOn.slice(0, 4))), EDITOR, NOW)[0]!;
    return row;
  }

  it('lists the claims and journals that do not match, and the switch refuses them and writes nothing', () => {
    const good = v1Claim({ spentOn: '2026-11-02', amountYen: 1_000 }, '消耗品費', '2026-11-10');
    // 1. An approval with a 科目 that is not one of spending (version '1' took any account that is not money).
    const income = v1Claim({ spentOn: '2026-11-03', amountYen: 1_200 }, '協賛金');
    // 2. A payment journal changed after it was made (a 弥生 round trip, say): its amount no longer the claim's.
    const edited = v1Claim({ spentOn: '2026-11-04', amountYen: 1_300 }, '消耗品費', '2026-11-12');
    books.db.prepare('UPDATE lines SET amount_yen=1301 WHERE journal_id=?').run(edited.payment_journal_id);
    // 3. An approved claim whose approval journal was voided.
    const lost = v1Claim({ spentOn: '2026-11-05', amountYen: 1_400 });
    books.tx(() => books.voidJournalIn(lost.accrual_journal_id!, '合成の取り消し', EDITOR, NOW));
    // 4. A withdrawn claim whose approval journal is still there.
    const stale = v1Claim({ spentOn: '2026-11-06', amountYen: 1_500 });
    books.db.prepare("UPDATE claims SET state='withdrawn' WHERE id=?").run(stale.id);
    // 5. Paid back before the cash box's starting balance (the year's first day).
    const early = v1Claim({ spentOn: '2025-12-20', amountYen: 1_600 }, '消耗品費', '2025-12-28');
    // 6. A claim's journal that belongs to no claim.
    books.insertJournal({ ...claimAccrualJournal({ ...good, id: 'cl_00000000000000ff' }, acc('消耗品費'), acc('立替金'), 2026), date: '2026-11-07' }, null, EDITOR, NOW);

    const number = (r: ClaimRow) => `TK-${r.fiscal_year}-${String(r.seq).padStart(3, '0')}`;
    const p = conversionPreview(books);
    const messages = p.blockers.filter((b) => b.key === 'step:claims').map((b) => b.message);
    expect(p.blockers.every((b) => b.key === 'step:claims')).toBe(true);
    expect(messages).toHaveLength(6);
    const about = (text: string) => messages.find((m) => m.includes(text));
    expect(about('どの申請にも当たりません')).toMatch(/^立替精算を移せません：J-\d{6}：/);
    expect(about(number(income))).toContain('支出の科目ではありません');
    expect(about(number(edited))).toContain('返金の仕訳');
    expect(about(number(edited))).toContain('申請と合いません');
    expect(about(number(lost))).toContain('承認の仕訳がありません');
    expect(about(number(stale))).toContain('取り下げ');
    expect(about(number(stale))).toContain('取り消されずに残っています');
    expect(about(number(early))).toContain('口座の起点');
    expect(messages.some((m) => m.includes(number(good)))).toBe(false);

    try {
      switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: SWITCHER, now: NOW });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerRefused);
      expect((err as LedgerRefused).reason).toBe('switch_blocked');
    }
    expect(bookVersion(books)).toBe('1');
    expect(ledgerRows(books)).toBe(0);
    // The step refuses on its own too, before writing anything.
    const ledger = LedgerStore.of(books, { beforeSwitch: true });
    expect(() => ledger.run(() => claimsSwitchStep.run({ books, ledger, opts: { actor: SWITCHER, now: NOW, migrating: true }, plan: p.plan, payments: null }))).toThrow(LedgerRefused);
    expect(ledgerRows(books)).toBe(0);
  });

  it('says nothing after the switch, when an approval writes no journal', () => {
    v1Claim({ spentOn: '2026-11-02', amountYen: 1_000 }, '消耗品費', '2026-11-10');
    const p = conversionPreview(books);
    expect(p.blockers).toEqual([]);
    switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: SWITCHER, now: NOW });
    // An approval in version '2': no journal, an item only. The step has nothing to say any more.
    const store = claimsStore(books);
    const fresh = store.createClaim({ spentOn: '2026-12-01', amountYen: 800, payee: '', purpose: '合成のテープ', department: '', accountId: null, preapproval: '' }, 2026, { id: MEMBER, name: '合成 委員' }, 'synthetic-a3-store-after-0001', NOW);
    store.approveClaimInLedger(fresh.id, fresh.version, acc('消耗品費').id, EDITOR, NOW);
    expect(claimsSwitchStep.blockers!(books, null)).toEqual([]);
  });
});
