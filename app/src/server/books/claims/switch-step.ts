import { BooksValidationError, CLAIM_STATE_LABELS, isCalendarDate } from '../../../shared/books.js';
import { validateItemInput, type ItemInput } from '../../../shared/books-ledger.js';
import type { OldJournal } from '../../../shared/books-conversion.js';
import { conversionSourceOf } from '../ledger/index.js';
import { bookVersion, LedgerRefused, LedgerStore, openItem, settleItems } from '../ledger/index.js';
import type { SwitchStep } from '../ledger/switch.js';
import { journalNumber, type BooksStore } from '../store.js';
import { claimItemInput, claimNumber, claimPaymentRef, claimsStore, type ClaimRow } from './store.js';

// 立替精算 moved to the single-entry book at the switch (A-3, 2026-12-04). The switch (ledger/switch.ts) leaves the
// claims' old journals (journals.source 'claim': `cl_…:accrual` when approved, `cl_…:payment` when paid back) out of
// its conversion and runs this step in its own transaction, after the conversion and before the version is set:
// - an approved claim (返金待ち) goes on the list of 未払: the item an approval of version '2' makes (claimItemInput);
// - a claim paid back (返金済み) gets that item too, paid by one 支出 through settleItems (by 'claim', its record
//   `cl_…:payment`, the day and the money account of its payment journal): the same money as the old journal, which the
//   switch's last check compares day by day;
// - a claim whose approval or payment was taken back, withdrawn (取り下げ) or turned down (差し戻し) writes nothing.
// It writes the single-entry book only, through the write functions: the claims' rows and the old journals stay as
// they are, so a refused switch and the way back on the day (revertSwitch) leave the claims as they were.
// What cannot be moved as it is (a journal that does not match its claim, a 科目 that is not one of spending…) is a
// blocker of the preview, in words, until a person puts it right in version '1'.

/** A claim to move: its item, and its payment back when it was paid. */
export interface ClaimMove {
  claim: ClaimRow;
  item: ItemInput;
  payment: { date: string; accountId: string; sourceRef: string } | null;
}

export interface ClaimsMovePlan {
  /** In the claims' order (year, number). */
  moves: ClaimMove[];
  /** Why a claim or a journal cannot be moved, one line each; empty: everything can. */
  problems: string[];
}

/** Shown at most in the preview; the rest are counted. */
const PROBLEMS_SHOWN = 30;

const CLAIM_JOURNAL_REF = /^(cl_[0-9a-f]{16}):(accrual|payment)$/;

/**
 * What the step will write, and what stops it. Reads only: the claims, their old journals (not voided, as the switch's
 * last check reads them) and the accounts. Called by the preview (blockers) and again by the switch (run).
 */
export function planClaimsMove(books: BooksStore): ClaimsMovePlan {
  // A claim recorded afterwards from the books (過去分・import.ts) has no journal of its own: its spending and payment
  // are the books' journals, which the conversion moves with the rest. It is neither moved here nor a blocker.
  const imported = claimsStore(books).importsOf();
  const claims = claimsStore(books).allClaims().filter((c) => !imported.has(c.id));
  const known = new Set(claims.map((c) => c.id));
  const source = conversionSourceOf(books, [], { withClaims: true }).input;
  const accounts = new Map(source.accounts.map((a) => [a.id, a]));
  const money = (id: string | null | undefined) => (id ? accounts.get(id)?.money === true : false);
  const problems: string[] = [];

  // The claims' live journals by their record (cl_…:accrual / cl_…:payment).
  const journalsOf = new Map<string, OldJournal[]>();
  for (const j of source.journals) {
    if (j.source !== 'claim') continue;
    const m = CLAIM_JOURNAL_REF.exec(j.sourceRef ?? '');
    if (!m || !known.has(m[1]!)) {
      problems.push(`${j.ref}：立替精算の仕訳ですが、どの申請にも当たりません。`);
      continue;
    }
    const list = journalsOf.get(j.sourceRef!) ?? [];
    list.push(j);
    journalsOf.set(j.sourceRef!, list);
  }

  // A money account the conversion gives a starting balance takes no transaction before that day (書き込み口 §4-4).
  const opening = source.openings ?? null;
  const startsOn = new Map<string, string>();
  for (const r of opening?.rows ?? []) if (r.amountYen !== 0 && money(r.accountId)) startsOn.set(r.accountId, opening!.onDate);
  const closedThrough = LedgerStore.of(books).closedThrough();

  /** The live journal a claim points at is the one with its record (and the only one). */
  const oneJournal = (c: ClaimRow, what: 'accrual' | 'payment', wanted: boolean, pointedAt: string | null, label: string, out: string[]): OldJournal | null => {
    const found = journalsOf.get(`${c.id}:${what}`) ?? [];
    const refs = found.map((j) => j.ref).join('・');
    if (!wanted) {
      if (found.length > 0) out.push(`${label}の仕訳 ${refs} が取り消されずに残っています`);
      return null;
    }
    if (found.length === 0) {
      out.push(`${label}の仕訳がありません`);
      return null;
    }
    if (found.length > 1) {
      out.push(`${label}の仕訳が ${found.length} 件あります（${refs}）`);
      return null;
    }
    const j = found[0]!;
    const pointed = pointedAt ? books.journal(pointedAt) : null;
    if (!pointed || journalNumber(pointed.seq) !== j.ref) out.push(`申請が指す${label}の仕訳と、帳簿の${label}の仕訳（${j.ref}）が違います`);
    return j;
  };

  const moves: ClaimMove[] = [];
  for (const c of claims) {
    const out: string[] = [];
    const owed = c.state === 'approved' || c.state === 'paid';
    const paid = c.state === 'paid';
    const accrual = oneJournal(c, 'accrual', owed, c.accrual_journal_id, '承認', out);
    const payment = oneJournal(c, 'payment', paid, c.payment_journal_id, '返金', out);
    if (!owed) {
      if (out.length > 0) problems.push(`${claimNumber(c.fiscal_year, c.seq)}（${CLAIM_STATE_LABELS[c.state]}）：${out.join('。')}。`);
      continue;
    }

    // The 科目: one of spending, as an approval of version '2' takes (an account turned off since is still taken).
    const category = c.account_id ? accounts.get(c.account_id) : undefined;
    if (!category || category.money || category.kind !== 'expense') out.push('承認で選んだ科目が支出の科目ではありません（切り替えの前に、立替精算の画面で返金・承認を取り消し、支出の科目で承認し直してください）');

    // The approval moved no money: the spending (the 科目 approved, the claim's amount) against a list account.
    if (accrual) {
      const debit = accrual.lines.filter((l) => l.side === 'debit');
      const credit = accrual.lines.filter((l) => l.side === 'credit');
      const fits =
        accrual.lines.length === 2 &&
        debit.length === 1 &&
        credit.length === 1 &&
        debit[0]!.accountId === c.account_id &&
        debit[0]!.amountYen === c.amount_yen &&
        credit[0]!.amountYen === c.amount_yen &&
        !money(credit[0]!.accountId);
      if (!fits) out.push(`承認の仕訳 ${accrual.ref} の科目・金額が申請と合いません`);
      if (accrual.date !== c.spent_on) out.push(`承認の仕訳 ${accrual.ref} の日付が申請の支出日と違います`);
    }

    // The payment back: the claim's amount out of the money account it was paid from, on its day.
    let move: ClaimMove['payment'] = null;
    if (paid) {
      if (!c.paid_on || !isCalendarDate(c.paid_on) || !c.paid_from || !money(c.paid_from)) out.push('返金した日か口座が記録されていません');
      if (payment) {
        const debit = payment.lines.filter((l) => l.side === 'debit');
        const credit = payment.lines.filter((l) => l.side === 'credit');
        const fits =
          payment.lines.length === 2 &&
          debit.length === 1 &&
          credit.length === 1 &&
          credit[0]!.accountId === c.paid_from &&
          credit[0]!.amountYen === c.amount_yen &&
          debit[0]!.amountYen === c.amount_yen &&
          !money(debit[0]!.accountId);
        if (!fits) out.push(`返金の仕訳 ${payment.ref} の口座・金額が申請と合いません`);
        if (payment.date !== c.paid_on) out.push(`返金の仕訳 ${payment.ref} の日付が申請の返金日と違います`);
      }
      if (c.paid_on && c.paid_from && startsOn.has(c.paid_from) && c.paid_on < startsOn.get(c.paid_from)!) out.push(`返金した日が口座の起点（${startsOn.get(c.paid_from)}）より前です`);
      if (c.paid_on && c.paid_from) move = { date: c.paid_on, accountId: c.paid_from, sourceRef: claimPaymentRef(c.id) };
    }
    if (closedThrough && [c.spent_on, c.paid_on].some((d) => d && d <= closedThrough)) out.push(`${closedThrough} までは締めてあります`);

    const item = claimItemInput(c, c.account_id ?? '');
    try {
      validateItemInput(item);
    } catch (err) {
      if (!(err instanceof BooksValidationError)) throw err;
      out.push(err.message.replace(/。$/, ''));
    }

    if (out.length > 0) {
      problems.push(`${claimNumber(c.fiscal_year, c.seq)}（${CLAIM_STATE_LABELS[c.state]}）：${out.join('。')}。`);
      continue;
    }
    moves.push({ claim: c, item, payment: move });
  }
  return { moves, problems };
}

/** The step of the switch (BOOKS_SWITCH_STEPS, key 'claims'). */
export const claimsSwitchStep: SwitchStep = {
  key: 'claims',
  owner: 'A',
  label: '立替精算の移し替え（承認済み＝未払・返金済み＝支出）',
  blockers(books) {
    // After the switch the claims live in the single-entry book (an approval of version '2' writes no journal).
    if (bookVersion(books) !== '1') return [];
    const { problems } = planClaimsMove(books);
    if (problems.length <= PROBLEMS_SHOWN) return problems.map((p) => `立替精算を移せません：${p}`);
    return [...problems.slice(0, PROBLEMS_SHOWN).map((p) => `立替精算を移せません：${p}`), `立替精算を移せないものが、ほかに ${problems.length - PROBLEMS_SHOWN} 件あります。`];
  },
  run({ books, ledger, opts }) {
    const plan = planClaimsMove(books);
    if (plan.problems.length > 0) throw new LedgerRefused('switch_blocked');
    const items = new Map<string, { id: string; version: number }>();
    for (const m of plan.moves) items.set(m.claim.id, openItem(ledger, m.item, opts));
    // The payments in the order they were made, so that the transactions' numbers follow the days.
    const payments = plan.moves
      .filter((m): m is ClaimMove & { payment: NonNullable<ClaimMove['payment']> } => m.payment !== null)
      .sort((x, y) => (x.payment.date < y.payment.date ? -1 : x.payment.date > y.payment.date ? 1 : 0));
    for (const m of payments) {
      const item = items.get(m.claim.id)!;
      settleItems(ledger, [{ itemId: item.id, expectedVersion: item.version, sourceRef: m.payment.sourceRef }], { date: m.payment.date, accountId: m.payment.accountId }, { ...opts, by: 'claim' });
    }
  },
};
