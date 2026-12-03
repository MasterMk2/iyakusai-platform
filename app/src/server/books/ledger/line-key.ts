import { depositKey } from '../../../shared/payments.js';

// The key of a bank statement line (明細の行の鍵, 2026-12-03): the same line read by the payments screen (its deposits)
// and by the statements (C) gets the same key, so it is tied to the books once only. It is the payments' duplicate key
// (日付・摘要・金額・残高) with the way the money went in front. Identical lines without a balance column (the same day,
// payer and amount twice) are told apart by their order among the lines of the same key: the second is `occurrence` 2.

export interface StatementLineFields {
  direction: 'in' | 'out';
  date: string;
  description: string;
  /** Positive. */
  amountYen: number;
  balanceYen: number | null;
}

export function lineKey(line: StatementLineFields, occurrence = 1): string {
  const base = `${line.direction}\u001f${depositKey({ bookedOn: line.date, description: line.description, amountYen: line.amountYen, balanceYen: line.balanceYen })}`;
  return occurrence > 1 ? `${base}\u001f#${occurrence}` : base;
}
