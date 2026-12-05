import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ACCOUNT_KIND_LABELS, ACCOUNT_KINDS, BOOKS_LIMITS, type AccountKind, type AccountView, type EntryForm as Form, type EntryInput, type JournalView } from '../../../shared/books';
import { DEPARTMENT_ORDER } from '../../../shared/departments';
import { api, apiForm } from '../../api';
import type { FileboxItemView } from '../../../shared/books-filebox';
import { failureOf, newClientToken, parseYen, ReceiptPicker, todayInJapan } from './common';
import { attachPicked, fieldsOf, FileboxPick, type AfterSave } from './filebox/FileboxPick';

// 記帳 (2026-11-05): the plain forms the accounting section enters without double entry — 支出 (an account paid
// something), 収入 (money came into an account), 口座の移動 (cash to the bank and back) — and 振替 (both sides chosen,
// for what is neither). The server makes the journal's two lines; the list then reads them back the same way.

const FORMS: { key: Form; label: string; hint: string }[] = [
  { key: 'expense', label: '支出', hint: '口座からお金を払った' },
  { key: 'income', label: '収入', hint: '口座にお金が入った' },
  { key: 'transfer', label: '口座の移動', hint: '口座から口座へ移した（預け入れ・引き出し）' },
  { key: 'journal', label: '振替', hint: 'お金が動かない仕訳（借方と貸方を選ぶ）' },
];

/** The accounts of a select, the likely kind first, each kind under its heading. */
function AccountOptions({ accounts, first }: { accounts: AccountView[]; first: AccountKind | null }) {
  const kinds: AccountKind[] = first ? [first, ...ACCOUNT_KINDS.filter((k) => k !== first)] : [...ACCOUNT_KINDS];
  return (
    <>
      {kinds.map((kind) => {
        const items = accounts.filter((a) => a.kind === kind);
        if (items.length === 0) return null;
        return (
          <optgroup key={kind} label={ACCOUNT_KIND_LABELS[kind]}>
            {items.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </optgroup>
        );
      })}
    </>
  );
}

/**
 * `initial` fills a new entry (証憑 gives its day, amount, partner and memo, 2026-12-04); `heading` and `submitLabel`
 * name what the form does there (記帳して添付). `withReceipts` (帳簿's 記帳する, 2026-12-05, after freee's 取引の登録):
 * a new entry takes its receipts' photos or PDFs in the form, sent once the journal is saved — as a claim's are. The
 * form closes on a saved journal whatever the files did; one not sent is said, and is added from the opened journal.
 */
export function EntryForm({
  accounts,
  editing,
  onSaved,
  onCancel,
  initial,
  heading,
  submitLabel,
  withReceipts = false,
  filebox = false,
}: {
  accounts: AccountView[];
  editing: JournalView | null;
  /** `after`: what happened to the files and the file of 証憑 chosen in the form (withReceipts only). */
  onSaved: (journal: JournalView, after?: AfterSave) => void;
  /** Absent: no やめる (the form is one of the choices on its screen, as in 証憑). */
  onCancel?: () => void;
  initial?: Partial<EntryInput>;
  heading?: string;
  submitLabel?: string;
  withReceipts?: boolean;
  /** 証憑から選ぶ (2026-12-05): the part 証憑 is on and this person attaches (会計の確定). With withReceipts only. */
  filebox?: boolean;
}) {
  const start: Partial<EntryInput> | null = editing?.entry ?? initial ?? null;
  const [form, setForm] = useState<Form>(start?.form ?? 'expense');
  const [date, setDate] = useState(start?.date ?? todayInJapan());
  const [amount, setAmount] = useState(start?.amountYen ? String(start.amountYen) : '');
  const [moneyId, setMoneyId] = useState(start?.moneyAccountId ?? '');
  const [accountId, setAccountId] = useState(start?.accountId ?? '');
  const [toId, setToId] = useState(start?.toMoneyAccountId ?? '');
  const [debitId, setDebitId] = useState(start?.debitAccountId ?? '');
  const [creditId, setCreditId] = useState(start?.creditAccountId ?? '');
  const [counterparty, setCounterparty] = useState(start?.counterparty ?? '');
  const [memo, setMemo] = useState(start?.memo ?? '');
  const [department, setDepartment] = useState(start?.department ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const takesFiles = withReceipts && !editing;
  const picks = takesFiles && filebox;
  const [picked, setPicked] = useState<FileboxItemView | null>(null);
  const [filled, setFilled] = useState<string[]>([]);
  const [dateTouched, setDateTouched] = useState(false);
  /** A file of 証憑 chosen: the fields not touched yet take its values (what was typed stays), and the form says which. */
  const pick = (item: FileboxItemView | null) => {
    setPicked(item);
    if (!item) {
      setFilled([]);
      return;
    }
    const f = fieldsOf(item);
    const done: string[] = [];
    if (f.date && !dateTouched) {
      setDate(f.date);
      done.push('日付');
    }
    if (f.amountYen !== null && amount.trim() === '') {
      setAmount(String(f.amountYen));
      done.push('金額');
    }
    if (f.partner && counterparty.trim() === '') {
      setCounterparty(f.partner);
      done.push('取引先');
    }
    if (f.memo && memo.trim() === '') {
      setMemo(f.memo);
      done.push('摘要');
    }
    setFilled(done);
  };
  const [token, setToken] = useState(newClientToken);
  const active = useMemo(() => accounts.filter((a) => a.active || [moneyId, accountId, toId, debitId, creditId].includes(a.id)), [accounts, moneyId, accountId, toId, debitId, creditId]);
  const money = active.filter((a) => a.money);
  const others = active.filter((a) => !a.money);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const amountYen = parseYen(amount);
    if (amountYen === null) {
      setError({ message: '金額を数字で入れてください（例: 3300）。', field: 'amountYen' });
      return;
    }
    const entry: EntryInput = {
      form,
      date,
      amountYen,
      moneyAccountId: form === 'journal' ? null : moneyId || null,
      accountId: form === 'income' || form === 'expense' ? accountId || null : null,
      toMoneyAccountId: form === 'transfer' ? toId || null : null,
      debitAccountId: form === 'journal' ? debitId || null : null,
      creditAccountId: form === 'journal' ? creditId || null : null,
      counterparty,
      memo,
      department,
    };
    setBusy(true);
    setError(null);
    try {
      const res = editing
        ? await api<{ journal: JournalView }>('PUT', `/api/books/journals/${encodeURIComponent(editing.id)}`, { expectedVersion: editing.version, entry })
        : await api<{ journal: JournalView }>('POST', '/api/books/journals', { clientToken: token, entry });
      setToken(newClientToken());
      if (!takesFiles || (files.length === 0 && !picked)) {
        onSaved(res.journal);
        return;
      }
      // The journal is saved: the files go one by one, and the form closes even if one does not (sending it again from
      // here would make a second journal).
      let sent = 0;
      let uploadError: string | null = null;
      for (const file of files) {
        try {
          const body = new FormData();
          body.append('file', file, file.name);
          await apiForm(`/api/books/journals/${encodeURIComponent(res.journal.id)}/receipts`, body);
          sent += 1;
        } catch (err) {
          uploadError = failureOf(err).message;
          break;
        }
      }
      // The file of 証憑 last: taken by another person since, it fails alone (the journal and the files stay).
      const pickedError = picked ? await attachPicked(picked, { kind: 'journal', id: res.journal.id }) : null;
      onSaved(res.journal, { sent, error: uploadError, picked: picked ? { item: picked, error: pickedError } : null });
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, field: f.field });
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  const select = (label: string, value: string, set: (v: string) => void, field: string, options: ReactNode, testId?: string) => (
    <>
      <label>
        {label}
        <select value={value} onChange={(e) => set(e.target.value)} aria-invalid={error?.field === field} data-testid={testId}>
          <option value="">選んでください</option>
          {options}
        </select>
      </label>
      {fieldError(field)}
    </>
  );
  const moneyOptions = money.map((a) => (
    <option key={a.id} value={a.id}>
      {a.title}
    </option>
  ));

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="entry-form">
      <h2>{editing ? `${editing.number} を直す` : (heading ?? '記帳する')}</h2>
      {editing?.yayoiExportedAt && <p className="status warning">この仕訳は弥生へ書き出し済みです。直したら、弥生の同じ仕訳も手で直してください（「弥生」の画面に出ます）。</p>}
      <fieldset className="books-forms">
        <legend>種類</legend>
        {FORMS.map((f) => (
          <label key={f.key} className="books-form-choice">
            <input type="radio" name="entry-form" value={f.key} checked={form === f.key} onChange={() => setForm(f.key)} />
            <span>
              <strong>{f.label}</strong>
              <span className="hint">{f.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label>
        日付
        <input
          type="date"
          value={date}
          onChange={(e) => {
            setDate(e.target.value);
            setDateTouched(true);
          }}
          aria-invalid={error?.field === 'date'}
        />
      </label>
      {fieldError('date')}
      <label>
        金額（円）
        <input type="text" inputMode="numeric" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={error?.field === 'amountYen'} data-testid="entry-amount" />
      </label>
      {fieldError('amountYen')}
      {form === 'expense' && (
        <>
          {select('払った口座', moneyId, setMoneyId, 'moneyAccountId', moneyOptions, 'entry-money')}
          {select('科目', accountId, setAccountId, 'accountId', <AccountOptions accounts={others} first="expense" />, 'entry-account')}
        </>
      )}
      {form === 'income' && (
        <>
          {select('入った口座', moneyId, setMoneyId, 'moneyAccountId', moneyOptions, 'entry-money')}
          {select('科目', accountId, setAccountId, 'accountId', <AccountOptions accounts={others} first="income" />, 'entry-account')}
        </>
      )}
      {form === 'transfer' && (
        <>
          {select('移す元の口座', moneyId, setMoneyId, 'moneyAccountId', moneyOptions)}
          {select('移す先の口座', toId, setToId, 'toMoneyAccountId', moneyOptions)}
        </>
      )}
      {form === 'journal' && (
        <>
          {select('借方の科目', debitId, setDebitId, 'debitAccountId', <AccountOptions accounts={active} first={null} />)}
          {select('貸方の科目', creditId, setCreditId, 'creditAccountId', <AccountOptions accounts={active} first={null} />)}
        </>
      )}
      <label>
        取引先
        <input type="text" value={counterparty} maxLength={BOOKS_LIMITS.counterparty} onChange={(e) => setCounterparty(e.target.value)} />
      </label>
      {fieldError('counterparty')}
      <label>
        摘要
        <input type="text" value={memo} maxLength={BOOKS_LIMITS.memo} onChange={(e) => setMemo(e.target.value)} data-testid="entry-memo" />
        <span className="hint">何のお金か（弥生の摘要になります）</span>
      </label>
      {fieldError('memo')}
      {/* The committee's departments offered as they are written (2026-12-03): a name typed another way ("広報") is
          another department to the totals. Anything else can still be typed. */}
      <label>
        部局
        <input type="text" value={department} maxLength={BOOKS_LIMITS.department} onChange={(e) => setDepartment(e.target.value)} list="books-entry-departments" autoComplete="off" data-testid="entry-department" />
        <datalist id="books-entry-departments">
          {DEPARTMENT_ORDER.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
      </label>
      {picks && <FileboxPick picked={picked} onPick={pick} filled={filled} />}
      {takesFiles && <ReceiptPicker files={files} onFiles={setFiles} max={BOOKS_LIMITS.receipts - (picked ? 1 : 0)} hint="記帳したあとで、この仕訳に付けます。" testId="entry-files" />}
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="entry-submit">
          {busy ? (takesFiles && (files.length > 0 || picked) ? '保存して領収書を付けています…' : '保存しています…') : editing ? '直す' : (submitLabel ?? '記帳する')}
        </button>
        {onCancel && (
          <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
            やめる
          </button>
        )}
      </div>
    </form>
  );
}
