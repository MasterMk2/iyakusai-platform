import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { conversionSourceOf } from '../../src/server/books/ledger/convert-source.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';
import {
  compareCategoryTotals,
  compareDailyBalances,
  dayBefore,
  planConversion,
  subsetSum,
  summarizePlan,
  type ConvAccount,
  type ConversionInput,
  type OldJournal,
  type OldLine,
} from '../../src/server/books/ledger/convert.js';

// 保存の単式化 (P1): the plan that turns the old journals into single-entry transactions, list items and starting
// balances, and the preview's checks. Synthetic data only (names, amounts and numbers are made up).

const A = (id: string, name: string, kind: ConvAccount['kind'], money = false): ConvAccount => ({ id, name, sub: '', kind, money });
const ACCOUNTS: ConvAccount[] = [
  A('cash', '現金', 'asset', true),
  A('bank', '普通預金', 'asset', true),
  A('bank2', '普通預金', 'asset', true),
  A('adv', '立替金', 'asset'),
  A('recv', '未収入金', 'asset'),
  A('pay', '未払金', 'liability'),
  A('eq', '繰越利益', 'equity'),
  A('spon', '協賛金', 'income'),
  A('fee', '出展料', 'income'),
  A('misc', '雑収入', 'income'),
  A('ad', '広告宣伝費', 'expense'),
  A('supp', '消耗品費', 'expense'),
  A('meet', '会議費', 'expense'),
  A('bankfee', '支払手数料', 'expense'),
];

const d = (accountId: string, amountYen: number, partner = ''): OldLine => ({ side: 'debit', accountId, amountYen, partner, department: '' });
const c = (accountId: string, amountYen: number, partner = ''): OldLine => ({ side: 'credit', accountId, amountYen, partner, department: '' });
const J = (ref: string, date: string, lines: OldLine[], extra: Partial<OldJournal> = {}): OldJournal => ({ ref, date, counterparty: '', memo: '', department: '', lines, ...extra });
const input = (journals: OldJournal[], extra: Partial<ConversionInput> = {}): ConversionInput => ({ journals, accounts: ACCOUNTS, ...extra });

describe('収入・支出・移動・付け替え', () => {
  it('makes one 収入 or 支出 per income/expense line, dated the day the money moved', () => {
    const inp = input([
      J('J-000001', '2026-02-01', [d('bank', 50_000), c('spon', 50_000)], { counterparty: '合成商事', department: '渉外' }),
      J('J-000002', '2026-02-03', [d('ad', 12_000), c('cash', 12_000)], { memo: 'ポスター' }),
    ]);
    const plan = planConversion(inp);
    expect(plan.mismatches).toEqual([]);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.date, t.accrualDate, t.amountYen, t.accountId, t.categoryId, t.counterparty])).toEqual([
      ['J-000001', 'income', '2026-02-01', '2026-02-01', 50_000, 'bank', 'spon', '合成商事'],
      ['J-000002', 'expense', '2026-02-03', '2026-02-03', 12_000, 'cash', 'ad', ''],
    ]);
    expect(plan.txs[0]!.department).toBe('渉外');
    expect(plan.txs[1]!.memo).toBe('ポスター');
    expect(compareDailyBalances(inp, plan)).toEqual([]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
  });

  it('keeps a give-back of income as a 支出 with the income category, and a refund of an expense as a 収入', () => {
    const inp = input([J('J-000010', '2026-11-30', [d('spon', 3_000), c('bank', 3_000)]), J('J-000011', '2026-12-01', [d('cash', 500), c('supp', 500)])]);
    const plan = planConversion(inp);
    expect(plan.txs.map((t) => [t.kind, t.categoryId])).toEqual([
      ['expense', 'spon'],
      ['income', 'supp'],
    ]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
  });

  it('turns two money lines into a 移動 from the credited account to the debited one', () => {
    const plan = planConversion(input([J('J-000020', '2026-03-01', [d('bank', 100_000), c('cash', 100_000)])]));
    expect(plan.txs).toMatchObject([{ ref: 'J-000020', kind: 'move', accountId: 'cash', toAccountId: 'bank', categoryId: null, amountYen: 100_000 }]);
  });

  it('turns an old 振替 between two categories of one kind into a 付け替え (from → to)', () => {
    const inp = input([
      J('J-000030', '2026-04-01', [d('meet', 2_000), c('supp', 2_000)]),
      J('J-000031', '2026-04-02', [d('spon', 7_000), c('fee', 7_000)]),
    ]);
    const plan = planConversion(inp);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.categoryId, t.toCategoryId, t.accountId])).toEqual([
      ['J-000030', 'reclass', 'supp', 'meet', null],
      ['J-000031', 'reclass', 'spon', 'fee', null],
    ]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
  });

  it('leaves a 振替 between an income and an expense category to a person', () => {
    const plan = planConversion(input([J('J-000032', '2026-04-03', [d('supp', 1_000), c('misc', 1_000)])]));
    expect(plan.txs).toEqual([]);
    expect(plan.mismatches).toMatchObject([{ ref: 'J-000032', reason: 'mixed_reclass' }]);
  });
});

describe('3 行以上の仕訳', () => {
  it('splits one money line against several categories (a deposit less the bank fee) into #1, #2', () => {
    const inp = input([J('J-000040', '2026-05-01', [d('bank', 9_560), d('bankfee', 440), c('spon', 10_000)])]);
    const plan = planConversion(inp);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.amountYen, t.categoryId])).toEqual([
      ['J-000040#1', 'expense', 440, 'bankfee'],
      ['J-000040#2', 'income', 10_000, 'spon'],
    ]);
    expect(compareDailyBalances(inp, plan)).toEqual([]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
  });

  it('splits one category paid into several money accounts, and moves out of one account into several', () => {
    const inp = input([
      J('J-000041', '2026-05-02', [d('cash', 3_000), d('bank', 7_000), c('fee', 10_000)]),
      J('J-000042', '2026-05-03', [d('cash', 1_000), d('bank2', 2_000), c('bank', 3_000)]),
    ]);
    const plan = planConversion(inp);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.accountId, t.toAccountId, t.amountYen])).toEqual([
      ['J-000041#1', 'income', 'cash', null, 3_000],
      ['J-000041#2', 'income', 'bank', null, 7_000],
      ['J-000042#1', 'move', 'bank', 'cash', 1_000],
      ['J-000042#2', 'move', 'bank', 'bank2', 2_000],
    ]);
    expect(compareDailyBalances(inp, plan)).toEqual([]);
  });

  it('leaves a journal whose money and category lines cannot be paired to a person, and the daily check shows it', () => {
    const inp = input([J('J-000043', '2026-05-04', [d('cash', 3_000), d('bank', 7_000), c('fee', 6_000), c('spon', 4_000)])]);
    const plan = planConversion(inp);
    expect(plan.mismatches).toMatchObject([{ ref: 'J-000043', reason: 'split_ambiguous' }]);
    expect(compareDailyBalances(inp, plan).map((x) => [x.accountId, x.date, x.oldYen, x.newYen])).toEqual([
      ['bank', '2026-05-04', 7_000, 0],
      ['cash', '2026-05-04', 3_000, 0],
    ]);
  });

  it('refuses unknown accounts, unbalanced journals and non-positive amounts', () => {
    const plan = planConversion(
      input([
        J('J-000050', '2026-06-01', [d('nope', 1), c('cash', 1)]),
        J('J-000051', '2026-06-01', [d('supp', 2), c('cash', 1)]),
        J('J-000052', '2026-06-01', [d('supp', 0), c('cash', 0)]),
      ]),
    );
    expect(plan.mismatches.map((m) => [m.ref, m.reason])).toEqual([
      ['J-000050', 'unknown_account'],
      ['J-000051', 'unbalanced'],
      ['J-000052', 'bad_line'],
    ]);
  });
});

describe('立替金（発生と決済）', () => {
  // Three advances in April and May, repaid together in June except the last; one more repaid in cash.
  const advances = [
    J('J-000100', '2026-04-10', [d('supp', 1_200), c('adv', 1_200, '合成太郎')], { memo: '文具' }),
    J('J-000101', '2026-04-20', [d('meet', 800), c('adv', 800)], { memo: '会議の茶菓' }),
    J('J-000102', '2026-05-15', [d('ad', 5_000), c('adv', 5_000)]),
    J('J-000103', '2026-06-01', [d('supp', 300), c('adv', 300)]),
  ];
  const repaid = [J('J-000110', '2026-06-15', [d('adv', 2_000), c('bank', 2_000)]), J('J-000111', '2026-06-20', [d('adv', 300), c('cash', 300)])];

  it('opens an item per advance and settles the earliest ones whose amounts add up to each repayment', () => {
    const inp = input([...repaid, ...advances]);
    const plan = planConversion(inp);
    expect(plan.mismatches).toEqual([]);
    expect(plan.items.map((it) => [it.ref, it.kind, it.listAccountId, it.accrualDate, it.categoryId])).toEqual([
      ['J-000100', 'payable', 'adv', '2026-04-10', 'supp'],
      ['J-000101', 'payable', 'adv', '2026-04-20', 'meet'],
      ['J-000102', 'payable', 'adv', '2026-05-15', 'ad'],
      ['J-000103', 'payable', 'adv', '2026-06-01', 'supp'],
    ]);
    expect(plan.pairs).toEqual([
      { settlementRef: 'J-000110', itemRefs: ['J-000100', 'J-000101'], pairedBy: 'sum' },
      { settlementRef: 'J-000111', itemRefs: ['J-000103'], pairedBy: 'sum' },
    ]);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.date, t.accrualDate, t.accountId, t.categoryId, t.amountYen, t.itemRef, t.memo])).toEqual([
      ['J-000110#1', 'expense', '2026-06-15', '2026-04-10', 'bank', 'supp', 1_200, 'J-000100', '文具'],
      ['J-000110#2', 'expense', '2026-06-15', '2026-04-20', 'bank', 'meet', 800, 'J-000101', '会議の茶菓'],
      ['J-000111', 'expense', '2026-06-20', '2026-06-01', 'cash', 'supp', 300, 'J-000103', ''],
    ]);
    expect(plan.items[0]!.counterparty).toBe('合成太郎');
    // The unpaid advance stays an open 未払, still counted in the year (数え方の定義), so nothing differs.
    expect(compareDailyBalances(inp, plan)).toEqual([]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
    expect(summarizePlan(inp, plan)).toEqual({
      journals: 6,
      txs: { income: 0, expense: 3, move: 0, reclass: 0 },
      items: { total: 4, settled: 3, open: 1 },
      pairs: { sum: 2, decision: 0 },
      mismatches: {},
    });
  });

  it('does not pay an advance dated after the repayment, and leaves an unexplained repayment to a person with the candidates', () => {
    const inp = input([J('J-000120', '2026-07-01', [d('supp', 900), c('adv', 900)]), J('J-000121', '2026-07-05', [d('supp', 400), c('adv', 400)]), J('J-000122', '2026-07-03', [d('adv', 1_300), c('bank', 1_300)])]);
    const plan = planConversion(inp);
    expect(plan.pairs).toEqual([]);
    expect(plan.mismatches).toEqual([expect.objectContaining({ ref: 'J-000122', reason: 'unpaired_settlement', candidates: ['J-000120'] })]);
    // The repayment is not in the plan yet, so the bank differs from that day on: the preview shows it.
    expect(compareDailyBalances(inp, plan).map((x) => [x.accountId, x.date])).toEqual([['bank', '2026-07-03']]);
  });

  it('follows a person: a chosen pairing replaces the proposal, and a repayment can become a plain 支出 of a chosen category', () => {
    const base = [...advances, ...repaid, J('J-000130', '2026-08-01', [d('adv', 7_777), c('bank', 7_777)])];
    const inp = input(base, {
      decisions: [
        { kind: 'pair', settlementRef: 'J-000110', itemRefs: ['J-000101', 'J-000100'] },
        { kind: 'categorize', settlementRef: 'J-000130', categoryId: 'bankfee', accrualDate: '2026-07-31' },
      ],
    });
    const plan = planConversion(inp);
    expect(plan.mismatches).toEqual([]);
    expect(plan.pairs.find((p) => p.settlementRef === 'J-000110')).toEqual({ settlementRef: 'J-000110', itemRefs: ['J-000101', 'J-000100'], pairedBy: 'decision' });
    expect(plan.txs.find((t) => t.ref === 'J-000130')).toMatchObject({ kind: 'expense', categoryId: 'bankfee', accrualDate: '2026-07-31', itemRef: null });
    // The plain 支出 adds to the category's year (the old books had no category for it): the breakdown names the journal.
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([{ categoryId: 'bankfee', oldYen: 0, newYen: -7_777, refs: ['J-000130'] }]);
    expect(compareDailyBalances(inp, plan)).toEqual([]);
  });

  it('refuses a pairing that does not add up, uses an item twice or is not a repayment', () => {
    const plan = planConversion(
      input([...advances, ...repaid], {
        decisions: [
          { kind: 'pair', settlementRef: 'J-000110', itemRefs: ['J-000100'] },
          { kind: 'pair', settlementRef: 'J-000111', itemRefs: ['J-000103', 'J-000103'] },
          { kind: 'pair', settlementRef: 'J-000100', itemRefs: ['J-000101'] },
        ],
      }),
    );
    expect(plan.mismatches.map((m) => [m.ref, m.reason])).toEqual([
      ['J-000100', 'decision_invalid'],
      ['J-000110', 'decision_invalid'],
      ['J-000111', 'decision_invalid'],
    ]);
  });

  it('carries an advance unpaid at the year end into the next year: 支出 in the year it was spent, money out on the day repaid', () => {
    const inp = input([J('J-000140', '2026-12-20', [d('supp', 2_500), c('adv', 2_500)]), J('J-000141', '2027-01-15', [d('adv', 2_500), c('bank', 2_500)])]);
    const plan = planConversion(inp);
    expect(plan.txs).toMatchObject([{ kind: 'expense', date: '2027-01-15', accrualDate: '2026-12-20', categoryId: 'supp' }]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
    expect(compareCategoryTotals(inp, plan, 2027)).toEqual([]);
  });

  it('finds the combination among many advances, and gives up cleanly when the search is too long', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ amountYen: 1_000 + i * 7, ref: i }));
    const hit = subsetSum(many, many[3]!.amountYen + many[40]!.amountYen + many[59]!.amountYen);
    expect(hit?.reduce((s, x) => s + x.amountYen, 0)).toBe(many[3]!.amountYen + many[40]!.amountYen + many[59]!.amountYen);
    expect(subsetSum(many, 1)).toBeNull();
    expect(subsetSum(many, 999_999, 10)).toBeNull();
    expect(subsetSum(many, 0)).toBeNull();
  });
});

describe('期首残高', () => {
  const openings = {
    onDate: '2026-01-01',
    rows: [
      { accountId: 'bank', amountYen: 900_000 },
      { accountId: 'cash', amountYen: 30_000 },
      { accountId: 'recv', amountYen: 10_000 },
      { accountId: 'pay', amountYen: -200_000 },
      { accountId: 'eq', amountYen: -740_000 },
    ],
  };
  const settle = [J('J-000200', '2026-01-10', [d('pay', 200_000), c('bank', 200_000)]), J('J-000201', '2026-02-04', [d('bank', 10_000), c('recv', 10_000)])];

  it('keeps the money accounts as starting balances and asks a person for the category of an opening 未払・未収', () => {
    const inp = input(settle, { openings });
    const plan = planConversion(inp);
    expect(plan.openings).toEqual([
      { accountId: 'bank', onDate: '2026-01-01', amountYen: 900_000 },
      { accountId: 'cash', onDate: '2026-01-01', amountYen: 30_000 },
    ]);
    expect(plan.mismatches.map((m) => [m.ref, m.reason])).toEqual([
      ['opening:pay', 'opening_category'],
      ['opening:recv', 'opening_category'],
    ]);
    // The pairing is still proposed, so the money moves are already in the plan.
    expect(plan.pairs.map((p) => [p.settlementRef, p.itemRefs])).toEqual([
      ['J-000200', ['opening:pay']],
      ['J-000201', ['opening:recv']],
    ]);
    expect(compareDailyBalances(inp, plan)).toEqual([]);
  });

  it('dates an opening item on the last day of the year before, so the year’s totals do not move', () => {
    const inp = input(settle, {
      openings,
      decisions: [
        { kind: 'openingItem', accountId: 'pay', categoryId: 'ad' },
        { kind: 'openingItem', accountId: 'recv', categoryId: 'spon' },
      ],
    });
    const plan = planConversion(inp);
    expect(plan.mismatches).toEqual([]);
    expect(plan.items.map((it) => [it.ref, it.kind, it.accrualDate, it.amountYen, it.categoryId])).toEqual([
      ['opening:pay', 'payable', '2025-12-31', 200_000, 'ad'],
      ['opening:recv', 'receivable', '2025-12-31', 10_000, 'spon'],
    ]);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.date, t.accrualDate, t.categoryId])).toEqual([
      ['J-000200', 'expense', '2026-01-10', '2025-12-31', 'ad'],
      ['J-000201', 'income', '2026-02-04', '2025-12-31', 'spon'],
    ]);
    expect(compareCategoryTotals(inp, plan, 2026)).toEqual([]);
    expect(dayBefore('2026-01-01')).toBe('2025-12-31');
    expect(dayBefore('2028-03-01')).toBe('2028-02-29');
  });
});

describe('今の帳簿から読む（読むだけ）', () => {
  it('reads the live journals, the accounts and the earliest year’s openings, and the plan matches the old books', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'books-p1-'));
    const books = new BooksStore(dir);
    try {
      const now = '2026-12-03T10:00:00.000Z';
      const make = (name: string, sub: string, kind: ConvAccount['kind'], money = false) => books.createAccount({ name, sub, kind, group: '', money, label: '', taxClass: '対象外', active: true }, 'u-test', now).id;
      const cash = make('現金', '', 'asset', true);
      const bank = make('普通預金', '合成銀行', 'asset', true);
      const adv = make('立替金', '', 'asset');
      const pay = make('未払金', '', 'liability');
      const eq = make('繰越利益', '', 'equity');
      const spon = make('協賛金', '', 'income');
      const supp = make('消耗品費', '', 'expense');
      books.setOpenings(2026, [
        { accountId: bank, amountYen: 500_000 },
        { accountId: cash, amountYen: 10_000 },
        { accountId: pay, amountYen: -60_000 },
        { accountId: eq, amountYen: -450_000 },
      ], 'u-test', now);
      books.setOpenings(2027, [{ accountId: bank, amountYen: 1 }], 'u-test', now);
      const nj = (date: string, lines: [NewJournal['lines'][number]['side'], string, number][], extra: Partial<NewJournal> = {}): NewJournal => ({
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
        lines: lines.map(([side, accountId, amountYen]) => ({ side, accountId, amountYen, taxClass: '対象外', department: '', partner: '' })),
        ...extra,
      });
      books.insertJournal(nj('2026-01-10', [['debit', pay, 60_000], ['credit', bank, 60_000]]), null, 'u-test', now);
      books.insertJournal(nj('2026-02-01', [['debit', bank, 100_000], ['credit', spon, 100_000]], { counterparty: '合成商事' }), null, 'u-test', now);
      books.insertJournal(nj('2026-03-01', [['debit', supp, 2_000], ['credit', adv, 2_000]]), null, 'u-test', now);
      books.insertJournal(nj('2026-03-02', [['debit', supp, 1_000], ['credit', adv, 1_000]]), null, 'u-test', now);
      books.insertJournal(nj('2026-03-20', [['debit', adv, 3_000], ['credit', cash, 3_000]]), null, 'u-test', now);
      const gone = books.insertJournal(nj('2026-04-01', [['debit', supp, 9_999], ['credit', cash, 9_999]], { source: 'manual' }), null, 'u-test', now);
      books.voidJournal(gone.id, gone.version, '入れ間違い', 'u-test', now);

      const { input, notes } = conversionSourceOf(books, [{ kind: 'openingItem', accountId: pay, categoryId: supp }]);
      expect(input.journals.map((j) => [j.ref, j.date, j.lines.length])).toEqual([
        ['J-000001', '2026-01-10', 2],
        ['J-000002', '2026-02-01', 2],
        ['J-000003', '2026-03-01', 2],
        ['J-000004', '2026-03-02', 2],
        ['J-000005', '2026-03-20', 2],
      ]);
      expect(input.openings?.onDate).toBe('2026-01-01');
      expect(input.accounts.filter((a) => a.money).map((a) => a.id).sort()).toEqual([bank, cash].sort());
      expect(notes).toEqual([expect.stringContaining('2026・2027 年度')]);

      const plan = planConversion(input);
      expect(plan.mismatches).toEqual([]);
      expect(summarizePlan(input, plan)).toMatchObject({ journals: 5, txs: { income: 1, expense: 3, move: 0, reclass: 0 }, items: { total: 3, settled: 3, open: 0 }, pairs: { sum: 2 } });
      expect(compareDailyBalances(input, plan)).toEqual([]);
      expect(compareCategoryTotals(input, plan, 2026)).toEqual([]);
      // Reading changed nothing.
      expect(books.db.prepare('SELECT COUNT(*) AS n FROM journals').get()).toEqual({ n: 6 });
    } finally {
      books.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('何度流しても同じ', () => {
  it('gives the same plan whatever the order of the journals and the opening rows', () => {
    const journals = [
      J('J-000300', '2026-03-01', [d('bank', 5_000), c('spon', 5_000)]),
      J('J-000301', '2026-03-02', [d('supp', 700), c('adv', 700)]),
      J('J-000302', '2026-03-02', [d('meet', 300), c('adv', 300)]),
      J('J-000303', '2026-03-10', [d('adv', 1_000), c('cash', 1_000)]),
      J('J-000304', '2026-03-11', [d('cash', 2_000), c('bank', 2_000)]),
      J('J-000305', '2026-03-12', [d('cash', 3_000), d('bank', 7_000), c('fee', 6_000), c('spon', 4_000)]),
    ];
    const rows = [
      { accountId: 'bank', amountYen: 100 },
      { accountId: 'cash', amountYen: 200 },
      { accountId: 'eq', amountYen: -300 },
    ];
    const a = planConversion(input(journals, { openings: { onDate: '2026-01-01', rows } }));
    const b = planConversion(input([...journals].reverse(), { openings: { onDate: '2026-01-01', rows: [...rows].reverse() } }));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(a.txs.length).toBe(4);
  });
});
