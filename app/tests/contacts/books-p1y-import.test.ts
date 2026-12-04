import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { YayoiImportChoices, YayoiLedgerImportPreview } from '../../src/shared/books-yayoi.js';
import { DomainError } from '../../src/server/domain/types.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { createTx, LEDGER_REFUSALS, LedgerRefused, LedgerStore, moneyBalance, openItem, setClosedThrough, settleItems } from '../../src/server/books/ledger/index.js';
import { conversionPreview, RevertRefused, revertSwitch, switchToLedger } from '../../src/server/books/ledger/switch.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { encodeShiftJis, parseYayoiJournals } from '../../src/server/books/yayoi.js';
import { checkOpenings, fixList, importPreviewOf, planLedgerExport, planLedgerImport, readImportChoices, recordLedgerImport, YAYOI_LEDGER_TABLES } from '../../src/server/books/yayoi-ledger/index.js';
import { EDITOR_C, NOACCESS_D, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 弥生からの取り込み after the switch (版 '2', P1y-3): a 弥生 file told apart (duplicates, sent from here, imported
// before or after the switch, changed in 弥生, new), the new journals planned as the single-entry book's rows with the
// book's open items offered to the payments, what does not fit decided by a person (組む・科目を決める・あとで・基盤で
// 記録済み), the write (by 弥生, owner 弥生), the refusals, the book's rules checked first, the export of an item from
// 弥生 paid here, the way back on the day, 弥生's opening balances compared, and the API. Synthetic data only.

vi.setConfig({ testTimeout: 60_000 });

const NOW = '2026-12-04T10:00:00.000Z';
const LATER = '2026-12-04T11:00:00.000Z';
const ACTOR = 'u-test';

let dir = '';
let books: BooksStore;
let opened: BooksStore | null = null;
let app: FastifyInstance | null = null;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p1y-import-'));
});

afterEach(async () => {
  await app?.close();
  app = null;
  opened?.close();
  opened = null;
  rmSync(dir, { recursive: true, force: true });
});

// ---- 弥生's files (synthetic)

interface YRow {
  no?: string;
  date: string;
  debit: string;
  credit: string;
  yen: number;
  memo?: string;
  partner?: string;
  dsub?: string;
  csub?: string;
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
/** One journal of two lines, as 弥生 writes it (識別フラグ 2000, 27 項目). */
const yrow = (r: YRow) =>
  ['2000', r.no ?? '', '', r.date.replaceAll('-', '/'), r.debit, r.dsub ?? '', '', '対象外', String(r.yen), '0', r.credit, r.csub ?? '', '', '対象外', String(r.yen), '0', r.memo ?? '', '', '', '0', '', '', '', '', 'no', r.partner ?? '', '']
    .map(cell)
    .join(',');
const yfile = (rows: (YRow | string)[]) => encodeShiftJis(rows.map((r) => `${typeof r === 'string' ? r : yrow(r)}\r\n`).join(''));
const keyOf = (r: YRow) => parseYayoiJournals(yfile([r])).journals[0]!.key;

// ---- the book

type Side = NewJournal['lines'][number]['side'];

const openBooks = () => {
  books = new BooksStore(dir);
  opened = books;
  return books;
};

/**
 * An old book (版 '1') switched to the single-entry book: J-000001 a 協賛金 from 弥生; J-000002 an advance from 弥生
 * (旅費交通費／立替金 1,500, not paid back: an open item after the switch); J-000003 a 会議費 made here, not sent.
 */
const J1: YRow = { no: '1', date: '2026-02-01', debit: '普通預金', credit: '協賛金', yen: 90_000, memo: '合成の協賛' };
const J2: YRow = { no: '2', date: '2026-03-05', debit: '旅費交通費', credit: '立替金', yen: 1_500, memo: '合成の立替（イ）' };

function switchedBook() {
  openBooks();
  const make = (name: string, kind: 'asset' | 'liability' | 'equity' | 'income' | 'expense', money = false, active = true) =>
    books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active }, ACTOR, NOW).id;
  const a = {
    cash: make('現金', 'asset', true),
    bank: make('普通預金', 'asset', true),
    adv: make('立替金', 'asset'),
    pay: make('未払金', 'liability'),
    eq: make('繰越利益', 'equity'),
    spon: make('協賛金', 'income'),
    supp: make('消耗品費', 'expense'),
    meet: make('会議費', 'expense'),
    trav: make('旅費交通費', 'expense'),
    gone: make('合成廃止費', 'expense', false, false),
  };
  books.setOpenings(2026, [
    { accountId: a.bank, amountYen: 400_000 },
    { accountId: a.cash, amountYen: 30_000 },
    { accountId: a.eq, amountYen: -430_000 },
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
  // From 弥生 before the switch: the key and the content's digest as the old import kept them.
  const fromYayoi = (r: YRow, debit: string, credit: string) => {
    const p = parseYayoiJournals(yfile([r])).journals[0]!;
    const row = books.insertJournal(nj(r.date, [['debit', debit, r.yen], ['credit', credit, r.yen]], { source: 'yayoi', yayoiKey: p.key, yayoiNo: r.no ?? '', memo: p.memo }), null, ACTOR, NOW);
    books.setMeta(`yayoi.digest.${row.id}`, p.digest);
  };
  fromYayoi(J1, a.bank, a.spon);
  fromYayoi(J2, a.trav, a.adv);
  books.insertJournal(nj('2026-03-01', [['debit', a.meet, 2_000], ['credit', a.cash, 2_000]], { memo: '合成の会議' }), null, ACTOR, NOW);
  const p = conversionPreview(books);
  expect(p.blockers).toEqual([]);
  switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
  return { a, ledger: LedgerStore.of(books) };
}

const w = { actor: ACTOR, now: LATER };
const preview = (data: Uint8Array, choices: YayoiImportChoices = {}) => importPreviewOf(planLedgerImport(books, data, choices), { dryRun: true, importId: null });
const importFile = (data: Uint8Array, choices: YayoiImportChoices = {}) => recordLedgerImport(books, { data, label: 'yayoi.csv', choices, planToken: planLedgerImport(books, data, choices).token }, ACTOR, LATER);
const refusal = (fn: () => unknown): DomainError => {
  try {
    fn();
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
  throw new Error('not refused');
};
const count = (table: string) => Number((books.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);

// The first file: what was there before the switch, one sent from here, and new journals of every shape.
const A: YRow[] = [
  J1, // 1: imported before the switch, the same
  { ...J2, yen: 1_600 }, // 2: imported before the switch, changed in 弥生 since
  { date: '2026-03-01', debit: '会議費', credit: '現金', yen: 2_000, memo: '合成の会議 [KB J-000003]' }, // 3: sent from here
  { no: '10', date: '2026-04-01', debit: '普通預金', credit: '協賛金', yen: 50_000, memo: '合成の協賛（新）', partner: '合成商事' }, // 4: 収入
  { no: '11', date: '2026-04-02', debit: '会議費', credit: '現金', yen: 3_000, memo: '合成の会議（新）' }, // 5: 支出
  { no: '12', date: '2026-04-03', debit: '現金', credit: '普通預金', yen: 10_000, memo: '合成の引き出し' }, // 6: 移動
  { no: '13', date: '2026-04-05', debit: '消耗品費', credit: '立替金', yen: 2_500, memo: '合成の立替（ロ）' }, // 7: 発生
  { no: '17', date: '2026-04-06', debit: '旅費交通費', credit: '立替金', yen: 800, memo: '合成の立替（ハ）' }, // 8: 発生 (left open)
  { no: '14', date: '2026-04-20', debit: '立替金', credit: '現金', yen: 4_000, memo: '合成の立替の精算' }, // 9: 決済 = J-000002's item + 7
  { no: '15', date: '2026-04-21', debit: '立替金', credit: '現金', yen: 999, memo: '合成の精算（組めない）' }, // 10: 決済, pairs with nothing
  { no: '16', date: '2026-04-22', debit: '合成謎科目', credit: '現金', yen: 700, memo: '合成の謎' }, // 11: a 科目 of unknown kind
  { no: '10', date: '2026-04-01', debit: '普通預金', credit: '協賛金', yen: 50_000, memo: '合成の協賛（新）', partner: '合成商事' }, // 12: 4 again
];
const fileA = () => yfile([...A, '2000,,,2026/13/40,現金,,,対象外,1,0,協賛金,,,対象外,1,0,,,,0,,,,,no,,']); // 13: unreadable

describe('telling 弥生’s journals apart and planning the new ones', () => {
  it('reads the file: imported, sent from here, changed in 弥生, new rows planned, and what is to be decided', () => {
    const { a, ledger } = switchedBook();
    const item = ledger.items({ owner: 'migration' })[0]!;
    const p = preview(fileA());
    expect(p.rows.map((r) => [r.line, r.action])).toEqual([
      [1, 'duplicate'],
      [2, 'changed'],
      [3, 'ours'],
      [4, 'new'],
      [5, 'new'],
      [6, 'new'],
      [7, 'new'],
      [8, 'new'],
      [9, 'new'],
      [10, 'mismatch'],
      [11, 'mismatch'],
      [12, 'duplicate'],
      [13, 'unreadable'],
    ]);
    expect(p.counts).toMatchObject({ new: 6, mismatch: 2, ours: 1, duplicate: 2, changed: 1, unreadable: 1, later: 0, matched: 0 });
    // Changed in 弥生: what it became here (the old journal and its item), not changed here.
    expect(p.changed.map((c) => [c.line, c.targets[0]])).toEqual([[2, 'J-000002']]);
    expect(p.rows[1]!.becomes).toContain('J-000002');
    // The new rows: what each becomes.
    const row = (line: number) => p.rows.find((r) => r.line === line)!;
    expect([4, 5, 6, 7, 8, 9].map((n) => [row(n).shape, row(n).becomes])).toEqual([
      ['tx', '収入 1 件'],
      ['tx', '支出 1 件'],
      ['tx', '移動 1 件'],
      ['accrual', '未払の項目（立替金）'],
      ['accrual', '未払の項目（立替金）'],
      ['settlement', '立替金の決済（項目 2 件を返す）'],
    ]);
    // The settlement pays the book's open item from before the switch (J-000002, offered as item:<id>) and the file's own.
    expect(p.pairs).toEqual([{ settlementRef: 'no:2026-04-20:14', itemRefs: [`item:${item.id}`, 'no:2026-04-05:13'], pairedBy: 'sum' }]);
    expect(p.openItems.map((o) => [o.ref, o.label, o.listAccount, o.amountYen])).toEqual([[`item:${item.id}`, 'J-000002（切り替えの前の発生）', '立替金', 1_500]]);
    expect(p.newItems.map((it) => it.ref)).toEqual(['no:2026-04-05:13', 'no:2026-04-06:17']);
    // What does not fit, and what may be chosen for it.
    expect(p.mismatches.map((m) => [m.line, m.reason, m.candidates])).toEqual([
      [10, 'unpaired_settlement', ['no:2026-04-06:17']],
      [11, 'account_kind', []],
    ]);
    expect(row(10).choices).toEqual(['pair', 'categorize', 'later', 'matched']);
    expect(row(11).choices).toEqual(['later', 'matched']);
    expect([row(1).choices, row(3).choices, row(13).choices]).toEqual([[], [], []]);
    expect(p.newAccounts).toEqual([{ name: '合成謎科目', sub: '', kind: null, money: false, chosen: false }]);
    // The 収入 keeps 弥生's 取引先 as 相手先; every transaction is from 弥生, with its key as the record.
    expect(p.txs.find((t) => t.journalRef === 'no:2026-04-01:10')).toMatchObject({ kind: 'income', account: '普通預金', category: '協賛金', counterparty: '合成商事', amountYen: 50_000 });
    expect(p.writes).toEqual({ journals: 6, txs: 5, items: 2, settled: 2, matched: 0, ours: 1 });
    // Reading writes nothing.
    expect(YAYOI_LEDGER_TABLES.map(count)).toEqual(YAYOI_LEDGER_TABLES.map(() => 0));
    expect(books.accountByName('合成謎科目', '')).toBeNull();
    // The same file and choices give the same token; other choices another.
    expect(planLedgerImport(books, fileA()).token).toBe(p.planToken);
    expect(planLedgerImport(books, fileA(), { kinds: { 合成謎科目: 'expense' } }).token).not.toBe(p.planToken);
    void a;
  });

  it('imports once with the choices, pays the book’s items, keeps the keys, and reads the same file as done', () => {
    const { a, ledger } = switchedBook();
    const old = ledger.items({ owner: 'migration' })[0]!;
    const choices: YayoiImportChoices = { kinds: { 合成謎科目: 'expense' }, decisions: [{ kind: 'categorize', ref: 'no:2026-04-21:15', categoryId: a.meet }] };
    const p = preview(fileA(), choices);
    expect(p.mismatches).toEqual([]);
    expect(p.rows.find((r) => r.line === 10)!.becomes).toBe('支出 1 件（科目を決めた）');
    expect(p.newAccounts).toEqual([{ name: '合成謎科目', sub: '', kind: 'expense', money: false, chosen: true }]);
    expect(p.writes).toEqual({ journals: 8, txs: 7, items: 2, settled: 2, matched: 0, ours: 1 });

    const out = importFile(fileA(), choices);
    expect(out.importId).toMatch(/^yi_[0-9a-f]{16}$/);
    const mine = ledger.txs("source='yayoi'");
    expect(mine.map((t) => [t.sourceRef, t.kind, t.amountYen])).toEqual([
      ['no:2026-04-01:10', 'income', 50_000],
      ['no:2026-04-02:11', 'expense', 3_000],
      ['no:2026-04-03:12', 'move', 10_000],
      ['no:2026-04-20:14#1', 'expense', 1_500],
      ['no:2026-04-20:14#2', 'expense', 2_500],
      ['no:2026-04-21:15', 'expense', 999],
      ['no:2026-04-22:16', 'expense', 700],
    ]);
    // The old item (J-000002) and the file's advance are paid back by 弥生's settlement, with their own 科目 and 発生日.
    expect(ledger.item(old.id)!.openYen).toBe(0);
    const items = ledger.items({ owner: 'yayoi' });
    expect(items.map((it) => [it.ownerRef, it.amountYen, it.openYen, it.categoryId])).toEqual([
      ['no:2026-04-05:13', 2_500, 0, a.supp],
      ['no:2026-04-06:17', 800, 800, a.trav],
    ]);
    const paidOld = mine.find((t) => t.sourceRef === 'no:2026-04-20:14#1')!;
    expect([paidOld.itemId, paidOld.categoryId, paidOld.accrualDate, paidOld.date, paidOld.accountId]).toEqual([old.id, a.trav, '2026-03-05', '2026-04-20', a.cash]);
    // The 科目 of unknown kind was made with the kind chosen.
    expect(books.accountByName('合成謎科目', '')).toMatchObject({ kind: 'expense', money: 0, active: 1, tax_class: '対象外' });
    // The money accounts moved as 弥生's lines did.
    expect(moneyBalance(ledger, a.cash, '2026-04-30')).toBe(30_000 - 2_000 - 3_000 + 10_000 - 4_000 - 999 - 700);
    expect(moneyBalance(ledger, a.bank, '2026-04-30')).toBe(400_000 + 90_000 + 50_000 - 10_000);
    // The keys: 8 imported (the advances with 立替金 as their list account) and the one sent from here.
    const keys = books.db.prepare('SELECT key, what, list_account_id FROM yayoi_ledger_keys ORDER BY key').all() as { key: string; what: string; list_account_id: string | null }[];
    expect(keys.filter((k) => k.what === 'imported').length).toBe(8);
    expect(keys.filter((k) => k.what === 'ours').map((k) => k.key)).toEqual([keyOf(A[2]!)]);
    expect(keys.filter((k) => k.list_account_id !== null).map((k) => [k.key, k.list_account_id])).toEqual([
      ['no:2026-04-05:13', a.adv],
      ['no:2026-04-06:17', a.adv],
    ]);
    expect(books.db.prepare('SELECT label, journals, txs, items, matched, ours, later FROM yayoi_ledger_imports').get()).toEqual({ label: 'yayoi.csv', journals: 8, txs: 7, items: 2, matched: 0, ours: 1, later: 0 });
    // Nothing of it is 弥生で手で直す (what came from 弥生 is as 弥生 has it).
    expect(fixList(books)).toEqual([]);

    // The same file again: nothing new, nothing to write.
    const again = preview(fileA(), choices);
    expect(again.rows.filter((r) => r.line >= 4 && r.line <= 11).map((r) => r.action)).toEqual(Array(8).fill('duplicate'));
    expect([again.counts.new, again.counts.mismatch, again.writes]).toEqual([0, 0, { journals: 0, txs: 0, items: 0, settled: 0, matched: 0, ours: 0 }]);
    expect(refusal(() => importFile(fileA(), choices)).code).toBe('validation');
    expect(ledger.txs("source='yayoi'").length).toBe(7);

    // The next file: a settlement of the advance left open pays the book's item from 弥生 (its list account kept).
    const next = yfile([...A, { no: '18', date: '2026-05-01', debit: '立替金', credit: '普通預金', yen: 800, memo: '合成の立替の精算（ハ）' }]);
    const left = items[1]!;
    const q = preview(next, choices);
    expect(q.pairs).toEqual([{ settlementRef: 'no:2026-05-01:18', itemRefs: [`item:${left.id}`], pairedBy: 'sum' }]);
    expect(q.openItems.map((o) => [o.ref, o.label])).toEqual([[`item:${left.id}`, '弥生から取り込んだ発生']]);
    importFile(next, choices);
    expect(ledger.item(left.id)!.openYen).toBe(0);
    // Nothing of it goes back to 弥生: the export plans only what 弥生 does not have.
    expect(planLedgerExport(books, { fiscalYear: 2026, to: null }).pieces.map((x) => x.state.tx.sourceRef)).toEqual(['J-000003']);
  });

  it('leaves a journal for later, and matches one with a transaction here so its halves are not sent', () => {
    const { a, ledger } = switchedBook();
    const here = createTx(
      ledger,
      { kind: 'expense', date: '2026-04-08', accrualDate: '2026-04-08', amountYen: 1_200, accountId: a.cash, toAccountId: null, categoryId: a.meet, toCategoryId: null, counterparty: '', memo: '合成の打ち合わせ', department: '', source: 'manual', sourceRef: null },
      { ...w, by: 'manual' },
    );
    const fromYayoi = ledger.txBySource('migration', 'J-000001')!;
    const B: YRow[] = [
      { no: '20', date: '2026-04-08', debit: '会議費', credit: '現金', yen: 1_200, memo: '合成の打ち合わせ（弥生）' },
      { no: '21', date: '2026-04-09', debit: '会議費', credit: '現金', yen: 400, memo: '合成の会議（あとで）' },
      { no: '22', date: '2026-02-01', debit: '普通預金', credit: '協賛金', yen: 90_000, memo: '合成の協賛（二度目）' },
    ];
    const first = preview(yfile(B));
    expect(first.rows.map((r) => r.action)).toEqual(['new', 'new', 'new']);
    // 基盤で記録済み: the book's live transactions of the same amount and day are offered.
    expect(first.rows[0]!.matchTxs.map((t) => [t.number, t.sourceLabel, t.account])).toEqual([[here.number, '手入力', '現金']]);
    expect(first.rows[2]!.matchTxs.map((t) => t.txId)).toEqual([fromYayoi.id]);

    // Matching a transaction 弥生 has already (it came from 弥生) is refused for that journal.
    const wrong: YayoiImportChoices = {
      decisions: [
        { kind: 'matched', ref: 'no:2026-04-08:20', txIds: [here.id] },
        { kind: 'later', ref: 'no:2026-04-09:21' },
        { kind: 'matched', ref: 'no:2026-02-01:22', txIds: [fromYayoi.id] },
      ],
    };
    const p = preview(yfile(B), wrong);
    expect(p.rows.map((r) => r.action)).toEqual(['matched', 'later', 'mismatch']);
    expect(p.mismatches.map((m) => [m.ref, m.reason])).toEqual([['no:2026-02-01:22', 'decision_invalid']]);
    expect(p.mismatches[0]!.note).toContain('もう弥生にあります');
    expect(refusal(() => importFile(yfile(B), wrong)).code).toBe('validation');

    const choices: YayoiImportChoices = { decisions: [...wrong.decisions!.slice(0, 2), { kind: 'later', ref: 'no:2026-02-01:22' }] };
    expect(preview(yfile(B), choices).writes).toEqual({ journals: 0, txs: 0, items: 0, settled: 0, matched: 1, ours: 0 });
    importFile(yfile(B), choices);
    // Nothing written to the book; the transaction's two halves are in 弥生 now, so the export leaves it out.
    expect(ledger.txs("source='yayoi'")).toEqual([]);
    expect(books.db.prepare('SELECT tx_id, half, piece, how FROM yayoi_ledger_halves ORDER BY half').all()).toEqual([
      { tx_id: here.id, half: 'accrual', piece: 'both', how: 'matched' },
      { tx_id: here.id, half: 'payment', piece: 'both', how: 'matched' },
    ]);
    expect(planLedgerExport(books, { fiscalYear: 2026, to: null }).pieces.map((x) => x.state.tx.id)).not.toContain(here.id);
    expect(books.db.prepare('SELECT later, matched FROM yayoi_ledger_imports').get()).toEqual({ later: 2, matched: 1 });
    // Later comes again; matched is done.
    const again = preview(yfile(B));
    expect(again.rows.map((r) => [r.action, r.reason])).toEqual([
      ['duplicate', '取り込み済み（基盤で記録済み）'],
      ['new', ''],
      ['new', ''],
    ]);
    // The same transaction cannot be matched again for a half 弥生 has now.
    const twice = preview(yfile([{ ...B[0]!, no: '23' }]), { decisions: [{ kind: 'matched', ref: 'no:2026-04-08:23', txIds: [here.id] }] });
    expect(twice.mismatches.map((m) => m.reason)).toEqual(['decision_invalid']);
  });

  it('pairs a settlement as the person chose, and refuses what does not add up', () => {
    const { ledger } = switchedBook();
    const old = ledger.items({ owner: 'migration' })[0]!;
    const C: YRow[] = [
      { no: '30', date: '2026-04-05', debit: '消耗品費', credit: '立替金', yen: 1_500, memo: '合成の立替（同額）' },
      { no: '31', date: '2026-04-20', debit: '立替金', credit: '現金', yen: 1_500, memo: '合成の精算（同額）' },
    ];
    // Two items of the same amount: the earliest is proposed; the person picks the other one.
    expect(preview(yfile(C)).pairs[0]!.itemRefs).toEqual([`item:${old.id}`]);
    const chosen = preview(yfile(C), { decisions: [{ kind: 'pair', ref: 'no:2026-04-20:31', itemRefs: ['no:2026-04-05:30'] }] });
    expect(chosen.pairs).toEqual([{ settlementRef: 'no:2026-04-20:31', itemRefs: ['no:2026-04-05:30'], pairedBy: 'decision' }]);
    const bad = preview(yfile(C), { decisions: [{ kind: 'pair', ref: 'no:2026-04-20:31', itemRefs: [`item:${old.id}`, 'no:2026-04-05:30'] }] });
    expect(bad.mismatches.map((m) => [m.ref, m.reason])).toEqual([['no:2026-04-20:31', 'decision_invalid']]);
    // 組む on what is not a settlement does not fit either.
    const notSettlement = preview(yfile(C), { decisions: [{ kind: 'pair', ref: 'no:2026-04-05:30', itemRefs: [`item:${old.id}`] }] });
    expect(notSettlement.mismatches.map((m) => [m.ref, m.reason])).toEqual([['no:2026-04-05:30', 'decision_invalid']]);
    importFile(yfile(C), { decisions: [{ kind: 'pair', ref: 'no:2026-04-20:31', itemRefs: ['no:2026-04-05:30'] }] });
    expect(ledger.item(old.id)!.openYen).toBe(1_500);
    expect(ledger.items({ owner: 'yayoi' }).map((it) => it.openYen)).toEqual([0]);
  });

  it('does not offer 立替精算’s items, and matches 弥生’s one transfer with the refunds made here one by one', () => {
    const { a, ledger } = switchedBook();
    const old = ledger.items({ owner: 'migration' })[0]!;
    const claim = (ref: string, yen: number, day: string) =>
      openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: ref, accrualDate: day, dueDate: null, amountYen: yen, categoryId: a.trav, counterparty: '', memo: '合成の立替（申請）', department: '' }, w);
    const one = claim('cl_synthetic0001', 600, '2026-04-01');
    const two = claim('cl_synthetic0002', 400, '2026-04-02');
    const D = yfile([{ no: '70', date: '2026-04-15', debit: '立替金', credit: '普通預金', yen: 1_000, memo: '合成の立替の振込（まとめて）' }]);
    const ref = 'no:2026-04-15:70';
    // Not refunded here yet: the claims' items are not offered to 弥生's settlement (立替精算 keeps their state).
    const p = preview(D);
    expect(p.openItems.map((o) => o.itemId)).toEqual([old.id]);
    expect(p.mismatches.map((m) => [m.reason, m.candidates])).toEqual([['unpaired_settlement', [`item:${old.id}`]]]);
    // Refunded here one by one (立替精算), in one transfer in 弥生: the refunds of that day are offered.
    const refunds = settleItems(ledger, [{ itemId: one.id, expectedVersion: one.version }, { itemId: two.id, expectedVersion: two.version }], { date: '2026-04-15', accountId: a.bank }, { ...w, by: 'claim' });
    const ids = refunds.map((t) => t.id);
    expect(preview(D).rows[0]!.matchTxs.map((t) => t.txId)).toEqual(ids);
    const pieces = () => planLedgerExport(books, { fiscalYear: 2026, to: null }).pieces.filter((x) => ids.includes(x.state.tx.id)).map((x) => [x.piece, x.bridge?.id]);
    expect(pieces()).toEqual([
      ['accrual', a.adv],
      ['accrual', a.adv],
      ['payment', a.adv],
      ['payment', a.adv],
    ]);
    // One of them alone does not add up to 弥生's amount.
    expect(preview(D, { decisions: [{ kind: 'matched', ref, txIds: [ids[0]!] }] }).mismatches.map((m) => m.reason)).toEqual(['decision_invalid']);
    const choices: YayoiImportChoices = { decisions: [{ kind: 'matched', ref, txIds: ids }] };
    expect(preview(D, choices).rows.map((r) => [r.action, r.becomes])).toEqual([['matched', `${refunds[0]!.number}・${refunds[1]!.number} と同じお金の動き（決済を弥生にあるものとします）`]]);
    importFile(D, choices);
    // 弥生 has both 決済 now: only their 発生 go, nothing twice, and nothing to fix by hand.
    expect(pieces()).toEqual([
      ['accrual', a.adv],
      ['accrual', a.adv],
    ]);
    expect(fixList(books)).toEqual([]);
    expect(ledger.txs("source='yayoi'")).toEqual([]);
  });
});

describe('refusals and the book’s rules', () => {
  it('refuses a plan that changed since the preview (409), what is left to decide (422), and the old book (409)', () => {
    const { a, ledger } = switchedBook();
    const choices: YayoiImportChoices = { kinds: { 合成謎科目: 'expense' }, decisions: [{ kind: 'later', ref: 'no:2026-04-21:15' }] };
    const token = planLedgerImport(books, fileA(), choices).token;
    // Other choices than the previewed ones.
    expect(refusal(() => recordLedgerImport(books, { data: fileA(), label: 'x', choices: {}, planToken: token }, ACTOR, LATER)).code).toBe('conflict');
    // The book changed: the old item the file's settlement pays was paid here meanwhile.
    const old = ledger.items({ owner: 'migration' })[0]!;
    settleItems(ledger, [{ itemId: old.id, expectedVersion: old.version }], { date: '2026-04-10', accountId: a.cash }, { ...w, by: 'manual' });
    expect(refusal(() => recordLedgerImport(books, { data: fileA(), label: 'x', choices, planToken: token }, ACTOR, LATER)).code).toBe('conflict');
    // Left to decide: refused, whatever the token.
    expect(refusal(() => importFile(fileA())).code).toBe('validation');
    // Nothing was kept by the refusals.
    expect(YAYOI_LEDGER_TABLES.map(count)).toEqual(YAYOI_LEDGER_TABLES.map(() => 0));
    expect([ledger.txs("source='yayoi'").length, books.accountByName('合成謎科目', '')]).toEqual([0, null]);
    // The choices are read strictly; a wrong decision names its row (decisions.<ref>) for the screen.
    const field = (text: string) => {
      try {
        readImportChoices(text);
      } catch (err) {
        return [(err as { field: string | null }).field, (err as Error).message];
      }
      return null;
    };
    expect(field('{"decisions":[{"kind":"later","ref":"a"},{"kind":"later","ref":"a"}]}')).toEqual(['decisions.a', '同じ仕訳に 2 つの扱いがあります。']);
    expect(field('{"decisions":[{"kind":"later","ref":"a"},{"kind":"matched","ref":"b","txIds":[]}]}')?.[0]).toBe('decisions.b');
    expect(field('{"decisions":[{"kind":"guess","ref":"c"}]}')?.[0]).toBe('decisions.c');
    expect(field('not json')?.[0]).toBe('choices');
    expect(field('{"kinds":{"合成":"cash"}}')?.[0]).toBe('choices');
  });

  it('is refused before the switch (版 1)', () => {
    openBooks();
    expect(() => recordLedgerImport(books, { data: yfile([J1]), label: 'x', choices: {}, planToken: '0'.repeat(64) }, ACTOR, NOW)).toThrow(LedgerRefused);
  });

  it('checks the book’s rules before writing: a money account’s start, a 科目 not in use, the input, the closing day', () => {
    const { ledger } = switchedBook();
    const rows: YRow[] = [
      { no: '40', date: '2025-12-20', debit: '会議費', credit: '現金', yen: 100, memo: '合成の起点より前' },
      { no: '41', date: '2026-04-01', debit: '合成廃止費', credit: '現金', yen: 200, memo: '合成の使わない科目' },
      { no: '42', date: '2026-04-02', debit: '会議費', credit: '現金', yen: 300, memo: '合成の長い相手先', partner: 'ア'.repeat(61) },
      { no: '43', date: '2026-04-03', debit: '会議費', credit: '現金', yen: 400, memo: '合成の締め' },
    ];
    const p = preview(yfile(rows));
    expect(p.mismatches.map((m) => [m.ref, m.reason])).toEqual([
      ['no:2025-12-20:40', 'before_opening'],
      ['no:2026-04-01:41', 'account_inactive'],
      ['no:2026-04-02:42', 'invalid_row'],
    ]);
    setClosedThrough(ledger, '2026-04-03', '試験で締める', w);
    expect(preview(yfile(rows)).mismatches.map((m) => [m.ref, m.reason])).toEqual([
      ['no:2025-12-20:40', 'closed_period'],
      ['no:2026-04-01:41', 'account_inactive'],
      ['no:2026-04-02:42', 'invalid_row'],
      ['no:2026-04-03:43', 'closed_period'],
    ]);
  });
});

describe('what comes after an import', () => {
  it('pays an item from 弥生 back here through its list account on the export (立替金, not 未払金)', () => {
    const { a, ledger } = switchedBook();
    importFile(yfile([{ no: '50', date: '2026-04-06', debit: '旅費交通費', credit: '立替金', yen: 800, memo: '合成の立替（返すのは基盤）' }]));
    const item = ledger.items({ owner: 'yayoi' })[0]!;
    settleItems(ledger, [{ itemId: item.id, expectedVersion: item.version }], { date: '2026-04-10', accountId: a.cash }, { ...w, by: 'manual' });
    const plan = planLedgerExport(books, { fiscalYear: 2026, to: null });
    const paid = plan.pieces.find((x) => x.state.tx.itemId === item.id)!;
    // 弥生 has the 発生 (旅費交通費／立替金): only the 決済 goes, through the same 立替金.
    expect([paid.piece, paid.role, paid.bridge?.id, paid.entry.debitId, paid.entry.creditId]).toEqual(['payment', 'payable', a.adv, a.adv, a.cash]);
    expect(plan.missing).toEqual([]);
  });

  it('refuses the way back on the day once something was imported', () => {
    switchedBook();
    importFile(yfile([{ no: '60', date: '2026-04-02', debit: '会議費', credit: '現金', yen: 300, memo: '合成の会議' }]));
    let refused: unknown = null;
    try {
      revertSwitch(books, { reason: '試験', actor: ACTOR, now: LATER });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(RevertRefused);
    expect((refused as RevertRefused).reasons.join('')).toContain('弥生からの取り込み 1 回');
  });

  it('compares 弥生’s opening balances with the money accounts, without importing them', () => {
    switchedBook();
    const file = encodeShiftJis(
      ['2026/01/01,普通預金,借方,,,400000', '2026/01/01,現金,借方,,,31000', '2026/01/01,立替金,貸方,,,1500', '2026/01/01,繰越利益,貸方,,,429500', '2026/01/01,土地,借方,,,0'].map((l) => `${l}\r\n`).join(''),
    );
    const out = checkOpenings(books, file);
    expect([out.onDate, out.asOf, out.differ, out.problems]).toEqual(['2026-01-01', '2025-12-31', 1, []]);
    expect(out.rows.map((r) => [r.account, r.money, r.yayoiYen, r.baseYen, r.diffYen])).toEqual([
      ['普通預金', true, 400_000, 400_000, 0],
      ['現金', true, 31_000, 30_000, 1_000],
      ['立替金', false, -1_500, null, null],
      ['繰越利益', false, -429_500, null, null],
    ]);
    expect(YAYOI_LEDGER_TABLES.map(count)).toEqual(YAYOI_LEDGER_TABLES.map(() => 0));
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
  const parsed = (res: { statusCode: number; json: () => unknown }) => {
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any };
  };
  const headers = (persona: string) => ({ host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, origin: ORIGIN, 'x-smm-csrf': '1' });
  const upload = async (persona: string, url: string, data: Uint8Array | null, choices?: unknown) => {
    const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
    const parts: Buffer[] = [];
    if (data) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="yayoi.csv"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(data), Buffer.from('\r\n'));
    if (choices !== undefined) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="choices"\r\n\r\n${JSON.stringify(choices)}\r\n`));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return parsed(await app!.inject({ method: 'POST', url, headers: { ...headers(persona), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) }));
  };
  const get = async (persona: string, url: string) => parsed(await app!.inject({ method: 'GET', url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}` } }));
  return { ledger: demo.ledger, upload, get };
}

describe('the API', () => {
  it('answers 409 ledger_inactive before the switch, after the permission', async () => {
    const d = await demoApp('1');
    const inactive = LEDGER_REFUSALS.ledger_inactive.message;
    const data = yfile([{ no: '900', date: `${YEAR}-03-01`, debit: '消耗品費', credit: '現金', yen: 1_100 }]);
    for (const url of ['/api/books/ledger/yayoi/import?dryRun=1', '/api/books/ledger/yayoi/import?dryRun=0&planToken=' + '0'.repeat(64), '/api/books/ledger/yayoi/openings-check']) {
      const res = await d.upload(EDITOR_C, url, data);
      expect([res.status, res.json.message], url).toEqual([409, inactive]);
      expect((await d.upload(VIEWER_B, url, data)).status, `${url} (会計を見る)`).toBe(403);
    }
    expect((await d.get(EDITOR_C, '/api/books/ledger/yayoi/imports')).status).toBe(409);
    expect((await d.get(VIEWER_B, '/api/books/ledger/yayoi/imports')).status).toBe(403);
    expect((await d.get(NOACCESS_D, '/api/books/ledger/yayoi/imports')).status).toBe(403);
  });

  it('previews, imports once with the token, lists the import, and compares the opening balances', async () => {
    const d = await demoApp('2');
    const rows: YRow[] = [
      { no: '901', date: `${YEAR}-03-01`, debit: '消耗品費', credit: '現金', yen: 1_100, memo: '合成の文具' },
      { no: '902', date: `${YEAR}-03-02`, debit: '合成新科目', credit: '現金', yen: 500, memo: '合成の新しい科目' },
    ];
    const data = yfile(rows);
    const url = (dryRun: '0' | '1', token?: string) => `/api/books/ledger/yayoi/import?dryRun=${dryRun}${token ? `&planToken=${token}` : ''}`;
    expect((await d.upload(VIEWER_B, url('1'), data)).status).toBe(403);
    expect((await d.upload(EDITOR_C, url('1'), null)).status).toBe(422);
    expect((await d.upload(EDITOR_C, url('1'), data, 'not an object')).status).toBe(422);
    const first = (await d.upload(EDITOR_C, url('1'), data)).json as YayoiLedgerImportPreview;
    expect([first.dryRun, first.rows.map((r) => r.action), first.newAccounts.map((n) => [n.name, n.kind])]).toEqual([true, ['new', 'mismatch'], [['合成新科目', null]]]);
    // Without the kind: refused; the kind chosen (a Japanese name in the field): previewed again, then imported.
    expect((await d.upload(EDITOR_C, url('0', first.planToken), data)).status).toBe(422);
    const choices = { kinds: { 合成新科目: 'expense' } };
    const second = (await d.upload(EDITOR_C, url('1'), data, choices)).json as YayoiLedgerImportPreview;
    expect([second.counts.new, second.mismatches]).toEqual([2, []]);
    expect((await d.upload(EDITOR_C, url('0', first.planToken), data, choices)).status).toBe(409);
    const done = await d.upload(EDITOR_C, url('0', second.planToken), data, choices);
    expect([done.status, done.json.dryRun, typeof done.json.importId, done.json.writes.txs]).toEqual([200, false, 'string', 2]);
    expect(d.ledger.db.prepare("SELECT count(*) AS n FROM ledger_tx WHERE source='yayoi'").get()).toEqual({ n: 2 });
    // Once only.
    expect((await d.upload(EDITOR_C, url('0', second.planToken), data, choices)).status).toBe(409);
    const third = (await d.upload(EDITOR_C, url('1'), data, choices)).json as YayoiLedgerImportPreview;
    expect(third.rows.map((r) => r.action)).toEqual(['duplicate', 'duplicate']);
    expect((await d.upload(EDITOR_C, url('0', third.planToken), data, choices)).status).toBe(422);

    const list = await d.get(EDITOR_C, '/api/books/ledger/yayoi/imports');
    expect([list.status, list.json.imports.map((x: { label: string; journals: number; txs: number }) => [x.label, x.journals, x.txs])]).toEqual([200, [['yayoi.csv', 2, 2]]]);

    const openings = await d.upload(EDITOR_C, '/api/books/ledger/yayoi/openings-check', encodeShiftJis(`${YEAR}/01/01,普通預金,借方,,,800000\r\n${YEAR}/01/01,現金,借方,,,20000\r\n`));
    expect([openings.status, openings.json.onDate, openings.json.differ]).toEqual([200, `${YEAR}-01-01`, 0]);
  });
});
