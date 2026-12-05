import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BooksValidationError } from '../../src/shared/books.js';
import { createTx, LedgerStore, lineLinks, moneyBalance, openItem, settleItems, voidTx, yearCheck } from '../../src/server/books/ledger/index.js';
import { LedgerRefused } from '../../src/server/books/ledger/refusals.js';
import { bookVersion } from '../../src/server/books/ledger/store.js';
import {
  ConversionCheckFailed,
  conversionDecisions,
  RevertRefused,
  conversionPreview,
  revertSwitch,
  saveConversionDecisions,
  switchToLedger,
  type SwitchStep,
} from '../../src/server/books/ledger/switch.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { keyOf, openingAccountOf, openingKey } from '../../src/client/components/books/ledger/conversionDraft.js';
import { depositLineRef } from '../../src/server/books/ledger/payments-links.js';
import { PaymentsStore } from '../../src/server/payments/store.js';
import { fileboxStore } from '../../src/server/books/filebox/store.js';
import { depositKey, normalizePayerName } from '../../src/shared/payments.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 単式の帳簿への切り替え (P1-2): the conversion written through the ledger's write functions, checked against the old
// books and the version set in one transaction; the preview and its blockers; the way back on the day.
// Synthetic data only (names, amounts and numbers are made up).

const NOW = '2026-12-04T10:00:00.000Z';
const ACTOR = 'u-test';
let dir = '';
let books: BooksStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p1-switch-'));
  books = new BooksStore(dir);
});

afterEach(() => {
  books.close();
  rmSync(dir, { recursive: true, force: true });
});

type Side = NewJournal['lines'][number]['side'];

function setup() {
  const make = (name: string, kind: 'asset' | 'liability' | 'equity' | 'income' | 'expense', money = false) =>
    books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
  const a = {
    cash: make('現金', 'asset', true),
    bank: make('普通預金', 'asset', true),
    bank2: make('普通預金（物品）', 'asset', true),
    adv: make('立替金', 'asset'),
    recv: make('未収入金', 'asset'),
    pay: make('未払金', 'liability'),
    eq: make('繰越利益', 'equity'),
    spon: make('協賛金', 'income'),
    supp: make('消耗品費', 'expense'),
    meet: make('会議費', 'expense'),
  };
  books.setOpenings(2026, [
    { accountId: a.bank, amountYen: 500_000 },
    { accountId: a.cash, amountYen: 10_000 },
    { accountId: a.recv, amountYen: 20_000 },
    { accountId: a.pay, amountYen: -60_000 },
    { accountId: a.eq, amountYen: -470_000 },
  ], ACTOR, NOW);
  const nj = (date: string, lines: [Side, string, number, string?][], extra: Partial<NewJournal> = {}): NewJournal => ({
    date,
    fiscalYear: Number(date.slice(0, 4)),
    form: 'compound',
    entry: null,
    counterparty: '',
    memo: '',
    department: '',
    source: 'yayoi',
    sourceRef: null,
    claimId: null,
    yayoiNo: '',
    yayoiKey: null,
    sticky: 0,
    lines: lines.map(([side, accountId, amountYen, partner]) => ({ side, accountId, amountYen, taxClass: '対象外', department: '', partner: partner ?? '' })),
    ...extra,
  });
  const put = (j: NewJournal) => books.insertJournal(j, null, ACTOR, NOW);
  put(nj('2026-01-10', [['debit', a.pay, 60_000], ['credit', a.bank, 60_000]]));
  put(nj('2026-02-01', [['debit', a.bank, 100_000], ['credit', a.spon, 100_000]], { counterparty: '合成商事' }));
  put(nj('2026-02-04', [['debit', a.bank, 20_000], ['credit', a.recv, 20_000]]));
  put(nj('2026-02-10', [['debit', a.meet, 3_000], ['credit', a.cash, 3_000]], { source: 'manual', memo: '打ち合わせ' }));
  put(nj('2026-03-01', [['debit', a.bank2, 50_000], ['credit', a.bank, 50_000]]));
  put(nj('2026-03-05', [['debit', a.supp, 2_000], ['credit', a.adv, 2_000, '委員イ']], { memo: '文具' }));
  put(nj('2026-03-06', [['debit', a.supp, 1_000], ['credit', a.adv, 1_000, '委員ロ']], { memo: '電池' }));
  put(nj('2026-03-20', [['debit', a.adv, 3_000], ['credit', a.cash, 3_000]], { memo: '立替の精算' }));
  put(nj('2026-11-28', [['debit', a.supp, 5_000], ['credit', a.adv, 5_000, '委員ハ']], { memo: '年末の立替' }));
  put(nj('2026-11-29', [['debit', a.bank, 30_000], ['credit', a.spon, 30_000]], { source: 'deposit', sourceRef: 'dp_00000000000000a1', counterparty: '合成団体' }));
  // 会議費 is turned off after it was used: the conversion still writes the old journal with it.
  const meet = books.accounts().find((x) => x.id === a.meet)!;
  books.updateAccount(a.meet, meet.version, { name: meet.name, sub: meet.sub, kind: meet.kind, group: meet.grp, money: false, label: meet.label, taxClass: meet.tax_class, active: false }, ACTOR, NOW);
  return { a, nj, put };
}

/** The opening 未払金 and 未収入金 become items of a category a person chose. */
function decide(a: ReturnType<typeof setup>['a']) {
  return saveConversionDecisions(books, [
    { kind: 'openingItem', accountId: a.pay, categoryId: a.supp },
    { kind: 'openingItem', accountId: a.recv, categoryId: a.spon },
  ], 0, { actor: ACTOR, now: NOW });
}

const ledgerRows = () =>
  ['ledger_tx', 'ledger_items', 'ledger_line_links', 'ledger_openings'].reduce((n, t) => n + Number((books.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n), 0);

describe('the preview', () => {
  it('lists what stops the switch until the opening items are decided, then nothing', () => {
    const { a } = setup();
    const before = conversionPreview(books);
    expect(before.version).toBe('1');
    expect(before.plan.mismatches.map((m) => `${m.ref} ${m.reason}`).sort()).toEqual([`opening:${a.pay} opening_category`, `opening:${a.recv} opening_category`].sort());
    expect(before.blockers.map((b) => b.key)).toEqual(['mismatches']);
    expect(ledgerRows()).toBe(0);

    decide(a);
    const after = conversionPreview(books);
    expect(after.blockers).toEqual([]);
    expect(after.summary).toMatchObject({ journals: 10, txs: { income: 3, expense: 4, move: 1, reclass: 0 }, items: { total: 5, settled: 4, open: 1 }, pairs: { sum: 3, decision: 0 } });
    expect(after.dailyDiffCount).toBe(0);
    expect(after.planHash).toMatch(/^[0-9a-f]{16}$/);
    expect(after.planHash).not.toBe(before.planHash);
    // The deposit's journal becomes the payments screen's transaction; the others the conversion's.
    expect(after.plan.txs.filter((t) => t.source === 'payments').map((t) => t.sourceRef)).toEqual(['dp_00000000000000a1']);
    // A settlement's parts carry the item's own 相手先 and 摘要 (what settleItems writes).
    expect(after.plan.txs.filter((t) => t.journalRef === 'J-000008').map((t) => [t.counterparty, t.memo, t.accrualDate])).toEqual([
      ['委員イ', '文具', '2026-03-05'],
      ['委員ロ', '電池', '2026-03-06'],
    ]);
    // The journals the screen shows beside the mismatches, pairings and items.
    expect(Object.keys(after.journals)).toContain('J-000006');
    // Nothing was written by reading.
    expect(ledgerRows()).toBe(0);
  });

  it('keeps the decisions with their version, checks their format, and refuses them after the switch', () => {
    const { a } = setup();
    expect(() => saveConversionDecisions(books, [{ kind: 'openingItem', accountId: 'nope', categoryId: a.supp }], 0, { actor: ACTOR, now: NOW })).toThrow(BooksValidationError);
    expect(() => saveConversionDecisions(books, [{ kind: 'pair', settlementRef: 'J-000008', itemRefs: ['J-000006'] }, { kind: 'categorize', settlementRef: 'J-000008', categoryId: a.supp }], 0, { actor: ACTOR, now: NOW })).toThrow(BooksValidationError);
    expect(decide(a).version).toBe(1);
    expect(() => decide(a)).toThrow(LedgerRefused);
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    expect(() => saveConversionDecisions(books, [], 1, { actor: ACTOR, now: NOW })).toThrow(LedgerRefused);
  });

  it('stops the switch while 立替精算’s journals or the deposits’ links have no step to move them', () => {
    const { a, nj, put } = setup();
    decide(a);
    put(nj('2026-04-01', [['debit', a.supp, 4_000], ['credit', a.adv, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:accrual' }));
    put(nj('2026-04-10', [['debit', a.adv, 4_000], ['credit', a.bank, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:payment' }));
    books.linkDeposit('dp_00000000000000b2', null, '弥生で記帳済み', ACTOR, NOW);
    const p = conversionPreview(books);
    expect(p.claimJournals).toEqual(['J-000011', 'J-000012']);
    expect(p.summary.journals).toBe(10);
    expect(p.depositLinks).toEqual({ booked: 0, marked: 1 });
    // Without the steps (the parts that move them), both stop the switch.
    expect(conversionPreview(books, []).blockers.map((b) => b.key)).toEqual(['claims', 'payments_links']);
    // With the steps: the deposits' step has no payments file, and 立替精算's (A-3) finds no claim for either journal.
    expect(p.blockers.map((b) => b.key)).toEqual(['step:payments-links', 'step:claims', 'step:claims']);
    expect(() => switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW })).toThrow(LedgerRefused);
    expect(bookVersion(books)).toBe('1');
    expect(ledgerRows()).toBe(0);
  });
});

describe('the switch', () => {
  it('writes the plan, checks it against the old books and sets version 2 in one go', () => {
    const { a } = setup();
    decide(a);
    const p = conversionPreview(books);
    const r = switchToLedger(books, { planHash: p.planHash, reason: '年末の締めの前に切り替え', actor: ACTOR, now: NOW });
    expect(r).toMatchObject({ txs: 8, items: 5, openings: 2, steps: ['payments-links', 'claims'] });
    expect(bookVersion(books)).toBe('2');
    const ledger = LedgerStore.of(books);
    // The money accounts end the year where the old books did (the switch checked every day).
    expect(moneyBalance(ledger, a.bank, '2026-12-31')).toBe(500_000 - 60_000 + 100_000 + 20_000 - 50_000 + 30_000);
    expect(moneyBalance(ledger, a.cash, '2026-12-31')).toBe(10_000 - 3_000 - 3_000);
    expect(moneyBalance(ledger, a.bank2, '2026-12-31')).toBe(50_000);
    // The deposit's transaction belongs to the payments screen; the turned-off 会議費 was taken.
    expect(ledger.txBySource('payments', 'dp_00000000000000a1')).toMatchObject({ kind: 'income', amountYen: 30_000, categoryId: a.spon });
    expect(ledger.txBySource('migration', 'J-000004')).toMatchObject({ kind: 'expense', categoryId: a.meet });
    // The year-end advance stays owed; the settled ones are paid by the settlement's transactions.
    expect(ledger.items({ owner: 'migration' }).map((it) => [it.ownerRef, it.openYen])).toEqual(
      expect.arrayContaining([['J-000009', 5_000], ['J-000006', 0], ['J-000007', 0], [`opening:${a.pay}`, 0], [`opening:${a.recv}`, 0]]),
    );
    expect(ledger.txBySource('migration', 'J-000008#1')).toMatchObject({ date: '2026-03-20', accrualDate: '2026-03-05', counterparty: '委員イ', accountId: a.cash });
    // The old journals are read only from now on.
    expect(() => books.insertJournal({ ...setupJournal(a), date: '2026-12-01' }, null, ACTOR, NOW)).toThrow();
    expect(books.history('conversion', 'books', 10).map((h) => h.action)).toContain('conversion_switched');
  });

  it('refuses a plan other than the previewed one, and writes nothing', () => {
    const { a, nj, put } = setup();
    decide(a);
    const p = conversionPreview(books);
    put(nj('2026-11-30', [['debit', a.supp, 700], ['credit', a.cash, 700]], { source: 'manual' }));
    try {
      switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerRefused);
      expect((err as LedgerRefused).reason).toBe('plan_changed');
    }
    expect(bookVersion(books)).toBe('1');
    expect(ledgerRows()).toBe(0);
  });

  it('runs the other parts’ steps inside it, and rolls everything back when the written book differs', () => {
    const { a, nj, put } = setup();
    decide(a);
    put(nj('2026-04-01', [['debit', a.supp, 4_000], ['credit', a.adv, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:accrual' }));
    put(nj('2026-04-10', [['debit', a.adv, 4_000], ['credit', a.bank, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:payment' }));
    // A step that forgets the claim's refund: the bank's balance differs from 4/10, so nothing is kept.
    const forgetful: SwitchStep = { key: 'claims', owner: 'A', label: '立替精算の移し替え（試験）', run: () => {} };
    const p1 = conversionPreview(books, [forgetful]);
    expect(p1.blockers).toEqual([]);
    try {
      switchToLedger(books, { planHash: p1.planHash, reason: '試験', actor: ACTOR, now: NOW }, [forgetful]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConversionCheckFailed);
      expect((err as ConversionCheckFailed).problems.join('\n')).toContain('2026-04-10');
    }
    expect(bookVersion(books)).toBe('1');
    expect(ledgerRows()).toBe(0);

    // The step that moves the claim (A-3's shape: an owed item, then its refund).
    const moving: SwitchStep = {
      key: 'claims',
      owner: 'A',
      label: '立替精算の移し替え（試験）',
      run: ({ ledger, opts }) => {
        const item = openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl_0000000000000001', accrualDate: '2026-04-01', dueDate: null, amountYen: 4_000, categoryId: a.supp, counterparty: '', memo: '', department: '' }, opts);
        settleItems(ledger, [{ itemId: item.id, expectedVersion: item.version, sourceRef: 'cl_0000000000000001:payment' }], { date: '2026-04-10', accountId: a.bank }, { ...opts, by: 'claim' });
      },
    };
    const p2 = conversionPreview(books, [moving]);
    expect(p2.planHash).toBe(p1.planHash);
    expect(switchToLedger(books, { planHash: p2.planHash, reason: '試験', actor: ACTOR, now: NOW }, [moving]).steps).toEqual(['claims']);
    expect(bookVersion(books)).toBe('2');
    expect(LedgerStore.of(books).txBySource('claim', 'cl_0000000000000001:payment')).toMatchObject({ amountYen: 4_000, date: '2026-04-10' });
  });
});

describe('the switch with a person’s decisions', () => {
  it('takes a chosen pairing over the proposal and a category for a settlement nothing pairs with', () => {
    const { a, nj, put } = setup();
    put(nj('2026-05-01', [['debit', a.supp, 100], ['credit', a.adv, 100, '委員ニ']])); // J-000011
    put(nj('2026-05-02', [['debit', a.supp, 200], ['credit', a.adv, 200, '委員ホ']])); // J-000012
    put(nj('2026-05-03', [['debit', a.supp, 300], ['credit', a.adv, 300, '委員ヘ']])); // J-000013
    put(nj('2026-05-20', [['debit', a.adv, 300], ['credit', a.cash, 300]])); // J-000014: the proposal is 100 + 200
    put(nj('2026-06-01', [['debit', a.adv, 7_777], ['credit', a.bank, 7_777]])); // J-000015: pairs with nothing
    decide(a);
    const before = conversionPreview(books);
    expect(before.plan.pairs.find((x) => x.settlementRef === 'J-000014')).toEqual({ settlementRef: 'J-000014', itemRefs: ['J-000011', 'J-000012'], pairedBy: 'sum' });
    expect(before.plan.mismatches.map((m) => [m.ref, m.reason])).toEqual([['J-000015', 'unpaired_settlement']]);
    expect(before.blockers.map((b) => b.key)).toEqual(['mismatches', 'daily_balance']);

    const stored = conversionDecisions(books);
    saveConversionDecisions(books, [
      ...stored.decisions,
      { kind: 'pair', settlementRef: 'J-000014', itemRefs: ['J-000013'] },
      { kind: 'categorize', settlementRef: 'J-000015', categoryId: a.meet },
    ], stored.version, { actor: ACTOR, now: NOW });
    const p = conversionPreview(books);
    expect(p.blockers).toEqual([]);
    expect(p.summary.pairs).toEqual({ sum: 3, decision: 1 });
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    const ledger = LedgerStore.of(books);
    expect(ledger.txBySource('migration', 'J-000014')).toMatchObject({ amountYen: 300, accrualDate: '2026-05-03', counterparty: '委員ヘ' });
    expect(ledger.txBySource('migration', 'J-000015')).toMatchObject({ kind: 'expense', amountYen: 7_777, categoryId: a.meet, itemId: null });
    expect(ledger.items({ owner: 'migration' }).filter((it) => it.openYen > 0).map((it) => it.ownerRef).sort()).toEqual(['J-000009', 'J-000011', 'J-000012']);
  });

  it('pays more items than settleItems takes at once in parts, as one settlement', () => {
    const { a, nj, put } = setup();
    for (let i = 0; i < 60; i += 1) put(nj(`2026-06-${String(1 + (i % 28)).padStart(2, '0')}`, [['debit', a.supp, 100], ['credit', a.adv, 100]], { memo: `合成の立替 ${i + 1}` }));
    put(nj('2026-07-10', [['debit', a.adv, 6_000], ['credit', a.bank, 6_000]])); // J-000071
    decide(a);
    const p = conversionPreview(books);
    expect(p.blockers).toEqual([]);
    expect(p.plan.pairs.find((x) => x.settlementRef === 'J-000071')?.itemRefs).toHaveLength(60);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    const ledger = LedgerStore.of(books);
    expect(ledger.txs("voided=0 AND source_ref LIKE 'J-000071#%'")).toHaveLength(60);
    expect(moneyBalance(ledger, a.bank, '2026-07-10')).toBe(500_000 - 60_000 + 100_000 + 20_000 - 50_000 - 6_000);
  }, 30_000); // 60 journals written one by one (each its own transaction): slow under a full parallel run

  it('stops the switch on a planned row the ledger’s input checks would refuse', () => {
    const { a, nj, put } = setup();
    put(nj('2026-11-30', [['debit', a.bank, 1_000], ['credit', a.spon, 1_000]], { source: 'deposit', sourceRef: '入金 1' }));
    decide(a);
    const p = conversionPreview(books);
    expect(p.invalidRows.map((r) => r.ref)).toEqual(['J-000011']);
    expect(p.blockers.map((b) => b.key)).toEqual(['invalid_rows']);
  });
});

describe('入金確認との対応の移し替え (P1-3)', () => {
  function withDeposits() {
    const { a, nj } = setup();
    decide(a);
    const payments = new PaymentsStore(dir);
    const rows = [
      { line: 1, bookedOn: '2026-11-29', description: 'ゴウセイダンタイ', amountYen: 30_000, balanceYen: null },
      { line: 2, bookedOn: '2026-11-30', description: 'ゴウセイショウジ', amountYen: 8_000, balanceYen: null },
      { line: 3, bookedOn: '2026-11-30', description: 'ゴウセイショウジ', amountYen: 8_000, balanceYen: null },
    ];
    payments.addImport('合成の明細', rows.map((r) => ({ ...r, payerKey: normalizePayerName(r.description), dupKey: depositKey(r) })), ACTOR, NOW);
    const [d1, d2, d3] = [...payments.deposits()].sort((x, y) => x.line - y.line);
    return { a, nj, payments, d1: d1!, d2: d2!, d3: d3! };
  }

  it('ties a booked deposit to the transaction its journal became, and a marked one with its note, in the switch', () => {
    const { a, nj, payments, d1, d2, d3 } = withDeposits();
    try {
      // J-000010 of setup() was booked from a deposit of another id: book d1 anew as J-000011, mark d2 and d3.
      books.linkDeposit(d1.id, () => nj('2026-11-29', [['debit', a.bank, 30_000], ['credit', a.spon, 30_000]], { source: 'deposit', sourceRef: d1.id }), '', ACTOR, NOW);
      books.linkDeposit(d2.id, null, '弥生で記帳済み', ACTOR, NOW);
      books.linkDeposit(d3.id, null, '', ACTOR, NOW);
      const p = conversionPreview(books, undefined, payments);
      expect(p.depositLinks).toEqual({ booked: 1, marked: 2 });
      expect(p.blockers).toEqual([]);
      switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW, payments });
      const ledger = LedgerStore.of(books);
      const [k1, k2, k3] = [d1, d2, d3].map((d) => depositLineRef(payments, d).key);
      // The two equal rows (same day, payer and amount, no balance) are two lines: the second is #2.
      expect(new Set([k1, k2, k3]).size).toBe(3);
      expect(k3).toBe(`${k2}\u001f#2`);
      const links = lineLinks(ledger, [k1!, k2!, k3!]);
      const tx = ledger.txBySource('payments', d1.id)!;
      expect(links.get(k1!)).toMatchObject({ lineKind: 'payments_deposit', lineId: d1.id, txIds: [tx.id] });
      expect(links.get(k2!)).toMatchObject({ lineId: d2.id, txIds: [], note: '弥生で記帳済み' });
      expect(links.get(k3!)).toMatchObject({ lineId: d3.id, txIds: [], note: '切り替えの前に「別に記帳済み」の印' });
      // The way back on the day takes the ties away with the rest.
      revertSwitch(books, { reason: '試験', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' });
      expect(ledgerRows()).toBe(0);
    } finally {
      payments.close();
    }
  });

  it('stops the switch when a link cannot be moved as it is', () => {
    const { a, nj, payments, d1, d2 } = withDeposits();
    try {
      // A journal booked from d1 but with less money in the bank than the deposit (a fee taken off, for example).
      books.linkDeposit(d1.id, () => nj('2026-11-29', [['debit', a.bank, 29_000], ['credit', a.spon, 29_000]], { source: 'deposit', sourceRef: d1.id }), '', ACTOR, NOW);
      books.linkDeposit('dp_00000000000000ff', null, '入金確認から消えた入金', ACTOR, NOW);
      books.linkDeposit(d2.id, null, '弥生で記帳済み', ACTOR, NOW);
      const p = conversionPreview(books, undefined, payments);
      expect(p.blockers.map((b) => b.key)).toEqual(['step:payments-links', 'step:payments-links']);
      expect(p.blockers.map((b) => b.message).join('\n')).toMatch(/入金確認に入金がありません[\s\S]*入金の額と違う/);
      expect(() => switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW, payments })).toThrow(LedgerRefused);
      expect(bookVersion(books)).toBe('1');
      expect(ledgerRows()).toBe(0);
    } finally {
      payments.close();
    }
  });
});

describe('an opening balance split by 科目 (openingSplit)', () => {
  it('makes one item per 科目, pays them all with the opening settlement, and switches', () => {
    const { a } = setup();
    saveConversionDecisions(books, [
      { kind: 'openingSplit', accountId: a.pay, parts: [{ categoryId: a.supp, amountYen: 40_000, memo: '前年度の立替（消耗品）' }, { categoryId: a.meet, amountYen: 20_000 }] },
      { kind: 'openingItem', accountId: a.recv, categoryId: a.spon },
    ], 0, { actor: ACTOR, now: NOW });
    const p = conversionPreview(books);
    expect(p.blockers).toEqual([]);
    expect(p.plan.items.filter((it) => it.ref.startsWith(`opening:${a.pay}`)).map((it) => [it.ref, it.categoryId, it.amountYen, it.accrualDate, it.memo])).toEqual([
      [`opening:${a.pay}#1`, a.supp, 40_000, '2025-12-31', '前年度の立替（消耗品）'],
      [`opening:${a.pay}#2`, a.meet, 20_000, '2025-12-31', '期首残高'],
    ]);
    expect(p.plan.pairs.find((x) => x.settlementRef === 'J-000001')?.itemRefs).toEqual([`opening:${a.pay}#1`, `opening:${a.pay}#2`]);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    const ledger = LedgerStore.of(books);
    expect(ledger.txBySource('migration', 'J-000001#1')).toMatchObject({ categoryId: a.supp, amountYen: 40_000, accrualDate: '2025-12-31', date: '2026-01-10' });
    expect(ledger.txBySource('migration', 'J-000001#2')).toMatchObject({ categoryId: a.meet, amountYen: 20_000 });
    expect(ledger.items({ owner: 'migration' }).filter((it) => it.ownerRef.startsWith('opening:')).every((it) => it.openYen === 0)).toBe(true);
  });

  it('refuses a split that does not add up, and checks the format', () => {
    const { a } = setup();
    saveConversionDecisions(books, [
      { kind: 'openingSplit', accountId: a.pay, parts: [{ categoryId: a.supp, amountYen: 40_000 }, { categoryId: a.meet, amountYen: 19_999 }] },
      { kind: 'openingItem', accountId: a.recv, categoryId: a.spon },
    ], 0, { actor: ACTOR, now: NOW });
    expect(conversionPreview(books).plan.mismatches.map((m) => [m.ref, m.reason])).toEqual([[`opening:${a.pay}`, 'decision_invalid']]);
    expect(() => saveConversionDecisions(books, [{ kind: 'openingSplit', accountId: a.pay, parts: [{ categoryId: a.supp, amountYen: 0 }] }], 1, { actor: ACTOR, now: NOW })).toThrow(BooksValidationError);
    expect(() => saveConversionDecisions(books, [{ kind: 'openingSplit', accountId: a.pay, parts: [] }], 1, { actor: ACTOR, now: NOW })).toThrow(BooksValidationError);
    expect(() =>
      saveConversionDecisions(books, [{ kind: 'openingItem', accountId: a.pay, categoryId: a.supp }, { kind: 'openingSplit', accountId: a.pay, parts: [{ categoryId: a.supp, amountYen: 60_000 }] }], 1, { actor: ACTOR, now: NOW }),
    ).toThrow(BooksValidationError);
    // The screen keeps one decision per opening account, a split one too.
    expect(keyOf({ kind: 'openingSplit', accountId: a.pay, parts: [] })).toBe(openingKey(a.pay));
    expect(openingAccountOf(`opening:${a.pay}#2`)).toBe(a.pay);
  });
});

describe('the way back on the day', () => {
  it('goes back to version 1 with the single-entry book empty, and the same switch can run again', () => {
    const { a } = setup();
    decide(a);
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    expect(ledgerRows()).toBeGreaterThan(0);
    expect(revertSwitch(books, { reason: '当日の戻し（試験）', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' }).removed).toBeGreaterThan(0);
    expect(bookVersion(books)).toBe('1');
    expect(ledgerRows()).toBe(0);
    expect(books.meta('ledger.switchedAt')).toBeNull();
    expect(() => revertSwitch(books, { reason: '二度目', actor: ACTOR, now: NOW })).toThrow(LedgerRefused);
    // The old journals take writes again; the decisions are kept; the same plan switches again.
    const again = conversionPreview(books);
    expect(again.planHash).toBe(p.planHash);
    expect(again.blockers).toEqual([]);
    switchToLedger(books, { planHash: again.planHash, reason: '試験（二度目）', actor: ACTOR, now: '2026-12-04T12:00:00.000Z' });
    expect(bookVersion(books)).toBe('2');
  });

  it('refuses to go back once something new was written to the single-entry book', () => {
    const { a } = setup();
    decide(a);
    switchToLedger(books, { planHash: conversionPreview(books).planHash, reason: '試験', actor: ACTOR, now: NOW });
    createTx(LedgerStore.of(books), { kind: 'expense', date: '2026-12-04', accrualDate: '2026-12-04', amountYen: 500, accountId: a.cash, toAccountId: null, categoryId: a.supp, toCategoryId: null, counterparty: '', memo: '', department: '', source: 'manual', sourceRef: null }, { actor: ACTOR, now: '2026-12-04T10:30:00.000Z', by: 'manual' });
    try {
      revertSwitch(books, { reason: '戻したい', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' });
      expect.unreachable();
    } catch (err) {
      expect((err as LedgerRefused).reason).toBe('ledger_has_new');
    }
    expect(bookVersion(books)).toBe('2');
  });
});

describe('for 弥生 (P1y の頼み R1〜R3)', () => {
  it('refuses the way back while another part keeps a record made after the switch', () => {
    const { a } = setup();
    decide(a);
    switchToLedger(books, { planHash: conversionPreview(books).planHash, reason: '試験', actor: ACTOR, now: NOW });
    const exported = { key: 'yayoi', owner: 'P1y', blockers: (_b: BooksStore, since: string) => (since === NOW ? ['切り替えのあとに弥生へ書き出した記録が 1 件あります。'] : []) };
    try {
      revertSwitch(books, { reason: '戻したい', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' }, [exported]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(RevertRefused);
      expect((err as RevertRefused).reasons).toEqual(['切り替えのあとに弥生へ書き出した記録が 1 件あります。']);
    }
    expect(bookVersion(books)).toBe('2');
    expect(revertSwitch(books, { reason: '戻す', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' }, []).removed).toBeGreaterThan(0);
  });

  it('lists an item kept by 弥生, and lets the entry screen void a transaction that came from 弥生', () => {
    const { a } = setup();
    decide(a);
    switchToLedger(books, { planHash: conversionPreview(books).planHash, reason: '試験', actor: ACTOR, now: NOW });
    const ledger = LedgerStore.of(books);
    const w = { actor: ACTOR, now: '2026-12-04T10:30:00.000Z' };
    const item = openItem(ledger, { kind: 'payable', owner: 'yayoi', ownerRef: 'yayoi-key-0001', accrualDate: '2026-12-01', dueDate: null, amountYen: 700, categoryId: a.supp, counterparty: '', memo: '', department: '' }, w);
    expect(item.owner).toBe('yayoi');
    const tx = createTx(ledger, { kind: 'expense', date: '2026-12-02', accrualDate: '2026-12-02', amountYen: 300, accountId: a.cash, toAccountId: null, categoryId: a.supp, toCategoryId: null, counterparty: '', memo: '', department: '', source: 'yayoi', sourceRef: 'yayoi-key-0002' }, { ...w, by: 'yayoi' });
    expect(voidTx(ledger, tx.id, tx.version, '弥生で取り消した', { ...w, by: 'manual' }).voided).toBe(true);
  });
});

describe('over HTTP (the demo)', () => {
  const ORIGIN = `http://${TEST_HOST}`;

  it('shows the preview to 会計の確定 only while the part is on, and keeps the decisions', async () => {
    const seed = await seedState();
    const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0);
    expect(demo).not.toBeNull();
    let tick = 0;
    const app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
    const call = async (persona: string, method: 'GET' | 'PUT', url: string, body?: unknown) => {
      const res = await app.inject({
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
    try {
      expect((await call('u-editor-c', 'GET', '/api/books/conversion')).status).toBe(404);
      const features = await call('u-editor-c', 'GET', '/api/books/features');
      expect(features.json.features.map((f: { key: string }) => f.key)).toContain('ledger-switch');
      expect((await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'ledger-switch', enabled: true })).status).toBe(200);
      expect((await call('u-viewer-b', 'GET', '/api/books/conversion')).status).toBe(403);
      const preview = await call('u-editor-c', 'GET', '/api/books/conversion');
      expect(preview.status).toBe(200);
      expect(preview.json).toMatchObject({ version: '1', ledgerRows: 0, decisions: { version: 0, decisions: [] } });
      expect(Array.isArray(preview.json.blockers)).toBe(true);
      expect((await call('u-viewer-b', 'PUT', '/api/books/conversion/decisions', { expectedVersion: 0, decisions: [] })).status).toBe(403);
      expect((await call('u-editor-c', 'PUT', '/api/books/conversion/decisions', { expectedVersion: 0, decisions: [{ kind: 'nope' }] })).status).toBe(422);
      const saved = await call('u-editor-c', 'PUT', '/api/books/conversion/decisions', { expectedVersion: 0, decisions: [] });
      expect(saved.status).toBe(200);
      expect(saved.json.version).toBe(1);
      expect((await call('u-editor-c', 'PUT', '/api/books/conversion/decisions', { expectedVersion: 0, decisions: [] })).status).toBe(409);
      // There is no switch over HTTP: it runs on the server (switch-cli.ts).
      expect((await app.inject({ method: 'POST', url: '/api/books/conversion/switch', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=u-editor-c`, origin: ORIGIN, 'x-smm-csrf': '1' } })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('the demo after the switch (SMM_DEMO_BOOKS_VERSION=2)', () => {
  it('opens the demo books at version 2 with synthetic single-entry rows, once, and says so to the screens', async () => {
    const seed = await seedState();
    const demo = openDemoBooks(path.join(dir, 'demo2'), seed.users, T0, { bookVersion: '2' });
    expect(demo).not.toBeNull();
    expect(bookVersion(demo!.ledger)).toBe('2');
    const ledger = LedgerStore.of(demo!.ledger);
    const kinds = ledger.liveTxs().map((t) => t.kind).sort();
    expect(kinds).toEqual(['expense', 'expense', 'income', 'income', 'move', 'reclass']);
    expect(ledger.items().map((it) => [it.kind, it.state])).toEqual(expect.arrayContaining([['receivable', 'open'], ['payable', 'open']]));
    expect(yearCheck(ledger, ledger.yearOf(T0.slice(0, 10))).unexplainedYen).toBe(0);
    // Opening the same folder again adds nothing.
    for (const s of Object.values(demo!)) s.close();
    const again = openDemoBooks(path.join(dir, 'demo2'), seed.users, T0, { bookVersion: '2' });
    expect(LedgerStore.of(again!.ledger).liveTxs()).toHaveLength(6);
    let tick = 0;
    const app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: again });
    try {
      const me = await app.inject({ method: 'GET', url: '/api/books/me', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=u-editor-c` } });
      expect(me.json().bookMode).toBe('ledger');
    } finally {
      await app.close(); // closes the demo's stores too
    }
  });
});

function setupJournal(a: { cash: string; supp: string }): NewJournal {
  return {
    date: '2026-12-01',
    fiscalYear: 2026,
    form: 'compound',
    entry: null,
    counterparty: '',
    memo: '',
    department: '',
    source: 'manual',
    sourceRef: null,
    claimId: null,
    yayoiNo: '',
    yayoiKey: null,
    sticky: 0,
    lines: [
      { side: 'debit', accountId: a.supp, amountYen: 100, taxClass: '対象外', department: '', partner: '' },
      { side: 'credit', accountId: a.cash, amountYen: 100, taxClass: '対象外', department: '', partner: '' },
    ],
  };
}

describe('the journals’ receipts at the switch (receipts-move.ts, 2026-12-05)', () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const idOf = (seq: number) => (books.db.prepare('SELECT id FROM journals WHERE seq=?').get(seq) as { id: string }).id;
  const receipt = (ownerKind: 'journal' | 'tx', ownerId: string, name: string) => books.addReceipt(ownerKind, ownerId, { name, type: 'image/png', data: PNG }, 5, ACTOR, NOW).id;
  const ownerOf = (id: string) => {
    const r = books.receipt(id)!;
    return [r.owner_kind, r.owner_id];
  };
  /** A plain journal (J-000004), one split into two transactions (J-000008 → #1・#2), one booked from a deposit, and one taken back. */
  function withReceipts() {
    const { a, nj, put } = setup();
    decide(a);
    const voided = put(nj('2026-05-01', [['debit', a.supp, 700], ['credit', a.cash, 700]], { source: 'manual', memo: '取り消す' }));
    books.voidJournal(voided.id, voided.version, '試験で取り消し', ACTOR, NOW);
    const deposit = (books.db.prepare("SELECT id FROM journals WHERE source='deposit' AND source_ref='dp_00000000000000a1'").get() as { id: string }).id;
    const r = {
      plain: receipt('journal', idOf(4), 'IMG_plain.png'),
      split: receipt('journal', idOf(8), 'IMG_split.png'),
      deposit: receipt('journal', deposit, 'IMG_deposit.png'),
      voided: receipt('journal', voided.id, 'IMG_voided.png'),
    };
    return { a, nj, put, r, deposit, voidedRef: `J-${String(voided.seq).padStart(6, '0')}` };
  }

  it('moves them to the transaction made from each journal, says so in the preview, and keeps the plan’s hash', () => {
    const { r, deposit, voidedRef } = withReceipts();
    const p = conversionPreview(books);
    const note = p.notes.find((n) => n.startsWith('領収書'))!;
    expect(note).toContain('領収書 3 枚（仕訳 3 件）');
    expect(note).toContain(voidedRef);
    books.removeReceipt(r.voided, ACTOR, NOW);
    expect(conversionPreview(books).planHash).toBe(p.planHash);
    const result = switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    expect(result.receipts).toEqual({ moved: 3, kept: [] });
    const ledger = LedgerStore.of(books);
    expect(ownerOf(r.plain)).toEqual(['tx', ledger.txBySource('migration', 'J-000004')!.id]);
    expect(ownerOf(r.split)).toEqual(['tx', ledger.txBySource('migration', 'J-000008#1')!.id]);
    expect(ownerOf(r.deposit)).toEqual(['tx', ledger.txBySource('payments', 'dp_00000000000000a1')!.id]);
    expect(books.receipts('journal', deposit)).toEqual([]);
    expect(books.history('tx', ledger.txBySource('migration', 'J-000004')!.id, 10).map((h) => h.action)).toContain('receipt_moved');
  });

  it('takes a file attached from 証憑 along: it reads as attached to the transaction, and to the journal again after the way back', () => {
    const { a } = setup();
    decide(a);
    const box = fileboxStore(books);
    const item = box.add({ name: 'IMG_box.png', type: 'image/png', data: PNG }, null, ACTOR, NOW);
    box.attach(item.id, item.version, { kind: 'journal', id: idOf(4) }, ACTOR, NOW);
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    const tx = LedgerStore.of(books).txBySource('migration', 'J-000004')!;
    expect(box.item(item.id)).toMatchObject({ state: 'attached', owner_kind: 'tx', owner_id: tx.id });
    revertSwitch(books, { reason: '当日の戻し（試験）', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' });
    expect(box.item(item.id)).toMatchObject({ state: 'attached', owner_kind: 'journal', owner_id: idOf(4) });
  });

  it('moves the receipt of a journal that opened an item to the transaction that pays it, and back to that journal', () => {
    // J-000006 and J-000007 (a member paid: 消耗品費／立替金) become items paid by J-000008's settlement (#1・#2).
    const { a } = setup();
    decide(a);
    const onFirst = receipt('journal', idOf(6), 'IMG_bunngu.png');
    const onSecond = receipt('journal', idOf(7), 'IMG_denchi.png');
    const p = conversionPreview(books);
    expect(p.notes.find((n) => n.startsWith('領収書'))).toContain('領収書 2 枚（仕訳 2 件）');
    expect(switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW }).receipts).toEqual({ moved: 2, kept: [] });
    const ledger = LedgerStore.of(books);
    const first = ledger.txBySource('migration', 'J-000008#1')!;
    const second = ledger.txBySource('migration', 'J-000008#2')!;
    expect([first.counterparty, second.counterparty]).toEqual(['委員イ', '委員ロ']);
    expect(ownerOf(onFirst)).toEqual(['tx', first.id]);
    expect(ownerOf(onSecond)).toEqual(['tx', second.id]);
    // The way back: each to the journal it came from, not to the settlement's journal (J-000008).
    revertSwitch(books, { reason: '当日の戻し（試験）', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' });
    expect(ownerOf(onFirst)).toEqual(['journal', idOf(6)]);
    expect(ownerOf(onSecond)).toEqual(['journal', idOf(7)]);
    expect(books.meta('ledger.receiptMoves')).toBeNull();
  });

  it('keeps a taken-back journal’s receipt on it, named in the preview and the result', () => {
    const { r, voidedRef } = withReceipts();
    const p = conversionPreview(books);
    const result = switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    expect(result.receipts.kept).toEqual([voidedRef]);
    expect(ownerOf(r.voided)[0]).toBe('journal');
  });

  it('leaves every receipt on its journal when the switch is refused by its check', () => {
    const { r, nj, put, a } = withReceipts();
    put(nj('2026-04-01', [['debit', a.supp, 4_000], ['credit', a.adv, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:accrual' }));
    put(nj('2026-04-10', [['debit', a.adv, 4_000], ['credit', a.bank, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:payment' }));
    const forgetful: SwitchStep = { key: 'claims', owner: 'A', label: '立替精算の移し替え（試験）', run: () => {} };
    const p = conversionPreview(books, [forgetful]);
    expect(() => switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW }, [forgetful])).toThrow(ConversionCheckFailed);
    for (const id of Object.values(r)) expect(ownerOf(id)[0]).toBe('journal');
    expect(bookVersion(books)).toBe('1');
  });

  it('moves a claim’s journal receipts to its payment back, when A-3’s step paid it', () => {
    const { a, nj, put } = withReceipts();
    const accrual = put(nj('2026-04-01', [['debit', a.supp, 4_000], ['credit', a.adv, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:accrual' }));
    put(nj('2026-04-10', [['debit', a.adv, 4_000], ['credit', a.bank, 4_000]], { source: 'claim', sourceRef: 'cl_0000000000000001:payment' }));
    const onAccrual = receipt('journal', accrual.id, 'IMG_claim.png');
    const moving: SwitchStep = {
      key: 'claims',
      owner: 'A',
      label: '立替精算の移し替え（試験）',
      run: ({ ledger, opts }) => {
        const item = openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl_0000000000000001', accrualDate: '2026-04-01', dueDate: null, amountYen: 4_000, categoryId: a.supp, counterparty: '委員ハ', memo: '試験', department: '' }, opts);
        settleItems(ledger, [{ itemId: item.id, expectedVersion: item.version, sourceRef: 'cl_0000000000000001:payment' }], { date: '2026-04-10', accountId: a.bank }, { ...opts, by: 'claim' });
      },
    };
    const p = conversionPreview(books, [moving]);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW }, [moving]);
    expect(ownerOf(onAccrual)).toEqual(['tx', LedgerStore.of(books).txBySource('claim', 'cl_0000000000000001:payment')!.id]);
  });

  it('on the way back puts every transaction’s receipt on its journal, those sent after the switch too, and switches again', () => {
    const { r, deposit } = withReceipts();
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    const ledger = LedgerStore.of(books);
    const later = receipt('tx', ledger.txBySource('migration', 'J-000008#2')!.id, 'IMG_later.png');
    const taken = receipt('tx', ledger.txBySource('migration', 'J-000004')!.id, 'IMG_taken.png');
    books.removeReceipt(taken, ACTOR, NOW);
    revertSwitch(books, { reason: '当日の戻し（試験）', actor: ACTOR, now: '2026-12-04T11:00:00.000Z' });
    expect(ownerOf(r.plain)).toEqual(['journal', idOf(4)]);
    expect(ownerOf(r.split)).toEqual(['journal', idOf(8)]);
    expect(ownerOf(r.deposit)).toEqual(['journal', deposit]);
    expect(ownerOf(later)).toEqual(['journal', idOf(8)]);
    expect(ownerOf(taken)).toEqual(['journal', idOf(4)]);
    expect(Number((books.db.prepare("SELECT count(*) AS n FROM receipts WHERE owner_kind='tx'").get() as { n: number }).n)).toBe(0);
    const again = conversionPreview(books);
    expect(again.planHash).toBe(p.planHash);
    expect(switchToLedger(books, { planHash: again.planHash, reason: '試験（二度目）', actor: ACTOR, now: '2026-12-04T12:00:00.000Z' }).receipts.moved).toBe(4);
  });
});
