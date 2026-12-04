import type { AccountKind, AccountView } from '../../../../shared/books.js';
import type {
  YayoiImportAction,
  YayoiImportChoices,
  YayoiImportDecision,
  YayoiImportItemView,
  YayoiImportMatchTx,
  YayoiImportRowView,
  YayoiLedgerImportPreview,
} from '../../../../shared/books-yayoi.js';

// The choices a person is making on the import from 弥生 (版 '2', P1y-4), before the preview is read again with them.
// Pure functions, no React: the screen (YayoiLedgerImport.tsx) and the tests use them.
// - The preview and the import must be sent the same `choices` text (the plan's token is made from them), so the text
//   is made one way only (choicesText) and the import sends the text the preview shown was made with.
// - One decision a journal (by the row's ref), and the kinds of the 科目 the file names that nothing tells.
// - Whether a choice fits is the server's (import.ts → planConversion); what is offered here only mirrors it, so that a
//   person is not offered what cannot fit. A choice that does not fit comes back as a mismatch of its row.

export interface ImportDraft {
  /** 科目名 → 種類, for the new 科目 whose kind nothing tells. */
  kinds: Readonly<Record<string, AccountKind>>;
  /** The row's ref → the person's choice. */
  decisions: Readonly<Record<string, YayoiImportDecision>>;
}

export const EMPTY_DRAFT: ImportDraft = { kinds: {}, decisions: {} };

/** The multipart field `choices` (JSON), the same draft giving the same text; '' when nothing is chosen (not sent). */
export function choicesText(d: ImportDraft): string {
  const kinds = Object.keys(d.kinds).sort();
  const refs = Object.keys(d.decisions).sort();
  if (kinds.length === 0 && refs.length === 0) return '';
  const out: YayoiImportChoices = {};
  if (kinds.length > 0) out.kinds = Object.fromEntries(kinds.map((k) => [k, d.kinds[k]!]));
  if (refs.length > 0) out.decisions = refs.map((r) => d.decisions[r]!);
  return JSON.stringify(out);
}

function normal(d: YayoiImportDecision): string {
  if (d.kind === 'pair') return JSON.stringify([d.kind, d.ref, [...d.itemRefs].sort()]);
  if (d.kind === 'categorize') return JSON.stringify([d.kind, d.ref, d.categoryId, d.accrualDate ?? '']);
  if (d.kind === 'matched') return JSON.stringify([d.kind, d.ref, [...d.txIds].sort()]);
  return JSON.stringify([d.kind, d.ref]);
}

/** The same choice (whatever the order of its items or the keys of the object the server sent back). */
export function sameDecision(a: YayoiImportDecision | null | undefined, b: YayoiImportDecision | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return normal(a) === normal(b);
}

export function withDecision(d: ImportDraft, decision: YayoiImportDecision): ImportDraft {
  return { ...d, decisions: { ...d.decisions, [decision.ref]: decision } };
}

export function withoutDecision(d: ImportDraft, ref: string): ImportDraft {
  const decisions = { ...d.decisions };
  delete decisions[ref];
  return { ...d, decisions };
}

export function withKind(d: ImportDraft, name: string, kind: AccountKind | null): ImportDraft {
  const kinds = { ...d.kinds };
  if (kind) kinds[name] = kind;
  else delete kinds[name];
  return { ...d, kinds };
}

/** The 科目 names whose kind is to be chosen (each once, in the preview's order). */
export function unknownKindNames(p: YayoiLedgerImportPreview): string[] {
  return [...new Set(p.newAccounts.filter((a) => a.kind === null || a.chosen).map((a) => a.name))];
}

// ---- the rows

/** The rows in the groups the screen lists them in (the order is the file's). */
export const ROW_GROUPS: { key: string; actions: readonly YayoiImportAction[] }[] = [
  { key: 'mismatch', actions: ['mismatch'] },
  { key: 'changed', actions: ['changed'] },
  { key: 'new', actions: ['new'] },
  { key: 'decided', actions: ['later', 'matched'] },
  { key: 'unreadable', actions: ['unreadable'] },
  { key: 'skipped', actions: ['ours', 'duplicate'] },
];

export function rowsIn(p: YayoiLedgerImportPreview, actions: readonly YayoiImportAction[]): YayoiImportRowView[] {
  return p.rows.filter((r) => actions.includes(r.action));
}

/** 弥生's two sides of a journal as the row says them (「旅費交通費／立替金」); null when not two. */
export function sidesOf(entry: string): { debit: string; credit: string } | null {
  const parts = entry.split('／');
  return parts.length === 2 ? { debit: parts[0]!, credit: parts[1]! } : null;
}

/** An account's name as 弥生's lines name it (科目（補助科目）), as the server writes the rows' entries. */
export const yayoiTitle = (a: Pick<AccountView, 'name' | 'sub'>) => (a.sub ? `${a.name}（${a.sub}）` : a.name);

/**
 * Which way a settlement goes: money out pays a payable (立替金／口座), money in collects a receivable (口座／未収入金).
 * From the items it is paired with or offered, else from which side is a money account; null when neither tells.
 */
export function directionOf(row: YayoiImportRowView, p: YayoiLedgerImportPreview, accounts: readonly AccountView[]): 'payable' | 'receivable' | null {
  const known = knownItemOf(row, p);
  if (known) return known.kind === 'receivable' ? 'receivable' : 'payable';
  const sides = sidesOf(row.entry);
  if (!sides) return null;
  const money = new Set(accounts.filter((a) => a.money).map(yayoiTitle));
  if (money.has(sides.credit) && !money.has(sides.debit)) return 'payable';
  if (money.has(sides.debit) && !money.has(sides.credit)) return 'receivable';
  return null;
}

function itemsOf(p: YayoiLedgerImportPreview): Map<string, YayoiImportItemView> {
  return new Map([...p.newItems, ...p.openItems].map((it) => [it.ref, it]));
}

/** The server's candidates for a settlement that paired with nothing. */
function candidatesOf(row: YayoiImportRowView, p: YayoiLedgerImportPreview): string[] {
  return p.mismatches.filter((m) => m.ref === row.ref).flatMap((m) => m.candidates);
}

function knownItemOf(row: YayoiImportRowView, p: YayoiLedgerImportPreview): YayoiImportItemView | undefined {
  const items = itemsOf(p);
  const mine = p.pairs.find((x) => x.settlementRef === row.ref)?.itemRefs ?? [];
  return [...mine, ...candidatesOf(row, p)].map((r) => items.get(r)).find((it) => it !== undefined);
}

export interface PairChoice {
  item: YayoiImportItemView;
  /** Another settlement the preview pairs it with (its line): choosing it here makes that one pair again. */
  pairedWith: { line: number; by: 'sum' | 'decision' } | null;
}

const byAccrual = (a: YayoiImportItemView, b: YayoiImportItemView) => (a.accrualDate < b.accrualDate ? -1 : a.accrualDate > b.accrualDate ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

/**
 * The items a person may pair a settlement with: of the same list account (立替金…) and direction, accrued on or before
 * its day (what the plan accepts), the file's accruals to be imported and the book's open items; not those another
 * row's choice in the draft takes. The server's candidates and the items it is paired with now are always offered.
 * In 発生日 order.
 */
export function pairChoices(row: YayoiImportRowView, p: YayoiLedgerImportPreview, draft: ImportDraft): PairChoice[] {
  if (!row.ref || !row.date) return [];
  const always = new Set([...(p.pairs.find((x) => x.settlementRef === row.ref)?.itemRefs ?? []), ...candidatesOf(row, p)]);
  const known = knownItemOf(row, p);
  const sides = sidesOf(row.entry);
  const sameAccount = (it: YayoiImportItemView) =>
    known ? it.listAccount === known.listAccount && it.kind === known.kind : !!sides && ((it.kind === 'payable' && sides.debit === it.listAccount) || (it.kind === 'receivable' && sides.credit === it.listAccount));
  const taken = new Set<string>();
  for (const d of Object.values(draft.decisions)) if (d.kind === 'pair' && d.ref !== row.ref) for (const r of d.itemRefs) taken.add(r);
  const lineOf = new Map(p.rows.filter((r) => r.ref).map((r) => [r.ref!, r]));
  const pairedWith = new Map<string, PairChoice['pairedWith']>();
  for (const x of p.pairs) if (x.settlementRef !== row.ref) for (const r of x.itemRefs) pairedWith.set(r, { line: lineOf.get(x.settlementRef)?.line ?? 0, by: x.pairedBy });
  // A new item is the accrual of a journal of the file: offered only while that journal is to be imported.
  const live = (it: YayoiImportItemView) => it.itemId !== null || lineOf.get(it.ref)?.action === 'new';
  return [...p.newItems, ...p.openItems]
    .filter((it) => always.has(it.ref) || (live(it) && sameAccount(it) && it.accrualDate <= row.date!))
    .filter((it) => !taken.has(it.ref))
    .sort(byAccrual)
    .map((item) => ({ item, pairedWith: pairedWith.get(item.ref) ?? null }));
}

/** The items paired with a settlement now (by the sums, or by a person). */
export function pairedItems(row: YayoiImportRowView, p: YayoiLedgerImportPreview): { items: YayoiImportItemView[]; by: 'sum' | 'decision' } | null {
  const pair = p.pairs.find((x) => x.settlementRef === row.ref);
  if (!pair) return null;
  const items = itemsOf(p);
  return { items: pair.itemRefs.map((r) => items.get(r)).filter((it): it is YayoiImportItemView => it !== undefined), by: pair.pairedBy };
}

export function sumOfItems(refs: readonly string[], p: YayoiLedgerImportPreview): number {
  const items = itemsOf(p);
  return refs.reduce((n, r) => n + (items.get(r)?.amountYen ?? 0), 0);
}

/** The chosen items in 発生日 order (the order the plan pays them). */
export function itemOrder(refs: readonly string[], p: YayoiLedgerImportPreview): string[] {
  const items = itemsOf(p);
  return [...new Set(refs)]
    .map((r) => items.get(r))
    .filter((it): it is YayoiImportItemView => it !== undefined)
    .sort(byAccrual)
    .map((it) => it.ref);
}

export interface MatchChoice {
  tx: YayoiImportMatchTx;
  /** Another row of the file the draft gives it to (its line). */
  takenBy: number | null;
}

/** The book's transactions a journal may be the same money as (the server's, at most 10), and which another row took. */
export function matchChoices(row: YayoiImportRowView, p: YayoiLedgerImportPreview, draft: ImportDraft): MatchChoice[] {
  const lineOf = new Map(p.rows.filter((r) => r.ref).map((r) => [r.ref!, r.line]));
  const takenBy = new Map<string, number>();
  for (const d of Object.values(draft.decisions)) if (d.kind === 'matched' && d.ref !== row.ref) for (const id of d.txIds) takenBy.set(id, lineOf.get(d.ref) ?? 0);
  return row.matchTxs.map((tx) => ({ tx, takenBy: takenBy.get(tx.txId) ?? null }));
}

export function sumOfTxs(ids: readonly string[], row: YayoiImportRowView): number {
  return ids.reduce((n, id) => n + (row.matchTxs.find((t) => t.txId === id)?.amountYen ?? 0), 0);
}

// ---- the 科目 for 科目を決める

export interface CategoryGroup {
  label: string;
  accounts: AccountView[];
}

/** The 収入・支出 科目 in use, the likely kind first (money out → 支出); `keep` stays offered when turned off since. */
export function categoryGroupsFor(accounts: readonly AccountView[], prefer: 'income' | 'expense', keep: string | null): CategoryGroup[] {
  const of = (kind: 'income' | 'expense') => accounts.filter((a) => a.kind === kind && !a.money && (a.active || a.id === keep));
  const groups: CategoryGroup[] = [
    { label: '支出の科目', accounts: of('expense') },
    { label: '収入の科目', accounts: of('income') },
  ];
  return prefer === 'income' ? [groups[1]!, groups[0]!] : groups;
}

// ---- words

/** A person's choice in words. */
export function decisionWords(d: YayoiImportDecision, row: YayoiImportRowView, p: YayoiLedgerImportPreview, accountName: (id: string) => string): string {
  if (d.kind === 'later') return 'あとで（今回は入れません。次に同じ仕訳を読むと、また出ます）';
  if (d.kind === 'categorize') return `組まずに「${accountName(d.categoryId)}」の取引にする（発生日 ${d.accrualDate ?? row.date ?? '弥生の日付'}）`;
  if (d.kind === 'pair') {
    const items = itemsOf(p);
    return `${d.itemRefs.length} 件の発生と組む（${d.itemRefs.map((r) => items.get(r)?.accrualDate ?? '？').join('・')} の発生）`;
  }
  const numbers = d.txIds.map((id) => row.matchTxs.find((t) => t.txId === id)?.number ?? '（下見に無い取引）');
  return `基盤の ${numbers.join('・')} と同じお金の動き（基盤で記録済み）`;
}

/** What the import button does and whether it may, from what would be written (not from the counts). */
export function importButton(p: YayoiLedgerImportPreview): { can: boolean; label: string; why: string | null } {
  const w = p.writes;
  const lines = new Set(p.mismatches.map((m) => m.line)).size;
  const label = w.journals > 0 ? `仕訳 ${w.journals} 件を取り込む` : w.matched + w.ours > 0 ? `弥生の番号だけ控える（${w.matched + w.ours} 件）` : '取り込む仕訳はありません';
  if (lines > 0) return { can: false, label, why: `扱いを決めていない仕訳が ${lines} 件あります。上の「扱いを決める」で、それぞれ選んでください。` };
  if (w.journals > 0) return { can: true, label, why: null };
  if (w.matched + w.ours > 0) return { can: true, label, why: '帳簿に入れる仕訳はありません。基盤から書き出した仕訳と、基盤で記録済みにした仕訳の、弥生での番号だけを控えます（次に読んだときに見分けるため）。' };
  return { can: false, label, why: 'どの仕訳も、取り込み済みか、基盤から書き出したもの（番号は控え済み）か、あとでにしたものです。' };
}
