import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { YayoiLedgerPlan } from '../../src/shared/books-yayoi.js';
import { DomainError } from '../../src/server/domain/types.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { createTx, LEDGER_REFUSALS, LedgerRefused, LedgerStore, moneyBalance, openItem, recategorizeTx, restoreTx, settleItems, updateItem, updateTx, voidTx } from '../../src/server/books/ledger/index.js';
import { conversionPreview, RevertRefused, revertSwitch, saveConversionDecisions, switchToLedger } from '../../src/server/books/ledger/switch.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { parseYayoiJournals } from '../../src/server/books/yayoi.js';
import { fixList, ledgerExportCsv, markFixed, planLedgerExport, recordLedgerExport, saveBridges } from '../../src/server/books/yayoi-ledger/index.js';
import { EDITOR_C, NOACCESS_D, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 弥生への書き出し after the switch (版 '2', P1y-2): the halves 弥生 does not have, by the day of each 弥生 journal; the
// old books' marks read through the switch (from 弥生 and sent: nothing; sent and changed: to fix by hand; an advance
// from 弥生 paid back here: the 決済 half only); two journals when the 発生日 and the 日付 differ; nothing twice; the
// refusals; 弥生で手で直す and "fixed in 弥生"; the API (409 ledger_inactive before the switch). Synthetic data only.

vi.setConfig({ testTimeout: 60_000 });

const NOW = '2026-12-04T10:00:00.000Z';
const LATER = '2026-12-04T11:00:00.000Z';
const ACTOR = 'u-test';
const ROWS = { rows: 5_000 };

let dir = '';
let books: BooksStore;
let opened: BooksStore | null = null;
let app: FastifyInstance | null = null;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p1y-export-'));
});

afterEach(async () => {
  await app?.close();
  app = null;
  opened?.close();
  opened = null;
  rmSync(dir, { recursive: true, force: true });
});

const openBooks = () => {
  books = new BooksStore(dir);
  opened = books;
  return books;
};

type Side = NewJournal['lines'][number]['side'];

/**
 * An old book (版 '1') switched to the single-entry book: J-000001 from 弥生; J-000002 sent; J-000003 sent and changed
 * since; J-000004・5 advances from 弥生, paid back here by J-000006 (not sent); J-000007 not sent; J-000008 a payment of
 * 立替金 sent to 弥生 that pairs with nothing, made a 会議費 at the switch (科目を決める).
 */
function switchedBook() {
  openBooks();
  const make = (name: string, kind: 'asset' | 'liability' | 'equity' | 'income' | 'expense', money = false) =>
    books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
  const a = {
    cash: make('現金', 'asset', true),
    bank: make('普通預金', 'asset', true),
    adv: make('立替金', 'asset'),
    recv: make('未収入金', 'asset'),
    pay: make('未払金', 'liability'),
    eq: make('繰越利益', 'equity'),
    spon: make('協賛金', 'income'),
    supp: make('消耗品費', 'expense'),
    meet: make('会議費', 'expense'),
  };
  books.setOpenings(2026, [
    { accountId: a.bank, amountYen: 400_000 },
    { accountId: a.cash, amountYen: 30_000 },
    { accountId: a.pay, amountYen: -50_000 },
    { accountId: a.eq, amountYen: -380_000 },
  ], ACTOR, NOW);
  const nj = (date: string, ls: [Side, string, number][], extra: Partial<NewJournal> = {}): NewJournal => ({
    date,
    fiscalYear: Number(date.slice(0, 4)),
    form: 'compound',
    entry: null,
    counterparty: '',
    memo: '合成の仕訳',
    department: '',
    source: 'manual',
    sourceRef: null,
    claimId: null,
    yayoiNo: '',
    yayoiKey: null,
    sticky: 0,
    lines: ls.map(([side, accountId, amountYen]) => ({ side, accountId, amountYen, taxClass: '対象外', department: '', partner: '' })),
    ...extra,
  });
  const put = (j: NewJournal) => books.insertJournal(j, null, ACTOR, NOW);
  put(nj('2026-02-01', [['debit', a.bank, 90_000], ['credit', a.spon, 90_000]], { source: 'yayoi' }));
  const sent = put(nj('2026-02-10', [['debit', a.meet, 2_000], ['credit', a.cash, 2_000]]));
  const changed = put(nj('2026-02-11', [['debit', a.meet, 3_000], ['credit', a.cash, 3_000]]));
  put(nj('2026-03-05', [['debit', a.supp, 1_500], ['credit', a.adv, 1_500]], { source: 'yayoi', memo: '合成の立替（イ）' }));
  put(nj('2026-03-06', [['debit', a.supp, 2_500], ['credit', a.adv, 2_500]], { source: 'yayoi', memo: '合成の立替（ロ）' }));
  put(nj('2026-03-20', [['debit', a.adv, 4_000], ['credit', a.cash, 4_000]], { memo: '合成の立替の精算' }));
  put(nj('2026-04-01', [['debit', a.bank, 7_000], ['credit', a.spon, 7_000]]));
  const lone = put(nj('2026-03-25', [['debit', a.adv, 900], ['credit', a.cash, 900]], { memo: '合成の精算（組めない）' }));
  books.recordExport(2026, [sent.id, changed.id, lone.id], { from: '2026-02-10', to: '2026-03-25' }, Buffer.from('synthetic'), ACTOR, NOW);
  const again = books.journal(changed.id)!;
  books.updateJournal(changed.id, again.version, nj('2026-02-11', [['debit', a.meet, 3_300], ['credit', a.cash, 3_300]]), ACTOR, NOW);
  saveConversionDecisions(
    books,
    [
      { kind: 'openingItem', accountId: a.pay, categoryId: a.supp },
      { kind: 'categorize', settlementRef: 'J-000008', categoryId: a.meet },
    ],
    0,
    { actor: ACTOR, now: NOW },
  );
  const p = conversionPreview(books);
  expect(p.blockers).toEqual([]);
  switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
  return { a, ledger: LedgerStore.of(books) };
}

const w = { actor: ACTOR, now: LATER };
const pieces = (year: number, to: string | null = null) => planLedgerExport(books, { fiscalYear: year, to }).pieces.map((p) => [p.state.tx.sourceRef ?? p.state.tx.memo, p.piece, p.entry.date]);
const exportYear = (year: number, to: string | null = null) => {
  const plan = planLedgerExport(books, { fiscalYear: year, to });
  return recordLedgerExport(books, { fiscalYear: year, to, planHash: plan.hash }, ACTOR, LATER, ROWS);
};
const refusal = (fn: () => unknown): DomainError => {
  try {
    fn();
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
  throw new Error('not refused');
};

describe('the old books’ marks through the switch', () => {
  it('writes only what 弥生 does not have, lists what to fix by hand, and the books of 弥生 then match', () => {
    const { a, ledger } = switchedBook();
    // From 弥生 (J-000001・4・5) and sent (J-000002・3・8): nothing. The advances from 弥生 paid back here: the 決済 half
    // of each, through 立替金 (the advances' account in 弥生). J-000007 not sent: one journal.
    expect(pieces(2026)).toEqual([
      ['J-000006#1', 'payment', '2026-03-20'],
      ['J-000006#2', 'payment', '2026-03-20'],
      ['J-000007', 'both', '2026-04-01'],
    ]);
    const plan = planLedgerExport(books, { fiscalYear: 2026, to: null });
    expect(plan.pieces.filter((p) => p.piece === 'payment').map((p) => [p.bridge?.id, p.entry.debitId, p.entry.creditId])).toEqual([
      [a.adv, a.adv, a.cash],
      [a.adv, a.adv, a.cash],
    ]);
    expect(plan.missing).toEqual([]);
    // Sent and changed before the switch, and the payment of 立替金 made a 会議費 at the switch: fix by hand.
    expect(fixList(books).map((f) => [f.subject, f.subjectId])).toEqual([
      ['journal', 'J-000003'],
      ['categorized', 'J-000008'],
    ]);

    const out = exportYear(2026);
    expect(out.count).toBe(3);
    expect(pieces(2026)).toEqual([]);
    expect(refusal(() => exportYear(2026)).code).toBe('validation');

    // The books of 弥生: its opening balances, the journals it has (the two to fix as fixed by hand), and the file.
    const file = ledgerExportCsv(books, out.id)!;
    const parsed = parseYayoiJournals(file.csv);
    expect(parsed.problems).toEqual([]);
    expect(parsed.journals.map((j) => [j.oursTx?.number.slice(0, 2), j.oursTx?.half])).toEqual([
      ['T-', 'payment'],
      ['T-', 'payment'],
      ['T-', null],
    ]);
    const idOf = new Map(books.accounts().map((x) => [x.name, x.id]));
    const yayoi: { date: string; accountId: string; yen: number }[] = [];
    for (const o of [
      { accountId: a.bank, amountYen: 400_000 },
      { accountId: a.cash, amountYen: 30_000 },
    ]) {
      yayoi.push({ date: '2026-01-01', accountId: o.accountId, yen: o.amountYen });
    }
    const inYayoi = books.db.prepare("SELECT id, date FROM journals WHERE voided=0 AND (source='yayoi' OR yayoi_batch IS NOT NULL)").all() as { id: string; date: string }[];
    for (const j of inYayoi) {
      for (const l of books.lines(j.id)) {
        // J-000008 fixed by hand in 弥生: its 立替金 made 会議費, as at the switch.
        const accountId = l.account_id === a.adv && books.journal(j.id)!.memo === '合成の精算（組めない）' ? a.meet : l.account_id;
        yayoi.push({ date: j.date, accountId, yen: l.side === 'debit' ? l.amount_yen : -l.amount_yen });
      }
    }
    for (const j of parsed.journals) for (const l of j.lines) yayoi.push({ date: j.date, accountId: idOf.get(l.account)!, yen: l.side === 'debit' ? l.amountYen : -l.amountYen });
    const yayoiAt = (accountId: string, day: string) => yayoi.filter((x) => x.accountId === accountId && x.date <= day).reduce((n, x) => n + x.yen, 0);
    for (const day of [...new Set(yayoi.map((x) => x.date))].sort()) {
      for (const acc of [a.cash, a.bank]) expect(yayoiAt(acc, day), `${day}`).toBe(moneyBalance(ledger, acc, day));
    }
    expect(yayoiAt(a.adv, '2026-12-31')).toBe(0);

    // The way back on the day is refused once something went to 弥生 (§6 の 7).
    expect(() => revertSwitch(books, { reason: '戻したい（試験）', actor: ACTOR, now: LATER })).toThrow(RevertRefused);
  });

  it('marks a row fixed in 弥生 with what it is now, and shows it again when it changes', () => {
    const { a, ledger } = switchedBook();
    exportYear(2026);
    // A transaction converted from a journal from 弥生, changed after the switch (仮の扱い 19: shown).
    const fromYayoi = ledger.txs().find((t) => t.sourceRef === 'J-000001')!;
    updateTx(ledger, fromYayoi.id, fromYayoi.version, { ...fromYayoi, memo: '合成の協賛（直した）' }, '摘要を直す（試験）', { ...w, by: 'manual' });
    // A transaction sent after the switch, withdrawn since.
    const sent = ledger.txs().find((t) => t.sourceRef === 'J-000007')!;
    voidTx(ledger, sent.id, sent.version, '二重に入れた（試験）', { ...w, by: 'manual' });
    // The opening balance of 未払金 (in 弥生), changed.
    const opening = ledger.items({ owner: 'migration' }).find((it) => it.ownerRef === `opening:${a.pay}`)!;
    updateItem(ledger, opening.id, opening.version, { ...opening, memo: '期首残高（直した）' }, '摘要を直す（試験）', w);
    const rows = () => fixList(books).map((f) => [f.subject, f.why.includes('取り消し') ? 'voided' : 'changed']);
    // By day: the opening balance's 発生 (the day before the opening), J-000001, J-000003, J-000008, J-000007.
    expect(rows()).toEqual([
      ['item', 'changed'],
      ['tx', 'changed'],
      ['journal', 'changed'],
      ['categorized', 'changed'],
      ['half', 'voided'],
    ]);
    const half = fixList(books).find((f) => f.subject === 'half')!;
    expect(half.label).toBe(sent.number);
    // An old digest is refused (409); the one shown takes it off the list, and then it is not there to mark.
    expect(refusal(() => markFixed(books, 'half', half.subjectId, 'old-digest', ACTOR, LATER)).code).toBe('conflict');
    markFixed(books, 'half', half.subjectId, half.digest, ACTOR, LATER);
    expect(fixList(books).some((f) => f.subject === 'half')).toBe(false);
    expect(refusal(() => markFixed(books, 'half', half.subjectId, half.digest, ACTOR, LATER)).code).toBe('conflict');
    // Put back: 弥生 is to have it again (it is not written again: the half was sent once).
    const voided = ledger.tx(sent.id)!;
    restoreTx(ledger, sent.id, voided.version, '戻す（試験）', { ...w, by: 'manual' });
    expect(fixList(books).filter((f) => f.subject === 'half').map((f) => f.why)).toEqual(['弥生へ書き出したあとで取り消した取引を、戻しました（弥生に入れ直してください）']);
    expect(pieces(2026)).toEqual([]);
    // The others, marked fixed, are off the list until they change again.
    for (const f of fixList(books)) markFixed(books, f.subject, f.subjectId, f.digest, ACTOR, LATER);
    expect(fixList(books)).toEqual([]);
    const changedAgain = ledger.tx(fromYayoi.id)!;
    updateTx(ledger, changedAgain.id, changedAgain.version, { ...changedAgain, memo: '合成の協賛（また直した）' }, 'また直す（試験）', { ...w, by: 'manual' });
    expect(fixList(books).map((f) => f.subject)).toEqual(['tx']);
  });
});

describe('a transaction that paid an item 弥生 has', () => {
  it('lists a 科目 changed here, which 弥生’s 発生 does not follow', () => {
    const { a, ledger } = switchedBook();
    exportYear(2026);
    const paid = ledger.txs().find((t) => t.sourceRef === 'J-000006#1')!;
    recategorizeTx(ledger, paid.id, paid.version, { categoryId: a.meet }, '科目を直す（試験）', w);
    expect(fixList(books).map((f) => [f.subject, f.label, f.date])).toEqual([
      ['journal', 'J-000003', '2026-02-11'],
      ['tx', paid.number, '2026-03-05'],
      ['categorized', expect.stringContaining('J-000008'), '2026-03-25'],
    ]);
  });
});

describe('a transaction of the single-entry book', () => {
  it('goes in two journals when the 発生日 and the 日付 differ, each in the year of its day', () => {
    const { a, ledger } = switchedBook();
    exportYear(2026);
    const tx = (accrualDate: string, date: string, memo: string, extra: Partial<Parameters<typeof createTx>[1]> = {}) =>
      createTx(ledger, { kind: 'expense', date, accrualDate, amountYen: 1_200, accountId: a.cash, toAccountId: null, categoryId: a.supp, toCategoryId: null, counterparty: '', memo, department: '', source: 'manual', sourceRef: null, ...extra }, { ...w, by: 'manual' });
    tx('2026-12-20', '2027-01-15', '合成の後払い');
    tx('2026-12-10', '2026-12-10', '合成の同じ日');
    // An item from 弥生 paid back here: the 決済 half only. An item of the book paid in 弥生: the 発生 half only.
    const fromYayoi = openItem(ledger, { kind: 'payable', owner: 'yayoi', ownerRef: 'dg:synthetic-0001', accrualDate: '2026-12-01', dueDate: null, amountYen: 600, categoryId: a.supp, counterparty: '', memo: '合成の弥生の立替', department: '' }, w);
    settleItems(ledger, [{ itemId: fromYayoi.id, expectedVersion: fromYayoi.version }], { date: '2026-12-05', accountId: a.cash }, { ...w, by: 'manual' });
    const ours = openItem(ledger, { kind: 'payable', owner: 'bill', ownerRef: 'synthetic-bill-1', accrualDate: '2026-12-02', dueDate: null, amountYen: 700, categoryId: a.meet, counterparty: '', memo: '合成の請求書', department: '' }, w);
    settleItems(ledger, [{ itemId: ours.id, expectedVersion: ours.version, sourceRef: 'no:2026-12-06:900001' }], { date: '2026-12-06', accountId: a.bank }, { ...w, by: 'yayoi' });

    expect(pieces(2026)).toEqual([
      ['no:2026-12-06:900001', 'accrual', '2026-12-02'],
      ['合成の弥生の立替', 'payment', '2026-12-05'],
      ['合成の同じ日', 'both', '2026-12-10'],
      ['合成の後払い', 'accrual', '2026-12-20'],
    ]);
    expect(pieces(2027)).toEqual([['合成の後払い', 'payment', '2027-01-15']]);
    expect(pieces(2026, '2026-12-05')).toEqual([
      ['no:2026-12-06:900001', 'accrual', '2026-12-02'],
      ['合成の弥生の立替', 'payment', '2026-12-05'],
    ]);
    // The halves alone go through 未払金 (no item of an advance), with the mark of the half.
    const plan = planLedgerExport(books, { fiscalYear: 2026, to: null });
    const later = plan.pieces.find((p) => p.state.tx.memo === '合成の後払い')!;
    expect([later.entry.debitId, later.entry.creditId, later.journal.number.endsWith('/発生')]).toEqual([a.supp, a.pay, true]);

    exportYear(2026);
    expect(pieces(2026)).toEqual([]);
    // The 決済 of 2027 is still to write, and only it.
    const next = planLedgerExport(books, { fiscalYear: 2027, to: null });
    expect(next.pieces.map((p) => [p.piece, p.entry.debitId, p.entry.creditId, p.journal.number.endsWith('/決済')])).toEqual([['payment', a.pay, a.cash, true]]);

    // One journal sent for both halves, then only its 発生日 moved: 弥生 has the old day, so fix by hand (not sent again).
    const same = ledger.txs().find((t) => t.memo === '合成の同じ日')!;
    const halves = () => fixList(books).filter((f) => f.subject === 'half');
    expect(halves()).toEqual([]);
    updateTx(ledger, same.id, same.version, { ...same, accrualDate: '2026-12-08' }, '発生日を直す（試験）', { ...w, by: 'manual' });
    expect(halves().map((f) => [f.subjectId, f.why])).toEqual([[`${same.id}:both`, '弥生へ書き出したあとで取引を直しました']]);
    expect(pieces(2026)).toEqual([]);
  });

  it('refuses the export without a bridge account, with characters 弥生 cannot read, when the plan changed, and before the switch', () => {
    const { a, ledger } = switchedBook();
    exportYear(2026);
    // Paid before the 発生日 (前払): no 前払金 in this book.
    createTx(ledger, { kind: 'expense', date: '2026-12-01', accrualDate: '2026-12-15', amountYen: 5_000, accountId: a.bank, toAccountId: null, categoryId: a.meet, toCategoryId: null, counterparty: '', memo: '合成の前払い', department: '', source: 'manual', sourceRef: null }, { ...w, by: 'manual' });
    let plan = planLedgerExport(books, { fiscalYear: 2026, to: null });
    expect(plan.missing.map((p) => [p.piece, p.role])).toEqual([
      ['payment', 'prepaid'],
      ['accrual', 'prepaid'],
    ]);
    const missing = refusal(() => recordLedgerExport(books, { fiscalYear: 2026, to: null, planHash: plan.hash }, ACTOR, LATER, ROWS));
    expect([missing.code, missing.message.includes(plan.pieces[0]!.state.tx.number)]).toEqual(['validation', true]);
    // A money account cannot bridge; 立替金 can (chosen in the settings).
    expect(() => saveBridges(books, { prepaid: a.cash }, 0, ACTOR, LATER)).toThrow(/口座でない資産・負債/);
    expect(refusal(() => saveBridges(books, { prepaid: a.adv }, 3, ACTOR, LATER)).code).toBe('conflict');
    saveBridges(books, { prepaid: a.adv }, 0, ACTOR, LATER);
    // The plan changed since the preview (the bridge): 409.
    expect(refusal(() => recordLedgerExport(books, { fiscalYear: 2026, to: null, planHash: plan.hash }, ACTOR, LATER, ROWS)).code).toBe('conflict');
    plan = planLedgerExport(books, { fiscalYear: 2026, to: null });
    expect(plan.missing).toEqual([]);
    // A character 弥生 cannot read (Shift_JIS): 422 with the number and where.
    createTx(ledger, { kind: 'expense', date: '2026-12-03', accrualDate: '2026-12-03', amountYen: 300, accountId: a.cash, toAccountId: null, categoryId: a.supp, toCategoryId: null, counterparty: '', memo: '合成の𠮷', department: '', source: 'manual', sourceRef: null }, { ...w, by: 'manual' });
    plan = planLedgerExport(books, { fiscalYear: 2026, to: null });
    expect(plan.unencodable.map((u) => [u.field, u.chars])).toEqual([['摘要', '𠮷']]);
    expect(refusal(() => recordLedgerExport(books, { fiscalYear: 2026, to: null, planHash: plan.hash }, ACTOR, LATER, ROWS)).message).toContain('𠮷');
    // More rows than allowed at once.
    expect(refusal(() => recordLedgerExport(books, { fiscalYear: 2026, to: '2026-12-02', planHash: planLedgerExport(books, { fiscalYear: 2026, to: '2026-12-02' }).hash }, ACTOR, LATER, { rows: 0 })).message).toContain('0 行まで');
    // Nothing was kept by the refusals.
    expect(Number((books.db.prepare('SELECT count(*) AS n FROM yayoi_ledger_exports').get() as { n: number }).n)).toBe(1);
  });

  it('is refused before the switch (版 1)', () => {
    openBooks();
    expect(() => recordLedgerExport(books, { fiscalYear: 2026, to: null, planHash: '0'.repeat(64) }, ACTOR, NOW, ROWS)).toThrow(LedgerRefused);
  });
});

// ---- the API

const ORIGIN = `http://${TEST_HOST}`;
const DEMO_NOW = '2026-12-01T00:00:00.000Z';
const YEAR = 2026;

async function demoApp(version: '1' | '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, DEMO_NOW, { bookVersion: version })!;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(DEMO_NOW) + ++tick * 1000).toISOString(), demoBooks: demo });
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
    return { status: res.statusCode, json: json as any, raw: res.rawPayload, headers: res.headers };
  };
  return { ledger: demo.ledger, call };
}

describe('the API before the switch (版 1)', () => {
  it('answers 409 ledger_inactive to every route after the permission, and the old 弥生 goes on', async () => {
    const d = await demoApp('1');
    const inactive = LEDGER_REFUSALS.ledger_inactive.message;
    const calls: ['GET' | 'PUT' | 'POST', string, unknown?][] = [
      ['GET', `/api/books/ledger/yayoi/plan?fiscalYear=${YEAR}`],
      ['POST', '/api/books/ledger/yayoi/export', { fiscalYear: YEAR, planHash: '0'.repeat(64) }],
      ['GET', '/api/books/ledger/yayoi/exports/yl_0123456789abcdef'],
      ['POST', '/api/books/ledger/yayoi/fixed', { subject: 'half', subjectId: 'tx_0123456789abcdef:both', digest: 'x' }],
      ['GET', '/api/books/ledger/yayoi/bridges'],
      ['PUT', '/api/books/ledger/yayoi/bridges', { expectedVersion: 0, accounts: {} }],
    ];
    for (const [method, url, body] of calls) {
      const res = await d.call(EDITOR_C, method, url, body);
      expect(res.status, `${method} ${url}`).toBe(409);
      expect(res.json.message).toBe(inactive);
      expect((await d.call(VIEWER_B, method, url, body)).status, `${method} ${url} (会計を見る)`).toBe(403);
    }
    expect((await d.call(NOACCESS_D, 'GET', `/api/books/ledger/yayoi/plan?fiscalYear=${YEAR}`)).status).toBe(403);
    // The old books' 弥生 and its count are as before.
    const old = await d.call(EDITOR_C, 'GET', `/api/books/yayoi/plan?fiscalYear=${YEAR}`);
    expect(old.status).toBe(200);
    const summary = (await d.call(EDITOR_C, 'GET', `/api/books/summary?fiscalYear=${YEAR}`)).json;
    expect(summary.sectionCounts.yayoi).toBe(summary.yayoi.unexported + summary.yayoi.changedAfterExport);
    expect(Number((d.ledger.db.prepare('SELECT count(*) AS n FROM yayoi_ledger_exports').get() as { n: number }).n)).toBe(0);
  });
});

describe('the API after the switch (版 2)', () => {
  it('previews, writes the file once, keeps it, and counts what is left', async () => {
    const d = await demoApp('2');
    const plan = async () => (await d.call(EDITOR_C, 'GET', `/api/books/ledger/yayoi/plan?fiscalYear=${YEAR}`)).json as YayoiLedgerPlan;
    const first = await plan();
    // The demo: 4 transactions of one day and 1 付け替え in one journal each; the sponsor's money received after the
    // 発生日 in two, through 未収入金.
    expect(first.entries.map((e) => e.piece)).toEqual(['both', 'both', 'whole', 'both', 'whole', 'accrual', 'payment']);
    const due = first.entries.filter((e) => e.bridgeRole === 'receivable');
    expect(due.map((e) => [e.piece, e.debit, e.credit])).toEqual([
      ['accrual', '未収入金', '協賛金'],
      ['payment', '普通預金', '未収入金'],
    ]);
    expect([first.count, first.missingBridges, first.unencodable, first.toFix, first.exports]).toEqual([7, [], [], [], []]);
    expect(first.bridges.bridges.map((b) => [b.role, b.usedTitle])).toEqual([
      ['advance', '立替金'],
      ['payable', '未払金'],
      ['receivable', '未収入金'],
      ['prepaid', '前払金'],
      ['deferred', null],
    ]);
    const summary = async () => (await d.call(VIEWER_B, 'GET', `/api/books/summary?fiscalYear=${YEAR}`)).json.sectionCounts.yayoi as number;
    expect(await summary()).toBe(7);

    // An old preview is refused (409) once the book changed; the new one is written.
    const tx = d.ledger.db.prepare("SELECT id, version FROM ledger_tx WHERE kind='expense' AND voided=0 ORDER BY ord LIMIT 1").get() as { id: string; version: number };
    expect((await d.call(VIEWER_B, 'POST', '/api/books/ledger/yayoi/export', { fiscalYear: YEAR, planHash: first.planHash })).status).toBe(403);
    const voided = await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${tx.id}/void`, { expectedVersion: tx.version, reason: '試験で取り消す' });
    expect(voided.status).toBe(200);
    expect((await d.call(EDITOR_C, 'POST', '/api/books/ledger/yayoi/export', { fiscalYear: YEAR, planHash: first.planHash })).status).toBe(409);
    const second = await plan();
    expect(second.count).toBe(6);
    const sent = await d.call(EDITOR_C, 'POST', '/api/books/ledger/yayoi/export', { fiscalYear: YEAR, planHash: second.planHash });
    expect([sent.status, sent.json.count]).toEqual([200, 6]);

    const file = await d.call(EDITOR_C, 'GET', `/api/books/ledger/yayoi/exports/${sent.json.exportId}`);
    expect(file.status).toBe(200);
    expect(String(file.headers['content-type'])).toContain('shift_jis');
    const parsed = parseYayoiJournals(new Uint8Array(file.raw));
    expect(parsed.problems).toEqual([]);
    expect(parsed.journals.map((j) => (j.oursTx ? j.oursTx.half : 'none'))).toEqual([null, null, null, null, 'accrual', 'payment']);

    const after = await plan();
    expect([after.count, after.exports.map((x) => x.journals), await summary()]).toEqual([0, [6], 0]);
    expect((await d.call(EDITOR_C, 'POST', '/api/books/ledger/yayoi/export', { fiscalYear: YEAR, planHash: after.planHash })).status).toBe(422);
  });

  it('lists a transaction changed after it went to 弥生, and takes it off once fixed in 弥生', async () => {
    const d = await demoApp('2');
    const first = (await d.call(EDITOR_C, 'GET', `/api/books/ledger/yayoi/plan?fiscalYear=${YEAR}`)).json as YayoiLedgerPlan;
    expect((await d.call(EDITOR_C, 'POST', '/api/books/ledger/yayoi/export', { fiscalYear: YEAR, planHash: first.planHash })).status).toBe(200);
    const tx = d.ledger.db.prepare("SELECT id, version FROM ledger_tx WHERE kind='income' AND item_id IS NULL ORDER BY ord LIMIT 1").get() as { id: string; version: number };
    expect((await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${tx.id}/void`, { expectedVersion: tx.version, reason: '試験で取り消す' })).status).toBe(200);
    const plan = (await d.call(EDITOR_C, 'GET', `/api/books/ledger/yayoi/plan?fiscalYear=${YEAR}`)).json as YayoiLedgerPlan;
    expect(plan.count).toBe(0);
    expect(plan.toFix.map((f) => [f.subject, f.subjectId, f.why])).toEqual([['half', `${tx.id}:both`, '弥生へ書き出したあとで取引を取り消しました']]);
    const fix = plan.toFix[0]!;
    expect((await d.call(EDITOR_C, 'POST', '/api/books/ledger/yayoi/fixed', { subject: fix.subject, subjectId: fix.subjectId, digest: 'stale' })).status).toBe(409);
    const done = await d.call(EDITOR_C, 'POST', '/api/books/ledger/yayoi/fixed', { subject: fix.subject, subjectId: fix.subjectId, digest: fix.digest });
    expect([done.status, done.json.toFix]).toEqual([200, []]);
    // Put back: 弥生 is to have it again.
    expect((await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${tx.id}/restore`, { expectedVersion: tx.version + 1, reason: '試験で戻す' })).status).toBe(200);
    const again = (await d.call(EDITOR_C, 'GET', `/api/books/ledger/yayoi/plan?fiscalYear=${YEAR}`)).json as YayoiLedgerPlan;
    expect([again.count, again.toFix.map((f) => f.subjectId)]).toEqual([0, [`${tx.id}:both`]]);
  });

  it('keeps the bridge accounts chosen, with the version, and refuses a money account', async () => {
    const d = await demoApp('2');
    const accounts = (await d.call(EDITOR_C, 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
    const id = (name: string) => accounts.find((x) => x.name === name)!.id;
    const put = (body: unknown) => d.call(EDITOR_C, 'PUT', '/api/books/ledger/yayoi/bridges', body);
    expect((await put({ expectedVersion: 0, accounts: { prepaid: id('現金') } })).status).toBe(422);
    const saved = await put({ expectedVersion: 0, accounts: { prepaid: id('立替金') } });
    expect([saved.status, saved.json.version, saved.json.bridges.find((b: { role: string }) => b.role === 'prepaid').usedTitle]).toEqual([200, 1, '立替金']);
    expect((await put({ expectedVersion: 0, accounts: { prepaid: null } })).status).toBe(409);
    // Back to the default: the account of the name (前払金 in the demo's accounts).
    const back = await put({ expectedVersion: 1, accounts: { prepaid: null } });
    expect([back.status, back.json.bridges.find((b: { role: string }) => b.role === 'prepaid').usedTitle]).toEqual([200, '前払金']);
    expect((await d.call(VIEWER_B, 'GET', '/api/books/ledger/yayoi/bridges')).status).toBe(403);
  });
});
