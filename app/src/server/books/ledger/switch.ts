import { createHash } from 'node:crypto';
import { ACCOUNT_ID, BOOKS_LIMITS, BooksValidationError, fiscalYearOf, isCalendarDate } from '../../../shared/books.js';
import { LEDGER_LIMITS, validateItemInput, validateTxInput, type ItemInput, type Tx, type TxInput } from '../../../shared/books-ledger.js';
import type { ConversionBlocker, ConversionPreview, OldJournal, StoredDecisions } from '../../../shared/books-conversion.js';
import type { PaymentsStore } from '../../payments/store.js';
import { claimsSwitchStep, planClaimsMove } from '../claims/switch-step.js';
import type { BooksStore } from '../store.js';
import { conversionSourceOf } from './convert-source.js';
import {
  compareCategoryTotals,
  compareDailyBalances,
  oldMoneyChanges,
  planConversion,
  summarizePlan,
  type ConversionDecision,
  type ConversionPlan,
  type PlanItem,
  type PlanTx,
} from './convert.js';
import { setBookVersion } from './mode.js';
import { paymentsLinksStep } from './payments-links.js';
import { moveJournalReceipts, moveReceiptsBack, receiptsMoveNote, receiptsRevertBlockers } from './receipts-move.js';
import { moneyBalance } from './read.js';
import { LedgerRefused } from './refusals.js';
import { bookVersion, LedgerStore } from './store.js';
import { createTx, openItem, setOpening, settleItems, type WriteOptions } from './write.js';
import { yayoiLedgerRevertCheck } from '../yayoi-ledger/revert.js';

// The switch to the single-entry book (切り替え, P1, 2026-12-04). One SQLite transaction does all of it: the old journals
// are planned (convert.ts) and written through the ledger's write functions, the other parts' steps run (A-3 moves the
// claims, …), the written book is checked against the old one (each money account's balance at the end of every day,
// the counts, each transaction's fields), and only then is the version set to '2'. Any refusal or difference rolls the
// whole of it back: the old journals stay the book, and nothing is half written.
// - The preview (conversionPreview) is what a person reads before the switch: the counts, the mismatches to decide, the
//   proposed pairings, the differences and what still stops the switch. Its planHash is what the switch is given, so
//   the switch writes the plan the person saw (409 plan_changed otherwise).
// - The decisions (合わない仕訳の扱い・組の選び直し) are kept in the settings until the switch; only 会計の確定 changes them.
// - The way back on the day (revertSwitch): version '1' again and the single-entry rows the switch wrote are removed
//   (the revisions keep them). Refused once anything else was written to the single-entry book after the switch.
// - Run on the server by whoever does the switch, with the chair's approval: switch-cli.ts. The API only previews.

/** The settings' key of the decisions; the value is { version, decisions }. */
const DECISIONS_KEY = 'ledger.conversion.decisions';


export function conversionDecisions(books: BooksStore): StoredDecisions {
  return books.setting<StoredDecisions>(DECISIONS_KEY, { version: 0, decisions: [], updatedAt: null, updatedBy: null });
}

const DECISIONS_MAX = 2000;
const ITEM_REFS_MAX = 500;
const SPLIT_PARTS_MAX = 50;

function refText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > LEDGER_LIMITS.sourceRef || !/^[\x21-\x7e]+$/.test(value)) {
    throw new BooksValidationError(field, '仕訳の番号の形式が正しくありません。');
  }
  return value;
}

function accountId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ACCOUNT_ID.test(value)) throw new BooksValidationError(field, '科目を選んでください。');
  return value;
}

function optionalDay(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !isCalendarDate(value)) throw new BooksValidationError(field, '発生日は 2026-11-30 の形（年-月-日）で入れてください。');
  return value;
}

/** The decisions as a person sent them: the format only (the plan says whether each one fits). */
export function validateDecisions(input: unknown): ConversionDecision[] {
  if (!Array.isArray(input)) throw new BooksValidationError('decisions', '決めた内容の形式が正しくありません。');
  if (input.length > DECISIONS_MAX) throw new BooksValidationError('decisions', `決めた内容は ${DECISIONS_MAX} 件までです。`);
  const seen = new Set<string>();
  return input.map((raw, i): ConversionDecision => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new BooksValidationError(`decisions.${i}`, '決めた内容の形式が正しくありません。');
    const o = raw as Record<string, unknown>;
    let out: ConversionDecision;
    if (o.kind === 'pair') {
      if (!Array.isArray(o.itemRefs) || o.itemRefs.length === 0 || o.itemRefs.length > ITEM_REFS_MAX) throw new BooksValidationError(`decisions.${i}`, '組む発生を選んでください。');
      out = { kind: 'pair', settlementRef: refText(o.settlementRef, `decisions.${i}`), itemRefs: o.itemRefs.map((r) => refText(r, `decisions.${i}`)) };
    } else if (o.kind === 'categorize') {
      const day = optionalDay(o.accrualDate, `decisions.${i}`);
      out = { kind: 'categorize', settlementRef: refText(o.settlementRef, `decisions.${i}`), categoryId: accountId(o.categoryId, `decisions.${i}`), ...(day ? { accrualDate: day } : {}) };
    } else if (o.kind === 'openingItem') {
      const day = optionalDay(o.accrualDate, `decisions.${i}`);
      out = { kind: 'openingItem', accountId: accountId(o.accountId, `decisions.${i}`), categoryId: accountId(o.categoryId, `decisions.${i}`), ...(day ? { accrualDate: day } : {}) };
    } else if (o.kind === 'openingSplit') {
      if (!Array.isArray(o.parts) || o.parts.length === 0 || o.parts.length > SPLIT_PARTS_MAX) throw new BooksValidationError(`decisions.${i}`, `分ける科目と金額を 1〜${SPLIT_PARTS_MAX} 件で入れてください。`);
      const parts = o.parts.map((raw2, j) => {
        if (typeof raw2 !== 'object' || raw2 === null || Array.isArray(raw2)) throw new BooksValidationError(`decisions.${i}.parts.${j}`, '分けた項目の形式が正しくありません。');
        const q = raw2 as Record<string, unknown>;
        if (typeof q.amountYen !== 'number' || !Number.isInteger(q.amountYen) || q.amountYen < 1 || q.amountYen > BOOKS_LIMITS.amountMax) throw new BooksValidationError(`decisions.${i}.parts.${j}`, '金額は 1 円以上の整数で入れてください。');
        if (q.memo !== undefined && (typeof q.memo !== 'string' || q.memo.length > LEDGER_LIMITS.note || /[\r\n]/.test(q.memo))) throw new BooksValidationError(`decisions.${i}.parts.${j}`, `摘要は ${LEDGER_LIMITS.note} 字までの 1 行で入れてください。`);
        const day = optionalDay(q.accrualDate, `decisions.${i}.parts.${j}`);
        return { categoryId: accountId(q.categoryId, `decisions.${i}.parts.${j}`), amountYen: q.amountYen, ...(typeof q.memo === 'string' && q.memo.trim() ? { memo: q.memo.trim() } : {}), ...(day ? { accrualDate: day } : {}) };
      });
      out = { kind: 'openingSplit', accountId: accountId(o.accountId, `decisions.${i}`), parts };
    } else {
      throw new BooksValidationError(`decisions.${i}`, '決めた内容の種類が正しくありません。');
    }
    const key = out.kind === 'openingItem' || out.kind === 'openingSplit' ? `opening:${out.accountId}` : `settlement:${out.settlementRef}`;
    if (seen.has(key)) throw new BooksValidationError(`decisions.${i}`, '同じ仕訳に 2 つの決定があります。');
    seen.add(key);
    return out;
  });
}

/** Keeps the decisions (版 '1' only). `expectedVersion` is the version the person read (409 otherwise). */
export function saveConversionDecisions(books: BooksStore, input: unknown, expectedVersion: number, opts: { actor: string; now: string }): StoredDecisions {
  const decisions = validateDecisions(input);
  return books.tx(() => {
    if (bookVersion(books) !== '1') throw new LedgerRefused('switched');
    const before = conversionDecisions(books);
    if (before.version !== expectedVersion) throw new LedgerRefused('conflict');
    const after: StoredDecisions = { version: before.version + 1, decisions, updatedAt: opts.now, updatedBy: opts.actor };
    books.setSetting(DECISIONS_KEY, after);
    books.addHistory('conversion', 'decisions', opts.actor, opts.now, 'conversion_decided', { count: decisions.length });
    books.bumpRevision();
    return after;
  });
}

export type { ConversionBlocker, ConversionPreview, StoredDecisions };

// ---- the other parts' steps

export interface SwitchStepContext {
  books: BooksStore;
  /** The single-entry book, writable for the switch. */
  ledger: LedgerStore;
  /** For the step's writes: who, when, and migrating (an account turned off since is still taken). */
  opts: WriteOptions & { migrating: true };
  /** The conversion that was just written (read only). */
  plan: ConversionPlan;
  /** The payments screen's file (入金確認, payments.sqlite3), to read only; null when it is not there. */
  payments: PaymentsStore | null;
}

export interface SwitchStep {
  /** 'claims': 立替精算's journals (A-3); 'payments-links': the payments' deposits and the old deposit links (P1). */
  key: string;
  /** The part (担当) that owns it. */
  owner: string;
  label: string;
  /** What stops the switch until this step can run, in words for the preview. */
  blockers?(books: BooksStore, payments: PaymentsStore | null): string[];
  /**
   * Runs inside the switch's transaction, after the conversion is written and before the version is set. It writes the
   * single-entry book only, through the write functions (ledger/index.ts), so that a refusal or a failed check takes it
   * back with the rest and the way back on the day (revertSwitch, which empties the ledger_ tables) removes it. It does
   * not change its own tables or another file (payments.sqlite3 is not in this transaction).
   */
  run(ctx: SwitchStepContext): void;
}

/** Each part adds its step here, one line (in the order they run). */
export const BOOKS_SWITCH_STEPS: readonly SwitchStep[] = [
  paymentsLinksStep, // 入金確認との対応 (ledger/payments-links.ts, P1)
  claimsSwitchStep, // A-3: 立替精算 (claims/switch-step.ts)
];

/**
 * What the way back on the day must not undo: a part that keeps a record of its own about the single-entry book (P1y:
 * what was exported to 弥生 after the switch) names it here, and revertSwitch refuses while any says so. Each part adds
 * one line: { key, owner, blockers: (books, switchedAt) => string[] }.
 */
export interface RevertCheck {
  key: string;
  owner: string;
  blockers(books: BooksStore, switchedAt: string): string[];
}

export const BOOKS_REVERT_CHECKS: readonly RevertCheck[] = [
  yayoiLedgerRevertCheck, // 版 '2' で弥生へ書き出した記録 (yayoi-ledger/revert.ts, 担当 P1y)
];

// ---- the preview



/** For the preview's note: the claims A-3's step will pay back (their journals' receipts go to that payment). */
function paidClaimsOf(books: BooksStore, steps: readonly SwitchStep[]): Set<string> {
  if (!steps.some((s) => s.key === claimsSwitchStep.key)) return new Set();
  return new Set(planClaimsMove(books).moves.flatMap((m) => (m.payment ? [m.claim.id] : [])));
}

function countRows(books: BooksStore, sql: string): number {
  return Number((books.db.prepare(sql).get() as { n: number }).n);
}

function ledgerRowCount(books: BooksStore): number {
  return ['ledger_tx', 'ledger_items', 'ledger_line_links', 'ledger_openings'].reduce((n, t) => n + countRows(books, `SELECT count(*) AS n FROM ${t}`), 0);
}

function hashOf(plan: ConversionPlan, claimJournals: string[]): string {
  return createHash('sha256').update(JSON.stringify({ plan, claimJournals })).digest('hex').slice(0, 16);
}

/** The preview: the plan with the person's decisions, its checks, and what stops the switch. Reads only. */
export function conversionPreview(books: BooksStore, steps: readonly SwitchStep[] = BOOKS_SWITCH_STEPS, payments: PaymentsStore | null = null): ConversionPreview {
  LedgerStore.of(books); // the ledger's tables (a file of an older image may not have them yet)
  const decisions = conversionDecisions(books);
  const source = conversionSourceOf(books, decisions.decisions);
  const plan = planConversion(source.input);
  const summary = summarizePlan(source.input, plan);
  const daily = compareDailyBalances(source.input, plan);
  const startMonth = books.fiscalStartMonth();
  const years = [...new Set(source.input.journals.map((j) => fiscalYearOf(j.date, startMonth)))].sort((a, b) => a - b);
  const categoryDiffs = years.map((fiscalYear) => ({ fiscalYear, rows: compareCategoryTotals(source.input, plan, fiscalYear, startMonth) })).filter((y) => y.rows.length > 0);
  const version = bookVersion(books);
  const ledgerRows = ledgerRowCount(books);
  const depositLinks = {
    booked: countRows(books, 'SELECT count(*) AS n FROM deposit_links WHERE journal_id IS NOT NULL'),
    marked: countRows(books, 'SELECT count(*) AS n FROM deposit_links WHERE journal_id IS NULL'),
  };
  const has = (key: string) => steps.some((s) => s.key === key);

  const blockers: ConversionBlocker[] = [];
  if (version !== '1') blockers.push({ key: 'switched', message: '帳簿はもう単式に切り替わっています。' });
  else if (ledgerRows > 0) blockers.push({ key: 'ledger_not_empty', message: `単式の帳簿にもう ${ledgerRows} 件の記録があります。切り替えは空の単式の帳簿にだけ流せます。` });
  if (plan.mismatches.length > 0) blockers.push({ key: 'mismatches', message: `合わない仕訳が ${plan.mismatches.length} 件あります。下見で扱いを決めてください。` });
  if (daily.length > 0) blockers.push({ key: 'daily_balance', message: `口座の日ごとの残高が、古い帳簿と ${daily.length} 日ずれています。` });
  if (source.claimJournals.length > 0 && !has('claims')) {
    blockers.push({ key: 'claims', message: `立替精算の仕訳が ${source.claimJournals.length} 件あります。立替精算を単式へ移す手順（担当 A の A-3）がまだ入っていません。` });
  }
  if (depositLinks.booked + depositLinks.marked > 0 && !has('payments-links')) {
    blockers.push({
      key: 'payments_links',
      message: `入金確認との対応が ${depositLinks.booked + depositLinks.marked} 件（記帳 ${depositLinks.booked}・別に記帳済み ${depositLinks.marked}）あります。明細との結び付けへ移す手順（担当 P1 の次の PR）がまだ入っていません。`,
    });
  }
  // Every planned row through the ledger's own input checks, so that nothing is refused half way through the switch.
  const invalidRows: { ref: string; message: string }[] = [];
  const check = (ref: string, fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (!(err instanceof BooksValidationError)) throw err;
      invalidRows.push({ ref, message: err.message });
    }
  };
  // An item whose 科目 is still to be chosen is a mismatch already, and so are the payments made from it.
  const undecided = new Set(plan.items.filter((it) => !it.categoryId).map((it) => it.ref));
  for (const t of plan.txs) if (!t.itemRef || !undecided.has(t.itemRef)) check(t.ref, () => validateTxInput(txInputOf(t)));
  for (const it of plan.items) if (it.categoryId) check(it.ref, () => validateItemInput(itemInputOf(it)));
  if (invalidRows.length > 0) {
    blockers.push({ key: 'invalid_rows', message: `単式の帳簿の決まりに合わない行が ${invalidRows.length} 件あります（${invalidRows.slice(0, 3).map((r) => `${r.ref}：${r.message}`).join('／')}${invalidRows.length > 3 ? ' ほか' : ''}）。` });
  }
  for (const step of steps) for (const message of step.blockers?.(books, payments) ?? []) blockers.push({ key: `step:${step.key}`, message });

  const shown = new Set<string>([
    ...plan.mismatches.map((m) => m.ref),
    ...plan.mismatches.flatMap((m) => m.candidates ?? []),
    ...plan.pairs.flatMap((p) => [p.settlementRef, ...p.itemRefs]),
    ...plan.items.map((it) => it.ref),
    // A settlement decided as a plain 収入・支出 is no longer a mismatch: the screen still shows its journal (P1-PV).
    ...decisions.decisions.flatMap((d) => ('settlementRef' in d ? [d.settlementRef] : [])),
  ]);
  const journals: Record<string, OldJournal> = {};
  for (const j of source.input.journals) if (shown.has(j.ref)) journals[j.ref] = j;

  return {
    version,
    switchedAt: books.meta('ledger.switchedAt'),
    planHash: hashOf(plan, source.claimJournals),
    summary,
    // The receipts that move with their journals (receipts-move.ts): a note, outside the plan and its hash.
    notes: [...source.notes, ...[receiptsMoveNote(books, plan, paidClaimsOf(books, steps))].filter((n): n is string => n !== null)],
    blockers,
    plan,
    journals,
    dailyDiffs: daily.slice(0, 200),
    dailyDiffCount: daily.length,
    categoryDiffs,
    claimJournals: source.claimJournals,
    depositLinks,
    ledgerRows,
    invalidRows,
    decisions,
  };
}

// ---- the switch

export function txInputOf(t: PlanTx): TxInput {
  return {
    kind: t.kind,
    date: t.date,
    accrualDate: t.accrualDate,
    amountYen: t.amountYen,
    accountId: t.accountId,
    toAccountId: t.toAccountId,
    categoryId: t.categoryId,
    toCategoryId: t.toCategoryId,
    counterparty: t.counterparty,
    memo: t.memo,
    department: t.department,
    source: t.source,
    sourceRef: t.sourceRef,
  };
}

export function itemInputOf(it: PlanItem): ItemInput {
  return {
    kind: it.kind,
    owner: 'migration',
    ownerRef: it.ref,
    accrualDate: it.accrualDate,
    dueDate: null,
    amountYen: it.amountYen,
    categoryId: it.categoryId ?? '',
    counterparty: it.counterparty,
    memo: it.memo,
    department: it.department,
  };
}

const SWITCH_REASON = '単式の帳簿への切り替え（変換）';

/** Writes the plan: the starting balances, the items, then the transactions in date order (a settlement at once). */
function writePlan(ledger: LedgerStore, plan: ConversionPlan, w: WriteOptions & { migrating: true }): Map<string, string> {
  for (const o of plan.openings) setOpening(ledger, o.accountId, o.onDate, o.amountYen, 0, SWITCH_REASON, w);

  const itemIds = new Map<string, string>();
  for (const it of plan.items) {
    if (!it.categoryId) throw new LedgerRefused('switch_blocked');
    const item = openItem(ledger, itemInputOf(it), w);
    itemIds.set(it.ref, item.id);
  }

  const pairOf = new Map(plan.pairs.map((p) => [p.settlementRef, p.itemRefs]));
  const settled = new Set<string>();
  for (const t of plan.txs) {
    if (!t.itemRef) {
      createTx(ledger, txInputOf(t), { ...w, by: t.source });
      continue;
    }
    if (settled.has(t.journalRef)) continue;
    settled.add(t.journalRef);
    const parts = plan.txs.filter((x) => x.journalRef === t.journalRef && x.itemRef !== null);
    const order = pairOf.get(t.journalRef) ?? parts.map((x) => x.itemRef!);
    const entries = order.map((ref) => {
      const part = parts.find((x) => x.itemRef === ref)!;
      return { itemId: itemIds.get(ref)!, amountYen: part.amountYen, sourceRef: part.sourceRef };
    });
    // settleItems takes at most settleMax items at once.
    for (let i = 0; i < entries.length; i += LEDGER_LIMITS.settleMax) {
      const chunk = entries.slice(i, i + LEDGER_LIMITS.settleMax).map((e) => ({ ...e, expectedVersion: ledger.item(e.itemId)!.version }));
      settleItems(ledger, chunk, { date: t.date, accountId: t.accountId! }, { ...w, by: 'migration' });
    }
  }
  return itemIds;
}

const TX_FIELDS = ['kind', 'date', 'accrualDate', 'amountYen', 'accountId', 'toAccountId', 'categoryId', 'toCategoryId', 'counterparty', 'memo', 'department'] as const;

/**
 * The written book against the plan and the old book: each planned transaction is there as planned, the counts are
 * the plan's, and every money account ends every day with the old books' balance (all the old journals, 立替精算's
 * too: a step that moves them must write the same money). The differences, in words; empty: all equal.
 */
export function checkWritten(books: BooksStore, ledger: LedgerStore, plan: ConversionPlan, itemIds: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const t of plan.txs) {
    const w: Tx | null = ledger.txBySource(t.source, t.sourceRef);
    if (!w) {
      problems.push(`${t.ref} の取引がありません。`);
      continue;
    }
    const differ = TX_FIELDS.filter((f) => w[f] !== t[f]);
    if (differ.length > 0) problems.push(`${t.ref} の取引の ${differ.join('・')} が計画と違います。`);
    if ((t.itemRef ? itemIds.get(t.itemRef) : null) !== (w.itemId ?? null)) problems.push(`${t.ref} の取引の項目が計画と違います。`);
  }
  const written = countRows(books, "SELECT count(*) AS n FROM ledger_tx WHERE voided=0 AND source IN ('migration','payments')");
  if (written !== plan.txs.length) problems.push(`変換の取引が ${written} 件あります（計画は ${plan.txs.length} 件）。`);
  const items = ledger.items({ owner: 'migration' });
  if (items.length !== plan.items.length) problems.push(`変換の項目が ${items.length} 件あります（計画は ${plan.items.length} 件）。`);
  const settledRefs = new Set(plan.txs.map((t) => t.itemRef).filter((r): r is string => r !== null));
  for (const it of plan.items) {
    const row = ledger.item(itemIds.get(it.ref) ?? '');
    const open = settledRefs.has(it.ref) ? 0 : it.amountYen;
    if (!row || row.openYen !== open) problems.push(`${it.ref} の項目の残りが計画と違います。`);
  }

  // Every old journal (立替精算's too) against the book as the read functions count it.
  const all = conversionSourceOf(books, [], { withClaims: true }).input;
  const old = oldMoneyChanges(all);
  const days = new Map<string, Set<string>>();
  const touch = (accountId: string, day: string) => {
    const set = days.get(accountId) ?? new Set<string>();
    set.add(day);
    days.set(accountId, set);
  };
  for (const [accountId, byDay] of old) for (const day of byDay.keys()) touch(accountId, day);
  for (const t of ledger.liveTxs()) for (const id of [t.accountId, t.toAccountId]) if (id) touch(id, t.date);
  for (const o of ledger.openings()) touch(o.accountId, o.onDate);
  for (const [accountId, set] of [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const changes = old.get(accountId) ?? new Map<string, number>();
    let before = 0;
    for (const day of [...set].sort()) {
      before += changes.get(day) ?? 0;
      const after = moneyBalance(ledger, accountId, day);
      if (after !== before) {
        problems.push(`口座 ${accountId} の ${day} の終わりの残高が、古い帳簿と合いません。`);
        break;
      }
    }
  }
  return problems;
}

export interface SwitchResult {
  txs: number;
  items: number;
  openings: number;
  /** The journals' receipts moved to their transactions, and the journals that kept theirs (receipts-move.ts). */
  receipts: { moved: number; kept: string[] };
  steps: string[];
  switchedAt: string;
}

/** The way back refused by another part's record (BOOKS_REVERT_CHECKS), with its words. */
export class RevertRefused extends LedgerRefused {
  constructor(readonly reasons: string[]) {
    super('ledger_has_new');
  }
}

export class ConversionCheckFailed extends LedgerRefused {
  constructor(readonly problems: string[]) {
    super('conversion_check');
  }
}

/**
 * The switch: converts and sets version '2' in one transaction, or changes nothing. `planHash` is the preview's the
 * person approved. Refused while anything stops it (blockers) or when the plan has changed since the preview.
 */
export function switchToLedger(
  books: BooksStore,
  args: { planHash: string; reason: string; actor: string; now: string; payments?: PaymentsStore | null },
  steps: readonly SwitchStep[] = BOOKS_SWITCH_STEPS,
): SwitchResult {
  const ledger = LedgerStore.of(books, { beforeSwitch: true });
  const payments = args.payments ?? null;
  return ledger.run(() => {
    const preview = conversionPreview(books, steps, payments);
    if (preview.planHash !== args.planHash) throw new LedgerRefused('plan_changed');
    if (preview.blockers.length > 0) throw new LedgerRefused('switch_blocked');
    const w = { actor: args.actor, now: args.now, migrating: true as const };
    const itemIds = writePlan(ledger, preview.plan, w);
    for (const step of steps) step.run({ books, ledger, opts: w, plan: preview.plan, payments });
    const receipts = moveJournalReceipts(books, ledger, preview.plan, w);
    const problems = [...checkWritten(books, ledger, preview.plan, itemIds), ...receipts.problems];
    if (problems.length > 0) throw new ConversionCheckFailed(problems);
    setBookVersion(books, '2', args.reason, { actor: args.actor, now: args.now });
    books.addHistory('conversion', 'books', args.actor, args.now, 'conversion_switched', { txs: preview.plan.txs.length, items: preview.plan.items.length, planHash: args.planHash, receiptsMoved: receipts.moved, receiptsKept: receipts.kept.length });
    return { txs: preview.plan.txs.length, items: preview.plan.items.length, openings: preview.plan.openings.length, receipts: { moved: receipts.moved, kept: receipts.kept }, steps: steps.map((s) => s.key), switchedAt: args.now };
  });
}

/**
 * The way back on the day: version '1', and the single-entry book emptied of what the switch wrote (the revisions keep
 * every row). Refused when anything was written to the single-entry book after the switch (setBookVersion's rule).
 */
export function revertSwitch(books: BooksStore, args: { reason: string; actor: string; now: string }, checks: readonly RevertCheck[] = BOOKS_REVERT_CHECKS): { removed: number } {
  const ledger = LedgerStore.of(books, { beforeSwitch: true });
  return ledger.run(() => {
    if (bookVersion(books) !== '2') throw new LedgerRefused('not_switched');
    const since = books.meta('ledger.switchedAt') ?? '';
    const held = [...checks.flatMap((c) => c.blockers(books, since)), ...receiptsRevertBlockers(books, ledger)];
    if (held.length > 0) throw new RevertRefused(held);
    // The transactions' receipts back to their journals before the transactions go (receipts-move.ts).
    const receiptsBack = moveReceiptsBack(books, ledger);
    setBookVersion(books, '1', args.reason, { actor: args.actor, now: args.now });
    const removed = ledgerRowCount(books);
    for (const t of ['ledger_line_links', 'ledger_tx', 'ledger_items', 'ledger_openings']) books.db.prepare(`DELETE FROM ${t}`).run();
    books.setMeta('ledger.switchedAt', null);
    ledger.addRevision('conversion', 'books', args.actor, args.now, 'reverted', args.reason, { rows: removed }, null);
    books.addHistory('conversion', 'books', args.actor, args.now, 'conversion_reverted', { rows: removed, receiptsBack });
    books.bumpRevision();
    return { removed };
  });
}
