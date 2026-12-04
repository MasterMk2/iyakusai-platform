import { fiscalYearOf, type AccountKind } from '../../../shared/books.js';

// 保存の単式化 (P1, 2026-12-03): plans how the old double-entry journals (journals・lines) and the year's opening
// balances become the single-entry ledger's transactions (取引), list items (未収・未払) and money accounts' starting
// balances. Nothing here reads or writes a table.
// - A pure function: the same input gives the same plan, whatever the order of the journals. The cutover (P1) and the
//   弥生 import (P1y) write the plan through the ledger's write functions (書き込み口の形_v1.md §4: createTx, openItem,
//   settleItems, setOpening); a plan with mismatches is not written.
// - The rules are 要件定義 §4 P1:
//   - one money line (口座) with income/expense lines: one 収入 or 支出 per income/expense line (a credit is money in,
//     a debit money out; an expense on the credit side is a refund, an income on the debit side a give-back);
//   - money lines only: 移動; no money line and income/expense lines of one kind: 付け替え;
//   - a list account (立替金・未払金・未収入金…, an asset, liability or equity that is not a money account): the journal
//     without a money line opens an item (未払 or 未収), the journal that moves money settles items;
//   - anything else is a mismatch (合わない仕訳) for a person to decide. Nothing here picks a category on its own.
// - Settling: a settlement of 立替金 often pays several advances at once and carries no counterparty (本番 2026-12-03:
//   26 of 28 settlements were sums of earlier advances), so a settlement is paired with the earliest earlier items of
//   the same list account whose amounts add up to it exactly. That pairing is a proposal (pairedBy 'sum') which the
//   preview shows for a person to confirm or replace with a decision.

export type Side = 'debit' | 'credit';

/** A line of an old journal (lines). */
export interface OldLine {
  side: Side;
  accountId: string;
  amountYen: number;
  partner: string;
  department: string;
}

/** Where an old journal came from (journals.source). 立替精算's ('claim') are not in the plan: A moves them. */
export type OldSource = 'manual' | 'deposit' | 'yayoi' | 'claim';

/** An old journal that is not voided. `ref` is its number (J-000123), or 弥生's key for an import. */
export interface OldJournal {
  ref: string;
  date: string;
  counterparty: string;
  memo: string;
  department: string;
  lines: OldLine[];
  /** Absent: 'manual'. A 'deposit' journal (入金から記帳) becomes the payments screen's transaction. */
  source?: OldSource;
  /** journals.source_ref: the deposit's id for a 'deposit' journal. */
  sourceRef?: string | null;
}

export interface ConvAccount {
  id: string;
  name: string;
  sub: string;
  kind: AccountKind;
  money: boolean;
}

/** The year's opening balances as the old books keep them (openings: every kind of account, debit positive). */
export interface OldOpenings {
  /** The first day of the year (the day the balances are at the start of). */
  onDate: string;
  rows: { accountId: string; amountYen: number }[];
}

/** What a person decided about a mismatch or a proposed pairing (the preview's choices). */
export type ConversionDecision =
  /** This settlement pays exactly these items (replaces or confirms the proposal). */
  | { kind: 'pair'; settlementRef: string; itemRefs: string[] }
  /** This settlement pays no item: it is a plain 収入・支出 of this category (発生日 defaults to its date). */
  | { kind: 'categorize'; settlementRef: string; categoryId: string; accrualDate?: string }
  /** The opening balance of this list account becomes an item of this category (発生日 defaults to the day before). */
  | { kind: 'openingItem'; accountId: string; categoryId: string; accrualDate?: string };

export interface ConversionInput {
  journals: OldJournal[];
  accounts: ConvAccount[];
  openings?: OldOpenings | null;
  decisions?: ConversionDecision[];
}

export type PlanTxKind = 'income' | 'expense' | 'move' | 'reclass';

/** A transaction to write: the fields of the ledger's TxInput, plus where it came from. */
export interface PlanTx {
  /** The journal's number, with #n for the n-th part when one journal or one settlement makes several. */
  ref: string;
  journalRef: string;
  /** 'payments' for a journal booked from a deposit (入金から記帳: the payments screen changes it), else 'migration'. */
  source: 'migration' | 'payments';
  /** What the ledger keeps as the record it came from: `ref`, or the deposit's id (#n) for 'payments'. */
  sourceRef: string;
  kind: PlanTxKind;
  date: string;
  accrualDate: string;
  amountYen: number;
  accountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  toCategoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  /** The item this transaction settles (written with settleItems); null for a plain transaction. */
  itemRef: string | null;
}

/** A list item to open (owner 'migration'): an advance not yet repaid, an opening 未払金, … */
export interface PlanItem {
  /** The ownerRef: the journal that opened it, or opening:<account id>. */
  ref: string;
  kind: 'receivable' | 'payable';
  /** The old list account (立替金, 未払金, …) whose settlements may pay it. */
  listAccountId: string;
  accrualDate: string;
  amountYen: number;
  /** Null only with an 'opening_category' mismatch (a person has to choose it). */
  categoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  journalRef: string | null;
}

export interface PlanOpening {
  accountId: string;
  onDate: string;
  amountYen: number;
}

export interface PlanPair {
  settlementRef: string;
  itemRefs: string[];
  pairedBy: 'sum' | 'decision';
}

export type MismatchReason =
  | 'unknown_account'
  | 'bad_line'
  | 'unbalanced'
  | 'mixed_reclass'
  | 'same_account'
  | 'split_ambiguous'
  | 'list_shape'
  | 'unpaired_settlement'
  | 'decision_invalid'
  | 'opening_category'
  | 'opening_shape'
  | 'before_opening';

export interface Mismatch {
  ref: string;
  reason: MismatchReason;
  note: string;
  /** For an unpaired settlement: the open items of its list account dated on or before it (the screen offers them). */
  candidates?: string[];
}

export interface ConversionPlan {
  txs: PlanTx[];
  items: PlanItem[];
  openings: PlanOpening[];
  pairs: PlanPair[];
  mismatches: Mismatch[];
}

const PL: readonly AccountKind[] = ['income', 'expense'];

interface Settlement {
  ref: string;
  date: string;
  accountId: string;
  listAccountId: string;
  itemKind: 'receivable' | 'payable';
  amountYen: number;
  counterparty: string;
  memo: string;
  department: string;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The day before a YYYY-MM-DD day. */
export function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * The earliest combination (in the items' order) whose amounts add up to `target`, or null. Gives up after `limit`
 * steps so that a large pool cannot hang the preview; the settlement then stays a mismatch for a person.
 */
export function subsetSum<T extends { amountYen: number }>(items: T[], target: number, limit = 200_000): T[] | null {
  const n = items.length;
  // What is left after i: its sum (cannot reach more) and its smallest amount (cannot reach less).
  const suffix = new Array<number>(n + 1).fill(0);
  const smallest = new Array<number>(n + 1).fill(Infinity);
  for (let i = n - 1; i >= 0; i--) {
    suffix[i] = suffix[i + 1]! + items[i]!.amountYen;
    smallest[i] = Math.min(smallest[i + 1]!, items[i]!.amountYen);
  }
  const chosen: T[] = [];
  let steps = 0;
  const walk = (i: number, left: number): boolean => {
    if (left === 0) return true;
    if (++steps > limit || i >= n || left < smallest[i]! || suffix[i]! < left) return false;
    chosen.push(items[i]!);
    if (walk(i + 1, left - items[i]!.amountYen)) return true;
    chosen.pop();
    return walk(i + 1, left);
  };
  return target > 0 && walk(0, target) ? [...chosen] : null;
}

export function planConversion(input: ConversionInput): ConversionPlan {
  const acc = new Map(input.accounts.map((a) => [a.id, a]));
  const isMoney = (id: string) => acc.get(id)?.money === true;
  const isPl = (id: string) => PL.includes(acc.get(id)?.kind as AccountKind);
  const decisions = input.decisions ?? [];
  const txs: PlanTx[] = [];
  const items: PlanItem[] = [];
  const openings: PlanOpening[] = [];
  const pairs: PlanPair[] = [];
  const mismatches: Mismatch[] = [];
  const settlements: Settlement[] = [];
  const miss = (ref: string, reason: MismatchReason, note: string, candidates?: string[]) => mismatches.push(candidates ? { ref, reason, note, candidates } : { ref, reason, note });

  // ---- opening balances: money accounts keep theirs; list accounts become items; equity is what is left (not kept)
  if (input.openings) {
    const { onDate } = input.openings;
    for (const row of [...input.openings.rows].sort((a, b) => cmp(a.accountId, b.accountId))) {
      if (row.amountYen === 0) continue;
      const a = acc.get(row.accountId);
      const ref = `opening:${row.accountId}`;
      if (!a) {
        miss(ref, 'unknown_account', '期首残高の科目が科目の一覧にありません。');
        continue;
      }
      if (a.money) {
        openings.push({ accountId: a.id, onDate, amountYen: row.amountYen });
        continue;
      }
      if (a.kind === 'equity') continue;
      if (a.kind !== 'asset' && a.kind !== 'liability') {
        miss(ref, 'opening_shape', '収入・支出の科目に期首残高があります。');
        continue;
      }
      const found = decisions.find((x): x is Extract<ConversionDecision, { kind: 'openingItem' }> => x.kind === 'openingItem' && x.accountId === a.id);
      const d = found && isPl(found.categoryId) ? found : undefined;
      if (found && !d) miss(ref, 'decision_invalid', '選んだ科目が収入・支出の科目ではありません。');
      else if (!d) miss(ref, 'opening_category', '期首の残高を一覧の項目にするための科目を選んでください。');
      items.push({
        ref,
        kind: row.amountYen > 0 ? 'receivable' : 'payable',
        listAccountId: a.id,
        accrualDate: d?.accrualDate ?? dayBefore(onDate),
        amountYen: Math.abs(row.amountYen),
        categoryId: d?.categoryId ?? null,
        counterparty: '',
        memo: '期首残高',
        department: '',
        journalRef: null,
      });
    }
  }

  // ---- journals, in date order
  const journals = [...input.journals].sort((a, b) => cmp(a.date, b.date) || cmp(a.ref, b.ref));
  for (const j of journals) {
    const ls = j.lines;
    if (ls.some((l) => !acc.has(l.accountId))) {
      miss(j.ref, 'unknown_account', '科目の一覧に無い科目の行があります。');
      continue;
    }
    if (ls.length < 2 || ls.some((l) => !Number.isSafeInteger(l.amountYen) || l.amountYen <= 0)) {
      miss(j.ref, 'bad_line', '行が 1 つしか無いか、金額が 0 以下の行があります。');
      continue;
    }
    const total = (side: Side) => ls.filter((l) => l.side === side).reduce((s, l) => s + l.amountYen, 0);
    if (total('debit') !== total('credit')) {
      miss(j.ref, 'unbalanced', '借方と貸方の合計が合いません。');
      continue;
    }
    if (input.openings && j.date < input.openings.onDate) {
      miss(j.ref, 'before_opening', `期首（${input.openings.onDate}）より前の日付の仕訳です。口座の起点より前の取引は書けません。`);
      continue;
    }
    const money = ls.filter((l) => isMoney(l.accountId));
    const pl = ls.filter((l) => isPl(l.accountId));
    const list = ls.filter((l) => !isMoney(l.accountId) && !isPl(l.accountId));
    const fromDeposit = j.source === 'deposit' && typeof j.sourceRef === 'string' && j.sourceRef !== '';
    const base = {
      journalRef: j.ref,
      date: j.date,
      accrualDate: j.date,
      memo: j.memo,
      itemRef: null,
    };
    const who = (l: OldLine | undefined) => j.counterparty || l?.partner || '';
    const dept = (l: OldLine | undefined) => j.department || l?.department || '';
    // The ref (and the record kept in the ledger) of the i-th of n transactions made from this journal.
    const refOf = (i: number, n: number) => {
      const ref = n === 1 ? j.ref : `${j.ref}#${i + 1}`;
      if (!fromDeposit) return { ref, source: 'migration' as const, sourceRef: ref };
      return { ref, source: 'payments' as const, sourceRef: n === 1 ? j.sourceRef! : `${j.sourceRef!}#${i + 1}` };
    };

    if (list.length > 0) {
      planList(j, money, pl, list);
      continue;
    }

    if (money.length === 1 && pl.length >= 1) {
      // 収入・支出: each income/expense line against the one money account.
      const m = money[0]!;
      pl.forEach((p, i) => {
        txs.push({
          ...base,
          ...refOf(i, pl.length),
          kind: p.side === 'credit' ? 'income' : 'expense',
          amountYen: p.amountYen,
          accountId: m.accountId,
          toAccountId: null,
          categoryId: p.accountId,
          toCategoryId: null,
          counterparty: who(p),
          department: dept(p),
        });
      });
      continue;
    }

    if (money.length >= 2 && pl.length === 0) {
      // 移動: one side has a single money line, the other side's lines are the moves.
      const debit = money.filter((l) => l.side === 'debit');
      const credit = money.filter((l) => l.side === 'credit');
      const [one, many]: [OldLine | null, OldLine[]] = credit.length === 1 ? [credit[0]!, debit] : debit.length === 1 ? [debit[0]!, credit] : [null, []];
      if (!one) {
        miss(j.ref, 'split_ambiguous', '口座の行が両側に複数あり、どの口座からどの口座へ動いたか決まりません。');
        continue;
      }
      if (many.some((l) => l.accountId === one.accountId)) {
        miss(j.ref, 'same_account', '同じ口座どうしの移動です。');
        continue;
      }
      many.forEach((l, i) => {
        const from = one.side === 'credit' ? one : l;
        const to = one.side === 'credit' ? l : one;
        txs.push({
          ...base,
          ...refOf(i, many.length),
          kind: 'move',
          amountYen: l.amountYen,
          accountId: from.accountId,
          toAccountId: to.accountId,
          categoryId: null,
          toCategoryId: null,
          counterparty: who(undefined),
          department: dept(undefined),
        });
      });
      continue;
    }

    if (money.length >= 2 && pl.length === 1 && new Set(money.map((l) => l.side)).size === 1) {
      // One income/expense line spread over several money accounts (cash and a bank, for example).
      const p = pl[0]!;
      money.forEach((m, i) => {
        txs.push({
          ...base,
          ...refOf(i, money.length),
          kind: m.side === 'debit' ? 'income' : 'expense',
          amountYen: m.amountYen,
          accountId: m.accountId,
          toAccountId: null,
          categoryId: p.accountId,
          toCategoryId: null,
          counterparty: who(p),
          department: dept(p),
        });
      });
      continue;
    }

    if (money.length === 0) {
      // 付け替え: the amount moves from one category to another of the same kind (今の「振替」).
      const kinds = new Set(pl.map((l) => acc.get(l.accountId)!.kind));
      if (kinds.size !== 1) {
        miss(j.ref, 'mixed_reclass', '口座の行が無く、収入の科目と支出の科目が混ざっています。');
        continue;
      }
      const kind = [...kinds][0]!;
      const grows: Side = kind === 'expense' ? 'debit' : 'credit';
      const toSide = pl.filter((l) => l.side === grows);
      const fromSide = pl.filter((l) => l.side !== grows);
      const [one, many, oneIsTo]: [OldLine | null, OldLine[], boolean] = toSide.length === 1 ? [toSide[0]!, fromSide, true] : fromSide.length === 1 ? [fromSide[0]!, toSide, false] : [null, [], false];
      if (!one) {
        miss(j.ref, 'split_ambiguous', '科目の行が両側に複数あり、どの科目からどの科目へ移すか決まりません。');
        continue;
      }
      if (many.some((l) => l.accountId === one.accountId)) {
        miss(j.ref, 'same_account', '同じ科目どうしの付け替えです。');
        continue;
      }
      many.forEach((l, i) => {
        txs.push({
          ...base,
          ...refOf(i, many.length),
          kind: 'reclass',
          amountYen: l.amountYen,
          accountId: null,
          toAccountId: null,
          categoryId: oneIsTo ? l.accountId : one.accountId,
          toCategoryId: oneIsTo ? one.accountId : l.accountId,
          counterparty: who(l),
          department: dept(l),
        });
      });
      continue;
    }

    miss(j.ref, 'split_ambiguous', '口座の行と科目の行の組が決まりません（口座の行ごとに分けられない形）。');
  }

  function planList(j: OldJournal, money: OldLine[], pl: OldLine[], list: OldLine[]): void {
    const b = list[0]!;
    if (list.length === 1 && j.lines.length === 2 && pl.length === 1) {
      // The accrual: an expense against 立替金 (an advance to repay) or an income against 未収入金.
      const p = pl[0]!;
      items.push({
        ref: j.ref,
        kind: b.side === 'credit' ? 'payable' : 'receivable',
        listAccountId: b.accountId,
        accrualDate: j.date,
        amountYen: p.amountYen,
        categoryId: p.accountId,
        counterparty: j.counterparty || p.partner || b.partner || '',
        memo: j.memo,
        department: j.department || p.department || '',
        journalRef: j.ref,
      });
      return;
    }
    if (list.length === 1 && j.lines.length === 2 && money.length === 1) {
      // The settlement: money leaves to pay what was owed (立替金・未払金), or comes in for what was due (未収入金).
      settlements.push({
        ref: j.ref,
        date: j.date,
        accountId: money[0]!.accountId,
        listAccountId: b.accountId,
        itemKind: b.side === 'debit' ? 'payable' : 'receivable',
        amountYen: b.amountYen,
        counterparty: j.counterparty || b.partner || '',
        memo: j.memo,
        department: j.department || b.department || '',
      });
      return;
    }
    miss(j.ref, 'list_shape', '立替金・未払金などの科目を含む形が、発生（口座なし）とも決済（口座 1 行）とも決まりません。');
  }

  // ---- pair settlements with items: a person's pairings first, then the proposals
  const itemByRef = new Map(items.map((it) => [it.ref, it]));
  const used = new Set<string>();
  const settled = (s: Settlement, chosen: PlanItem[], pairedBy: PlanPair['pairedBy']) => {
    chosen.forEach((it) => used.add(it.ref));
    pairs.push({ settlementRef: s.ref, itemRefs: chosen.map((it) => it.ref), pairedBy });
    chosen.forEach((it, i) => {
      const ref = chosen.length === 1 ? s.ref : `${s.ref}#${i + 1}`;
      // What settleItems writes: the item's 科目, 発生日, 相手先, 摘要 and 部局; the settlement's day and account.
      txs.push({
        ref,
        journalRef: s.ref,
        source: 'migration',
        sourceRef: ref,
        kind: it.kind === 'payable' ? 'expense' : 'income',
        date: s.date,
        accrualDate: it.accrualDate,
        amountYen: it.amountYen,
        accountId: s.accountId,
        toAccountId: null,
        categoryId: it.categoryId,
        toCategoryId: null,
        counterparty: it.counterparty,
        memo: it.memo,
        department: it.department,
        itemRef: it.ref,
      });
    });
  };
  const pool = (s: Settlement) =>
    items
      .filter((it) => !used.has(it.ref) && it.listAccountId === s.listAccountId && it.kind === s.itemKind && it.accrualDate <= s.date)
      .sort((a, b) => cmp(a.accrualDate, b.accrualDate) || cmp(a.ref, b.ref));
  const settlementRefs = new Set(settlements.map((s) => s.ref));
  for (const d of decisions) {
    if ((d.kind === 'pair' || d.kind === 'categorize') && !settlementRefs.has(d.settlementRef)) miss(d.settlementRef, 'decision_invalid', '決めた仕訳が決済（立替金／口座など）の形ではありません。');
  }
  const pending: Settlement[] = [];
  for (const s of settlements) {
    const d = decisions.find((x) => (x.kind === 'pair' || x.kind === 'categorize') && x.settlementRef === s.ref);
    if (d?.kind !== 'pair') {
      pending.push(s);
      continue;
    }
    const chosen = d.itemRefs.map((r) => itemByRef.get(r));
    const ok =
      chosen.length > 0 &&
      new Set(d.itemRefs).size === d.itemRefs.length &&
      chosen.every((it) => it && !used.has(it.ref) && it.listAccountId === s.listAccountId && it.kind === s.itemKind && it.accrualDate <= s.date) &&
      chosen.reduce((sum, it) => sum + (it?.amountYen ?? 0), 0) === s.amountYen;
    if (!ok) {
      miss(s.ref, 'decision_invalid', '選んだ項目の合計が決済の金額と合わないか、選べない項目（ほかで使った・後の日付・別の科目）があります。');
      continue;
    }
    settled(s, chosen as PlanItem[], 'decision');
  }
  for (const s of pending) {
    const d = decisions.find((x): x is Extract<ConversionDecision, { kind: 'categorize' }> => x.kind === 'categorize' && x.settlementRef === s.ref);
    if (d) {
      if (!isPl(d.categoryId)) {
        miss(s.ref, 'decision_invalid', '選んだ科目が収入・支出の科目ではありません。');
        continue;
      }
      txs.push({
        ref: s.ref,
        journalRef: s.ref,
        source: 'migration',
        sourceRef: s.ref,
        kind: s.itemKind === 'payable' ? 'expense' : 'income',
        date: s.date,
        accrualDate: d.accrualDate ?? s.date,
        amountYen: s.amountYen,
        accountId: s.accountId,
        toAccountId: null,
        categoryId: d.categoryId,
        toCategoryId: null,
        counterparty: s.counterparty,
        memo: s.memo,
        department: s.department,
        itemRef: null,
      });
      continue;
    }
    const candidates = pool(s);
    const hit = subsetSum(candidates, s.amountYen);
    if (hit) settled(s, hit, 'sum');
    else miss(s.ref, 'unpaired_settlement', '決済の金額に合う、前の日付の発生（の合計）が見つかりません。組む発生か、科目を選んでください。', candidates.slice(0, 50).map((it) => it.ref));
  }

  const byDate = (a: { date: string; ref: string }, b: { date: string; ref: string }) => cmp(a.date, b.date) || cmp(a.ref, b.ref);
  txs.sort(byDate);
  items.sort((a, b) => cmp(a.accrualDate, b.accrualDate) || cmp(a.ref, b.ref));
  pairs.sort((a, b) => cmp(a.settlementRef, b.settlementRef));
  mismatches.sort((a, b) => cmp(a.ref, b.ref) || cmp(a.reason, b.reason));
  return { txs, items, openings, pairs, mismatches };
}

// ---- the preview's checks (要件 §4 P1 の下見): money accounts' daily balances and the categories' year totals

export interface DailyDiff {
  accountId: string;
  date: string;
  oldYen: number;
  newYen: number;
}

function addOn(map: Map<string, Map<string, number>>, accountId: string, date: string, yen: number): void {
  const days = map.get(accountId) ?? new Map<string, number>();
  days.set(date, (days.get(date) ?? 0) + yen);
  map.set(accountId, days);
}

/** Each money account's change per day in the old books (the opening on its day, then the money lines). */
export function oldMoneyChanges(input: ConversionInput): Map<string, Map<string, number>> {
  const acc = new Map(input.accounts.map((a) => [a.id, a]));
  const out = new Map<string, Map<string, number>>();
  for (const r of input.openings?.rows ?? []) if (acc.get(r.accountId)?.money && r.amountYen !== 0) addOn(out, r.accountId, input.openings!.onDate, r.amountYen);
  for (const j of input.journals) for (const l of j.lines) if (acc.get(l.accountId)?.money) addOn(out, l.accountId, j.date, l.side === 'debit' ? l.amountYen : -l.amountYen);
  return out;
}

/** Each money account's change per day in the plan (starting balances, then the transactions by their date). */
export function newMoneyChanges(plan: ConversionPlan): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const o of plan.openings) addOn(out, o.accountId, o.onDate, o.amountYen);
  for (const t of plan.txs) {
    if (t.kind === 'income' && t.accountId) addOn(out, t.accountId, t.date, t.amountYen);
    if (t.kind === 'expense' && t.accountId) addOn(out, t.accountId, t.date, -t.amountYen);
    if (t.kind === 'move' && t.accountId && t.toAccountId) {
      addOn(out, t.accountId, t.date, -t.amountYen);
      addOn(out, t.toAccountId, t.date, t.amountYen);
    }
  }
  return out;
}

/** The days on which a money account's end-of-day balance differs between the old books and the plan. Empty: all equal. */
export function compareDailyBalances(input: ConversionInput, plan: ConversionPlan): DailyDiff[] {
  const before = oldMoneyChanges(input);
  const after = newMoneyChanges(plan);
  const diffs: DailyDiff[] = [];
  for (const accountId of [...new Set([...before.keys(), ...after.keys()])].sort(cmp)) {
    const a = before.get(accountId) ?? new Map<string, number>();
    const b = after.get(accountId) ?? new Map<string, number>();
    let oldYen = 0;
    let newYen = 0;
    for (const date of [...new Set([...a.keys(), ...b.keys()])].sort(cmp)) {
      oldYen += a.get(date) ?? 0;
      newYen += b.get(date) ?? 0;
      if (oldYen !== newYen) diffs.push({ accountId, date, oldYen, newYen });
    }
  }
  return diffs;
}

export interface CategoryDiff {
  categoryId: string;
  /** Signed the way money flows: income +, expense −. A category's 実績 is this for income and minus this for expense. */
  oldYen: number;
  newYen: number;
  /** The journals (or opening:<id>) whose part in this category differs: the breakdown a person reads. */
  refs: string[];
}

/**
 * The year's total per income/expense category in the old books (the journals dated in the year) and in the plan (要件
 * §3-1 の数え方：transactions whose 発生日 is in the year, plus the items still open after the plan whose 発生日 is in the
 * year), with the journals that make the difference. Only the categories that differ are returned.
 */
export function compareCategoryTotals(input: ConversionInput, plan: ConversionPlan, fiscalYear: number, startMonth = 1): CategoryDiff[] {
  const acc = new Map(input.accounts.map((a) => [a.id, a]));
  const inYear = (day: string) => fiscalYearOf(day, startMonth) === fiscalYear;
  // part[category][ref] = [old, new]
  const part = new Map<string, Map<string, [number, number]>>();
  const add = (categoryId: string | null, ref: string, which: 0 | 1, yen: number) => {
    if (!categoryId || yen === 0) return;
    const refs = part.get(categoryId) ?? new Map<string, [number, number]>();
    const v = refs.get(ref) ?? [0, 0];
    v[which] += yen;
    refs.set(ref, v);
    part.set(categoryId, refs);
  };
  for (const j of input.journals) {
    if (!inYear(j.date)) continue;
    for (const l of j.lines) if (PL.includes(acc.get(l.accountId)?.kind as AccountKind)) add(l.accountId, j.ref, 0, l.side === 'credit' ? l.amountYen : -l.amountYen);
  }
  const settledItems = new Set(plan.txs.map((t) => t.itemRef).filter((r): r is string => r !== null));
  for (const t of plan.txs) {
    if (!inYear(t.accrualDate)) continue;
    const ref = t.itemRef ?? t.journalRef;
    if (t.kind === 'income') add(t.categoryId, ref, 1, t.amountYen);
    if (t.kind === 'expense') add(t.categoryId, ref, 1, -t.amountYen);
    if (t.kind === 'reclass' && t.categoryId && t.toCategoryId) {
      const sign = acc.get(t.toCategoryId)?.kind === 'expense' ? -1 : 1;
      add(t.toCategoryId, ref, 1, sign * t.amountYen);
      add(t.categoryId, ref, 1, -sign * t.amountYen);
    }
  }
  for (const it of plan.items) {
    if (settledItems.has(it.ref) || !inYear(it.accrualDate)) continue;
    add(it.categoryId, it.ref, 1, it.kind === 'receivable' ? it.amountYen : -it.amountYen);
  }
  const out: CategoryDiff[] = [];
  for (const [categoryId, refs] of [...part.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    let oldYen = 0;
    let newYen = 0;
    const differ: string[] = [];
    for (const [ref, [o, n]] of refs) {
      oldYen += o;
      newYen += n;
      if (o !== n) differ.push(ref);
    }
    if (oldYen !== newYen || differ.length > 0) out.push({ categoryId, oldYen, newYen, refs: differ.sort(cmp) });
  }
  return out;
}

export interface PlanSummary {
  journals: number;
  txs: Record<PlanTxKind, number>;
  items: { total: number; settled: number; open: number };
  pairs: { sum: number; decision: number };
  mismatches: Partial<Record<MismatchReason, number>>;
}

/** The counts the preview shows on top. */
export function summarizePlan(input: ConversionInput, plan: ConversionPlan): PlanSummary {
  const txs: Record<PlanTxKind, number> = { income: 0, expense: 0, move: 0, reclass: 0 };
  for (const t of plan.txs) txs[t.kind] += 1;
  const settled = new Set(plan.txs.map((t) => t.itemRef).filter((r): r is string => r !== null));
  const mismatches: Partial<Record<MismatchReason, number>> = {};
  for (const m of plan.mismatches) mismatches[m.reason] = (mismatches[m.reason] ?? 0) + 1;
  return {
    journals: input.journals.length,
    txs,
    items: { total: plan.items.length, settled: plan.items.filter((it) => settled.has(it.ref)).length, open: plan.items.filter((it) => !settled.has(it.ref)).length },
    pairs: { sum: plan.pairs.filter((p) => p.pairedBy === 'sum').length, decision: plan.pairs.filter((p) => p.pairedBy === 'decision').length },
    mismatches,
  };
}
