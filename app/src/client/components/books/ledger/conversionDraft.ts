import type { AccountView } from '../../../../shared/books.js';
import type { ConversionDecision, ConversionPlan, OldJournal, PlanItem } from '../../../../shared/books-conversion.js';

// The decisions a person is making on the switch's preview (切り替えの下見, P1-PV), before they are saved. Pure
// functions, no React: the screen (ConversionSection.tsx) and the tests use them.
// - The server replaces the decisions as a whole (PUT /api/books/conversion/decisions), so the draft starts from the
//   saved ones and every save sends all of them: a decision already saved has left the mismatches (a plain 収入・支出,
//   a chosen pairing, an opening item with its 科目) and would be lost if only what is on screen were sent.
// - One decision per settlement (settlement:<journal>) and per opening item (opening:<account id>), as the server checks.
// - Whether a choice fits is decided by the server's plan (convert.ts); the choices offered here only mirror it so that a
//   person is not offered what cannot fit. A choice that does not fit comes back as 「決めた扱いが合わない」.

export type DecisionMap = Readonly<Record<string, ConversionDecision>>;

export const settlementKey = (ref: string) => `settlement:${ref}`;
export const openingKey = (accountId: string) => `opening:${accountId}`;

export function keyOf(d: ConversionDecision): string {
  return d.kind === 'openingItem' || d.kind === 'openingSplit' ? openingKey(d.accountId) : settlementKey(d.settlementRef);
}

/** The account of an opening's ref (opening:<account id>, or opening:<account id>#n for one of a split); null for a journal's number. */
export function openingAccountOf(ref: string): string | null {
  return ref.startsWith('opening:') ? ref.slice('opening:'.length).split('#')[0]! : null;
}

export function mapOf(decisions: readonly ConversionDecision[]): Record<string, ConversionDecision> {
  const out: Record<string, ConversionDecision> = {};
  for (const d of decisions) out[keyOf(d)] = d;
  return out;
}

/** What is sent: every decision of the draft, in the order of their keys (the same draft sends the same list). */
export function listOf(map: DecisionMap): ConversionDecision[] {
  return Object.keys(map)
    .sort()
    .map((k) => map[k]!);
}

function normal(d: ConversionDecision): string {
  if (d.kind === 'pair') return JSON.stringify(['pair', d.settlementRef, [...d.itemRefs].sort()]);
  if (d.kind === 'categorize') return JSON.stringify(['categorize', d.settlementRef, d.categoryId, d.accrualDate ?? '']);
  if (d.kind === 'openingSplit') return JSON.stringify(['openingSplit', d.accountId, d.parts.map((p) => [p.categoryId, p.amountYen, p.memo ?? '', p.accrualDate ?? ''])]);
  return JSON.stringify(['openingItem', d.accountId, d.categoryId, d.accrualDate ?? '']);
}

export function sameDecision(a: ConversionDecision | undefined, b: ConversionDecision | undefined): boolean {
  if (!a || !b) return a === b;
  return normal(a) === normal(b);
}

/** The keys whose decision the draft adds, changes or takes away, against the saved decisions. */
export function changedKeys(saved: readonly ConversionDecision[], draft: DecisionMap): string[] {
  const before = mapOf(saved);
  const keys = new Set([...Object.keys(before), ...Object.keys(draft)]);
  return [...keys].filter((k) => !sameDecision(before[k], draft[k])).sort();
}

export function withDecision(draft: DecisionMap, d: ConversionDecision): Record<string, ConversionDecision> {
  return { ...draft, [keyOf(d)]: d };
}

export function without(draft: DecisionMap, key: string): Record<string, ConversionDecision> {
  const out = { ...draft };
  delete out[key];
  return out;
}

/** The draft's decision of this key put back to the saved one (or taken away when none was saved). */
export function restored(draft: DecisionMap, saved: readonly ConversionDecision[], key: string): Record<string, ConversionDecision> {
  const before = mapOf(saved)[key];
  return before ? { ...draft, [key]: before } : without(draft, key);
}

// ---- a settlement (立替金・未払金・未収入金など ↔ 口座) and the items it may pay

export interface SettlementInfo {
  ref: string;
  date: string;
  amountYen: number;
  moneyAccountId: string;
  /** The old list account (立替金…) whose items it pays. */
  listAccountId: string;
  /** Money out pays a payable (立替の返金); money in collects a receivable. */
  itemKind: PlanItem['kind'];
}

/** What an account is to the conversion: a money account (口座), an income or expense (収支), or a list account (立替金…). */
export type AccountRole = 'money' | 'pl' | 'list';

export function roleOf(a: Pick<AccountView, 'money' | 'kind'> | undefined): AccountRole | undefined {
  if (!a) return undefined;
  return a.money ? 'money' : a.kind === 'income' || a.kind === 'expense' ? 'pl' : 'list';
}

/** The settlement an old journal is: one money line and one list line (立替金・未払金…); null for any other shape. */
export function settlementOf(j: OldJournal | undefined, role: (accountId: string) => AccountRole | undefined): SettlementInfo | null {
  if (!j || j.lines.length !== 2) return null;
  const money = j.lines.filter((l) => role(l.accountId) === 'money');
  const list = j.lines.filter((l) => role(l.accountId) === 'list');
  if (money.length !== 1 || list.length !== 1) return null;
  const b = list[0]!;
  return { ref: j.ref, date: j.date, amountYen: b.amountYen, moneyAccountId: money[0]!.accountId, listAccountId: b.accountId, itemKind: b.side === 'debit' ? 'payable' : 'receivable' };
}

export interface ItemChoice {
  item: PlanItem;
  /** Another settlement the plan pairs it with now (choosing it here makes that one pair again). */
  pairedWith: { settlementRef: string; pairedBy: 'sum' | 'decision' } | null;
}

const byDate = (a: PlanItem, b: PlanItem) => (a.accrualDate < b.accrualDate ? -1 : a.accrualDate > b.accrualDate ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

/**
 * The items a person may choose for this settlement: of its list account and direction, accrued on or before its day
 * (what the plan accepts), and not taken by another settlement's decision in the draft. `extra` (the server's
 * candidates) are always offered. In date order.
 */
export function choicesFor(s: SettlementInfo, plan: ConversionPlan, draft: DecisionMap, extra: readonly string[] = []): ItemChoice[] {
  const taken = new Set<string>();
  for (const d of Object.values(draft)) if (d.kind === 'pair' && d.settlementRef !== s.ref) for (const r of d.itemRefs) taken.add(r);
  const pairedWith = new Map<string, ItemChoice['pairedWith']>();
  for (const p of plan.pairs) if (p.settlementRef !== s.ref) for (const r of p.itemRefs) pairedWith.set(r, { settlementRef: p.settlementRef, pairedBy: p.pairedBy });
  const extras = new Set(extra);
  return plan.items
    .filter((it) => extras.has(it.ref) || (it.listAccountId === s.listAccountId && it.kind === s.itemKind && it.accrualDate <= s.date))
    .filter((it) => !taken.has(it.ref))
    .sort(byDate)
    .map((item) => ({ item, pairedWith: pairedWith.get(item.ref) ?? null }));
}

/** The chosen items in the order the plan pays them (date order), as the decision keeps them. */
export function pairOrder(refs: readonly string[], plan: ConversionPlan): string[] {
  const items = new Map(plan.items.map((it) => [it.ref, it]));
  const known = refs.map((r) => items.get(r)).filter((it): it is PlanItem => it !== undefined);
  return [...new Set(known)].sort(byDate).map((it) => it.ref);
}

export function sumOf(refs: readonly string[], plan: ConversionPlan): number {
  const items = new Map(plan.items.map((it) => [it.ref, it.amountYen]));
  return refs.reduce((n, r) => n + (items.get(r) ?? 0), 0);
}

/** The pair a person may save: some items whose total is the settlement's amount. */
export function pairFits(refs: readonly string[], s: SettlementInfo, plan: ConversionPlan): boolean {
  return refs.length > 0 && sumOf(refs, plan) === s.amountYen;
}

// ---- the 科目 offered

export interface CategoryGroup {
  label: string;
  accounts: AccountView[];
}

/**
 * The 収入・支出 科目 in use, the likely kind first (money out → 支出). `keep` (the one chosen already) stays offered
 * even when it was turned off since.
 */
export function categoryGroups(accounts: readonly AccountView[], prefer: 'income' | 'expense', keep?: string | null): CategoryGroup[] {
  const of = (kind: 'income' | 'expense') => accounts.filter((a) => a.kind === kind && !a.money && (a.active || a.id === keep));
  const groups: CategoryGroup[] = [
    { label: '支出の科目', accounts: of('expense') },
    { label: '収入の科目', accounts: of('income') },
  ];
  return prefer === 'income' ? [groups[1]!, groups[0]!] : groups;
}

/** The day before a YYYY-MM-DD day (the opening items' 発生日 when none is chosen). */
export function dayBefore(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
