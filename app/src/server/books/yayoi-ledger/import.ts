import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ACCOUNT_ID, ACCOUNT_KINDS, BOOKS_LIMITS, BooksValidationError, guessAccount, KIND_GROUPS, type AccountGuess, type AccountKind } from '../../../shared/books.js';
import type { ConvAccount, ConversionDecision, ConversionPlan, OldJournal, PlanTx } from '../../../shared/books-conversion.js';
import { ITEM_KIND_LABELS, LEDGER_LIMITS, TX_ID, TX_KIND_LABELS, TX_SOURCE_LABELS, validateItemInput, validateTxInput, type Item, type ItemOwner, type Tx, type TxInput } from '../../../shared/books-ledger.js';
import {
  YAYOI_IMPORT_ACTIONS,
  YAYOI_PIECE_LABELS,
  type YayoiHalf,
  type YayoiImportAction,
  type YayoiImportChoice,
  type YayoiImportChoices,
  type YayoiImportDecision,
  type YayoiImportItemView,
  type YayoiImportMatchTx,
  type YayoiImportMismatchReason,
  type YayoiImportMismatchView,
  type YayoiImportNewAccount,
  type YayoiImportWrites,
  type YayoiJournalShape,
  type YayoiLedgerImportPreview,
  type YayoiOpeningsCheck,
  type YayoiOpeningsCheckRow,
  type YayoiPiece,
} from '../../../shared/books-yayoi.js';
import { DomainError } from '../../domain/types.js';
import { oldMoneyChanges, planConversion } from '../ledger/convert.js';
import { addDays, createTx, LedgerStore, moneyBalance, openItem, settleItems } from '../ledger/index.js';
import { journalNumber, newId, type AccountRow, type BooksStore } from '../store.js';
import { parseYayoiJournals, parseYayoiOpenings, type ParsedJournal } from '../yayoi.js';
import { pieceDigest } from './halves.js';
import { importedListAccounts, keepKey, keptKeys, refOfKey, type KeyRefs } from './keys.js';
import { LegacyJournals } from './legacy.js';
import { yayoiStates } from './state.js';

// The import from 弥生 after the switch (版 '2', P1y-3, 2026-12-04). A 弥生 file of 仕訳 (yayoi.ts reads it) is told
// apart journal by journal (the design's §5-2):
//   unreadable → twice in the file → sent from here ([KB J-…] of the old books, [KB T-…] of the single-entry book) →
//   imported before the switch (the old journals' yayoi_key: the same content, or changed in 弥生) → imported after it
//   (yayoi_ledger_keys) → new.
// The new ones (less those a person left for later or matched with a transaction here) are planned as the single-entry
// book's rows by the switch's own conversion (ledger/convert.ts's planConversion, called as it is). Since that pairs a
// settlement (立替金／口座) only with the accruals of its own input, the book's open items (owner 移行 or 弥生: not
// 立替精算's, 入金確認's… whose screens keep their own state) are put in as accrual journals of what is left of them
// (ref item:<id>), so a payment that comes in a later file pays them. What does not fit is a mismatch for a person:
// 組む・科目を決める (a settlement), あとで, 基盤で記録済み. Every planned row is checked first against the book's
// rules (input, closing day, a money account's start, 科目 not in use), so the write is not refused half way.
// The write is one SQLite transaction: the plan is made again and must be the previewed one (planToken), then the new
// 科目, the items (owner 'yayoi', ownerRef the journal's ref), the transactions (createTx・settleItems by 'yayoi'), the
// keys and the import's record; each money account's balance is checked against 弥生's money lines before it commits.
// 弥生's opening balances are not imported (the money accounts' start was set at the switch): they are compared.

/** The owners whose open items a payment from 弥生 may pay (立替精算・入金確認・請求・現金 keep their own state). */
const CANDIDATE_OWNERS: ReadonlySet<ItemOwner> = new Set<ItemOwner>(['migration', 'yayoi']);
const ITEM_REF = /^item:(it_[0-9a-f]{16})$/;
const MATCH_TXS = 10;

// ---- the choices (the multipart field `choices`)

const refText = z.string().min(1).max(80).regex(/^[\x21-\x7e]+$/);
const choicesSchema = z.strictObject({
  kinds: z.record(z.string().min(1).max(BOOKS_LIMITS.accountName * 2), z.enum(ACCOUNT_KINDS)).optional(),
  decisions: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('pair'), ref: refText, itemRefs: z.array(refText).min(1).max(500) }),
        z.strictObject({ kind: z.literal('categorize'), ref: refText, categoryId: z.string().regex(ACCOUNT_ID), accrualDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
        z.strictObject({ kind: z.literal('later'), ref: refText }),
        z.strictObject({ kind: z.literal('matched'), ref: refText, txIds: z.array(z.string().regex(TX_ID)).min(1).max(LEDGER_LIMITS.settleMax) }),
      ]),
    )
    .max(2000)
    .optional(),
});

/**
 * The choices as sent (JSON text; empty: none). One decision a journal. A wrong decision is refused with the field
 * decisions.<its ref> (when its ref can be read), so that the screen shows it by the row.
 */
export function readImportChoices(text: string): YayoiImportChoices {
  if (!text) return {};
  const unreadable = '選んだ扱いを読み取れませんでした。もう一度「下見を見る」から進めてください。';
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BooksValidationError('choices', unreadable);
  }
  const parsed = choicesSchema.safeParse(raw);
  if (!parsed.success) {
    const at = parsed.error.issues[0]?.path ?? [];
    const decisions = typeof raw === 'object' && raw !== null ? (raw as { decisions?: unknown }).decisions : undefined;
    const one = at[0] === 'decisions' && typeof at[1] === 'number' && Array.isArray(decisions) ? (decisions[at[1]] as { ref?: unknown } | undefined) : undefined;
    throw new BooksValidationError(typeof one?.ref === 'string' && one.ref.length <= 80 ? `decisions.${one.ref}` : 'choices', at[0] === 'decisions' ? 'この仕訳の扱いの形が正しくありません。選び直してください。' : unreadable);
  }
  if (Object.keys(parsed.data.kinds ?? {}).length > 500) throw new BooksValidationError('kinds', unreadable);
  const seen = new Set<string>();
  for (const d of parsed.data.decisions ?? []) {
    if (seen.has(d.ref)) throw new BooksValidationError(`decisions.${d.ref}`, '同じ仕訳に 2 つの扱いがあります。');
    seen.add(d.ref);
  }
  return parsed.data as YayoiImportChoices;
}

// ---- the plan

interface Acct {
  id: string;
  name: string;
  sub: string;
  kind: AccountKind;
  money: boolean;
  active: boolean;
}

interface NewAccount {
  /** A provisional id (the same for the same name every time), replaced by the real one on the write. */
  id: string;
  name: string;
  sub: string;
  guess: AccountGuess | null;
  chosen: boolean;
  /** Named by a journal to write (or a mismatch), so made on the write and shown on the preview. */
  used: boolean;
  /** The tax class 弥生 uses most for it (the new account takes it, as the old books' import does). */
  taxClass: string;
}

interface Row {
  line: number;
  j: ParsedJournal | null;
  ref: string | null;
  action: YayoiImportAction;
  reason: string;
  becomes: string;
  shape: YayoiJournalShape | null;
  chosen: YayoiImportDecision | null;
  /** ours: what it was sent from (kept with its key). */
  ours: KeyRefs | null;
  /** ours: its key is kept already. */
  oursKept: boolean;
  targets: string[];
  /** matched: the transactions it is the same money as, with the halves of each. */
  matched: { tx: Tx; halves: YayoiHalf[] }[] | null;
  matchTxs: YayoiImportMatchTx[];
}

/** One of the book's open items offered to the file's payments. */
interface Offer {
  item: Item;
  listAccountId: string;
  label: string;
}

export interface LedgerImportPlan {
  encoding: 'utf-8' | 'shift_jis';
  rows: Row[];
  newAccounts: NewAccount[];
  accounts: Map<string, Acct>;
  /** The 弥生 journals planned (the offers' accrual journals are not in it). */
  journals: OldJournal[];
  plan: ConversionPlan;
  mismatches: YayoiImportMismatchView[];
  offers: Map<string, Offer>;
  writes: YayoiImportWrites;
  token: string;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isPl = (kind: AccountKind | undefined) => kind === 'income' || kind === 'expense';
const nameKey = (name: string, sub: string) => `${name}\u001f${sub}`;
const titleOf = (a: { name: string; sub: string } | undefined | null) => (a ? (a.sub ? `${a.name}（${a.sub}）` : a.name) : '（不明な科目）');
const amountOf = (j: ParsedJournal) => j.lines.filter((l) => l.side === 'debit').reduce((n, l) => n + l.amountYen, 0);
const entryText = (j: ParsedJournal) => {
  const side = (s: 'debit' | 'credit') => [...new Set(j.lines.filter((l) => l.side === s).map((l) => (l.sub ? `${l.account}（${l.sub}）` : l.account)))].join('・');
  return `${side('debit')}／${side('credit')}`;
};

/** The provisional id of an account the file names and the book does not have (ACCOUNT_ID's form, the same each time). */
const provisionalId = (name: string, sub: string) => `ac_${createHash('sha256').update(`yayoi-new\u0000${name}\u0000${sub}`).digest('hex').slice(0, 16)}`;

/** The kind of an account first met in a 弥生 file: an account of the same 科目 name here, else what the name says. */
function kindOfNew(books: BooksStore, name: string): AccountGuess | null {
  const same = books.accountNamed(name);
  return same ? { kind: same.kind, group: same.grp, money: same.money === 1 } : guessAccount(name);
}

function txByNumber(ledger: LedgerStore, number: string): Tx | null {
  const m = /^T-(\d{4})-(\d{6})$/.exec(number);
  return m ? (ledger.txs('fiscal_year=? AND seq=?', Number(m[1]), Number(m[2]))[0] ?? null) : null;
}

function shapeOf(j: ParsedJournal, acct: (name: string, sub: string) => Acct | null): YayoiJournalShape {
  const as = j.lines.map((l) => acct(l.account, l.sub));
  if (as.some((a) => a === null)) return 'other';
  const money = as.filter((a) => a!.money).length;
  const pl = as.filter((a) => !a!.money && isPl(a!.kind)).length;
  const list = as.length - money - pl;
  if (list === 0) return (money >= 1 && pl >= 1) || (money >= 2 && pl === 0) || (money === 0 && pl >= 2) ? 'tx' : 'other';
  if (list === 1 && as.length === 2 && pl === 1) return 'accrual';
  if (list === 1 && as.length === 2 && money === 1) return 'settlement';
  return 'other';
}

/** The halves of a transaction a matched 弥生 journal is the same money as. */
function matchedHalves(tx: Tx, shape: YayoiJournalShape | null): YayoiHalf[] {
  if (tx.kind === 'move' || tx.kind === 'reclass') return ['whole'];
  if (shape === 'accrual') return ['accrual'];
  if (shape === 'settlement') return ['payment'];
  return ['accrual', 'payment'];
}

const HALF_WORDS: Record<YayoiHalf, string> = { accrual: '発生', payment: '決済', whole: '全体' };

/** What a journal made before turned into here (for 弥生で変わった). */
function legacyTargets(ledger: LedgerStore, number: string): string[] {
  const txs = ledger.txs("source='migration' AND (source_ref=? OR source_ref LIKE ?)", number, `${number}#%`).map((t) => (t.voided ? `${t.number}（取り消し済み）` : t.number));
  const items = ledger.items({ owner: 'migration', includeVoided: true }).filter((it) => it.ownerRef === number).map((it) => `項目「${it.memo || it.counterparty || ITEM_KIND_LABELS[it.kind]}」`);
  return [number, ...txs, ...items];
}

function keptTargets(ledger: LedgerStore, refs: KeyRefs): string[] {
  const txs = (refs.txs ?? []).map((id) => ledger.tx(id)).filter((t): t is Tx => t !== null).map((t) => (t.voided ? `${t.number}（取り消し済み）` : t.number));
  const items = (refs.items ?? []).map((id) => ledger.item(id)).filter((it): it is Item => it !== null).map((it) => `項目「${it.memo || it.counterparty || ITEM_KIND_LABELS[it.kind]}」`);
  return [...txs, ...items];
}

/**
 * The plan of an import: each journal told apart, the new ones planned with the person's choices, what does not fit,
 * what would be written, and the token the import is given. Reads only.
 */
export function planLedgerImport(books: BooksStore, data: Uint8Array, choices: YayoiImportChoices = {}): LedgerImportPlan {
  const ledger = LedgerStore.of(books);
  const parsed = parseYayoiJournals(data);
  const blank = { ref: null, reason: '', becomes: '', shape: null, chosen: null, ours: null, oursKept: false, targets: [], matched: null, matchTxs: [] };
  const rows: Row[] = parsed.problems.map((p): Row => ({ ...blank, line: p.line, j: null, action: 'unreadable', reason: p.reason }));
  const keys = parsed.journals.map((j) => j.key);
  const oldByKey = books.journalsByYayoiKey(keys);
  const kept = keptKeys(books, keys);
  const seen = new Set<string>();

  // ---- 1. told apart
  for (const j of parsed.journals) {
    const row: Row = { ...blank, line: j.line, j, ref: refOfKey(j.key), action: 'new' };
    rows.push(row);
    const set = (action: YayoiImportAction, reason: string) => {
      row.action = action;
      row.reason = reason;
    };
    if (seen.has(j.key)) {
      set('duplicate', 'ファイルの中で同じ仕訳が 2 回あります');
      continue;
    }
    seen.add(j.key);
    if (j.ours && books.journalBySeq(Number(j.ours.slice(2)))) {
      set('ours', `基盤から書き出した ${j.ours}（切り替えの前の仕訳）`);
      row.ours = { journal: j.ours };
      row.oursKept = kept.has(j.key);
      continue;
    }
    if (j.oursTx) {
      const tx = txByNumber(ledger, j.oursTx.number);
      if (tx) {
        set('ours', `基盤から書き出した ${j.oursTx.number}${j.oursTx.half ? `（${YAYOI_PIECE_LABELS[j.oursTx.half]}）` : ''}`);
        row.ours = { tx: tx.id, half: j.oursTx.half };
        row.oursKept = kept.has(j.key);
        continue;
      }
    }
    const old = oldByKey.get(j.key);
    if (old) {
      // Made here and sent, then read back before the switch: imported, whatever 弥生 shows now (as the old import).
      if (old.source !== 'yayoi' || books.meta(`yayoi.digest.${old.id}`) === j.digest) set('duplicate', '取り込み済み（切り替えの前）');
      else {
        set('changed', '取り込んだあとで弥生で変わった仕訳です。基盤の取引を直してください（自動では直しません）');
        row.targets = legacyTargets(ledger, journalNumber(old.seq));
      }
      continue;
    }
    const k = kept.get(j.key);
    if (k) {
      if (k.what === 'ours') set('duplicate', '取り込み済み（基盤から書き出したもの）');
      else if (k.what === 'matched') set('duplicate', '取り込み済み（基盤で記録済み）');
      else if (k.digest === j.digest) set('duplicate', '取り込み済み');
      else {
        set('changed', '取り込んだあとで弥生で変わった仕訳です。基盤の取引を直してください（自動では直しません）');
        row.targets = keptTargets(ledger, k.refs);
      }
    }
  }
  rows.sort((a, b) => a.line - b.line);

  // ---- 2. the accounts: the book's, and the ones the file names that the book does not have
  const accounts = new Map<string, Acct>();
  const acctOf = (a: AccountRow): Acct => ({ id: a.id, name: a.name, sub: a.sub, kind: a.kind, money: a.money === 1, active: a.active === 1 });
  for (const a of books.accounts()) accounts.set(a.id, acctOf(a));
  const newAccounts = new Map<string, NewAccount>();
  for (const r of rows) {
    if (r.action !== 'new') continue;
    for (const l of r.j!.lines) {
      if (books.accountByName(l.account, l.sub) || newAccounts.has(nameKey(l.account, l.sub))) continue;
      const known = kindOfNew(books, l.account);
      const pick = choices.kinds?.[l.account];
      const guess = known ?? (pick ? { kind: pick, group: KIND_GROUPS[pick], money: false } : null);
      newAccounts.set(nameKey(l.account, l.sub), { id: provisionalId(l.account, l.sub), name: l.account, sub: l.sub, guess, chosen: !known && pick !== undefined, used: false, taxClass: '対象外' });
    }
  }
  for (const n of newAccounts.values()) if (n.guess) accounts.set(n.id, { id: n.id, name: n.name, sub: n.sub, kind: n.guess.kind, money: n.guess.money, active: true });
  const idOf = (name: string, sub: string): string => books.accountByName(name, sub)?.id ?? newAccounts.get(nameKey(name, sub))!.id;
  const acct = (name: string, sub: string): Acct | null => accounts.get(idOf(name, sub)) ?? null;

  // ---- 3. the person's choices: あとで and 基盤で記録済み take a journal out of the plan
  const decisions = new Map((choices.decisions ?? []).map((d) => [d.ref, d]));
  const problems = new Map<string, { reason: YayoiImportMismatchReason; note: string }[]>();
  const problem = (ref: string, reason: YayoiImportMismatchReason, note: string) => problems.set(ref, [...(problems.get(ref) ?? []), { reason, note }]);
  let states: Map<string, ReturnType<typeof yayoiStates>[number]> | null = null;
  const takenHalves = new Set<string>();
  for (const r of rows) {
    if (r.action !== 'new') continue;
    r.shape = shapeOf(r.j!, acct);
    const d = decisions.get(r.ref!);
    if (!d) continue;
    r.chosen = d;
    if (d.kind === 'later') {
      r.action = 'later';
      r.becomes = 'あとで（今回は入れません）';
    } else if (d.kind === 'matched') {
      const txs = d.txIds.map((id) => ledger.tx(id));
      if (new Set(d.txIds).size !== d.txIds.length || txs.some((tx) => !tx || tx.voided)) {
        problem(r.ref!, 'decision_invalid', '選んだ取引が見つからないか、取り消されているか、同じ取引が 2 回あります。');
        continue;
      }
      const chosen = txs as Tx[];
      const total = chosen.reduce((n, tx) => n + tx.amountYen, 0);
      if (total !== amountOf(r.j!)) {
        problem(r.ref!, 'decision_invalid', `選んだ取引の合計（${total.toLocaleString('ja-JP')}円）が、弥生の仕訳の金額（${amountOf(r.j!).toLocaleString('ja-JP')}円）と合いません。`);
        continue;
      }
      states ??= new Map(yayoiStates(books).map((s) => [s.tx.id, s]));
      const matched = chosen.map((tx) => ({ tx, halves: matchedHalves(tx, r.shape) }));
      const there = matched.flatMap(({ tx, halves }) => {
        const has = states!.get(tx.id)?.has ?? { accrual: false, payment: false };
        const inYayoi = halves.filter((h) => (h === 'whole' ? has.accrual || has.payment : has[h]) || takenHalves.has(`${tx.id}:${h}`));
        return inYayoi.length > 0 ? [`${tx.number} の${inYayoi.map((h) => HALF_WORDS[h]).join('と')}`] : [];
      });
      if (there.length > 0) {
        problem(r.ref!, 'decision_invalid', `選んだ取引（${there.join('、')}）は、もう弥生にあります（書き出し済み・弥生から来た・ほかの仕訳で選んだ）。`);
        continue;
      }
      for (const { tx, halves } of matched) for (const h of halves) takenHalves.add(`${tx.id}:${h}`);
      r.action = 'matched';
      r.matched = matched;
      const words = [...new Set(matched.flatMap(({ halves }) => halves.map((h) => HALF_WORDS[h])))].join('と');
      r.becomes = `${matched.map(({ tx }) => tx.number).join('・')} と同じお金の動き（${words}を弥生にあるものとします）`;
    }
  }

  // ---- 4. the plan: the new journals, and the book's open items as accruals of what is left of them
  const planned = rows.filter((r) => r.action === 'new' && !problems.has(r.ref!));
  const journals: OldJournal[] = planned.map((r) => {
    const j = r.j!;
    const partners = [...new Set(j.lines.map((l) => l.partner).filter(Boolean))];
    return {
      ref: r.ref!,
      date: j.date,
      counterparty: partners.length === 1 ? partners[0]! : '',
      memo: j.memo,
      department: '',
      lines: j.lines.map((l) => ({ side: l.side, accountId: idOf(l.account, l.sub), amountYen: l.amountYen, partner: l.partner, department: l.department })),
    };
  });
  const legacy = LegacyJournals.read(books);
  const lists = importedListAccounts(books);
  const offers = new Map<string, Offer>();
  const offered: OldJournal[] = [];
  for (const it of ledger.items()) {
    if (!CANDIDATE_OWNERS.has(it.owner) || it.openYen <= 0) continue;
    const origin = it.owner === 'migration' ? legacy.ofItem(it) : null;
    const listAccountId = it.owner === 'yayoi' ? (lists.get(it.ownerRef) ?? null) : (origin?.listAccountId ?? null);
    const list = listAccountId ? accounts.get(listAccountId) : undefined;
    const category = accounts.get(it.categoryId);
    if (!list || list.money || isPl(list.kind) || !category || !isPl(category.kind)) continue;
    const ref = `item:${it.id}`;
    const label = it.owner === 'yayoi' ? '弥生から取り込んだ発生' : origin?.journal ? `${origin.journal.number}（切り替えの前の発生）` : '期首残高';
    offers.set(ref, { item: it, listAccountId: list.id, label });
    const cat = { accountId: it.categoryId, amountYen: it.openYen, partner: '', department: '' };
    const lst = { accountId: list.id, amountYen: it.openYen, partner: '', department: '' };
    offered.push({
      ref,
      date: it.accrualDate,
      counterparty: it.counterparty,
      memo: it.memo,
      department: it.department,
      lines: it.kind === 'payable' ? [{ ...cat, side: 'debit' }, { ...lst, side: 'credit' }] : [{ ...lst, side: 'debit' }, { ...cat, side: 'credit' }],
    });
  }
  const conv: ConvAccount[] = [...accounts.values()].map((a) => ({ id: a.id, name: a.name, sub: a.sub, kind: a.kind, money: a.money }));
  const convDecisions: ConversionDecision[] = [];
  for (const r of planned) {
    const d = r.chosen;
    if (d?.kind === 'pair') convDecisions.push({ kind: 'pair', settlementRef: r.ref!, itemRefs: d.itemRefs });
    if (d?.kind === 'categorize') convDecisions.push({ kind: 'categorize', settlementRef: r.ref!, categoryId: d.categoryId, ...(d.accrualDate ? { accrualDate: d.accrualDate } : {}) });
  }
  const plan = planConversion({ journals: [...journals, ...offered], accounts: conv, decisions: convDecisions });
  const rowByRef = new Map(planned.map((r) => [r.ref!, r]));

  // ---- 5. what does not fit: the conversion's, then the book's rules on every planned row
  for (const m of plan.mismatches) {
    if (!rowByRef.has(m.ref)) continue;
    if (m.reason === 'unknown_account') {
      const unknown = [...new Set(rowByRef.get(m.ref)!.j!.lines.filter((l) => !acct(l.account, l.sub)).map((l) => l.account))];
      if (unknown.length > 0) {
        problem(m.ref, 'account_kind', `種類が分からない科目（${unknown.join('、')}）があります。科目の種類を選んでから、下見をし直してください。`);
        continue;
      }
    }
    problem(m.ref, m.reason, m.note);
  }
  const candidatesOf = new Map(plan.mismatches.filter((m) => m.candidates).map((m) => [m.ref, m.candidates!]));
  const through = ledger.closedThrough();
  const inactive = (ids: (string | null)[]) => ids.filter((id): id is string => id !== null).map((id) => accounts.get(id)).filter((a): a is Acct => !!a && !a.active);
  const check = (ref: string, fn: () => void) => {
    if (problems.has(ref)) return;
    try {
      fn();
    } catch (err) {
      if (!(err instanceof BooksValidationError)) throw err;
      problem(ref, 'invalid_row', err.message);
    }
  };
  for (const t of plan.txs) {
    check(t.journalRef, () => {
      validateTxInput(txInputOf(t, (id) => id));
      const off = inactive(t.itemRef ? [t.accountId] : [t.accountId, t.toAccountId, t.categoryId, t.toCategoryId]);
      if (off.length > 0) problem(t.journalRef, 'account_inactive', `使わない設定の科目（${off.map(titleOf).join('、')}）があります。科目の設定で「使う」に戻すか、「あとで」にしてください。`);
      else if (through && (t.itemRef ? [t.date] : [t.date, t.accrualDate]).some((d) => d <= through)) problem(t.journalRef, 'closed_period', `締めた期間（${through} まで）の日付です。`);
      else {
        for (const id of [t.accountId, t.toAccountId]) {
          const opening = id ? ledger.opening(id) : null;
          if (opening && t.date < opening.onDate) {
            problem(t.journalRef, 'before_opening', `口座の起点（${opening.onDate}）より前の日付です。`);
            return;
          }
        }
        if (ledger.txBySource('yayoi', t.sourceRef)) problem(t.journalRef, 'invalid_row', '同じ番号の取引がもう帳簿にあります。');
      }
    });
  }
  for (const it of plan.items) {
    if (offers.has(it.ref) || !rowByRef.has(it.ref)) continue;
    check(it.ref, () => {
      validateItemInput({ kind: it.kind, owner: 'yayoi', ownerRef: it.ref, accrualDate: it.accrualDate, dueDate: null, amountYen: it.amountYen, categoryId: it.categoryId ?? '', counterparty: it.counterparty, memo: it.memo, department: it.department });
      const off = inactive([it.categoryId]);
      if (off.length > 0) problem(it.ref, 'account_inactive', `使わない設定の科目（${off.map(titleOf).join('、')}）があります。科目の設定で「使う」に戻すか、「あとで」にしてください。`);
      else if (through && it.accrualDate <= through) problem(it.ref, 'closed_period', `締めた期間（${through} まで）の日付です。`);
      else if (ledger.itemByOwner('yayoi', it.ref)) problem(it.ref, 'invalid_row', '同じ番号の項目がもう帳簿にあります。');
    });
  }

  // ---- 6. the rows: what each becomes, what may be chosen
  const txsOf = new Map<string, PlanTx[]>();
  for (const t of plan.txs) txsOf.set(t.journalRef, [...(txsOf.get(t.journalRef) ?? []), t]);
  const itemOf = new Map(plan.items.map((it) => [it.ref, it]));
  const pairOf = new Map(plan.pairs.map((p) => [p.settlementRef, p]));
  const mismatches: YayoiImportMismatchView[] = [];
  for (const r of rows) {
    if (r.action !== 'new') continue;
    const found = problems.get(r.ref!);
    if (found) {
      r.action = 'mismatch';
      r.reason = found.map((f) => f.note).join(' ');
      for (const f of found) mismatches.push({ ref: r.ref!, line: r.line, reason: f.reason, note: f.note, candidates: f.reason === 'unpaired_settlement' ? (candidatesOf.get(r.ref!) ?? []) : [] });
      continue;
    }
    const pair = pairOf.get(r.ref!);
    const item = itemOf.get(r.ref!);
    const txs = txsOf.get(r.ref!) ?? [];
    if (pair) {
      const first = itemOf.get(pair.itemRefs[0]!);
      const list = first ? titleOf(accounts.get(first.listAccountId)) : '';
      r.becomes = `${list}の決済（項目 ${pair.itemRefs.length} 件を${first?.kind === 'receivable' ? '受け取る' : '返す'}）`;
    } else if (item) r.becomes = `${ITEM_KIND_LABELS[item.kind]}の項目（${titleOf(accounts.get(item.listAccountId))}）`;
    else {
      const counts = new Map<string, number>();
      for (const t of txs) counts.set(TX_KIND_LABELS[t.kind], (counts.get(TX_KIND_LABELS[t.kind]) ?? 0) + 1);
      r.becomes = [...counts.entries()].map(([k, n]) => `${k} ${n} 件`).join('・') + (r.chosen?.kind === 'categorize' ? '（科目を決めた）' : '');
    }
  }
  // 基盤で記録済み: the same amount on the same day; for a settlement, also the payments of items on its day (several
  // may add up to it: the book pays advances back one by one, 弥生 often in one).
  const liveByDay = new Map<string, Tx[]>();
  for (const t of ledger.liveTxs()) {
    if (t.source === 'yayoi') continue;
    for (const day of new Set([t.date, t.accrualDate])) liveByDay.set(day, [...(liveByDay.get(day) ?? []), t]);
  }
  for (const r of rows) {
    if (!r.j || !['new', 'mismatch', 'later', 'matched'].includes(r.action)) continue;
    const amount = amountOf(r.j);
    const same = (liveByDay.get(r.j.date) ?? []).filter((t) => t.amountYen === amount);
    const parts = r.shape === 'settlement' ? (liveByDay.get(r.j.date) ?? []).filter((t) => t.itemId !== null && t.date === r.j!.date && t.amountYen < amount) : [];
    r.matchTxs = [...new Map([...same, ...parts].map((t) => [t.id, t])).values()].slice(0, MATCH_TXS).map((t) => {
      const name = (id: string | null) => (id ? titleOf(accounts.get(id)) : null);
      const account = t.kind === 'move' ? `${name(t.accountId)} → ${name(t.toAccountId)}` : t.kind === 'reclass' ? `${name(t.categoryId)} → ${name(t.toCategoryId)}` : name(t.accountId);
      return { txId: t.id, number: t.number, kind: t.kind, date: t.date, accrualDate: t.accrualDate, amountYen: t.amountYen, memo: t.memo, counterparty: t.counterparty, account, sourceLabel: TX_SOURCE_LABELS[t.source] };
    });
  }

  // ---- 7. the new accounts a journal to write (or to decide) names, with the tax class 弥生 uses most for each
  const votes = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.action !== 'new' && r.action !== 'mismatch') continue;
    for (const l of r.j!.lines) {
      const n = newAccounts.get(nameKey(l.account, l.sub));
      if (!n) continue;
      n.used = true;
      const v = votes.get(n.id) ?? new Map<string, number>();
      v.set(l.taxClass, (v.get(l.taxClass) ?? 0) + 1);
      votes.set(n.id, v);
    }
  }
  for (const n of newAccounts.values()) n.taxClass = [...(votes.get(n.id)?.entries() ?? [])].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]?.[0] ?? '対象外';

  const writtenRows = rows.filter((r) => r.action === 'new');
  const writes: YayoiImportWrites = {
    journals: writtenRows.length,
    txs: plan.txs.filter((t) => rowByRef.has(t.journalRef) && !problems.has(t.journalRef)).length,
    items: plan.items.filter((it) => !offers.has(it.ref) && rowByRef.has(it.ref) && !problems.has(it.ref)).length,
    settled: plan.txs.filter((t) => t.itemRef !== null && rowByRef.has(t.journalRef) && !problems.has(t.journalRef)).length,
    matched: rows.filter((r) => r.action === 'matched').length,
    ours: rows.filter((r) => r.action === 'ours' && !r.oursKept).length,
  };
  const used = [...newAccounts.values()].filter((n) => n.used).sort((a, b) => cmp(a.name, b.name) || cmp(a.sub, b.sub));
  const token = createHash('sha256')
    .update(data)
    .update(
      JSON.stringify({
        rows: rows.map((r) => [r.line, r.ref, r.action, r.reason, r.chosen, r.matched?.map(({ tx, halves }) => [tx.id, tx.version, halves]) ?? null, r.oursKept]),
        accounts: used.map((n) => [n.name, n.sub, n.guess, n.taxClass]),
        plan: { txs: plan.txs, items: plan.items, pairs: plan.pairs },
        mismatches,
        writes,
      }),
    )
    .digest('hex');
  return { encoding: parsed.encoding, rows, newAccounts: used, accounts, journals, plan, mismatches, offers, writes, token };
}

/** A planned transaction as the book's input (ids mapped from provisional to real on the write). */
function txInputOf(t: PlanTx, id: (x: string) => string): TxInput {
  const map = (x: string | null) => (x === null ? null : id(x));
  return {
    kind: t.kind,
    date: t.date,
    accrualDate: t.accrualDate,
    amountYen: t.amountYen,
    accountId: map(t.accountId),
    toAccountId: map(t.toAccountId),
    categoryId: map(t.categoryId),
    toCategoryId: map(t.toCategoryId),
    counterparty: t.counterparty,
    memo: t.memo,
    department: t.department,
    source: 'yayoi',
    sourceRef: t.sourceRef,
  };
}

// ---- the preview (the API's shape)

export function importPreviewOf(p: LedgerImportPlan, out: { dryRun: boolean; importId: string | null }): YayoiLedgerImportPreview {
  const title = (id: string | null) => (id === null ? null : titleOf(p.accounts.get(id)));
  const counts = Object.fromEntries(YAYOI_IMPORT_ACTIONS.map((a) => [a, 0])) as Record<YayoiImportAction, number>;
  for (const r of p.rows) counts[r.action] += 1;
  const choicesOf = (r: Row): YayoiImportChoice[] => {
    if (!['new', 'mismatch', 'later', 'matched'].includes(r.action)) return [];
    return r.shape === 'settlement' ? ['pair', 'categorize', 'later', 'matched'] : ['later', 'matched'];
  };
  const planned = new Set(p.journals.map((j) => j.ref));
  const itemView = (ref: string, it: { kind: Item['kind']; accrualDate: string; amountYen: number; categoryId: string | null; counterparty: string; memo: string; department: string }, listAccountId: string, itemId: string | null, label: string): YayoiImportItemView => ({
    ref,
    itemId,
    label,
    kind: it.kind === 'receivable' ? 'receivable' : 'payable',
    accrualDate: it.accrualDate,
    amountYen: it.amountYen,
    category: title(it.categoryId) ?? '',
    listAccount: title(listAccountId) ?? '',
    counterparty: it.counterparty,
    memo: it.memo,
    department: it.department,
  });
  const newAccounts: YayoiImportNewAccount[] = p.newAccounts.map((n) => ({ name: n.name, sub: n.sub, kind: n.guess?.kind ?? null, money: n.guess?.money ?? false, chosen: n.chosen }));
  return {
    dryRun: out.dryRun,
    encoding: p.encoding,
    counts,
    rows: p.rows.map((r) => ({
      line: r.line,
      ref: r.ref,
      action: r.action,
      date: r.j?.date ?? null,
      amountYen: r.j ? amountOf(r.j) : null,
      memo: r.j?.memo ?? '',
      entry: r.j ? entryText(r.j) : '',
      shape: r.shape,
      reason: r.reason,
      becomes: r.action === 'changed' ? r.targets.join('・') : r.becomes,
      choices: choicesOf(r),
      chosen: r.chosen,
      matchTxs: r.matchTxs,
    })),
    newAccounts,
    txs: p.plan.txs
      .filter((t) => planned.has(t.journalRef))
      .map((t) => ({
        ref: t.ref,
        journalRef: t.journalRef,
        kind: t.kind,
        date: t.date,
        accrualDate: t.accrualDate,
        amountYen: t.amountYen,
        account: title(t.accountId),
        toAccount: title(t.toAccountId),
        category: title(t.categoryId),
        toCategory: title(t.toCategoryId),
        counterparty: t.counterparty,
        memo: t.memo,
        itemRef: t.itemRef,
      })),
    newItems: p.plan.items.filter((it) => !p.offers.has(it.ref)).map((it) => itemView(it.ref, it, it.listAccountId, null, it.memo || it.counterparty || '弥生の発生')),
    openItems: [...p.offers.entries()].map(([ref, o]) => itemView(ref, { ...o.item, amountYen: o.item.openYen }, o.listAccountId, o.item.id, o.label)),
    pairs: p.plan.pairs.filter((x) => planned.has(x.settlementRef)).map((x) => ({ settlementRef: x.settlementRef, itemRefs: x.itemRefs, pairedBy: x.pairedBy })),
    mismatches: p.mismatches,
    changed: p.rows.filter((r) => r.action === 'changed').map((r) => ({ ref: r.ref!, line: r.line, date: r.j!.date, amountYen: amountOf(r.j!), memo: r.j!.memo, targets: r.targets })),
    writes: p.writes,
    planToken: p.token,
    importId: out.importId,
  };
}

// ---- the write

/** Each money account's change per day that 弥生's journals planned make (provisional ids as in the plan). */
function expectedMoney(p: LedgerImportPlan): Map<string, Map<string, number>> {
  return oldMoneyChanges({ journals: p.journals, accounts: [...p.accounts.values()].map((a) => ({ id: a.id, name: a.name, sub: a.sub, kind: a.kind, money: a.money })) });
}

/**
 * Imports: the plan is made again inside one SQLite transaction and must be the previewed one (409 otherwise); then
 * the new 科目, the items (owner 'yayoi'), the transactions (by 'yayoi'), the keys and the record, all or nothing.
 * Refused (422) while a journal does not fit, and when there is nothing to keep. Before the switch: 409.
 */
export function recordLedgerImport(
  books: BooksStore,
  q: { data: Uint8Array; label: string; choices: YayoiImportChoices; planToken: string },
  actor: string,
  now: string,
): { importId: string; plan: LedgerImportPlan } {
  const ledger = LedgerStore.of(books);
  return ledger.run(() => {
    ledger.assertWritable();
    const p = planLedgerImport(books, q.data, q.choices);
    if (p.token !== q.planToken) throw new DomainError('conflict', '下見のあとで、帳簿か、ファイルか、選んだ扱いが変わりました。もう一度「下見を見る」から進めてください。');
    if (p.mismatches.length > 0) {
      const lines = [...new Set(p.mismatches.map((m) => m.line))];
      throw new DomainError('validation', `扱いを決めていない仕訳が ${lines.length} 件あります（${lines.slice(0, 5).map((n) => `${n} 行目`).join('、')}${lines.length > 5 ? ' ほか' : ''}）。組む・科目を決める・あとで・基盤で記録済みのどれかを選んで、下見をし直してください。`);
    }
    const w = p.writes;
    if (w.journals + w.matched + w.ours === 0) throw new DomainError('validation', '取り込む仕訳がありません（どれも取り込み済みか、基盤から書き出したものか、あとでにしたものです）。');

    // The money accounts' balances before, on every day 弥生's journals move money.
    const expected = expectedMoney(p);
    const before = new Map<string, number>();
    for (const [accountId, days] of expected) for (const day of days.keys()) before.set(`${accountId}\u0000${day}`, p.newAccounts.some((n) => n.id === accountId) ? 0 : moneyBalance(ledger, accountId, day));

    const real = new Map<string, string>();
    for (const n of p.newAccounts) {
      const g = n.guess!; // a journal naming an account of unknown kind is a mismatch, refused above
      const row = books.insertAccount({ name: n.name, sub: n.sub, kind: g.kind, group: g.group, money: g.money, label: '', taxClass: n.taxClass, active: true }, actor, now);
      real.set(n.id, row.id);
    }
    const id = (x: string) => real.get(x) ?? x;
    const opts = { actor, now };
    const made = new Map<string, { txs: string[]; items: string[] }>();
    const add = (ref: string, what: 'txs' | 'items', ids: string[]) => {
      const m = made.get(ref) ?? { txs: [], items: [] };
      m[what].push(...ids);
      made.set(ref, m);
    };
    const itemIds = new Map<string, string>();
    for (const it of p.plan.items) {
      const offered = ITEM_REF.exec(it.ref);
      if (offered) {
        itemIds.set(it.ref, offered[1]!);
        continue;
      }
      const item = openItem(ledger, { kind: it.kind, owner: 'yayoi', ownerRef: it.ref, accrualDate: it.accrualDate, dueDate: null, amountYen: it.amountYen, categoryId: id(it.categoryId!), counterparty: it.counterparty, memo: it.memo, department: it.department }, opts);
      itemIds.set(it.ref, item.id);
      add(it.ref, 'items', [item.id]);
    }
    const pairOf = new Map(p.plan.pairs.map((x) => [x.settlementRef, x.itemRefs]));
    const settled = new Set<string>();
    for (const t of p.plan.txs) {
      if (!t.itemRef) {
        add(t.journalRef, 'txs', [createTx(ledger, txInputOf(t, id), { ...opts, by: 'yayoi' }).id]);
        continue;
      }
      if (settled.has(t.journalRef)) continue;
      settled.add(t.journalRef);
      const parts = p.plan.txs.filter((x) => x.journalRef === t.journalRef && x.itemRef !== null);
      const order = pairOf.get(t.journalRef) ?? parts.map((x) => x.itemRef!);
      const entries = order.map((ref) => {
        const part = parts.find((x) => x.itemRef === ref)!;
        return { itemId: itemIds.get(ref)!, amountYen: part.amountYen, sourceRef: part.sourceRef };
      });
      // settleItems takes at most 50 items at once (LEDGER_LIMITS.settleMax), as the switch does.
      for (let i = 0; i < entries.length; i += 50) {
        const chunk = entries.slice(i, i + 50).map((e) => ({ ...e, expectedVersion: ledger.item(e.itemId)!.version }));
        add(t.journalRef, 'txs', settleItems(ledger, chunk, { date: t.date, accountId: id(t.accountId!) }, { ...opts, by: 'yayoi' }).map((x) => x.id));
      }
    }

    // Every money account moved by exactly what 弥生's journals moved, day by day.
    for (const [accountId, days] of expected) {
      let sum = 0;
      for (const day of [...days.keys()].sort()) {
        sum += days.get(day)!;
        if (moneyBalance(ledger, id(accountId), day) - before.get(`${accountId}\u0000${day}`)! !== sum) {
          throw new DomainError('validation', '取り込んだあとの口座の残高が、弥生の仕訳と合いませんでした。何も書いていません。システム課に知らせてください。');
        }
      }
    }

    const importId = newId('yi');
    const kindOf = (x: string) => books.account(x)?.kind;
    const keepHalf = books.db.prepare('INSERT INTO yayoi_ledger_halves(tx_id,half,piece,how,ref,digest,at,actor_id) VALUES(?,?,?,?,?,?,?,?)');
    for (const r of p.rows) {
      const base = { key: r.j?.key ?? '', ref: r.ref ?? '', digest: r.j?.digest ?? '', importId, at: now };
      if (r.action === 'new') {
        const item = p.plan.items.find((it) => it.ref === r.ref);
        keepKey(books, { ...base, what: 'imported', listAccountId: item ? id(item.listAccountId) : null, refs: made.get(r.ref!) ?? {} });
      } else if (r.action === 'ours' && !r.oursKept) {
        keepKey(books, { ...base, what: 'ours', listAccountId: null, refs: r.ours ?? {} }, true);
      } else if (r.action === 'matched') {
        keepKey(books, { ...base, what: 'matched', listAccountId: null, refs: { matched: r.matched!.map(({ tx, halves }) => ({ tx: tx.id, halves })) } });
        for (const { tx, halves } of r.matched!) {
          const piece: YayoiPiece = halves.length === 2 ? 'both' : halves[0]!;
          for (const half of halves) keepHalf.run(tx.id, half, piece, 'matched', r.j!.key, pieceDigest(tx, piece, kindOf), now, actor);
        }
      }
    }
    const later = p.rows.filter((r) => r.action === 'later').length;
    books.db
      .prepare('INSERT INTO yayoi_ledger_imports(id,at,actor_id,label,journals,txs,items,matched,ours,later) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(importId, now, actor, q.label.slice(0, 120), w.journals, w.txs, w.items, w.matched, w.ours, later);
    books.addHistory('yayoi_ledger_import', importId, actor, now, 'yayoi_ledger_imported', { journals: w.journals, txs: w.txs, items: w.items, matched: w.matched, ours: w.ours, later });
    books.bumpRevision();
    return { importId, plan: p };
  });
}

export interface LedgerImportRecord {
  id: string;
  at: string;
  actorId: string;
  label: string;
  journals: number;
  txs: number;
  items: number;
  matched: number;
  ours: number;
  later: number;
}

/** The imports, newest first. */
export function ledgerImports(books: BooksStore, limit = 20): LedgerImportRecord[] {
  const rows = books.db.prepare('SELECT * FROM yayoi_ledger_imports ORDER BY at DESC, id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
  return rows.map((x) => ({
    id: String(x.id),
    at: String(x.at),
    actorId: String(x.actor_id),
    label: String(x.label),
    journals: Number(x.journals),
    txs: Number(x.txs),
    items: Number(x.items),
    matched: Number(x.matched),
    ours: Number(x.ours),
    later: Number(x.later),
  }));
}

// ---- 弥生's opening balances, compared (not imported)

/**
 * 弥生's 期首残高 against the book: each money account's balance at the end of the day before 弥生's 期首日 (the
 * money accounts the file does not list too, when not 0); the other 科目 are listed, not compared. Reads only.
 */
export function checkOpenings(books: BooksStore, data: Uint8Array): YayoiOpeningsCheck {
  const ledger = LedgerStore.of(books);
  const parsed = parseYayoiOpenings(data);
  const onDate = parsed.rows[0]?.date ?? null;
  const asOf = onDate ? addDays(onDate, -1) : null;
  const rows: YayoiOpeningsCheckRow[] = [];
  const listed = new Set<string>();
  for (const r of parsed.rows) {
    const a = books.accountByName(r.account, r.sub);
    const money = a?.money === 1;
    if (r.amountYen === 0 && !money) continue; // 弥生 lists every 科目 of its template, most at 0
    if (a) listed.add(a.id);
    const baseYen = money && asOf ? moneyBalance(ledger, a!.id, asOf) : null;
    rows.push({ line: r.line, account: titleOf({ name: r.account, sub: r.sub }), money, yayoiYen: r.amountYen, baseYen, diffYen: baseYen === null ? null : r.amountYen - baseYen });
  }
  if (asOf) {
    for (const a of books.accounts()) {
      if (a.money !== 1 || listed.has(a.id)) continue;
      const baseYen = moneyBalance(ledger, a.id, asOf);
      if (baseYen !== 0) rows.push({ line: 0, account: titleOf(a), money: true, yayoiYen: 0, baseYen, diffYen: -baseYen });
    }
  }
  return { encoding: parsed.encoding, onDate, asOf, rows, problems: parsed.problems, differ: rows.filter((r) => r.diffYen !== null && r.diffYen !== 0).length };
}
