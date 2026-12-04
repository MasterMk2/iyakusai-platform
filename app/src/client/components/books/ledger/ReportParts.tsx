import type { ReactNode } from 'react';
import { yen } from '../../../../shared/books';

// Small pieces of the 残高と予算 screens of the single-entry book (版 '2', P1-5): an amount with a real minus sign, the
// day a figure is of, and a table cell that says what it is when the table is laid out as a list on a phone.

/** An amount; below zero with the minus sign (not a hyphen), as a balance can be (借越・入れ忘れ: never refused). */
export const money = (n: number) => (n < 0 ? `−${yen(-n)}` : yen(n));

/** The day a figure is of: a date field with its label above it. Empty input keeps the day shown. */
export function ReportDayField({ label, value, onChange, testId }: { label: string; value: string; onChange: (day: string) => void; testId: string }) {
  return (
    <label className="ledger-rep-day">
      {label}
      <input
        type="date"
        value={value}
        onChange={(e) => {
          if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) onChange(e.target.value);
        }}
        data-testid={testId}
      />
    </label>
  );
}

/** A figure cell: right-aligned; on a phone the table becomes a list and the label is shown before the figure. */
export function Num({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return (
    <td className={`num ${className}`} data-label={label}>
      {children}
    </td>
  );
}
