import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { conversionDecisions, conversionPreview, saveConversionDecisions } from '../../src/server/books/ledger/switch.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';

// 切り替えの下見の画面 (P1-PV): a settlement decided as a plain 収入・支出 has left the mismatches, and the preview still
// gives its old journal, so the screen can show what was decided next to it. Synthetic data only.

const NOW = '2026-12-04T10:00:00.000Z';
const ACTOR = 'u-test';
let dir = '';
let books: BooksStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-pv-preview-'));
  books = new BooksStore(dir);
});

afterEach(() => {
  books.close();
  rmSync(dir, { recursive: true, force: true });
});

function journal(date: string, lines: [NewJournal['lines'][number]['side'], string, number][]): NewJournal {
  return {
    date,
    fiscalYear: Number(date.slice(0, 4)),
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
    lines: lines.map(([side, accountId, amountYen]) => ({ side, accountId, amountYen, taxClass: '対象外', department: '', partner: '' })),
  };
}

describe('the preview for the screen', () => {
  it('gives the old journal of a settlement decided as a plain 収入・支出', () => {
    const make = (name: string, kind: 'asset' | 'expense', money = false) => books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
    const bank = make('普通預金', 'asset', true);
    const adv = make('立替金', 'asset');
    const supp = make('消耗品費', 'expense');
    books.setOpenings(2026, [{ accountId: bank, amountYen: 10_000 }], ACTOR, NOW);
    books.insertJournal(journal('2026-06-01', [['debit', adv, 1_234], ['credit', bank, 1_234]]), null, ACTOR, NOW); // J-000001: pairs with nothing

    const before = conversionPreview(books);
    expect(before.plan.mismatches.map((m) => [m.ref, m.reason])).toEqual([['J-000001', 'unpaired_settlement']]);
    expect(Object.keys(before.journals)).toEqual(['J-000001']);

    saveConversionDecisions(books, [{ kind: 'categorize', settlementRef: 'J-000001', categoryId: supp }], conversionDecisions(books).version, { actor: ACTOR, now: NOW });
    const after = conversionPreview(books);
    expect(after.plan.mismatches).toEqual([]);
    expect(after.plan.txs.map((t) => [t.ref, t.kind, t.categoryId])).toEqual([['J-000001', 'expense', supp]]);
    expect(after.journals['J-000001']?.lines.map((l) => [l.side, l.amountYen])).toEqual([
      ['debit', 1_234],
      ['credit', 1_234],
    ]);
  });
});
