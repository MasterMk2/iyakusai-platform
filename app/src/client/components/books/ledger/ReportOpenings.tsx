import { useCallback, useState } from 'react';
import { fiscalRange, type BooksMe } from '../../../../shared/books';
import type { LedgerChangeView, LedgerOpenings, OpeningView } from '../../../../shared/books-ledger-reports';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import { money } from './ReportParts';

// 期首と締め (版 '2'): each money account's starting balance (the balance at the start of a day; the account's
// transactions are on or after it) and the day the books are closed through (締めの日: nothing on or before it can be
// made, changed or cancelled). Viewers read them; 会計の確定 changes them. A change of something already there needs a
// reason, kept with who and when (細則草案 第10条); a 期首 sent with an old version is refused (someone else changed it).

/** A yen amount typed by a person, allowing a minus (an account can start below zero: never refused). */
function parseSignedYen(text: string): number | null {
  const t = text.normalize('NFKC').replace(/[,円\s]/g, '').replace(/^[−ー‐]/, '-');
  if (!/^-?\d{1,9}$/.test(t)) return null;
  return Number(t) + 0;
}

function Changes({ items, testId }: { items: LedgerChangeView[]; testId?: string }) {
  if (items.length === 0) return null;
  return (
    <details className="books-history" data-testid={testId}>
      <summary>{`変更の記録（${items.length} 件）`}</summary>
      <ul className="pay-plan">
        {items.map((h, i) => (
          <li key={`${h.at}:${i}`}>
            <span>{`${fmtDate(h.at)} · ${h.actorName}`}</span>
            <span>
              {h.text}
              {h.reason && `（理由：${h.reason}）`}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ReportOpenings({ me, year, onChanged }: { me: BooksMe; year: number; onChanged: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<LedgerOpenings | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<LedgerOpenings>('GET', '/api/books/ledger/openings', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const o = data ?? loader.data;
  const saved = (next: LedgerOpenings, text: string) => {
    setData(next);
    setEditing(null);
    setClosing(false);
    setNotice(text);
    onChanged();
  };
  const reload = () => {
    setData(null);
    setRefresh((n) => n + 1);
  };

  return (
    <div data-testid="ledger-rep-openings">
      <LoadStatus loader={loader} what="期首と締め" />
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      {o && (
        <>
          <section className="books-report" aria-labelledby="rep-openings-head">
            <h3 id="rep-openings-head">期首（口座の起点の残高）</h3>
            <p className="ledger-rep-note">口座ごとに、ある日の始まりの残高を 1 つ入れます。その口座の取引は、この日より前の日付では入れられません。現金・預金の口座ごとに、通帳や金庫の残高と合わせてください。</p>
            {o.accounts.length === 0 ? (
              <p className="hint">口座（現金・預金）の科目がまだありません。「科目と設定」で口座の印を付けた科目を足してください。</p>
            ) : (
              <ul className="ledger-rep-openings">
                {o.accounts.map((a) => (
                  <li key={a.accountId} data-testid={`ledger-rep-opening-${a.accountId}`}>
                    <div className="ledger-rep-opening-head">
                      <div>
                        <strong>{a.active ? a.title : `${a.title}（使わない設定）`}</strong>
                        {a.onDate === null ? (
                          <span className="ledger-rep-sub">期首はまだありません（最初の取引の前は 0 円として数えます）。</span>
                        ) : (
                          <span>
                            {`${a.onDate} の始まり `}
                            <strong data-testid="ledger-rep-opening-amount">{money(a.amountYen ?? 0)}</strong>
                          </span>
                        )}
                        <span className="ledger-rep-sub">
                          {a.firstTxDate ? `最初の取引：${a.firstTxDate}` : 'まだ取引はありません'}
                          {a.updatedAt && a.updatedByName && `・最後に直した人：${a.updatedByName}（${fmtDate(a.updatedAt)}）`}
                        </span>
                      </div>
                      {me.canEdit && editing !== a.accountId && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            setNotice(null);
                            setClosing(false);
                            setEditing(a.accountId);
                          }}
                          data-testid="ledger-rep-opening-edit"
                        >
                          {a.onDate === null ? '期首を入れる' : '直す'}
                        </button>
                      )}
                    </div>
                    {editing === a.accountId && (
                      <OpeningForm
                        account={a}
                        year={year}
                        startMonth={me.fiscalStartMonth}
                        onCancel={() => setEditing(null)}
                        onSaved={(next) => saved(next, `${a.title} の期首を保存しました。`)}
                        onConflict={reload}
                      />
                    )}
                    <Changes items={a.history} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="books-report" aria-labelledby="rep-closed-head">
            <h3 id="rep-closed-head">締めの日</h3>
            <div className="ledger-rep-closing" data-testid="ledger-rep-closed">
              {o.closedThrough ? (
                <p>
                  <strong data-testid="ledger-rep-closed-through">{`${o.closedThrough} まで締めています。`}</strong>
                  この日までの日付か発生日を持つ取引・未収・未払と期首は、作る・直す・取り消すができません。直すときは締めを外してから直し、もう一度締めます。
                </p>
              ) : (
                <p data-testid="ledger-rep-closed-through">締めていません。年度の決算が終わったら、その年度の最後の日まで締めると、数字があとで変わらなくなります。</p>
              )}
              {me.canEdit && !closing && (
                <div>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setNotice(null);
                      setEditing(null);
                      setClosing(true);
                    }}
                    data-testid="ledger-rep-closed-edit"
                  >
                    締めの日を変える
                  </button>
                </div>
              )}
              {closing && <ClosingForm current={o.closedThrough} suggested={fiscalRange(year - 1, me.fiscalStartMonth).to} onCancel={() => setClosing(false)} onSaved={(next, text) => saved(next, text)} onConflict={reload} />}
              <Changes items={o.closedHistory} testId="ledger-rep-closed-history" />
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function OpeningForm({ account, year, startMonth, onCancel, onSaved, onConflict }: { account: OpeningView; year: number; startMonth: number; onCancel: () => void; onSaved: (next: LedgerOpenings) => void; onConflict: () => void }) {
  const first = fiscalRange(year, startMonth).from;
  const [onDate, setOnDate] = useState(account.onDate ?? (account.firstTxDate && account.firstTxDate < first ? account.firstTxDate : first));
  const [amount, setAmount] = useState(account.amountYen === null ? '' : String(account.amountYen));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null; conflict: boolean } | null>(null);
  const changing = account.version > 0;
  const save = async () => {
    if (busy) return;
    const amountYen = parseSignedYen(amount);
    if (amountYen === null) {
      setError({ message: '残高は円の整数で入れてください（例：120000。マイナスは先頭に −）。', field: 'amountYen', conflict: false });
      return;
    }
    if (changing && reason.trim() === '') {
      setError({ message: '直す理由を書いてください（あとで変更の記録に残ります）。', field: 'reason', conflict: false });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await api<LedgerOpenings>('PUT', `/api/books/ledger/openings/${encodeURIComponent(account.accountId)}`, { expectedVersion: account.version, onDate, amountYen, reason });
      onSaved(next);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, field: f.field, conflict: f.conflict });
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (field: string) =>
    error && error.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  return (
    <form
      className="pay-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="ledger-rep-opening-form"
    >
      <label>
        期首の日（この日の始まりの残高）
        <input type="date" value={onDate} onChange={(e) => setOnDate(e.target.value)} required data-testid="ledger-rep-opening-date" />
        <span className="hint">{account.firstTxDate ? `この口座の最初の取引は ${account.firstTxDate} です。その日か、それより前の日にしてください。` : 'ふつうは年度の初めの日です。'}</span>
      </label>
      {fieldError('onDate')}
      <label>
        残高（円）
        <input type="text" inputMode="numeric" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="例：120000" data-testid="ledger-rep-opening-yen" />
      </label>
      {fieldError('amountYen')}
      <label>
        {changing ? '直す理由（必須）' : '理由（はじめて入れるときは空でよい）'}
        <input type="text" autoComplete="off" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} data-testid="ledger-rep-opening-reason" />
      </label>
      {fieldError('reason')}
      {error && !['onDate', 'amountYen', 'reason'].includes(error.field ?? '') && (
        <div className="status error" role="alert">
          {error.message}
          {error.conflict && (
            <button type="button" className="secondary" onClick={onConflict}>
              読み込み直す
            </button>
          )}
        </div>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="ledger-rep-opening-save">
          {busy ? '保存しています…' : '期首を保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          やめる
        </button>
      </div>
    </form>
  );
}

function ClosingForm({ current, suggested, onCancel, onSaved, onConflict }: { current: string | null; suggested: string; onCancel: () => void; onSaved: (next: LedgerOpenings, text: string) => void; onConflict: () => void }) {
  const [through, setThrough] = useState(current ?? suggested);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);
  const send = async (closedThrough: string | null) => {
    if (busy) return;
    if (reason.trim() === '') {
      setError({ message: '理由を書いてください（あとで変更の記録に残ります）。', conflict: false });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await api<LedgerOpenings>('PUT', '/api/books/ledger/closed-through', { closedThrough, expected: current, reason });
      onSaved(next, closedThrough === null ? '締めを外しました。' : `${closedThrough} まで締めました。`);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, conflict: f.conflict });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="pay-form"
      onSubmit={(e) => {
        e.preventDefault();
        void send(through);
      }}
      data-testid="ledger-rep-closed-form"
    >
      <label>
        締めの日（この日まで締める）
        <input type="date" value={through} onChange={(e) => setThrough(e.target.value)} required data-testid="ledger-rep-closed-date" />
      </label>
      <label>
        理由（必須）
        <input type="text" autoComplete="off" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="例：2026年度の決算が終わったため" data-testid="ledger-rep-closed-reason" />
      </label>
      {error && (
        <div className="status error" role="alert">
          {error.message}
          {error.conflict && (
            <button type="button" className="secondary" onClick={onConflict}>
              読み込み直す
            </button>
          )}
        </div>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="ledger-rep-closed-save">
          {busy ? '保存しています…' : `${through} まで締める`}
        </button>
        {current && (
          <button type="button" className="secondary" disabled={busy} onClick={() => void send(null)} data-testid="ledger-rep-closed-open">
            締めを外す
          </button>
        )}
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          やめる
        </button>
      </div>
    </form>
  );
}
