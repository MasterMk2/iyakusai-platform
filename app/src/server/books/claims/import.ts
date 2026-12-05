import { createHash } from 'node:crypto';
import { BOOKS_LIMITS, isCalendarDate } from '../../../shared/books.js';
import { newId, type AccountRow, type BooksStore, type JournalRow, type LineRow } from '../store.js';
import { claimNumber, claimsStore } from './store.js';

// 立替精算の過去分（2026-12-05・委員長「今までの立替清算をシステムに記録しましょう」）. Before the app had claims, a
// member's spending was booked from 弥生 or by hand as 費用／立替金, and paid back by one transfer for several of them as
// 立替金／口座. This records those as claims, returned (返金済み), without writing the books: one claim per spending
// journal (its date, amount and 科目 are the journal's), the payment back named by its journal, and a record of both in
// claim_imports. The claims point at no journal (accrual_journal_id and payment_journal_id stay null), so:
// - the switch to the single-entry book leaves them out (switch-step.ts): their journals are converted with the rest;
// - nothing that undoes a claim withdraws those journals (store.ts refuses with ClaimImported).
// Every check is against the books as they are: a journal voided, written for a claim, of another shape, or a payment
// whose claims do not add up to it, stops the whole file. Run from import-cli.ts (preview / apply / undo).

/** One past claim to record: who, what for, and the journals of its spending and of its payment back. */
export interface PastClaim {
  /** The member's id (the one the app signs in with) and name as the claims show it. */
  claimantId: string;
  claimantName: string;
  /** 品名・用途. */
  purpose: string;
  /** 支払先 (empty: unknown). */
  payee?: string;
  department?: string;
  /** The spending journal (費用／立替金), J-000123. */
  accrualRef: string;
  /** The payment back (立替金／口座), J-000456. */
  paymentRef: string;
}

export interface PastClaimPlanRow {
  input: PastClaim;
  fiscalYear: number;
  spentOn: string;
  amountYen: number;
  accountId: string;
  paidOn: string;
  paidFrom: string;
}

export interface PastClaimPlan {
  /** To record, in the order of their spending (day, then journal number). */
  adds: PastClaimPlanRow[];
  /** Already recorded with the same claimant and payment (a second run of the same file). */
  already: string[];
  /** Why the file cannot be recorded, one line each; empty: it can. */
  problems: string[];
  /** Over adds: claims, money, members, payments, years (no names). */
  summary: { claims: number; amountYen: number; claimants: number; payments: number; years: number[] };
  /** The file's mark: apply refuses a plan that is not this one. */
  planHash: string;
}

const REF = /^J-(\d{6})$/;
const MEMBER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A one-line text of at most max characters (the claims' own limits), or the reason it is not. */
function text(value: unknown, max: number, label: string, required: boolean): { ok: string } | { bad: string } {
  if (value === undefined || value === null) return required ? { bad: `${label}がありません` } : { ok: '' };
  if (typeof value !== 'string') return { bad: `${label}が文字ではありません` };
  const v = value.trim();
  if (/[\r\n\t]/.test(v)) return { bad: `${label}に改行・タブがあります` };
  if (required && !v) return { bad: `${label}が空です` };
  if ([...v].length > max) return { bad: `${label}が ${max} 文字を超えています` };
  return { ok: v };
}

function journalOf(books: BooksStore, ref: unknown): JournalRow | null {
  const m = typeof ref === 'string' ? REF.exec(ref) : null;
  return m ? books.journalBySeq(Number(m[1])) : null;
}

/** What apply would write, and what stops it. Reads only. */
export function planPastClaims(books: BooksStore, rows: unknown): PastClaimPlan {
  const problems: string[] = [];
  const adds: PastClaimPlanRow[] = [];
  const already: string[] = [];
  const claims = claimsStore(books);
  const imports = [...claims.importsOf().values()];
  const importedByAccrual = new Map(imports.map((r) => [r.accrual_ref, r]));
  const accounts = new Map<string, AccountRow>(books.db.prepare('SELECT * FROM accounts').all().map((raw) => {
    const a = raw as unknown as AccountRow;
    return [a.id, { ...a, money: Number(a.money), active: Number(a.active) }];
  }));
  const linesOf = (j: JournalRow): LineRow[] => books.lines(j.id);
  // The journals the app's own claims wrote or point at: never a past claim's.
  const claimJournals = new Set<string>();
  for (const c of claims.allClaims()) {
    if (c.accrual_journal_id) claimJournals.add(c.accrual_journal_id);
    if (c.payment_journal_id) claimJournals.add(c.payment_journal_id);
  }

  if (!Array.isArray(rows)) return { adds, already, problems: ['取り込むファイルが一覧（JSON の配列）ではありません。'], summary: { claims: 0, amountYen: 0, claimants: 0, payments: 0, years: [] }, planHash: '' };
  if (rows.length === 0) problems.push('取り込む行がありません。');

  const seenAccrual = new Map<string, number>();
  /** The payment back of each row (by its journal), to add up per payment. */
  const byPayment = new Map<string, { journal: JournalRow; listAccount: string; money: string; rows: number[]; amountYen: number }>();
  rows.forEach((raw, i) => {
    const at = `${i + 1} 行目`;
    const out: string[] = [];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      problems.push(`${at}：形式が正しくありません。`);
      return;
    }
    const o = raw as Record<string, unknown>;
    const known = new Set(['claimantId', 'claimantName', 'purpose', 'payee', 'department', 'accrualRef', 'paymentRef']);
    const extra = Object.keys(o).filter((k) => !known.has(k));
    if (extra.length) out.push(`知らない項目 ${extra.join('・')}`);
    const claimantId = typeof o.claimantId === 'string' && MEMBER_ID.test(o.claimantId) ? o.claimantId : null;
    if (!claimantId) out.push('申請した人の id が正しくありません');
    const name = text(o.claimantName, BOOKS_LIMITS.counterparty, '申請した人の名前', true);
    const purpose = text(o.purpose, BOOKS_LIMITS.purpose, '品名・用途', true);
    const payee = text(o.payee, BOOKS_LIMITS.counterparty, '支払先', false);
    const department = text(o.department, BOOKS_LIMITS.department, '部局', false);
    for (const t of [name, purpose, payee, department]) if ('bad' in t) out.push(t.bad);

    const ref = String(o.accrualRef ?? '');
    const accrual = journalOf(books, o.accrualRef);
    const payment = journalOf(books, o.paymentRef);
    let amountYen = 0;
    let accountId = '';
    let listAccount = '';
    if (!accrual) out.push(`立替の仕訳 ${ref || '（なし）'} が帳簿にありません`);
    else {
      const ls = linesOf(accrual);
      const debit = ls.filter((l) => l.side === 'debit');
      const credit = ls.filter((l) => l.side === 'credit');
      const spending = debit.length === 1 ? accounts.get(debit[0]!.account_id) : undefined;
      const list = credit.length === 1 ? accounts.get(credit[0]!.account_id) : undefined;
      if (accrual.voided) out.push(`${ref} は取り消されています`);
      if (accrual.source === 'claim' || claimJournals.has(accrual.id)) out.push(`${ref} はアプリの立替精算の仕訳です`);
      if (ls.length !== 2 || !spending || !list || debit[0]!.amount_yen !== credit[0]!.amount_yen) out.push(`${ref} が「費用／立替金」の 2 行の仕訳ではありません`);
      else {
        if (spending.kind !== 'expense' || spending.money) out.push(`${ref} の借方が支出の科目ではありません`);
        if (list.money || list.kind === 'expense' || list.kind === 'income') out.push(`${ref} の貸方が立替金などの科目ではありません`);
        amountYen = debit[0]!.amount_yen;
        accountId = spending.id;
        listAccount = list.id;
      }
      if (!isCalendarDate(accrual.date)) out.push(`${ref} の日付が読めません`);
      const twice = seenAccrual.get(ref);
      if (twice !== undefined) out.push(`${ref} が ${twice} 行目と重なっています`);
      seenAccrual.set(ref, i + 1);
    }

    const pref = String(o.paymentRef ?? '');
    let money = '';
    if (!payment) out.push(`返金の仕訳 ${pref || '（なし）'} が帳簿にありません`);
    else {
      const ls = linesOf(payment);
      const debit = ls.filter((l) => l.side === 'debit');
      const credit = ls.filter((l) => l.side === 'credit');
      const from = credit.length === 1 ? accounts.get(credit[0]!.account_id) : undefined;
      if (payment.voided) out.push(`${pref} は取り消されています`);
      if (payment.source === 'claim' || claimJournals.has(payment.id)) out.push(`${pref} はアプリの立替精算の仕訳です`);
      if (ls.length !== 2 || debit.length !== 1 || !from || !from.money || debit[0]!.amount_yen !== credit[0]!.amount_yen) out.push(`${pref} が「立替金／口座」の 2 行の仕訳ではありません`);
      else {
        money = from.id;
        if (listAccount && debit[0]!.account_id !== listAccount) out.push(`${pref} の借方が ${ref} の貸方と違う科目です`);
      }
      if (accrual && payment.date < accrual.date) out.push(`返金（${pref}・${payment.date}）が立替（${accrual.date}）より前です`);
    }

    const done = accrual ? importedByAccrual.get(ref) : undefined;
    if (done) {
      const c = claims.claim(done.claim_id);
      if (c && c.claimant_id === claimantId && done.payment_ref === pref) {
        already.push(`${ref}（${claimNumber(c.fiscal_year, c.seq)}）`);
        if (payment && money) {
          const p = byPayment.get(pref) ?? { journal: payment, listAccount, money, rows: [], amountYen: 0 };
          p.rows.push(i + 1);
          p.amountYen += amountYen;
          byPayment.set(pref, p);
        }
        return;
      }
      out.push(`${ref} はもう別の内容で取り込んであります`);
    }

    if (out.length) {
      problems.push(`${at}（${ref || '番号なし'}）：${out.join('。')}。`);
      return;
    }
    const p = byPayment.get(pref) ?? { journal: payment!, listAccount, money, rows: [], amountYen: 0 };
    p.rows.push(i + 1);
    p.amountYen += amountYen;
    byPayment.set(pref, p);
    adds.push({
      input: {
        claimantId: claimantId!,
        claimantName: 'ok' in name ? name.ok : '',
        purpose: 'ok' in purpose ? purpose.ok : '',
        payee: 'ok' in payee ? payee.ok : '',
        department: 'ok' in department ? department.ok : '',
        accrualRef: ref,
        paymentRef: pref,
      },
      fiscalYear: accrual!.fiscal_year,
      spentOn: accrual!.date,
      amountYen,
      accountId,
      paidOn: payment!.date,
      paidFrom: money,
    });
  });

  // A payment back is whole: the claims recorded for it (this file and earlier runs) add up to it exactly.
  for (const [pref, p] of byPayment) {
    const before = imports.filter((r) => r.payment_ref === pref && !rows.some((x) => (x as PastClaim | null)?.accrualRef === r.accrual_ref));
    let total = p.amountYen;
    for (const r of before) {
      const j = journalOf(books, r.accrual_ref);
      const d = j ? books.lines(j.id).find((l) => l.side === 'debit') : undefined;
      total += d?.amount_yen ?? 0;
    }
    const paid = books.lines(p.journal.id).find((l) => l.side === 'debit')?.amount_yen ?? 0;
    if (total !== paid) problems.push(`返金 ${pref}（${paid.toLocaleString('ja-JP')} 円）と、それに当てた立替（${p.rows.join('・')} 行目${before.length ? `と取り込み済み ${before.length} 件` : ''}）の合計 ${total.toLocaleString('ja-JP')} 円が合いません。`);
  }

  adds.sort((x, y) => (x.spentOn < y.spentOn ? -1 : x.spentOn > y.spentOn ? 1 : x.input.accrualRef < y.input.accrualRef ? -1 : 1));
  const planHash = createHash('sha256')
    .update(JSON.stringify(adds.map((a) => [a.input, a.fiscalYear, a.spentOn, a.amountYen, a.accountId, a.paidOn, a.paidFrom])))
    .digest('hex')
    .slice(0, 16);
  return {
    adds,
    already,
    problems,
    summary: {
      claims: adds.length,
      amountYen: adds.reduce((s, a) => s + a.amountYen, 0),
      claimants: new Set(adds.map((a) => a.input.claimantId)).size,
      payments: new Set(adds.map((a) => a.input.paymentRef)).size,
      years: [...new Set(adds.map((a) => a.fiscalYear))].sort(),
    },
    planHash,
  };
}

export class PastClaimsRefused extends Error {
  constructor(readonly problems: string[]) {
    super('past_claims_refused');
  }
}

/**
 * Records the plan's claims, returned (返金済み), in one transaction: numbered after the year's last claim, in the
 * order of their spending. The books' journals are not touched. Refused (nothing written) when the plan has problems
 * or is not the one previewed.
 */
export function applyPastClaims(books: BooksStore, rows: unknown, opts: { planHash: string; actor: string; now: string }): { batch: string; numbers: string[] } {
  return books.tx(() => {
    const plan = planPastClaims(books, rows);
    if (plan.problems.length) throw new PastClaimsRefused(plan.problems);
    if (plan.planHash !== opts.planHash) throw new PastClaimsRefused(['下見のあとに帳簿か取り込むファイルが変わりました。下見をし直してください。']);
    const batch = `import_${opts.now.replace(/[^0-9]/g, '').slice(0, 14)}_${plan.planHash.slice(0, 8)}`;
    const numbers: string[] = [];
    const insert = books.db.prepare(
      `INSERT INTO claims(id,seq,client_token,fiscal_year,claimant_id,claimant_name,spent_on,amount_yen,payee,purpose,department,account_id,preapproval,state,note,accrual_journal_id,payment_journal_id,approved_at,approved_by,paid_on,paid_from,version,created_at,updated_at,updated_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'','paid','',NULL,NULL,NULL,NULL,?,?,1,?,?,?)`,
    );
    const record = books.db.prepare('INSERT INTO claim_imports(claim_id,accrual_ref,payment_ref,batch,imported_at,imported_by) VALUES(?,?,?,?,?,?)');
    for (const a of plan.adds) {
      const id = newId('cl');
      const seq = Number((books.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM claims WHERE fiscal_year=?').get(a.fiscalYear) as { n: number }).n);
      insert.run(id, seq, `past-${a.input.accrualRef}`, a.fiscalYear, a.input.claimantId, a.input.claimantName, a.spentOn, a.amountYen, a.input.payee ?? '', a.input.purpose, a.input.department ?? '', a.accountId, a.paidOn, a.paidFrom, opts.now, opts.now, opts.actor);
      record.run(id, a.input.accrualRef, a.input.paymentRef, batch, opts.now, opts.actor);
      books.addHistory('claim', id, opts.actor, opts.now, 'claim_imported', { accrual: a.input.accrualRef, payment: a.input.paymentRef, paidOn: a.paidOn, amountYen: a.amountYen });
      numbers.push(claimNumber(a.fiscalYear, seq));
    }
    if (plan.adds.length) books.bumpRevision();
    return { batch, numbers };
  });
}

/**
 * Takes a batch back (the way back on the day): its claims and their records go, unless one of them got a receipt or
 * any change after it was recorded. The history keeps that it was undone.
 */
export function undoPastClaims(books: BooksStore, batch: string, opts: { actor: string; reason: string; now: string }): { removed: number } {
  return books.tx(() => {
    const rows = books.db.prepare('SELECT * FROM claim_imports WHERE batch=?').all(batch) as unknown as { claim_id: string; accrual_ref: string }[];
    if (rows.length === 0) throw new PastClaimsRefused([`取り込み ${batch} はありません。`]);
    const claims = claimsStore(books);
    const stuck: string[] = [];
    for (const r of rows) {
      const c = claims.claim(r.claim_id);
      const receipts = Number((books.db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE owner_kind='claim' AND owner_id=? AND removed_at IS NULL").get(r.claim_id) as { n: number }).n);
      if (!c || c.version !== 1 || c.state !== 'paid' || receipts > 0) stuck.push(`${r.accrual_ref}${c ? `（${claimNumber(c.fiscal_year, c.seq)}）` : ''}`);
    }
    if (stuck.length) throw new PastClaimsRefused([`取り込んだあとに変わった申請があるので戻せません：${stuck.join('・')}`]);
    for (const r of rows) {
      books.db.prepare('DELETE FROM claim_imports WHERE claim_id=?').run(r.claim_id);
      books.db.prepare('DELETE FROM claims WHERE id=?').run(r.claim_id);
      books.addHistory('claim', r.claim_id, opts.actor, opts.now, 'claim_import_undone', { accrual: r.accrual_ref, batch, note: opts.reason.slice(0, BOOKS_LIMITS.note) });
    }
    books.bumpRevision();
    return { removed: rows.length };
  });
}

