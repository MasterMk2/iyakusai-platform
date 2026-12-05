import { useCallback, useState, type ReactNode } from 'react';
import { yen, type AccountView } from '../../../../shared/books';
import { LEDGER_LIMITS } from '../../../../shared/books-ledger';
import type { TxDetailResponse, TxRevisionView } from '../../../../shared/books-ledger-tx';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { Facts, failureOf, Receipts } from '../common';
import { accountsLine, categoriesLine, txAmount } from './txText';

// One transaction of the single-entry book (版 '2', 担当 P1-4): what it is, the item it paid (未収・未払) and its
// statement line, and what was changed, by whom and why. 直す・取り消す・取り消しを戻す are for what this screen made
// (手入力) and what the switch converted (移行); a transaction of another screen says where it is changed, with the
// buttons shown but not pressable. 科目を直す is for any transaction but a 移動. Every change asks for its reason.

type Asking = null | 'void' | 'restore' | 'recategorize';

export function TxPane({ id, accounts, canEdit, onChanged, onEdit }: { id: string; accounts: AccountView[]; canEdit: boolean; onChanged: (notice: string) => void; onEdit: (detail: TxDetailResponse) => void }) {
  const load = useCallback((signal: AbortSignal) => api<TxDetailResponse>('GET', `/api/books/ledger/tx/${encodeURIComponent(id)}`, undefined, signal), [id]);
  const loader = useLoader(load);
  const [asking, setAsking] = useState<Asking>(null);
  const [reason, setReason] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [toCategoryId, setToCategoryId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const data = loader.data;
  if (!data) return <LoadStatus loader={loader} what="取引" />;
  const t = data.tx;

  const ask = (next: Asking) => {
    setError(null);
    setReason('');
    setCategoryId(t.categoryId ?? '');
    setToCategoryId(t.toCategoryId ?? '');
    setAsking(next);
  };
  const act = async (path: 'void' | 'restore' | 'recategorize', body: Record<string, unknown>, done: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/ledger/tx/${encodeURIComponent(t.id)}/${path}`, { expectedVersion: t.version, reason, ...body });
      setAsking(null);
      setReason('');
      onChanged(done);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（書いた理由は残っています）` : f.message, field: f.field });
      if (f.conflict) loader.retry();
    } finally {
      setBusy(false);
    }
  };

  // 科目 of income and spending; a 付け替え keeps its two on the same kind.
  const categories = accounts.filter((a) => !a.money && (a.kind === 'income' || a.kind === 'expense') && (a.active || a.id === t.categoryId || a.id === t.toCategoryId));
  const kindOf = (accountId: string) => accounts.find((a) => a.id === accountId)?.kind;
  const options = (list: AccountView[]) =>
    (['expense', 'income'] as const).map((kind) => {
      const items = list.filter((a) => a.kind === kind);
      return items.length === 0 ? null : (
        <optgroup key={kind} label={kind === 'income' ? '収入の科目' : '支出の科目'}>
          {items.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </optgroup>
      );
    });

  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  /** 科目を直す: checked here first (an empty 先 or nothing changed would only be a bare refusal of the server). */
  const recategorize = () => {
    if (categoryId === (t.categoryId ?? '') && (t.kind !== 'reclass' || toCategoryId === (t.toCategoryId ?? ''))) {
      setError({ message: '科目が今と同じです。直す先の科目を選んでください。', field: 'categoryId' });
      return;
    }
    if (t.kind === 'reclass' && !toCategoryId) {
      setError({ message: '付け替える先の科目を選んでください。', field: 'toCategoryId' });
      return;
    }
    void act('recategorize', t.kind === 'reclass' ? { categoryId, toCategoryId } : { categoryId }, `${t.number} の科目を直しました。`);
  };
  const shownFields = ['reason', 'categoryId', 'toCategoryId'];

  const reasonField = (label: string): ReactNode => (
    <>
      <label>
        {label}（記録に残ります）
        <input type="text" value={reason} maxLength={LEDGER_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} autoFocus={asking !== 'recategorize'} data-testid="tx-reason-input" />
      </label>
      {fieldError('reason')}
    </>
  );
  const cancel = (
    <button
      type="button"
      className="secondary"
      disabled={busy}
      onClick={() => {
        setAsking(null);
        setError(null);
      }}
    >
      やめる
    </button>
  );
  const linkedNote = data.link ? '明細の行と結び付いているので、取り消せません（先に明細との結び付けを外します）。' : null;
  const blockedNote = t.editableHere ? null : t.editElsewhere;
  const closed = data.closedThrough && (t.date <= data.closedThrough || t.accrualDate <= data.closedThrough) ? data.closedThrough : null;

  const actions = () => {
    if (asking === 'void') {
      return (
        <div className="ledger-tx-ask" data-testid="tx-ask">
          {reasonField('取り消す理由')}
          <div className="actions">
            <button type="button" className="danger" disabled={busy} onClick={() => void act('void', {}, `${t.number} を取り消しました（合計と残高には入りません）。`)} data-testid="tx-confirm">
              取り消す
            </button>
            {cancel}
          </div>
        </div>
      );
    }
    if (asking === 'restore') {
      return (
        <div className="ledger-tx-ask" data-testid="tx-ask">
          {reasonField('取り消しを戻す理由')}
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void act('restore', {}, `${t.number} の取り消しを戻しました。`)} data-testid="tx-confirm">
              取り消しを戻す
            </button>
            {cancel}
          </div>
        </div>
      );
    }
    if (asking === 'recategorize') {
      const sameKind = kindOf(categoryId);
      return (
        <div className="ledger-tx-ask" data-testid="tx-ask">
          <label>
            {t.kind === 'reclass' ? '付け替える元の科目' : '科目'}
            <select
              value={categoryId}
              onChange={(e) => {
                // A 付け替え keeps its two 科目 on the same kind.
                if (t.kind === 'reclass' && kindOf(e.target.value) !== kindOf(toCategoryId)) setToCategoryId('');
                setCategoryId(e.target.value);
              }}
              aria-invalid={error?.field === 'categoryId'}
              autoFocus
              data-testid="tx-recategorize-category"
            >
              {options(categories)}
            </select>
          </label>
          {fieldError('categoryId')}
          {t.kind === 'reclass' && (
            <label>
              付け替える先の科目
              <select value={toCategoryId} onChange={(e) => setToCategoryId(e.target.value)} aria-invalid={error?.field === 'toCategoryId'} data-testid="tx-recategorize-to">
                <option value="">選んでください</option>
                {options(categories.filter((a) => a.id !== categoryId && (!sameKind || a.kind === sameKind)))}
              </select>
            </label>
          )}
          {t.kind === 'reclass' && fieldError('toCategoryId')}
          {reasonField('科目を直す理由')}
          <p className="hint">金額の一部だけを別の科目に移すときは、「記帳する」の付け替えを使います。</p>
          <div className="actions">
            <button type="button" disabled={busy} onClick={recategorize} data-testid="tx-confirm">
              科目を直す
            </button>
            {cancel}
          </div>
        </div>
      );
    }
    if (t.voided) {
      return (
        <div className="actions">
          <button type="button" className="secondary" disabled={!t.editableHere} aria-describedby={blockedNote ? 'tx-blocked' : undefined} onClick={() => ask('restore')} data-testid="tx-restore">
            取り消しを戻す…
          </button>
        </div>
      );
    }
    return (
      <div className="actions">
        <button type="button" disabled={!t.editableHere} aria-describedby={blockedNote ? 'tx-blocked' : undefined} onClick={() => onEdit(data)} data-testid="tx-edit">
          直す
        </button>
        {t.recategorizable && (
          <button type="button" className="secondary" onClick={() => ask('recategorize')} data-testid="tx-recategorize">
            科目を直す…
          </button>
        )}
        <button
          type="button"
          className="secondary"
          disabled={!t.editableHere || data.link !== null}
          aria-describedby={blockedNote ? 'tx-blocked' : linkedNote ? 'tx-linked' : undefined}
          onClick={() => ask('void')}
          data-testid="tx-void"
        >
          取り消す…
        </button>
      </div>
    );
  };

  const item = data.item;
  const link = data.link;
  return (
    <div className="books-pane ledger-tx-pane" data-testid="tx-pane">
      <div className="pane-title">
        <h2>{t.memo || t.counterparty || t.categoryTitle || t.number}</h2>
        {t.voided && <span className="pay-badge short">取り消し</span>}
      </div>
      {t.voided && (
        <p className="status warning">
          取り消しました{t.voidedByName ? `（${t.voidedByName}・${t.voidedAt ? fmtDate(t.voidedAt) : ''}）` : ''}。理由: {t.voidReason}
        </p>
      )}
      {error && (error.field === null || !shownFields.includes(error.field) || asking === null) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      {/* The actions at the head: the facts and the revisions run longer than a phone's screen. */}
      {canEdit && (
        <section className="pay-section books-pane-actions" aria-label="取引の操作">
          {blockedNote && (
            <p className="hint" id="tx-blocked">
              {blockedNote}
            </p>
          )}
          {!blockedNote && linkedNote && !t.voided && (
            <p className="hint" id="tx-linked">
              {linkedNote}
            </p>
          )}
          {closed && <p className="hint">{closed} までは締めてあります。その日までの日付・発生日の取引は、締めを外すまで変えられません。</p>}
          {actions()}
        </section>
      )}
      <Facts
        items={[
          ['番号', t.number],
          ['区分', t.kindLabel],
          ['日付', t.date],
          ['発生日', t.accrualDate !== t.date ? `${t.accrualDate}（${t.fiscalYear}年度）` : null],
          ['金額', <span className="pay-amount">{txAmount(t)}</span>],
          [t.kind === 'move' ? '口座（元 → 先）' : '口座', accountsLine(t)],
          [t.kind === 'reclass' ? '科目（元 → 先）' : '科目', categoriesLine(t)],
          ['相手先', t.counterparty],
          ['摘要', t.memo],
          ['部局', t.department],
          ['出どころ', t.sourceRef ? `${t.sourceLabel}（${t.sourceRef}）` : t.sourceLabel],
          ['記帳した人', `${t.createdByName}（${fmtDate(t.createdAt)}）`],
          ['最後に変えた人', t.version > 1 ? `${t.updatedByName}（${fmtDate(t.updatedAt)}）` : null],
        ]}
      />
      {item && (
        <section className="pay-section" aria-label={`減らした${item.kindLabel}`} data-testid="tx-item">
          <h3>減らした{item.kindLabel}</h3>
          <p className="hint">この取引は、{item.ownerLabel}の{item.kindLabel}を{item.kind === 'payable' ? '払った' : '受け取った'}ものです。</p>
          <Facts
            items={[
              ['相手先', item.counterparty],
              ['摘要', item.memo],
              ['発生日', item.accrualDate],
              ['金額', <span className="pay-amount">{yen(item.amountYen)}</span>],
              [item.kind === 'payable' ? '払った合計' : '受け取った合計', <span className="pay-amount">{yen(item.settledYen)}</span>],
              ['残り', item.state === 'voided' ? '取り消し' : <span className="pay-amount">{yen(item.openYen)}</span>],
            ]}
          />
        </section>
      )}
      {link && (
        <section className="pay-section" aria-label="明細との結び付け" data-testid="tx-link">
          <h3>明細との結び付け</h3>
          <Facts
            items={[
              ['行', `${link.lineKindLabel}・${link.lineDate}・${link.direction === 'in' ? '入金' : '出金'} ${yen(link.lineAmountYen)}`],
              ['メモ', link.note],
              ['結び付けた人', `${link.linkedByName}（${fmtDate(link.linkedAt)}）`],
            ]}
          />
        </section>
      )}
      {/* Its receipts (2026-12-05), as on a journal: added and taken off here by 会計の確定 while it stands. */}
      <Receipts receipts={data.receipts} uploadUrl={`/api/books/ledger/tx/${encodeURIComponent(t.id)}/receipts`} canChange={canEdit && !t.voided} onChanged={() => { loader.retry(); onChanged(''); }} />
      <Revisions items={data.revisions} />
    </div>
  );
}

function Revisions({ items }: { items: TxRevisionView[] }) {
  if (items.length === 0) return null;
  return (
    <details className="books-history" data-testid="tx-revisions">
      <summary>直した記録（{items.length} 件）</summary>
      <ul className="ledger-tx-revisions">
        {items.map((r) => (
          <li key={r.id}>
            <span className="hint">
              {fmtDate(r.at)} · {r.actorName}
            </span>
            <span>
              <strong>{r.actionLabel}</strong>
              {r.reason && `（理由: ${r.reason}）`}
            </span>
            {r.changes.length > 0 && (
              <ul>
                {r.changes.map((c) => (
                  <li key={c.field}>
                    {c.label}: {c.before} → {c.after}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

