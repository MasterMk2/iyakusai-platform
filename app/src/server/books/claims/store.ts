import type { ClaimInput, ClaimState } from '../../../shared/books.js';
import { BooksRefused, newId, type BooksStore, type NewJournal } from '../store.js';

// Reimbursement claims (立替精算) in books.sqlite3, moved here from store.ts unchanged (2026-12-03, P0a): the same
// table, the same SQL, the same history and refusals. They share the book's file and transactions (BooksStore.tx), so
// an approval and its journal still go in together. The table itself is created when the books open (schema.ts).

export interface ClaimRow {
  id: string;
  seq: number;
  client_token: string | null;
  fiscal_year: number;
  claimant_id: string;
  claimant_name: string;
  spent_on: string;
  amount_yen: number;
  payee: string;
  purpose: string;
  department: string;
  account_id: string | null;
  preapproval: string;
  state: ClaimState;
  note: string;
  accrual_journal_id: string | null;
  payment_journal_id: string | null;
  approved_at: string | null;
  approved_by: string | null;
  paid_on: string | null;
  paid_from: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  updated_by: string;
}

const claimRow = (raw: unknown): ClaimRow => {
  const r = raw as Record<string, unknown>;
  for (const k of ['seq', 'fiscal_year', 'amount_yen', 'version']) if (r[k] !== null && r[k] !== undefined) r[k] = Number(r[k]);
  return r as unknown as ClaimRow;
};

export const claimNumber = (year: number, seq: number) => `TK-${year}-${String(seq).padStart(3, '0')}`;

export class ClaimsStore {
  constructor(readonly books: BooksStore) {}

  private get db() {
    return this.books.db;
  }

  claim(id: string): ClaimRow | null {
    const raw = this.db.prepare('SELECT * FROM claims WHERE id=?').get(id);
    return raw ? claimRow(raw) : null;
  }

  claimByToken(token: string): ClaimRow | null {
    const raw = this.db.prepare('SELECT * FROM claims WHERE client_token=?').get(token);
    return raw ? claimRow(raw) : null;
  }

  claimsOfYear(fiscalYear: number): ClaimRow[] {
    return this.db.prepare('SELECT * FROM claims WHERE fiscal_year=? ORDER BY seq DESC').all(fiscalYear).map(claimRow);
  }

  claimsOf(claimantId: string, fiscalYear: number): ClaimRow[] {
    return this.db.prepare('SELECT * FROM claims WHERE claimant_id=? AND fiscal_year=? ORDER BY seq DESC').all(claimantId, fiscalYear).map(claimRow);
  }

  allClaims(): ClaimRow[] {
    return this.db.prepare('SELECT * FROM claims ORDER BY fiscal_year, seq').all().map(claimRow);
  }

  /** Approved claims not yet paid back, any year (a claim of December is paid in January). */
  owedClaims(): ClaimRow[] {
    return this.db.prepare("SELECT * FROM claims WHERE state='approved' ORDER BY claimant_name, spent_on, seq").all().map(claimRow);
  }

  createClaim(input: ClaimInput, fiscalYear: number, claimant: { id: string; name: string }, clientToken: string, now: string): ClaimRow {
    return this.books.tx(() => {
      const again = this.claimByToken(clientToken);
      if (again) return again;
      const id = newId('cl');
      const seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM claims WHERE fiscal_year=?').get(fiscalYear) as { n: number }).n);
      this.db
        .prepare(
          `INSERT INTO claims(id,seq,client_token,fiscal_year,claimant_id,claimant_name,spent_on,amount_yen,payee,purpose,department,account_id,preapproval,state,version,created_at,updated_at,updated_by)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'submitted',1,?,?,?)`,
        )
        .run(id, seq, clientToken, fiscalYear, claimant.id, claimant.name, input.spentOn, input.amountYen, input.payee, input.purpose, input.department, input.accountId, input.preapproval, now, now, claimant.id);
      this.books.addHistory('claim', id, claimant.id, now, 'claim_submitted', { amountYen: input.amountYen });
      this.books.bumpRevision();
      return this.claim(id)!;
    });
  }

  private checkedClaim(id: string, expectedVersion: number): ClaimRow {
    const row = this.claim(id);
    if (!row || row.version !== expectedVersion) throw new BooksRefused('conflict');
    return row;
  }

  /** The member changes a claim while it waits (確認待ち) or after it was turned down (差し戻し: it waits again). */
  updateClaim(id: string, expectedVersion: number, input: ClaimInput, fiscalYear: number, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'submitted' && before.state !== 'rejected') throw new BooksRefused('claim_state');
      let seq = before.seq;
      if (fiscalYear !== before.fiscal_year) seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM claims WHERE fiscal_year=?').get(fiscalYear) as { n: number }).n);
      this.db
        .prepare(
          `UPDATE claims SET fiscal_year=?,seq=?,spent_on=?,amount_yen=?,payee=?,purpose=?,department=?,account_id=?,preapproval=?,state='submitted',note='',version=version+1,updated_at=?,updated_by=? WHERE id=?`,
        )
        .run(fiscalYear, seq, input.spentOn, input.amountYen, input.payee, input.purpose, input.department, input.accountId, input.preapproval, now, actor, id);
      this.books.addHistory('claim', id, actor, now, before.state === 'rejected' ? 'claim_resubmitted' : 'claim_updated', { amountYen: input.amountYen });
      this.books.bumpRevision();
      return this.claim(id);
    });
  }

  setClaimState(id: string, expectedVersion: number, from: ClaimState[], to: ClaimState, note: string, actor: string, now: string, action: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (!from.includes(before.state)) throw new BooksRefused('claim_state');
      this.db.prepare('UPDATE claims SET state=?, note=?, version=version+1, updated_at=?, updated_by=? WHERE id=?').run(to, note, now, actor, id);
      this.books.addHistory('claim', id, actor, now, action, note ? { note } : null);
      this.books.bumpRevision();
      return this.claim(id);
    });
  }

  /** Approves a claim: its spending goes into the books (the account against the claim account) in one transaction. */
  approveClaim(id: string, expectedVersion: number, accountId: string, journal: (claim: ClaimRow) => NewJournal, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'submitted') throw new BooksRefused('claim_state');
      const j = this.books.insertJournal(journal({ ...before, account_id: accountId }), null, actor, now);
      this.db
        .prepare("UPDATE claims SET state='approved', account_id=?, accrual_journal_id=?, approved_at=?, approved_by=?, note='', version=version+1, updated_at=?, updated_by=? WHERE id=?")
        .run(accountId, j.id, now, actor, now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_approved', { journal: j.seq });
      return this.claim(id);
    });
  }

  /** Takes an approval back (承認を取り消す): its journal is withdrawn and the claim waits again. Not after it was paid. */
  unapproveClaim(id: string, expectedVersion: number, note: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'approved') throw new BooksRefused('claim_state');
      if (before.accrual_journal_id) this.books.voidJournalIn(before.accrual_journal_id, note || '承認の取り消し', actor, now);
      this.db.prepare("UPDATE claims SET state='submitted', accrual_journal_id=NULL, approved_at=NULL, approved_by=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_unapproved', note ? { note } : null);
      return this.claim(id);
    });
  }

  /** Pays approved claims back (返金): one journal each, the same day and account. All or nothing. */
  payClaims(items: { id: string; expectedVersion: number }[], paidOn: string, moneyAccountId: string, journal: (claim: ClaimRow) => NewJournal, actor: string, now: string): ClaimRow[] {
    return this.books.tx(() => {
      const out: ClaimRow[] = [];
      for (const item of items) {
        const before = this.checkedClaim(item.id, item.expectedVersion);
        if (before.state !== 'approved') throw new BooksRefused('claim_state');
        const j = this.books.insertJournal(journal(before), null, actor, now);
        this.db
          .prepare("UPDATE claims SET state='paid', payment_journal_id=?, paid_on=?, paid_from=?, version=version+1, updated_at=?, updated_by=? WHERE id=?")
          .run(j.id, paidOn, moneyAccountId, now, actor, item.id);
        this.books.addHistory('claim', item.id, actor, now, 'claim_paid', { journal: j.seq, paidOn });
        out.push(this.claim(item.id)!);
      }
      return out;
    });
  }

  /** Takes a payment back (返金を取り消す): its journal is withdrawn and the claim is owed again. */
  unpayClaim(id: string, expectedVersion: number, note: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'paid') throw new BooksRefused('claim_state');
      if (before.payment_journal_id) this.books.voidJournalIn(before.payment_journal_id, note || '返金の取り消し', actor, now);
      this.db.prepare("UPDATE claims SET state='approved', payment_journal_id=NULL, paid_on=NULL, paid_from=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_unpaid', note ? { note } : null);
      return this.claim(id);
    });
  }
}

const opened = new WeakMap<BooksStore, ClaimsStore>();

/** The claims of an open book (one ClaimsStore per BooksStore). */
export function claimsStore(books: BooksStore): ClaimsStore {
  let store = opened.get(books);
  if (!store) opened.set(books, (store = new ClaimsStore(books)));
  return store;
}
