import { useState, type FormEvent, type ReactNode } from 'react';
import { BOOKS_LIMITS, type AccountView } from '../../../../shared/books';
import { LEDGER_LIMITS, type TxKind } from '../../../../shared/books-ledger';
import type { TxDetailResponse, TxDraft, TxView } from '../../../../shared/books-ledger-tx';
import { DEPARTMENT_ORDER } from '../../../../shared/departments';
import { api, apiForm } from '../../../api';
import type { FileboxItemView } from '../../../../shared/books-filebox';
import { failureOf, newClientToken, parseYen, ReceiptPicker, todayInJapan } from '../common';
import { attachPicked, fieldsOf, FileboxPick, type AfterSave } from '../filebox/FileboxPick';

// 記帳 on the single-entry book (版 '2', 担当 P1-4, 2026-12-04): the four kinds, without 借方・貸方 — 支出 (money paid
// from an account), 収入 (money came into one), 移動 (from an account to another: a deposit, a withdrawal) and 付け替え
// (no money moves; an amount goes from one 科目 to another of the same kind, the old 振替). The kind comes first, as on
// freee's entry, then the day, the amount and the accounts. 発生日 opens only when it is not the day the money moved (a
// cost of last month paid now): the year and the number go by it. 直す keeps the number and needs a reason.

const KINDS: { key: TxKind; label: string; hint: string }[] = [
  { key: 'expense', label: '支出', hint: '口座からお金を払った' },
  { key: 'income', label: '収入', hint: '口座にお金が入った' },
  { key: 'move', label: '移動', hint: '口座から口座へ移した（預け入れ・引き出し）' },
  { key: 'reclass', label: '付け替え', hint: 'お金は動かさず、科目から科目へ金額を移す' },
];

const DATE_LABELS: Record<TxKind, string> = { expense: '払った日', income: '入った日', move: '移した日', reclass: '付け替える日' };

/** The 科目 of a select (income and spending only), the likely kind first, each under its heading. */
function CategoryOptions({ categories, first, only }: { categories: AccountView[]; first: 'income' | 'expense'; only?: 'income' | 'expense' | null }) {
  const kinds = (first === 'income' ? (['income', 'expense'] as const) : (['expense', 'income'] as const)).filter((k) => !only || k === only);
  return (
    <>
      {kinds.map((kind) => {
        const items = categories.filter((a) => a.kind === kind);
        if (items.length === 0) return null;
        return (
          <optgroup key={kind} label={kind === 'income' ? '収入の科目' : '支出の科目'}>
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

export interface TxLocks {
  /** It paid or received an item (立替・請求): its kind, amount and 発生日 stay. */
  item: boolean;
  /** It is tied to a statement line: its kind, amount, day and accounts stay. */
  linked: boolean;
}

/**
 * A new transaction takes its receipts' photos or PDFs in the form (2026-12-05, after freee's 取引の登録), sent once it is
 * saved; the form closes whatever the files did (sending again from here would make a second transaction), and one
 * not sent is said and added from the opened transaction. Not when 直す.
 */
export function TxForm({
  accounts,
  editing,
  locks,
  onSaved,
  onCancel,
  initial,
  heading,
  submitLabel,
  withReceipts = true,
  filebox = false,
}: {
  accounts: AccountView[];
  editing: TxView | null;
  locks?: TxLocks;
  /** `after`: what happened to the files and the file of 証憑 chosen in the form (a new transaction only). */
  onSaved: (saved: TxDetailResponse, after?: AfterSave) => void;
  /** Absent: no やめる (the form is one of the choices on its screen, as in 証憑). */
  onCancel?: () => void;
  /** A new transaction's values from a file of 証憑 (its 記帳して添付, 2026-12-05). */
  initial?: { date?: string; amountYen?: number; counterparty?: string; memo?: string };
  heading?: string;
  submitLabel?: string;
  /** The receipts' photos chosen in the form (帳簿's 記帳する); not in 証憑's own 記帳して添付. */
  withReceipts?: boolean;
  /** 証憑から選ぶ (2026-12-05): the part 証憑 is on and this person attaches (会計の確定). */
  filebox?: boolean;
}) {
  const [kind, setKind] = useState<TxKind>(editing?.kind ?? 'expense');
  const [date, setDate] = useState(editing?.date ?? initial?.date ?? todayInJapan());
  const [ownAccrual, setOwnAccrual] = useState(editing ? editing.accrualDate !== editing.date : false);
  const [accrualDate, setAccrualDate] = useState(editing?.accrualDate ?? '');
  const [amount, setAmount] = useState(editing ? String(editing.amountYen) : initial?.amountYen !== undefined ? String(initial.amountYen) : '');
  const [accountId, setAccountId] = useState(editing?.accountId ?? '');
  const [toAccountId, setToAccountId] = useState(editing?.toAccountId ?? '');
  const [categoryId, setCategoryId] = useState(editing?.categoryId ?? '');
  const [toCategoryId, setToCategoryId] = useState(editing?.toCategoryId ?? '');
  const [counterparty, setCounterparty] = useState(editing?.counterparty ?? initial?.counterparty ?? '');
  const [memo, setMemo] = useState(editing?.memo ?? initial?.memo ?? '');
  const [department, setDepartment] = useState(editing?.department ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [token, setToken] = useState(newClientToken);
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
      done.push('相手先');
    }
    if (f.memo && memo.trim() === '') {
      setMemo(f.memo);
      done.push('摘要');
    }
    setFilled(done);
  };
  const chosen = [accountId, toAccountId, categoryId, toCategoryId];
  // In use, or already on the transaction (an account turned off since stays choosable for it).
  const usable = accounts.filter((a) => a.active || chosen.includes(a.id));
  const money = usable.filter((a) => a.money);
  const categories = usable.filter((a) => !a.money && (a.kind === 'income' || a.kind === 'expense'));
  const fromKind = accounts.find((a) => a.id === categoryId)?.kind;
  const sameKind = fromKind === 'income' || fromKind === 'expense' ? fromKind : null;
  const flows = kind === 'income' || kind === 'expense';
  const itemLocked = locks?.item === true;
  const moneyLocked = locks?.linked === true;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const amountYen = parseYen(amount);
    if (amountYen === null) {
      setError({ message: '金額を数字で入れてください（例: 3300）。', field: 'amountYen' });
      return;
    }
    if (flows && ownAccrual && !accrualDate) {
      setError({ message: '発生日を入れてください（日付と同じなら「発生日が日付と違う」を外します）。', field: 'accrualDate' });
      return;
    }
    const tx: TxDraft = {
      kind,
      date,
      accrualDate: flows && ownAccrual ? accrualDate : null,
      amountYen,
      accountId: kind === 'reclass' ? null : accountId || null,
      toAccountId: kind === 'move' ? toAccountId || null : null,
      categoryId: kind === 'move' ? null : categoryId || null,
      toCategoryId: kind === 'reclass' ? toCategoryId || null : null,
      counterparty,
      memo,
      department,
    };
    setBusy(true);
    setError(null);
    try {
      const saved = editing
        ? await api<TxDetailResponse>('PUT', `/api/books/ledger/tx/${encodeURIComponent(editing.id)}`, { expectedVersion: editing.version, reason, tx })
        : await api<TxDetailResponse>('POST', '/api/books/ledger/tx', { clientToken: token, tx });
      setToken(newClientToken());
      if (!takesFiles || (files.length === 0 && !picked)) {
        onSaved(saved);
        return;
      }
      let sent = 0;
      let uploadError: string | null = null;
      for (const file of files) {
        try {
          const body = new FormData();
          body.append('file', file, file.name);
          await apiForm(`/api/books/ledger/tx/${encodeURIComponent(saved.tx.id)}/receipts`, body);
          sent += 1;
        } catch (err) {
          uploadError = failureOf(err).message;
          break;
        }
      }
      // The file of 証憑 last: taken by another person since, it fails alone (the transaction and the files stay).
      const pickedError = picked ? await attachPicked(picked, { kind: 'tx', id: saved.tx.id }) : null;
      onSaved(saved, { sent, error: uploadError, picked: picked ? { item: picked, error: pickedError } : null });
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, field: f.field });
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (...fields: string[]) =>
    error && error.field !== null && fields.includes(error.field) ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  const select = (label: string, value: string, set: (v: string) => void, field: string, options: ReactNode, testId: string, disabled = false) => (
    <>
      <label>
        {label}
        <select value={value} onChange={(e) => set(e.target.value)} aria-invalid={error?.field === field} disabled={disabled} data-testid={testId}>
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
  // The fields shown for this kind; an error of another field is shown above the buttons.
  const shownErrorFields = ['kind', 'date', 'amountYen', 'counterparty', 'memo', 'department', ...(flows ? ['accrualDate', 'accountId', 'categoryId'] : kind === 'move' ? ['accountId', 'toAccountId'] : ['categoryId', 'toCategoryId']), ...(editing ? ['reason'] : [])];

  return (
    <form className="pay-form ledger-tx-form" onSubmit={(e) => void submit(e)} noValidate data-testid="tx-form">
      <h2>{editing ? `${editing.number} を直す` : (heading ?? '記帳する')}</h2>
      {itemLocked && <p className="hint">立替・請求の返金や入金でできた取引です。区分・金額・発生日は変えられません（変えるときは取り消して、もう一度返金・入金します）。</p>}
      {moneyLocked && <p className="hint">明細の行と結び付いています。区分・金額・日付・口座は変えられません（先に明細との結び付けを外します）。</p>}
      <fieldset className="books-forms" disabled={itemLocked || moneyLocked}>
        <legend>区分</legend>
        {KINDS.map((k) => (
          <label key={k.key} className="books-form-choice">
            <input type="radio" name="tx-kind" value={k.key} checked={kind === k.key} onChange={() => setKind(k.key)} data-testid={`tx-kind-${k.key}`} />
            <span>
              <strong>{k.label}</strong>
              <span className="hint">{k.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {fieldError('kind')}
      <label>
        {DATE_LABELS[kind]}（日付）
        <input
          type="date"
          value={date}
          onChange={(e) => {
            setDate(e.target.value);
            setDateTouched(true);
          }}
          aria-invalid={error?.field === 'date'}
          disabled={moneyLocked}
          data-testid="tx-date"
        />
        <span className="hint">お金が動いた日。出納帳と口座の残高はこの日で数えます。</span>
      </label>
      {fieldError('date')}
      {flows && (
        <>
          <label className="ledger-tx-check">
            <input
              type="checkbox"
              checked={ownAccrual}
              disabled={itemLocked}
              onChange={(e) => {
                setOwnAccrual(e.target.checked);
                if (e.target.checked && !accrualDate) setAccrualDate(date);
              }}
              data-testid="tx-accrual-toggle"
            />
            発生日が日付と違う（先月の費用を今月払った、など）
          </label>
          {ownAccrual && (
            <label>
              発生日
              <input type="date" value={accrualDate} onChange={(e) => setAccrualDate(e.target.value)} aria-invalid={error?.field === 'accrualDate'} disabled={itemLocked} data-testid="tx-accrual" />
              <span className="hint">費用・収入が立った日。年度と番号はこの日で決まります。</span>
            </label>
          )}
          {fieldError('accrualDate')}
        </>
      )}
      <label>
        金額（円）
        <input type="text" inputMode="numeric" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={error?.field === 'amountYen'} disabled={itemLocked || moneyLocked} data-testid="tx-amount" />
      </label>
      {fieldError('amountYen')}
      {kind === 'expense' && (
        <>
          {select('払った口座', accountId, setAccountId, 'accountId', moneyOptions, 'tx-account', moneyLocked)}
          {select('科目', categoryId, setCategoryId, 'categoryId', <CategoryOptions categories={categories} first="expense" />, 'tx-category')}
        </>
      )}
      {kind === 'income' && (
        <>
          {select('入った口座', accountId, setAccountId, 'accountId', moneyOptions, 'tx-account', moneyLocked)}
          {select('科目', categoryId, setCategoryId, 'categoryId', <CategoryOptions categories={categories} first="income" />, 'tx-category')}
        </>
      )}
      {kind === 'move' && (
        <>
          {select('移す元の口座', accountId, setAccountId, 'accountId', moneyOptions, 'tx-account', moneyLocked)}
          {select('移す先の口座', toAccountId, setToAccountId, 'toAccountId', moneyOptions, 'tx-to-account', moneyLocked)}
        </>
      )}
      {kind === 'reclass' && (
        <>
          {select('付け替える元の科目', categoryId, (v) => {
            // The other side stays on the same kind (income with income, spending with spending).
            const k = accounts.find((a) => a.id === v)?.kind;
            if (toCategoryId && accounts.find((a) => a.id === toCategoryId)?.kind !== k) setToCategoryId('');
            setCategoryId(v);
          }, 'categoryId', <CategoryOptions categories={categories} first="expense" />, 'tx-category')}
          {select('付け替える先の科目', toCategoryId, setToCategoryId, 'toCategoryId', <CategoryOptions categories={categories.filter((a) => a.id !== categoryId)} first={sameKind ?? 'expense'} only={sameKind} />, 'tx-to-category')}
          <p className="hint">収入どうし・支出どうしの科目のあいだで移します。金額の一部だけを移すときにも使います。</p>
        </>
      )}
      <label>
        相手先
        <input type="text" value={counterparty} maxLength={BOOKS_LIMITS.counterparty} onChange={(e) => setCounterparty(e.target.value)} data-testid="tx-counterparty" />
      </label>
      {fieldError('counterparty')}
      <label>
        摘要
        <input type="text" value={memo} maxLength={BOOKS_LIMITS.memo} onChange={(e) => setMemo(e.target.value)} data-testid="tx-memo" />
        <span className="hint">何のお金か</span>
      </label>
      {fieldError('memo')}
      <label>
        部局
        <input type="text" value={department} maxLength={BOOKS_LIMITS.department} onChange={(e) => setDepartment(e.target.value)} list="ledger-tx-departments" autoComplete="off" data-testid="tx-department" />
        <datalist id="ledger-tx-departments">
          {DEPARTMENT_ORDER.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
      </label>
      {fieldError('department')}
      {picks && <FileboxPick picked={picked} onPick={pick} filled={filled} />}
      {takesFiles && <ReceiptPicker files={files} onFiles={setFiles} max={BOOKS_LIMITS.receipts - (picked ? 1 : 0)} hint="記帳したあとで、この取引に付けます。" testId="tx-files" />}
      {editing && (
        <>
          <label>
            直す理由（記録に残ります）
            <input type="text" value={reason} maxLength={LEDGER_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} data-testid="tx-reason" />
          </label>
          {fieldError('reason')}
        </>
      )}
      {error && (error.field === null || !shownErrorFields.includes(error.field)) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="tx-submit">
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
