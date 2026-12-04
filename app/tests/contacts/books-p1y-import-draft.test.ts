import { describe, expect, it } from 'vitest';
import type { AccountView } from '../../src/shared/books.js';
import type { YayoiImportItemView, YayoiImportRowView, YayoiLedgerImportPreview } from '../../src/shared/books-yayoi.js';
import {
  choicesText,
  directionOf,
  EMPTY_DRAFT,
  importButton,
  itemOrder,
  matchChoices,
  pairChoices,
  sameDecision,
  sidesOf,
  sumOfItems,
  sumOfTxs,
  unknownKindNames,
  withDecision,
  withKind,
  withoutDecision,
} from '../../src/client/components/books/ledger/yayoiImportDraft.js';

// 弥生からの取り込みの画面 (P1y-4): the choices sent with the preview and the import (one text for one draft), the
// items a settlement may be paired with, the book's transactions a journal may be matched with, and what the import
// button does. Synthetic data only.

const row = (r: Partial<YayoiImportRowView> & { line: number }): YayoiImportRowView => ({
  ref: `dg:${r.line}`,
  action: 'new',
  date: '2026-01-20',
  amountYen: 1_500,
  memo: '',
  entry: '',
  shape: 'tx',
  reason: '',
  becomes: '',
  choices: ['later', 'matched'],
  chosen: null,
  matchTxs: [],
  ...r,
});

const item = (ref: string, accrualDate: string, amountYen: number, f: Partial<YayoiImportItemView> = {}): YayoiImportItemView => ({
  ref,
  itemId: null,
  label: '合成の発生',
  kind: 'payable',
  accrualDate,
  amountYen,
  category: '旅費交通費',
  listAccount: '立替金',
  counterparty: '',
  memo: '',
  department: '',
  ...f,
});

const preview = (p: Partial<YayoiLedgerImportPreview>): YayoiLedgerImportPreview => ({
  dryRun: true,
  encoding: 'shift_jis',
  counts: { new: 0, mismatch: 0, ours: 0, duplicate: 0, changed: 0, later: 0, matched: 0, unreadable: 0 },
  rows: [],
  newAccounts: [],
  txs: [],
  newItems: [],
  openItems: [],
  pairs: [],
  mismatches: [],
  changed: [],
  writes: { journals: 0, txs: 0, items: 0, settled: 0, matched: 0, ours: 0 },
  planToken: '0'.repeat(64),
  importId: null,
  ...p,
});

const account = (id: string, name: string, kind: AccountView['kind'], money = false): AccountView => ({ id, name, sub: '', kind, group: '', money, label: '', title: name, taxClass: '対象外', active: true, used: false, version: 1 });

describe('the choices sent', () => {
  it('gives one text for one draft, whatever order things were chosen in, and none when nothing is chosen', () => {
    expect(choicesText(EMPTY_DRAFT)).toBe('');
    const a = withKind(withDecision(withDecision(EMPTY_DRAFT, { kind: 'later', ref: 'dg:b' }), { kind: 'pair', ref: 'dg:a', itemRefs: ['dg:x'] }), '合成の勘定', 'expense');
    const b = withDecision(withKind(withDecision(EMPTY_DRAFT, { kind: 'pair', ref: 'dg:a', itemRefs: ['dg:x'] }), '合成の勘定', 'expense'), { kind: 'later', ref: 'dg:b' });
    expect(choicesText(a)).toBe(choicesText(b));
    expect(JSON.parse(choicesText(a))).toEqual({ kinds: { 合成の勘定: 'expense' }, decisions: [{ kind: 'pair', ref: 'dg:a', itemRefs: ['dg:x'] }, { kind: 'later', ref: 'dg:b' }] });
    // Taken away again: back to nothing sent.
    expect(choicesText(withKind(withoutDecision(withoutDecision(a, 'dg:a'), 'dg:b'), '合成の勘定', null))).toBe('');
  });

  it('tells the same choice whatever the order of its items or keys', () => {
    expect(sameDecision({ kind: 'matched', ref: 'r', txIds: ['tx_a', 'tx_b'] }, { ref: 'r', txIds: ['tx_b', 'tx_a'], kind: 'matched' } as never)).toBe(true);
    expect(sameDecision({ kind: 'categorize', ref: 'r', categoryId: 'ac_1' }, { kind: 'categorize', ref: 'r', categoryId: 'ac_1', accrualDate: '2026-01-02' })).toBe(false);
    expect(sameDecision(null, undefined)).toBe(true);
    expect(sameDecision({ kind: 'later', ref: 'r' }, null)).toBe(false);
  });

  it('lists the new 科目 whose kind is to be chosen, and keeps those chosen', () => {
    const p = preview({
      newAccounts: [
        { name: '合成の勘定', sub: '', kind: null, money: false, chosen: false },
        { name: '合成の勘定', sub: '合成の補助', kind: null, money: false, chosen: false },
        { name: '合成の費用', sub: '', kind: 'expense', money: false, chosen: true },
        { name: '旅費交通費', sub: '', kind: 'expense', money: false, chosen: false },
      ],
    });
    expect(unknownKindNames(p)).toEqual(['合成の勘定', '合成の費用']);
  });
});

describe('組む: the items a settlement may pay', () => {
  const s1 = row({ line: 4, ref: 'dg:s1', shape: 'settlement', date: '2026-01-12', amountYen: 1_500, entry: '立替金／普通預金', choices: ['pair', 'categorize', 'later', 'matched'] });
  const s2 = row({ line: 5, ref: 'dg:s2', shape: 'settlement', date: '2026-01-13', amountYen: 1_500, entry: '立替金／普通預金', choices: ['pair', 'categorize', 'later', 'matched'] });
  const a = item('dg:a', '2026-01-10', 1_500);
  const b = item('dg:b', '2026-01-11', 1_500);
  const late = item('dg:late', '2026-01-30', 1_500);
  const owed = item('dg:owed', '2026-01-09', 800, { listAccount: '未払金' });
  const due = item('dg:due', '2026-01-09', 1_500, { kind: 'receivable' });
  const book = item('item:it_0123456789abcdef', '2026-01-05', 700, { itemId: 'it_0123456789abcdef', label: '弥生から取り込んだ発生' });
  const p = preview({
    rows: [row({ line: 2, ref: 'dg:a', shape: 'accrual' }), row({ line: 3, ref: 'dg:b', shape: 'accrual' }), s1, s2, row({ line: 6, ref: 'dg:late', shape: 'accrual' }), row({ line: 7, ref: 'dg:owed', shape: 'accrual' }), row({ line: 8, ref: 'dg:due', shape: 'accrual', action: 'later' })],
    newItems: [a, b, late, owed, due],
    openItems: [book],
    pairs: [
      { settlementRef: 'dg:s1', itemRefs: ['dg:a'], pairedBy: 'sum' },
      { settlementRef: 'dg:s2', itemRefs: ['dg:b'], pairedBy: 'sum' },
    ],
  });

  it('offers the same list account and direction, on or before its day, with what another settlement holds said', () => {
    const offered = pairChoices(s1, p, EMPTY_DRAFT);
    expect(offered.map((c) => c.item.ref)).toEqual(['item:it_0123456789abcdef', 'dg:a', 'dg:b']);
    expect(offered.find((c) => c.item.ref === 'dg:b')!.pairedWith).toEqual({ line: 5, by: 'sum' });
    expect(offered.find((c) => c.item.ref === 'dg:a')!.pairedWith).toBeNull();
    // An item another row's choice in the draft takes is not offered.
    const taken = withDecision(EMPTY_DRAFT, { kind: 'pair', ref: 'dg:s2', itemRefs: ['dg:a'] });
    expect(pairChoices(s1, p, taken).map((c) => c.item.ref)).toEqual(['item:it_0123456789abcdef', 'dg:b']);
  });

  it('reads the list account from 弥生 sides when nothing is paired, and always offers the server candidates', () => {
    const lone = row({ line: 9, ref: 'dg:lone', shape: 'settlement', action: 'mismatch', date: '2026-01-31', amountYen: 999, entry: '立替金／現金', choices: ['pair', 'categorize', 'later', 'matched'] });
    const q = { ...p, pairs: [], mismatches: [{ ref: 'dg:lone', line: 9, reason: 'unpaired_settlement' as const, note: '', candidates: ['dg:owed'] }] };
    expect(pairChoices(lone, q, EMPTY_DRAFT).map((c) => c.item.ref)).toEqual(['dg:owed']);
    const none = { ...q, mismatches: [] };
    expect(pairChoices(lone, none, EMPTY_DRAFT).map((c) => c.item.ref)).toEqual(['item:it_0123456789abcdef', 'dg:a', 'dg:b', 'dg:late']);
    // Money in: a receivable's list account is on 弥生's credit side.
    const collect = row({ line: 10, ref: 'dg:in', shape: 'settlement', date: '2026-01-31', entry: '普通預金／立替金', choices: ['pair', 'categorize', 'later', 'matched'] });
    expect(pairChoices(collect, none, EMPTY_DRAFT).map((c) => c.item.ref)).toEqual([]);
    expect(pairChoices({ ...collect, entry: '普通預金／立替金' }, { ...none, rows: [...none.rows.filter((r) => r.ref !== 'dg:due'), row({ line: 8, ref: 'dg:due', shape: 'accrual' })] }, EMPTY_DRAFT).map((c) => c.item.ref)).toEqual(['dg:due']);
  });

  it('adds up and orders what is chosen', () => {
    expect(sumOfItems(['dg:b', 'item:it_0123456789abcdef'], p)).toBe(2_200);
    expect(itemOrder(['dg:b', 'item:it_0123456789abcdef', 'dg:b'], p)).toEqual(['item:it_0123456789abcdef', 'dg:b']);
  });

  it('tells which way a settlement goes from its items, else from the money account', () => {
    expect(directionOf(s1, p, [])).toBe('payable');
    const lone = row({ line: 9, ref: 'dg:lone', shape: 'settlement', entry: '普通預金／前受金' });
    const accounts = [account('ac_bank', '普通預金', 'asset', true), account('ac_pre', '前受金', 'liability')];
    expect(directionOf(lone, preview({}), accounts)).toBe('receivable');
    expect(directionOf({ ...lone, entry: '前受金／普通預金' }, preview({}), accounts)).toBe('payable');
    expect(directionOf(lone, preview({}), [])).toBeNull();
    expect(sidesOf('旅費交通費・会議費／現金')).toEqual({ debit: '旅費交通費・会議費', credit: '現金' });
    expect(sidesOf('')).toBeNull();
  });
});

describe('基盤で記録済み: the book’s transactions', () => {
  const tx = (txId: string, number: string, amountYen: number) => ({ txId, number, kind: 'expense' as const, date: '2026-01-20', accrualDate: '2026-01-20', amountYen, memo: '', counterparty: '', account: '現金', sourceLabel: '手入力' });
  const r1 = row({ line: 2, ref: 'dg:r1', amountYen: 1_000, matchTxs: [tx('tx_a', 'T-2026-000001', 600), tx('tx_b', 'T-2026-000002', 400), tx('tx_c', 'T-2026-000003', 1_000)] });
  const r2 = row({ line: 3, ref: 'dg:r2', amountYen: 1_000, matchTxs: [tx('tx_c', 'T-2026-000003', 1_000)] });
  const p = preview({ rows: [r1, r2] });

  it('says which another row took, and adds up those chosen', () => {
    const draft = withDecision(EMPTY_DRAFT, { kind: 'matched', ref: 'dg:r2', txIds: ['tx_c'] });
    expect(matchChoices(r1, p, draft).map((c) => [c.tx.number, c.takenBy])).toEqual([
      ['T-2026-000001', null],
      ['T-2026-000002', null],
      ['T-2026-000003', 3],
    ]);
    expect(sumOfTxs(['tx_a', 'tx_b'], r1)).toBe(1_000);
  });
});

describe('the import button', () => {
  const writes = { journals: 0, txs: 0, items: 0, settled: 0, matched: 0, ours: 0 };

  it('waits while a journal does not fit, imports what is new, keeps only the keys of a file sent from here', () => {
    const waiting = importButton(preview({ writes: { ...writes, journals: 3, txs: 3 }, mismatches: [{ ref: 'dg:a', line: 4, reason: 'unpaired_settlement', note: '', candidates: [] }, { ref: 'dg:a', line: 4, reason: 'closed_period', note: '', candidates: [] }] }));
    expect([waiting.can, waiting.label]).toEqual([false, '仕訳 3 件を取り込む']);
    expect(waiting.why).toContain('1 件');
    expect(importButton(preview({ writes: { ...writes, journals: 3, txs: 3 } }))).toEqual({ can: true, label: '仕訳 3 件を取り込む', why: null });
    const ours = importButton(preview({ writes: { ...writes, ours: 5 } }));
    expect([ours.can, ours.label]).toEqual([true, '弥生の番号だけ控える（5 件）']);
    const nothing = importButton(preview({}));
    expect([nothing.can, nothing.label]).toEqual([false, '取り込む仕訳はありません']);
  });
});
