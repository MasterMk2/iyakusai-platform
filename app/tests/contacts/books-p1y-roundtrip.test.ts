import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { YayoiImportChoices } from '../../src/shared/books-yayoi.js';
import { categoryTotals, createTx, dailyBalances, LedgerStore, openItem, settleItems, voidTx } from '../../src/server/books/ledger/index.js';
import { conversionPreview, switchToLedger } from '../../src/server/books/ledger/switch.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { booksOf, exportJournal } from '../../src/server/books/views.js';
import { encodeShiftJis, parseYayoiJournals, yayoiCsv } from '../../src/server/books/yayoi.js';
import { importPreviewOf, ledgerExportCsv, planLedgerExport, planLedgerImport, recordLedgerExport, recordLedgerImport } from '../../src/server/books/yayoi-ledger/index.js';

// 弥生との往復 (版 '2', P1y-3: the design's §6 の 1 と 3). Synthetic data only.
// 1. A file written here and read back is nothing new: the single-entry book's export (収入・支出・移動・付け替え, a 収入・
//    支出 whose 発生日 and 日付 differ, items paid whose 発生 came from 弥生 or was made here, a withdrawal) and the old
//    books' file ([KB J-…]) preview with 0 journals to import.
// 2. 弥生 → the book → 弥生: two 弥生 files imported (the second holds the first, and settlements of advances of the
//    first), then the book's own transactions exported: "弥生's books" (its opening balances, its file and the export)
//    and the book end every day with the same balance on every money account, and the same totals by 科目; 弥生 written
//    out again in full (with 伝票No) imports as nothing new and changes no balance.

vi.setConfig({ testTimeout: 60_000 });

const NOW = '2026-12-04T10:00:00.000Z';
const LATER = '2026-12-04T11:00:00.000Z';
const ACTOR = 'u-test';
const w = { actor: ACTOR, now: LATER };

let dir = '';
let books: BooksStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p1y-roundtrip-'));
  books = new BooksStore(dir);
});

afterEach(() => {
  books.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---- 弥生's files (synthetic)

interface YRow {
  no: string;
  date: string;
  debit: string;
  credit: string;
  yen: number;
  memo: string;
}

const yrow = (r: YRow) => ['2000', r.no, '', r.date.replaceAll('-', '/'), r.debit, '', '', '対象外', String(r.yen), '0', r.credit, '', '', '対象外', String(r.yen), '0', r.memo, '', '', '0', '', '', '', '', 'no', '', ''].join(',');
const yfile = (rows: YRow[]) => encodeShiftJis(rows.map((r) => `${yrow(r)}\r\n`).join(''));
/** A file as 弥生 writes it out again: every journal numbered (伝票No), from `from` on for those without one. */
function renumbered(file: Uint8Array, from: number): Buffer {
  const text = new TextDecoder('shift_jis').decode(file);
  let n = from;
  return encodeShiftJis(
    text
      .split('\r\n')
      .filter(Boolean)
      .map((line) => `${line.startsWith('2000,,') ? `2000,${n++}${line.slice('2000,'.length)}` : line}\r\n`)
      .join(''),
  );
}

// ---- the book

type Side = NewJournal['lines'][number]['side'];
type Kind = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

const OPENING = { bank: 500_000, cash: 50_000 };

/** A book switched with its accounts and opening balances only (no old journals). */
function switchedBook() {
  const make = (name: string, kind: Kind, money = false) => books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
  const a = {
    cash: make('現金', 'asset', true),
    bank: make('普通預金', 'asset', true),
    adv: make('立替金', 'asset'),
    pay: make('未払金', 'liability'),
    recv: make('未収入金', 'asset'),
    eq: make('繰越利益', 'equity'),
    spon: make('協賛金', 'income'),
    supp: make('消耗品費', 'expense'),
    meet: make('会議費', 'expense'),
    trav: make('旅費交通費', 'expense'),
  };
  books.setOpenings(2026, [
    { accountId: a.bank, amountYen: OPENING.bank },
    { accountId: a.cash, amountYen: OPENING.cash },
    { accountId: a.eq, amountYen: -(OPENING.bank + OPENING.cash) },
  ], ACTOR, NOW);
  const p = conversionPreview(books);
  expect(p.blockers).toEqual([]);
  switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
  return { a, ledger: LedgerStore.of(books) };
}

const preview = (data: Uint8Array, choices: YayoiImportChoices = {}) => importPreviewOf(planLedgerImport(books, data, choices), { dryRun: true, importId: null });
const importFile = (data: Uint8Array, choices: YayoiImportChoices = {}) => recordLedgerImport(books, { data, label: 'yayoi.csv', choices, planToken: planLedgerImport(books, data, choices).token }, ACTOR, LATER);
const exportYear = (year: number) => {
  const plan = planLedgerExport(books, { fiscalYear: year, to: null });
  expect(plan.missing).toEqual([]);
  const out = recordLedgerExport(books, { fiscalYear: year, to: null, planHash: plan.hash }, ACTOR, LATER, { rows: 5_000 });
  return ledgerExportCsv(books, out.id)!.csv;
};

// 弥生's first file: 収入・支出・移動, three advances and one settlement of two of them.
const FIRST: YRow[] = [
  { no: '1', date: '2026-01-10', debit: '普通預金', credit: '協賛金', yen: 100_000, memo: '合成の協賛' },
  { no: '2', date: '2026-01-15', debit: '会議費', credit: '現金', yen: 2_000, memo: '合成の会議' },
  { no: '3', date: '2026-01-20', debit: '現金', credit: '普通預金', yen: 20_000, memo: '合成の引き出し' },
  { no: '4', date: '2026-02-01', debit: '旅費交通費', credit: '立替金', yen: 3_000, memo: '合成の立替（イ）' },
  { no: '5', date: '2026-02-02', debit: '消耗品費', credit: '立替金', yen: 1_200, memo: '合成の立替（ロ）' },
  { no: '6', date: '2026-02-03', debit: '会議費', credit: '立替金', yen: 800, memo: '合成の立替（ハ）' },
  { no: '7', date: '2026-02-10', debit: '立替金', credit: '現金', yen: 4_200, memo: '合成の立替の精算（イ・ロ）' },
];
// The second holds the first (弥生 writes the year out), the settlement of the third advance, one more advance left
// for the book to pay back, and more 収入・支出.
const SECOND: YRow[] = [
  ...FIRST,
  { no: '8', date: '2026-03-01', debit: '立替金', credit: '普通預金', yen: 800, memo: '合成の立替の精算（ハ）' },
  { no: '9', date: '2026-03-05', debit: '旅費交通費', credit: '立替金', yen: 2_600, memo: '合成の立替（ニ）' },
  { no: '10', date: '2026-03-10', debit: '消耗品費', credit: '普通預金', yen: 5_000, memo: '合成の備品' },
  { no: '11', date: '2026-03-15', debit: '普通預金', credit: '協賛金', yen: 30_000, memo: '合成の協賛（二）' },
];

/** The book's own after the imports: every kind, 発生日 apart from 日付, items paid here, a withdrawal. */
function bookOwn(a: ReturnType<typeof switchedBook>['a'], ledger: LedgerStore) {
  const tx = (kind: 'income' | 'expense' | 'move' | 'reclass', date: string, amountYen: number, f: { accountId?: string; toAccountId?: string; categoryId?: string; toCategoryId?: string; accrualDate?: string; memo: string }) =>
    createTx(
      ledger,
      {
        kind,
        date,
        accrualDate: f.accrualDate ?? date,
        amountYen,
        accountId: f.accountId ?? null,
        toAccountId: f.toAccountId ?? null,
        categoryId: f.categoryId ?? null,
        toCategoryId: f.toCategoryId ?? null,
        counterparty: '',
        memo: f.memo,
        department: '',
        source: 'manual',
        sourceRef: null,
      },
      { ...w, by: 'manual' },
    );
  tx('income', '2026-04-01', 15_000, { accountId: a.bank, categoryId: a.spon, memo: '合成の協賛（基盤）' });
  tx('expense', '2026-04-02', 1_500, { accountId: a.cash, categoryId: a.meet, memo: '合成の会議（基盤）' });
  tx('move', '2026-04-03', 10_000, { accountId: a.bank, toAccountId: a.cash, memo: '合成の補充' });
  tx('reclass', '2026-04-04', 300, { categoryId: a.meet, toCategoryId: a.supp, memo: '合成の付け替え' });
  tx('expense', '2026-04-20', 2_000, { accountId: a.cash, categoryId: a.supp, accrualDate: '2026-04-10', memo: '合成の後払い' });
  const gone = tx('expense', '2026-04-21', 999, { accountId: a.cash, categoryId: a.meet, memo: '合成の取り消し' });
  voidTx(ledger, gone.id, gone.version, '試験で取り消す', { ...w, by: 'manual' });
  // The advance from 弥生 left open (ニ), paid back here.
  const fromYayoi = ledger.items({ owner: 'yayoi' }).find((it) => it.openYen > 0)!;
  settleItems(ledger, [{ itemId: fromYayoi.id, expectedVersion: fromYayoi.version }], { date: '2026-04-25', accountId: a.cash }, { ...w, by: 'manual' });
  // An advance made here (立替精算) and paid back here: both halves go to 弥生.
  const claim = openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl_synthetic0001', accrualDate: '2026-04-05', dueDate: null, amountYen: 1_000, categoryId: a.trav, counterparty: '', memo: '合成の立替（申請）', department: '' }, w);
  settleItems(ledger, [{ itemId: claim.id, expectedVersion: claim.version }], { date: '2026-04-28', accountId: a.bank }, { ...w, by: 'claim' });
}

/** 弥生's books: each money account's balance at the end of every day of the year, from its files and its openings. */
function yayoiDaily(files: Uint8Array[], name: string, opening: number): { date: string; balanceYen: number }[] {
  const byDay = new Map<string, number>();
  for (const f of files) for (const j of parseYayoiJournals(f).journals) for (const l of j.lines) if (l.account === name) byDay.set(j.date, (byDay.get(j.date) ?? 0) + (l.side === 'debit' ? l.amountYen : -l.amountYen));
  const out: { date: string; balanceYen: number }[] = [];
  let n = opening;
  for (let t = Date.UTC(2026, 0, 1); t <= Date.UTC(2026, 11, 31); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    n += byDay.get(date) ?? 0;
    out.push({ date, balanceYen: n });
  }
  return out;
}

/** 弥生's total of an account over the files (debit positive). */
const yayoiTotal = (files: Uint8Array[], name: string) =>
  files.flatMap((f) => parseYayoiJournals(f).journals).flatMap((j) => j.lines).filter((l) => l.account === name).reduce((n, l) => n + (l.side === 'debit' ? l.amountYen : -l.amountYen), 0);

describe('弥生 → the book → 弥生', () => {
  it('keeps every money account’s daily balance, reads its own export as nothing new, and imports 弥生’s full file as nothing new', () => {
    const { a, ledger } = switchedBook();
    const first = yfile(FIRST);
    const second = yfile(SECOND);

    // (a) Two imports: the second file's settlement pays the advance of the first (an item from 弥生 in the book).
    expect(preview(first).writes).toMatchObject({ journals: 7, txs: 5, items: 3, settled: 2 });
    importFile(first);
    const p2 = preview(second);
    expect([p2.counts.duplicate, p2.counts.new, p2.mismatches]).toEqual([7, 4, []]);
    expect(p2.pairs.map((x) => [x.settlementRef, x.itemRefs.map((r) => r.slice(0, 5))])).toEqual([['no:2026-03-01:8', ['item:']]]);
    importFile(second);
    for (const [name, id, opening] of [['普通預金', a.bank, OPENING.bank], ['現金', a.cash, OPENING.cash]] as const) {
      expect(dailyBalances(ledger, id, '2026-01-01', '2026-12-31'), name).toEqual(yayoiDaily([second], name, opening));
    }

    // (b) The book's own, exported: 弥生's books (its file and the export) match the book every day.
    bookOwn(a, ledger);
    const sent = exportYear(2026);
    // One journal for each of the same day; 発生 and 決済 apart when the days differ or an item was paid; the advance
    // from 弥生 paid here goes as its 決済 only, through 立替金 (its account in 弥生); the withdrawal does not go.
    expect(parseYayoiJournals(sent).journals.map((j) => [j.date, j.oursTx?.half ?? 'one', `${j.lines[0]!.account}／${j.lines[1]!.account}`])).toEqual([
      ['2026-04-01', 'one', '普通預金／協賛金'],
      ['2026-04-02', 'one', '会議費／現金'],
      ['2026-04-03', 'one', '現金／普通預金'],
      ['2026-04-04', 'one', '消耗品費／会議費'],
      ['2026-04-05', 'accrual', '旅費交通費／立替金'],
      ['2026-04-10', 'accrual', '消耗品費／未払金'],
      ['2026-04-20', 'payment', '未払金／現金'],
      ['2026-04-25', 'payment', '立替金／現金'],
      ['2026-04-28', 'payment', '立替金／普通預金'],
    ]);
    const files = [second, sent];
    for (const [name, id, opening] of [['普通預金', a.bank, OPENING.bank], ['現金', a.cash, OPENING.cash]] as const) {
      expect(dailyBalances(ledger, id, '2026-01-01', '2026-12-31'), name).toEqual(yayoiDaily(files, name, opening));
    }
    // Every advance is paid back in both books, nothing is left on the bridges, and the totals by 科目 agree.
    expect(ledger.items().filter((it) => it.openYen > 0)).toEqual([]);
    expect([yayoiTotal(files, '立替金'), yayoiTotal(files, '未払金')]).toEqual([0, 0]);
    for (const c of categoryTotals(ledger, 2026)) {
      const total = yayoiTotal(files, c.name);
      expect(c.kind === 'income' ? -total : total, c.name).toBe(c.actualYen);
    }

    // 1. The export read back: nothing to import (each journal is the book's own, by its mark).
    const back = preview(sent);
    expect([back.counts.new, back.counts.mismatch, back.counts.ours, back.rows.length]).toEqual([0, 0, back.rows.length, parseYayoiJournals(sent).journals.length]);

    // (c) 弥生 writes the year out again, numbering every journal: nothing new, no balance changes.
    const full = renumbered(Buffer.concat([second, sent]), 900);
    const again = preview(full);
    expect([again.counts.new, again.counts.mismatch, again.counts.changed, again.counts.duplicate, again.counts.ours]).toEqual([0, 0, 0, SECOND.length, parseYayoiJournals(sent).journals.length]);
    const before = [a.bank, a.cash].map((id) => dailyBalances(ledger, id, '2026-01-01', '2026-12-31'));
    const txs = ledger.txs().length;
    // Importing it keeps 弥生's numbers of the journals sent from here, and writes nothing to the book.
    expect(again.writes).toEqual({ journals: 0, txs: 0, items: 0, settled: 0, matched: 0, ours: parseYayoiJournals(sent).journals.length });
    importFile(full);
    expect([a.bank, a.cash].map((id) => dailyBalances(ledger, id, '2026-01-01', '2026-12-31'))).toEqual(before);
    expect(ledger.txs().length).toBe(txs);
    expect(preview(full).writes).toEqual({ journals: 0, txs: 0, items: 0, settled: 0, matched: 0, ours: 0 });
    // Nothing goes to 弥生 twice: the year has nothing left to export.
    expect(planLedgerExport(books, { fiscalYear: 2026, to: null }).pieces).toEqual([]);
  });

  it('reads a file the old books wrote ([KB J-…]) as nothing new after the switch', () => {
    const make = (name: string, kind: Kind, money = false) => books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
    const cash = make('現金', 'asset', true);
    const eq = make('繰越利益', 'equity');
    const meet = make('会議費', 'expense');
    const spon = make('協賛金', 'income');
    books.setOpenings(2026, [
      { accountId: cash, amountYen: 10_000 },
      { accountId: eq, amountYen: -10_000 },
    ], ACTOR, NOW);
    const nj = (date: string, ls: [Side, string, number][]): NewJournal => ({
      date,
      fiscalYear: 2026,
      form: 'journal',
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
    });
    const one = books.insertJournal(nj('2026-02-01', [['debit', meet, 1_000], ['credit', cash, 1_000]]), null, ACTOR, NOW);
    const two = books.insertJournal(nj('2026-02-02', [['debit', cash, 3_000], ['credit', spon, 3_000]]), null, ACTOR, NOW);
    const b = booksOf(books, () => '');
    const old = encodeShiftJis(yayoiCsv([one, two].map((j) => exportJournal(b, books.journal(j.id)!, books.lines(j.id)))));
    const p = conversionPreview(books);
    switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
    const read = preview(renumbered(old, 500));
    expect(read.rows.map((r) => [r.action, r.reason])).toEqual([
      ['ours', '基盤から書き出した J-000001（切り替えの前の仕訳）'],
      ['ours', '基盤から書き出した J-000002（切り替えの前の仕訳）'],
    ]);
    expect([read.counts.new, read.mismatches]).toEqual([0, []]);
  });
});
