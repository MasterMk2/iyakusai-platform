import { describe, expect, it } from 'vitest';
import type { AccountView } from '../../src/shared/books.js';
import type { ConversionDecision, ConversionPlan, OldJournal, PlanItem } from '../../src/shared/books-conversion.js';
import {
  categoryGroups,
  changedKeys,
  choicesFor,
  dayBefore,
  keyOf,
  listOf,
  mapOf,
  openingAccountOf,
  pairFits,
  pairOrder,
  restored,
  roleOf,
  sameDecision,
  settlementOf,
  sumOf,
  withDecision,
  without,
} from '../../src/client/components/books/ledger/conversionDraft.js';

// 切り替えの下見の画面 (P1-PV): the draft of the decisions (every save sends all of them, the saved ones too), the
// settlement read from its old journal, and the items a person may choose for it. Synthetic data only.

const ADV = 'acc_adv';
const PAY = 'acc_pay';
const BANK = 'acc_bank';
const SUPP = 'acc_supp';

function item(ref: string, accrualDate: string, amountYen: number, extra: Partial<PlanItem> = {}): PlanItem {
  return { ref, kind: 'payable', listAccountId: ADV, accrualDate, amountYen, categoryId: SUPP, counterparty: '', memo: '', department: '', journalRef: ref, ...extra };
}

const plan: ConversionPlan = {
  txs: [],
  items: [
    item('J-000003', '2026-05-03', 300),
    item('J-000001', '2026-05-01', 100),
    item('J-000002', '2026-05-02', 200),
    item('J-000009', '2026-06-30', 900), // after the settlement's day
    item('J-000010', '2026-05-01', 50, { listAccountId: PAY }), // another list account
    item('J-000011', '2026-05-01', 70, { kind: 'receivable' }), // money in, not out
    item('opening:acc_pay', '2025-12-31', 400, { listAccountId: PAY, journalRef: null, categoryId: null }),
  ],
  openings: [{ accountId: BANK, onDate: '2026-01-01', amountYen: 1_000 }],
  pairs: [
    { settlementRef: 'J-000020', itemRefs: ['J-000001', 'J-000002'], pairedBy: 'sum' },
    { settlementRef: 'J-000021', itemRefs: ['J-000003'], pairedBy: 'decision' },
  ],
  mismatches: [],
};

const settlement: OldJournal = {
  ref: 'J-000030',
  date: '2026-05-20',
  counterparty: '',
  memo: '',
  department: '',
  lines: [
    { side: 'debit', accountId: ADV, amountYen: 300, partner: '', department: '' },
    { side: 'credit', accountId: BANK, amountYen: 300, partner: '', department: '' },
  ],
};
const role = (id: string) => (id === BANK ? 'money' : id === SUPP ? 'pl' : 'list');

describe('the draft of the decisions', () => {
  const saved: ConversionDecision[] = [
    { kind: 'openingItem', accountId: PAY, categoryId: SUPP },
    { kind: 'categorize', settlementRef: 'J-000040', categoryId: SUPP, accrualDate: '2026-04-01' },
  ];

  it('keys one decision per settlement and per opening item, and sends all of them in key order', () => {
    expect(keyOf(saved[0]!)).toBe('opening:acc_pay');
    expect(keyOf({ kind: 'pair', settlementRef: 'J-000030', itemRefs: ['J-000001'] })).toBe('settlement:J-000030');
    expect(openingAccountOf('opening:acc_pay')).toBe('acc_pay');
    expect(openingAccountOf('J-000030')).toBeNull();
    const draft = withDecision(mapOf(saved), { kind: 'pair', settlementRef: 'J-000030', itemRefs: ['J-000003'] });
    // The saved decisions go again with the new one: the server replaces them as a whole.
    expect(listOf(draft).map(keyOf)).toEqual(['opening:acc_pay', 'settlement:J-000030', 'settlement:J-000040']);
  });

  it('counts what the draft adds, changes and takes away, and puts a key back to what was saved', () => {
    let draft = mapOf(saved);
    expect(changedKeys(saved, draft)).toEqual([]);
    draft = withDecision(draft, { kind: 'pair', settlementRef: 'J-000030', itemRefs: ['J-000002', 'J-000001'] });
    draft = withDecision(draft, { kind: 'openingItem', accountId: PAY, categoryId: SUPP, accrualDate: '2025-12-01' });
    draft = without(draft, 'settlement:J-000040');
    expect(changedKeys(saved, draft)).toEqual(['opening:acc_pay', 'settlement:J-000030', 'settlement:J-000040']);
    draft = restored(draft, saved, 'opening:acc_pay');
    draft = restored(draft, saved, 'settlement:J-000040');
    draft = restored(draft, saved, 'settlement:J-000030'); // nothing saved: taken away
    expect(changedKeys(saved, draft)).toEqual([]);
  });

  it('takes the same items in another order as the same pairing, and a missing 発生日 apart from a chosen one', () => {
    expect(sameDecision({ kind: 'pair', settlementRef: 'J-1', itemRefs: ['a', 'b'] }, { kind: 'pair', settlementRef: 'J-1', itemRefs: ['b', 'a'] })).toBe(true);
    expect(sameDecision({ kind: 'categorize', settlementRef: 'J-1', categoryId: SUPP }, { kind: 'categorize', settlementRef: 'J-1', categoryId: SUPP, accrualDate: '2026-01-02' })).toBe(false);
    expect(sameDecision(undefined, undefined)).toBe(true);
    expect(sameDecision(saved[0], undefined)).toBe(false);
  });
});

describe('a settlement and the items it may pay', () => {
  it('reads the settlement from its two lines, a money line and a list line (money out pays a payable)', () => {
    const s = settlementOf(settlement, role);
    expect(s).toEqual({ ref: 'J-000030', date: '2026-05-20', amountYen: 300, moneyAccountId: BANK, listAccountId: ADV, itemKind: 'payable' });
    expect(settlementOf({ ...settlement, lines: settlement.lines.map((l) => ({ ...l, side: l.side === 'debit' ? 'credit' : 'debit' })) }, role)?.itemKind).toBe('receivable');
    expect(settlementOf(undefined, role)).toBeNull();
    expect(settlementOf({ ...settlement, lines: [...settlement.lines, settlement.lines[0]!] }, role)).toBeNull();
    // An expense paid from the bank is a plain 支出, not a settlement.
    expect(settlementOf({ ...settlement, lines: settlement.lines.map((l) => (l.accountId === ADV ? { ...l, accountId: SUPP } : l)) }, role)).toBeNull();
    expect([roleOf({ money: true, kind: 'asset' }), roleOf({ money: false, kind: 'expense' }), roleOf({ money: false, kind: 'liability' }), roleOf(undefined)]).toEqual(['money', 'pl', 'list', undefined]);
  });

  it('offers the items of its list account and direction dated on or before it, in date order, and says which a pairing holds', () => {
    const s = settlementOf(settlement, role)!;
    const choices = choicesFor(s, plan, {});
    expect(choices.map((c) => c.item.ref)).toEqual(['J-000001', 'J-000002', 'J-000003']);
    expect(choices.map((c) => c.pairedWith?.pairedBy ?? null)).toEqual(['sum', 'sum', 'decision']);
    // Taken by another settlement's decision in the draft: not offered.
    const draft = mapOf([{ kind: 'pair', settlementRef: 'J-000020', itemRefs: ['J-000001'] }]);
    expect(choicesFor(s, plan, draft).map((c) => c.item.ref)).toEqual(['J-000002', 'J-000003']);
    // The server's candidates are offered whatever they are.
    expect(choicesFor(s, plan, {}, ['J-000009']).map((c) => c.item.ref)).toEqual(['J-000001', 'J-000002', 'J-000003', 'J-000009']);
  });

  it('fits a pairing only when the chosen items add up to the settlement, and keeps them in date order', () => {
    const s = settlementOf(settlement, role)!;
    expect(sumOf(['J-000001', 'J-000002'], plan)).toBe(300);
    expect(pairFits(['J-000001', 'J-000002'], s, plan)).toBe(true);
    expect(pairFits(['J-000001'], s, plan)).toBe(false);
    expect(pairFits([], { ...s, amountYen: 0 }, plan)).toBe(false);
    expect(pairOrder(['J-000002', 'J-000001', 'J-000002', 'J-999999'], plan)).toEqual(['J-000001', 'J-000002']);
  });
});

describe('the 科目 offered and the opening day', () => {
  const account = (id: string, kind: AccountView['kind'], extra: Partial<AccountView> = {}): AccountView => ({
    id,
    name: id,
    sub: '',
    kind,
    group: '',
    money: false,
    label: '',
    title: id,
    taxClass: '対象外',
    active: true,
    used: false,
    version: 1,
    ...extra,
  });
  const accounts = [account('spon', 'income'), account('supp', 'expense'), account('old', 'expense', { active: false }), account('bank', 'asset', { money: true }), account('adv', 'asset')];

  it('offers the 収入・支出 科目 in use, the likely kind first, and keeps a chosen one that was turned off', () => {
    expect(categoryGroups(accounts, 'expense').map((g) => [g.label, g.accounts.map((a) => a.id)])).toEqual([
      ['支出の科目', ['supp']],
      ['収入の科目', ['spon']],
    ]);
    expect(categoryGroups(accounts, 'income', 'old').map((g) => [g.label, g.accounts.map((a) => a.id)])).toEqual([
      ['収入の科目', ['spon']],
      ['支出の科目', ['supp', 'old']],
    ]);
  });

  it('puts an opening item on the day before the year starts', () => {
    expect(dayBefore('2026-01-01')).toBe('2025-12-31');
    expect(dayBefore('2024-03-01')).toBe('2024-02-29');
  });
});
