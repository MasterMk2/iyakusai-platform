import { fiscalRange } from '../../../shared/books.js';
import { journalNumber, type BooksStore } from '../store.js';
import type { ConvAccount, ConversionDecision, ConversionInput, OldJournal, OldSource, Side } from './convert.js';

// 保存の単式化 (P1): reads the old books (accounts, journals and lines that are not voided, the opening balances) into
// the conversion's input. Reads only: the old tables stay as they are (要件 §3-3), before and after the cutover.

export interface ConversionSource {
  input: ConversionInput;
  /** 立替精算's journals (source 'claim'), left out of the plan: A moves the claims at the switch (A-3). */
  claimJournals: string[];
  /** What a person should know before trusting the preview (opening balances of more than one year…). */
  notes: string[];
}

/** `withClaims`: 立替精算's journals too (the switch's check compares the money of every old journal). */
export function conversionSourceOf(books: BooksStore, decisions: ConversionDecision[] = [], opts: { withClaims?: boolean } = {}): ConversionSource {
  const notes: string[] = [];
  const accounts: ConvAccount[] = books.accounts().map((a) => ({ id: a.id, name: a.name, sub: a.sub, kind: a.kind, money: a.money === 1 }));

  const heads = books.db.prepare('SELECT id, seq, date, counterparty, memo, department, source, source_ref FROM journals WHERE voided=0 ORDER BY date, seq').all() as {
    id: string;
    seq: number;
    date: string;
    counterparty: string;
    memo: string;
    department: string;
    source: string;
    source_ref: string | null;
  }[];
  const byId = new Map<string, OldJournal>();
  const journals: OldJournal[] = [];
  const claimJournals: string[] = [];
  for (const h of heads) {
    const ref = journalNumber(Number(h.seq));
    if (h.source === 'claim' && !opts.withClaims) {
      claimJournals.push(ref);
      continue;
    }
    const source: OldSource = h.source === 'deposit' || h.source === 'yayoi' || h.source === 'claim' ? h.source : 'manual';
    const j: OldJournal = { ref, date: h.date, counterparty: h.counterparty, memo: h.memo, department: h.department, lines: [], source, sourceRef: h.source_ref };
    byId.set(h.id, j);
    journals.push(j);
  }
  if (claimJournals.length > 0) notes.push(`立替精算の仕訳 ${claimJournals.length} 件は、この計画に入れていません（切り替えのときに立替精算の側が移します）。`);
  const lines = books.db.prepare('SELECT journal_id, side, account_id, amount_yen, partner, department FROM lines ORDER BY journal_id, line_no').all() as {
    journal_id: string;
    side: Side;
    account_id: string;
    amount_yen: number;
    partner: string;
    department: string;
  }[];
  for (const l of lines) byId.get(l.journal_id)?.lines.push({ side: l.side, accountId: l.account_id, amountYen: Number(l.amount_yen), partner: l.partner, department: l.department });

  // The money accounts start from the earliest year's opening balances; a later year's are what the journals already
  // carry (the old books keep one set per year), so they are not used.
  const years = (books.db.prepare('SELECT DISTINCT fiscal_year AS y FROM openings ORDER BY 1').all() as { y: number }[]).map((r) => Number(r.y));
  let openings: ConversionInput['openings'] = null;
  const first = years[0];
  if (first !== undefined) {
    const onDate = fiscalRange(first, books.fiscalStartMonth()).from;
    openings = { onDate, rows: books.openings(first).map((r) => ({ accountId: r.account_id, amountYen: r.amount_yen })) };
    if (years.length > 1) notes.push(`期首残高が ${years.join('・')} 年度にあります。口座の起点には ${first} 年度の期首だけを使います（あとの年度の期首は、仕訳から出る残高と同じはずのもの）。`);
    const before = journals.filter((j) => j.date < onDate).length;
    if (before > 0) notes.push(`期首（${onDate}）より前の日付の仕訳が ${before} 件あります。口座の起点より前の取引になるので、日ごとの残高が合いません。`);
  } else if (journals.length > 0) {
    notes.push('期首残高がありません。口座の残高は 0 から数えます。');
  }

  return { input: { journals, accounts, openings, decisions }, claimJournals, notes };
}
