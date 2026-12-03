import { useCallback, useState, type FormEvent } from 'react';
import {
  REFUND_ACCOUNT_TYPE_LABELS,
  REFUND_ACCOUNT_TYPES,
  REFUND_LIMITS,
  REFUND_METHOD_LABELS,
  zenginName,
  type RefundAccountResponse,
  type RefundAccountType,
  type RefundMethod,
  type RefundSummary,
} from '../../../../shared/books-claims';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import './claims-refund.css';

// 返金先 (2026-12-03, 担当 A): where a member's claims are paid back — by transfer to one account, or in cash from the
// safe. One per member, kept in the app encrypted (the chair's decisions), seen by the member and by 会計の確定 only.
// The fields are those of the bank's bulk transfer file (codes, kind, number, the holder as a transfer writes it).
// Shown only while the part is switched on (会計 → 科目と設定 → 機能の切り替え).

type Account = NonNullable<RefundAccountResponse['account']>;

export function RefundAccountForm({ onSaved, onCancel }: { onSaved: (account: Account) => void; onCancel: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<RefundAccountResponse>('GET', '/api/books/refund-account', undefined, signal), []);
  const loader = useLoader(load);
  if (!loader.data) return <LoadStatus loader={loader} what="返金先" />;
  if (!loader.data.available) {
    return (
      <div className="books-pane" data-testid="refund-unavailable">
        <h2>返金先</h2>
        <p className="status warning" role="note">
          返金先を保存する仕組みが、まだサーバーで準備できていません。システム課に連絡してください。立替精算の申請はこのままできます。
        </p>
        <div className="actions">
          <button type="button" className="secondary" onClick={onCancel}>
            戻る
          </button>
        </div>
      </div>
    );
  }
  return <Form start={loader.data.account} version={loader.data.version} unreadable={loader.data.unreadable} onSaved={onSaved} onCancel={onCancel} />;
}

function Form({ start, version, unreadable, onSaved, onCancel }: { start: Account | null; version: number; unreadable: boolean; onSaved: (account: Account) => void; onCancel: () => void }) {
  const [method, setMethod] = useState<RefundMethod>(start?.method ?? 'transfer');
  const [bankCode, setBankCode] = useState(start?.bankCode ?? '');
  const [bankName, setBankName] = useState(start?.bankName ?? '');
  const [branchCode, setBranchCode] = useState(start?.branchCode ?? '');
  const [branchName, setBranchName] = useState(start?.branchName ?? '');
  const [accountType, setAccountType] = useState<RefundAccountType>(start?.accountType ?? 1);
  const [accountNumber, setAccountNumber] = useState(start?.accountNumber ?? '');
  const [holder, setHolder] = useState(start?.holder ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const shown = zenginName(holder);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<RefundAccountResponse>('PUT', '/api/books/refund-account', {
        expectedVersion: version,
        account: { method, bankCode, bankName, branchCode, branchName, accountType, accountNumber, holder },
      });
      if (res.account) onSaved(res.account);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（別の画面で直されています。開き直してください）` : f.message, field: f.field });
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
  const text = (label: string, value: string, set: (v: string) => void, field: string, props: { inputMode?: 'numeric'; maxLength?: number; hint?: string; testId?: string } = {}) => (
    <>
      <label>
        {label}
        <input type="text" value={value} onChange={(e) => set(e.target.value)} inputMode={props.inputMode} maxLength={props.maxLength} autoComplete="off" aria-invalid={error?.field === field} data-testid={props.testId} />
        {props.hint && <span className="hint">{props.hint}</span>}
      </label>
      {fieldError(field)}
    </>
  );

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="refund-form">
      <h2>返金先</h2>
      <p className="hint">立替精算の返金の受け取り方です。口座は暗号化して保存し、ご本人と「会計の確定」の権限がある人だけが見られます。</p>
      {unreadable && (
        <p className="status warning" role="note" data-testid="refund-unreadable">
          前に登録した口座を読み出せませんでした（保存の鍵が変わったため）。お手数ですが、もう一度入れてください。
        </p>
      )}
      <fieldset className="books-forms">
        <legend>受け取り方</legend>
        {(['transfer', 'cash'] as const).map((m) => (
          <label key={m} className="books-form-choice">
            <input type="radio" name="refund-method" value={m} checked={method === m} onChange={() => setMethod(m)} data-testid={`refund-method-${m}`} />
            <span>
              <strong>{REFUND_METHOD_LABELS[m]}</strong>
              <span className="hint">{m === 'transfer' ? '下の口座に振り込んでもらう' : '金庫の現金で受け取る（口座は入れなくてよい）'}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {fieldError('method')}
      {method === 'transfer' && (
        <>
          <p className="hint">
            金融機関コード（4 桁）と支店コード（3 桁）は、銀行のアプリや Web サイトの口座情報、通帳などで分かります。ゆうちょ銀行は「振込用」の店番と口座番号を使い、金融機関コードは 9900 です。
          </p>
          <div className="books-refund-pair">
            {text('金融機関コード', bankCode, setBankCode, 'bankCode', { inputMode: 'numeric', maxLength: 4, testId: 'refund-bank-code' })}
            {text('金融機関名', bankName, setBankName, 'bankName', { maxLength: REFUND_LIMITS.bankName, testId: 'refund-bank-name' })}
          </div>
          <div className="books-refund-pair">
            {text('支店コード', branchCode, setBranchCode, 'branchCode', { inputMode: 'numeric', maxLength: 3, testId: 'refund-branch-code' })}
            {text('支店名', branchName, setBranchName, 'branchName', { maxLength: REFUND_LIMITS.branchName, testId: 'refund-branch-name' })}
          </div>
          <label>
            預金の種類
            <select value={accountType} onChange={(e) => setAccountType(Number(e.target.value) as RefundAccountType)} aria-invalid={error?.field === 'accountType'}>
              {REFUND_ACCOUNT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {REFUND_ACCOUNT_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          {fieldError('accountType')}
          {text('口座番号', accountNumber, setAccountNumber, 'accountNumber', { inputMode: 'numeric', maxLength: 8, testId: 'refund-number' })}
          {text('口座の名義（カナ）', holder, setHolder, 'holder', {
            maxLength: 60,
            hint: shown ? `振込では「${shown}」と書きます。` : '通帳やキャッシュカードの名義をカナで（例: イヤク タロウ）。',
            testId: 'refund-holder',
          })}
        </>
      )}
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="refund-submit">
          {busy ? '保存しています…' : '保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          やめる
        </button>
      </div>
    </form>
  );
}

/** A claim's refund account in words: the line for those who may see it, otherwise only whether there is one. */
export function refundText(summary: RefundSummary | null | undefined): string {
  if (!summary || !summary.method) return '未登録（申請した人が「返金先」で登録します）';
  if (summary.method === 'cash') return '現金で受け取る';
  if (summary.unreadable) return '振込（口座を読み出せないため、登録し直しが要ります）';
  if (!summary.registered) return '振込（口座が未登録）';
  return summary.line ? `振込：${summary.line}` : '振込（口座は登録済み）';
}

/** In the claim form: how this member takes the money back, read from their refund account. */
export function OwnRefund() {
  const load = useCallback((signal: AbortSignal) => api<RefundAccountResponse>('GET', '/api/books/refund-account', undefined, signal), []);
  const data = useLoader(load).data;
  if (!data || !data.available) return null;
  const account = data.account;
  return (
    <p className={account ? 'hint' : 'status warning'} data-testid="claim-own-refund">
      {account
        ? `返金の受け取り方：${account.method === 'cash' ? '現金' : `振込（${account.bankName || account.bankCode} ${account.branchName || account.branchCode} ${REFUND_ACCOUNT_TYPE_LABELS[account.accountType]} ${account.accountNumber}）`}。変えるときは上の「返金先」から。`
        : '返金先がまだ登録されていません。申請のあと、上の「返金先」から振込先か現金を選んでください。'}
    </p>
  );
}
