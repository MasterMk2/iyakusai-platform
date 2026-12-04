import { useState, type FormEvent } from 'react';
import { BOOKS_LIMITS, yen } from '../../../../shared/books';
import { CASH_KIND_LABELS, type CashEntryKind, type CashEntryView, type CashScreen } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { failureOf, newClientToken, parseYen, type Failure } from '../common';
import { CashStateBadge, FieldName, ReasonAction, signedCash, WitnessSelect } from './cashParts';

// 出し入れ: what waits for a check (the person named checks it here), the form to put a movement in on the spot (a
// phone at the safe: one column, the kind first, the amount, the 科目, who watched), and the year's movements.

const KINDS: CashEntryKind[] = ['expense', 'income', 'move'];
/** The kind's word on the safe's side, and the book's word under it (two lines on purpose: a phone's third of the width). */
const KIND_WORDS: Record<CashEntryKind, [string, string]> = { expense: ['出金', '支出'], income: ['入金', '収入'], move: ['移動', '口座の間'] };

/** Which way a movement moves the cash: + into a cash account, − out of one, 0 between two cash accounts. */
export function cashDirection(e: Pick<CashEntryView, 'kind' | 'accountId' | 'toAccountId'>, cashIds: string[]): 1 | -1 | 0 {
  if (e.kind === 'income') return 1;
  if (e.kind === 'expense') return -1;
  const from = e.accountId !== null && cashIds.includes(e.accountId);
  const to = e.toAccountId !== null && cashIds.includes(e.toAccountId);
  return from && to ? 0 : to ? 1 : -1;
}

export function CashEntries({ screen, onChanged }: { screen: CashScreen; onChanged: () => void }) {
  const [shown, setShown] = useState(50);
  const cashIds = screen.cashAccounts.map((a) => a.accountId);
  const mine = screen.pending.filter((e) => e.canConfirm);
  const others = screen.pending.filter((e) => !e.canConfirm);
  const done = screen.entries.filter((e) => e.state !== 'pending');
  return (
    <div className="cash-pane" data-testid="cash-entries">
      {screen.pending.length > 0 && (
        <section className="cash-block cash-waiting" aria-labelledby="cash-pending-head" data-testid="cash-pending">
          <h3 id="cash-pending-head">確認待ち（{screen.pending.length} 件）</h3>
          <p className="hint">{`${yen(screen.settings.checkYen)}以上の出し入れは、立ち会った人がここで「確認する」を押すまで確認待ちです（帳簿にはもう入っています）。`}</p>
          <ul className="cash-list">
            {[...mine, ...others].map((e) => (
              <EntryRow key={e.id} entry={e} cashIds={cashIds} onChanged={onChanged} />
            ))}
          </ul>
        </section>
      )}
      {screen.me.canEdit ? (
        <EntryForm screen={screen} onSaved={onChanged} />
      ) : (
        <p className="hint">現金の出し入れを入れるには「会計の確定」の権限が要ります。立ち会った人として選ばれたら、上の「確認待ち」で確認できます。</p>
      )}
      <section className="cash-block" aria-labelledby="cash-list-head">
        <h3 id="cash-list-head">{`${screen.fiscalYear}年度の出し入れ`}</h3>
        {done.length === 0 ? (
          <p className="hint">まだありません。</p>
        ) : (
          <>
            <ul className="cash-list" data-testid="cash-entry-list">
              {done.slice(0, shown).map((e) => (
                <EntryRow key={e.id} entry={e} cashIds={cashIds} onChanged={onChanged} />
              ))}
            </ul>
            {done.length > shown && (
              <button type="button" className="secondary" onClick={() => setShown((n) => n + 50)}>
                {`もっと見る（あと ${done.length - shown} 件）`}
              </button>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function EntryRow({ entry: e, cashIds, onChanged }: { entry: CashEntryView; cashIds: string[]; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const live = e.state === 'pending' || e.state === 'confirmed' || e.state === 'recorded';
  const what = e.kind === 'move' ? `${e.accountTitle} → ${e.toAccountTitle}` : e.categoryTitle;
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version });
      onChanged();
    } catch (err) {
      setError(failureOf(err));
      setBusy(false);
    }
  };
  const withReason = (action: 'return' | 'void') => async (reason: string) => {
    await api('POST', `/api/books/ledger/cash/entries/${e.id}/${action}`, { expectedVersion: e.version, reason });
    onChanged();
  };
  return (
    <li className={`cash-row ${live ? '' : 'cash-row-gone'}`} data-testid={e.state === 'pending' ? 'cash-pending-row' : 'cash-entry-row'}>
      <div className="cash-row-main">
        <div className="cash-row-what">
          <span className="cash-row-head">
            <span>{e.date}</span>
            <span>{CASH_KIND_LABELS[e.kind]}</span>
            <CashStateBadge state={e.state} />
          </span>
          <strong className="cash-row-title">{[e.counterparty, e.memo].filter(Boolean).join('　') || what}</strong>
          <span className="cash-sub">
            {what}
            {e.department && `・${e.department}`}
            {`・${e.number}`}
          </span>
          <span className="cash-sub">
            {`入れた人 ${e.enteredByName}`}
            {e.witnessName && `・立ち会った人 ${e.witnessName}`}
            {e.state === 'confirmed' && `（確認済み）`}
          </span>
          {e.voidReason && <span className="cash-sub">{`${e.state === 'returned' ? '差し戻し' : '取り消し'}：${e.voidReason}（${e.voidedByName}）`}</span>}
        </div>
        <span className="cash-row-amount">{signedCash(cashDirection(e, cashIds), e.amountYen)}</span>
      </div>
      {(e.canConfirm || e.canVoid) && (
        <div className="cash-row-actions">
          {e.canConfirm && (
            <>
              <button type="button" className="cash-confirm-button" onClick={() => void confirm()} disabled={busy} data-testid="cash-confirm">
                {busy ? '確認しています…' : `${yen(e.amountYen)}を確認する`}
              </button>
              <ReasonAction label="差し戻す" doing="差し戻しています…" placeholderHint="例：金額が違う。差し戻すと帳簿から取り消され、入れた人が入れ直します。" run={withReason('return')} testId="cash-return" />
            </>
          )}
          {e.canVoid && <ReasonAction label="取り消す" doing="取り消しています…" placeholderHint="例：金額の打ち間違い。取引は消えずに「取り消し」として残ります。" run={withReason('void')} testId="cash-void" />}
        </div>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
    </li>
  );
}

function EntryForm({ screen, onSaved }: { screen: CashScreen; onSaved: () => void }) {
  const usable = screen.cashAccounts.filter((a) => a.active);
  const firstCash = usable[0]?.accountId ?? '';
  const otherMoney = screen.moneyAccounts.find((a) => a.accountId !== firstCash)?.accountId ?? '';
  const [kind, setKind] = useState<CashEntryKind>('expense');
  const [date, setDate] = useState(screen.today);
  const [accountId, setAccountId] = useState(firstCash);
  const [fromId, setFromId] = useState(firstCash);
  const [toId, setToId] = useState(otherMoney);
  const [categoryId, setCategoryId] = useState('');
  const [amount, setAmount] = useState('');
  const [counterparty, setCounterparty] = useState('');
  const [memo, setMemo] = useState('');
  const [department, setDepartment] = useState('');
  const [witnessId, setWitnessId] = useState('');
  const [token, setToken] = useState(newClientToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [saved, setSaved] = useState<CashEntryView | null>(null);

  if (usable.length === 0) {
    return <p className="status warning">現金の口座がありません。「設定」で現金の口座を選ぶか、「科目と設定」で口座（現金・預金）の科目を足してください。</p>;
  }

  const amountYen = parseYen(amount);
  const needsCheck = amountYen !== null && amountYen >= screen.settings.checkYen;
  const categories = screen.categories.filter((c) => c.kind === (kind === 'income' ? 'income' : 'expense'));
  // A 科目 of the other kind is not kept when the kind changes (an expense's 科目 on an income would count as a refund).
  const chooseKind = (k: CashEntryKind) => {
    setKind(k);
    const wanted = k === 'income' ? 'income' : 'expense';
    if (!screen.categories.some((c) => c.id === categoryId && c.kind === wanted)) setCategoryId('');
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (amountYen === null) {
      setError({ message: '金額を数字で入れてください（例：1200）。', field: 'amountYen', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(null);
    const entry =
      kind === 'move'
        ? { kind, date, amountYen, accountId: fromId, toAccountId: toId, categoryId: null, counterparty, memo, department, witnessId: witnessId || null }
        : { kind, date, amountYen, accountId, toAccountId: null, categoryId: categoryId || null, counterparty, memo, department, witnessId: witnessId || null };
    try {
      const res = await api<{ entry: CashEntryView }>('POST', '/api/books/ledger/cash/entries', { clientToken: token, entry });
      setSaved(res.entry);
      // Ready for the next one: the kind, the day, the accounts and the 科目 stay (several of the same in a row).
      setAmount('');
      setCounterparty('');
      setMemo('');
      setWitnessId('');
      setToken(newClientToken());
      onSaved();
    } catch (err) {
      setError(failureOf(err));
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
  const known = ['kind', 'date', 'amountYen', 'accountId', 'toAccountId', 'categoryId', 'counterparty', 'memo', 'department', 'witnessId'];

  return (
    <form className="pay-form cash-form" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="cash-form-head" data-testid="cash-form">
      <h3 id="cash-form-head">出し入れを入れる</h3>
      <fieldset className="cash-kinds">
        <legend>区分</legend>
        {KINDS.map((k) => (
          <label key={k} className={`cash-kind ${kind === k ? 'cash-kind-on' : ''}`}>
            <input type="radio" name="cash-kind" value={k} checked={kind === k} onChange={() => chooseKind(k)} data-testid={`cash-kind-${k}`} />
            <span className="cash-kind-name">
              {KIND_WORDS[k][0]}
              <span className="cash-kind-sub">{KIND_WORDS[k][1]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {fieldError('kind')}
      <label>
        日付
        <input type="date" value={date} max={screen.today} onChange={(e) => setDate(e.target.value)} aria-invalid={error?.field === 'date'} data-testid="cash-date" />
      </label>
      {fieldError('date')}
      {kind === 'move' ? (
        <>
          <label>
            移す元
            <select value={fromId} onChange={(e) => setFromId(e.target.value)} aria-invalid={error?.field === 'accountId'} data-testid="cash-from">
              {screen.moneyAccounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.title}
                </option>
              ))}
            </select>
          </label>
          {fieldError('accountId')}
          <label>
            移す先
            <select value={toId} onChange={(e) => setToId(e.target.value)} aria-invalid={error?.field === 'toAccountId'} data-testid="cash-to">
              <option value="">選んでください</option>
              {screen.moneyAccounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.title}
                </option>
              ))}
            </select>
            <span className="hint">現金を預金に預ける・預金から引き出す・金庫から釣り銭へ移すとき。どちらかは現金の口座です。</span>
          </label>
          {fieldError('toAccountId')}
        </>
      ) : (
        usable.length > 1 && (
          <>
            <label>
              現金の口座
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-invalid={error?.field === 'accountId'} data-testid="cash-account">
                {usable.map((a) => (
                  <option key={a.accountId} value={a.accountId}>
                    {a.title}
                  </option>
                ))}
              </select>
            </label>
            {fieldError('accountId')}
          </>
        )
      )}
      <label>
        金額（円）
        <input type="text" inputMode="numeric" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={error?.field === 'amountYen'} aria-describedby="cash-amount-line" data-testid="cash-amount" />
        <span id="cash-amount-line" className={needsCheck ? 'cash-line cash-line-on' : 'hint'}>
          {needsCheck ? `${yen(screen.settings.checkYen)}以上です。立ち会った人がアプリで確認するまで「確認待ち」になります。` : `${yen(screen.settings.checkYen)}以上は、立ち会った人の確認が要ります。`}
        </span>
      </label>
      {fieldError('amountYen')}
      {kind !== 'move' && (
        <>
          <label>
            科目
            <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-invalid={error?.field === 'categoryId'} data-testid="cash-category">
              <option value="">選んでください</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
          </label>
          {fieldError('categoryId')}
        </>
      )}
      <label>
        <FieldName name="相手先" required={false} />
        <input type="text" value={counterparty} maxLength={BOOKS_LIMITS.counterparty} onChange={(e) => setCounterparty(e.target.value)} aria-invalid={error?.field === 'counterparty'} data-testid="cash-counterparty" />
      </label>
      {fieldError('counterparty')}
      <label>
        <FieldName name="摘要" required={false} />
        <input type="text" value={memo} maxLength={BOOKS_LIMITS.memo} onChange={(e) => setMemo(e.target.value)} aria-invalid={error?.field === 'memo'} data-testid="cash-memo" />
      </label>
      {fieldError('memo')}
      <label>
        <FieldName name="部局" required={false} />
        <input type="text" value={department} maxLength={BOOKS_LIMITS.department} onChange={(e) => setDepartment(e.target.value)} aria-invalid={error?.field === 'department'} data-testid="cash-department" />
      </label>
      {fieldError('department')}
      <WitnessSelect people={screen.witnesses} meId={screen.me.id} value={witnessId} onChange={setWitnessId} required={needsCheck} invalid={error?.field === 'witnessId'} testId="cash-witness" />
      {fieldError('witnessId')}
      {error && (error.field === null || !known.includes(error.field)) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      {saved && (
        <p className="status ok" role="status" data-testid="cash-saved">
          {saved.state === 'pending' ? `${yen(saved.amountYen)}を入れました（${saved.number}）。${saved.witnessName}さんの確認を待っています。` : `${yen(saved.amountYen)}を入れました（${saved.number}）。`}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-submit">
          {busy ? '入れています…' : needsCheck ? '入れて確認を頼む' : '入れる'}
        </button>
      </div>
    </form>
  );
}
