import { useState, type FormEvent } from 'react';
import { yen } from '../../../../shared/books';
import { CASH_LIMITS, CASH_STATE_LABELS, type CashEntryState, type CashPerson } from '../../../../shared/books-cash';
import { failureOf, type Failure } from '../common';

// Small parts of the 現金 section (担当 B): the state of a movement in words and colour (§4 of the screen rules: the
// colour never stands alone), the person who watched, a short form that asks a reason before an action.

const TONE: Record<CashEntryState, string> = { pending: 'partial', confirmed: 'paid', recorded: 'paid', returned: 'short', voided: '' };

export function CashStateBadge({ state }: { state: CashEntryState }) {
  return (
    <span className={`pay-badge ${TONE[state]}`} data-testid="cash-state">
      {CASH_STATE_LABELS[state]}
    </span>
  );
}

/** + for money into the safe, − for money out of it; a move between two cash accounts shows its amount alone. */
export function signedCash(direction: 1 | -1 | 0, amountYen: number): string {
  if (direction === 0) return yen(amountYen);
  return direction > 0 ? `＋${yen(amountYen)}` : `−${yen(amountYen)}`;
}

/** A field's name with 必須 or 任意 on the same line (a label of .pay-form is a grid: one line a child). */
export function FieldName({ name, required, note = '任意' }: { name: string; required: boolean; note?: string }) {
  return (
    <span className="cash-field-name">
      {name}
      {required ? <span className="cash-required">（必須）</span> : <span className="cash-optional">{`（${note}）`}</span>}
    </span>
  );
}

export function WitnessSelect({
  people,
  meId,
  value,
  onChange,
  required,
  invalid,
  label = '立ち会った人',
  testId,
}: {
  people: CashPerson[];
  meId: string;
  value: string;
  onChange: (id: string) => void;
  required: boolean;
  invalid: boolean;
  label?: string;
  testId: string;
}) {
  const others = people.filter((p) => p.id !== meId);
  return (
    <label>
      <FieldName name={label} required={required} />
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} aria-required={required} data-testid={testId}>
        <option value="">{required ? '選んでください' : 'いない・あとで書く'}</option>
        {others.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A button that opens a reason field under it, then does the action with the reason (取り消す・差し戻す). */
export function ReasonAction({
  label,
  doing,
  placeholderHint,
  run,
  testId,
}: {
  label: string;
  doing: string;
  placeholderHint: string;
  run: (reason: string) => Promise<void>;
  testId: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  if (!open) {
    return (
      <button type="button" className="secondary" onClick={() => setOpen(true)} data-testid={testId}>
        {label}
      </button>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run(reason);
    } catch (err) {
      setError(failureOf(err));
      setBusy(false);
    }
  };
  return (
    <form className="cash-reason" onSubmit={(e) => void submit(e)} noValidate data-testid={`${testId}-form`}>
      <label>
        理由
        <input type="text" value={reason} maxLength={CASH_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} autoFocus data-testid={`${testId}-reason`} />
        <span className="hint">{placeholderHint}</span>
      </label>
      {error && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="danger" disabled={busy} data-testid={`${testId}-submit`}>
          {busy ? doing : label}
        </button>
        <button type="button" className="secondary" onClick={() => setOpen(false)} disabled={busy}>
          やめる
        </button>
      </div>
    </form>
  );
}
