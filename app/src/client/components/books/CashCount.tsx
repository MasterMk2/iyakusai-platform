import { useCallback, useState, type FormEvent } from 'react';
import { BOOKS_LIMITS, CASH_DENOMINATIONS, CASH_LIMITS, yen, type CashCountView } from '../../../shared/books';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { changeYen, failureOf, newClientToken, parseYen, todayInJapan } from './common';

// 実査 (2026-12-03): counting the safe against the cash book. The app is the cash book now (the chair's decision), so
// a count is entered where the book is read: the pieces of each note and coin (the total is added up here) or the total
// alone, who counted together, and the difference from the book's balance of that day. A difference is booked from
// here once its cause is known (雑収入・雑損失 or the entry that was missing).

export function CashCountPane({
  accountId,
  accountTitle,
  canEdit,
  onCounted,
  onBookDifference,
}: {
  accountId: string;
  accountTitle: string;
  canEdit: boolean;
  onCounted: () => void;
  onBookDifference: (count: CashCountView) => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ counts: CashCountView[] }>('GET', `/api/books/cash-counts?accountId=${encodeURIComponent(accountId)}`, undefined, signal);
    },
    [accountId, refresh],
  );
  const loader = useLoader(load);
  const [last, setLast] = useState<CashCountView | null>(null);

  return (
    <div className="books-pane" data-testid="cash-count-pane">
      <div className="pane-title">
        <h2>実査（{accountTitle}）</h2>
      </div>
      <p className="hint">金庫の現金を数えて、その日の帳簿の残高と照らします。数えた記録は直したり消したりできません（間違えたら数え直して記録します）。</p>
      {canEdit && (
        <CountForm
          key={refresh}
          accountId={accountId}
          onSaved={(count) => {
            setLast(count);
            setRefresh((n) => n + 1);
            onCounted();
          }}
        />
      )}
      {last && <CountResult count={last} canEdit={canEdit} onBookDifference={onBookDifference} />}
      <section className="pay-section" aria-label="これまでの実査">
        <h3>これまでの実査</h3>
        {!loader.data ? (
          <LoadStatus loader={loader} what="実査の記録" />
        ) : loader.data.counts.length === 0 ? (
          <p className="hint">まだ記録がありません。</p>
        ) : (
          <table className="books-table" data-testid="cash-count-list">
            <thead>
              <tr>
                <th scope="col">数えた日</th>
                <th scope="col" className="num">
                  数えた額
                </th>
                <th scope="col" className="num">
                  帳簿
                </th>
                <th scope="col" className="num">
                  差
                </th>
                <th scope="col">数えた人</th>
              </tr>
            </thead>
            <tbody>
              {loader.data.counts.map((c) => (
                <tr key={c.id}>
                  <th scope="row">{c.countedOn}</th>
                  <td className="num">{yen(c.countedYen)}</td>
                  <td className="num">{yen(c.bookYen)}</td>
                  <td className={`num ${c.differenceYen !== 0 ? 'books-over' : ''}`}>{c.differenceYen === 0 ? '0円' : changeYen(c.differenceYen)}</td>
                  <td>
                    {[c.createdByName, c.witnesses].filter(Boolean).join('・')}
                    {c.note && <span className="hint">（{c.note}）</span>}
                    <span className="sr-only">（記録 {fmtDate(c.createdAt)}）</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function CountResult({ count, canEdit, onBookDifference }: { count: CashCountView; canEdit: boolean; onBookDifference: (count: CashCountView) => void }) {
  const d = count.differenceYen;
  return (
    <div className={`status ${d === 0 ? 'ok' : 'warning'} books-count-result`} role="status" data-testid="cash-count-result">
      <p>
        {count.countedOn} の実査を記録しました。数えた額 {yen(count.countedYen)}・帳簿 {yen(count.bookYen)}・
        {d === 0 ? '差はありません。' : `差 ${changeYen(d)}（${d > 0 ? '現金が帳簿より多い' : '現金が帳簿より少ない'}）。`}
      </p>
      {d !== 0 && (
        <>
          <p className="hint">記帳し忘れた出し入れが無いか、まず帳簿を確かめてください。原因が分からないときは、差額を雑収入か雑損失として記帳します。</p>
          {canEdit && (
            <button type="button" className="secondary" onClick={() => onBookDifference(count)} data-testid="cash-count-book">
              差額を記帳する
            </button>
          )}
        </>
      )}
    </div>
  );
}

function CountForm({ accountId, onSaved }: { accountId: string; onSaved: (count: CashCountView) => void }) {
  const [countedOn, setCountedOn] = useState(todayInJapan());
  const [byPiece, setByPiece] = useState(true);
  const [pieces, setPieces] = useState<Record<string, string>>({});
  const [total, setTotal] = useState('');
  const [witnesses, setWitnesses] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [token] = useState(newClientToken);
  const counts = CASH_DENOMINATIONS.map((face) => {
    const t = (pieces[String(face)] ?? '').normalize('NFKC').trim();
    return { face, text: t, n: t === '' ? 0 : /^\d+$/.test(t) ? Number(t) : NaN };
  });
  const bad = counts.some((c) => Number.isNaN(c.n) || c.n > CASH_LIMITS.pieces);
  const sum = counts.reduce((s, c) => s + (Number.isNaN(c.n) ? 0 : c.face * c.n), 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    let count: Record<string, unknown>;
    if (byPiece) {
      if (bad) {
        setError({ message: '枚数は数字で入れてください（無い金種は空のままで構いません）。', field: 'denominations' });
        return;
      }
      count = { accountId, countedOn, denominations: Object.fromEntries(counts.map((c) => [String(c.face), c.n])), witnesses, note };
    } else {
      const v = total.trim() === '0' ? 0 : parseYen(total);
      if (v === null) {
        setError({ message: '数えた金額を数字で入れてください（例: 1325491）。', field: 'countedYen' });
        return;
      }
      count = { accountId, countedOn, countedYen: v, denominations: null, witnesses, note };
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ count: CashCountView }>('POST', '/api/books/cash-counts', { clientToken: token, count });
      onSaved(res.count);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, field: f.field });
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

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="cash-count-form">
      <label>
        数えた日
        <input type="date" value={countedOn} max={todayInJapan()} onChange={(e) => setCountedOn(e.target.value)} aria-invalid={error?.field === 'countedOn'} />
      </label>
      {fieldError('countedOn')}
      <fieldset className="books-forms">
        <legend>数え方</legend>
        <label className="books-form-choice">
          <input type="radio" name="count-way" checked={byPiece} onChange={() => setByPiece(true)} />
          <span>
            <strong>金種ごとに数える</strong>
            <span className="hint">お札・硬貨の枚数を入れると合計が出ます</span>
          </span>
        </label>
        <label className="books-form-choice">
          <input type="radio" name="count-way" checked={!byPiece} onChange={() => setByPiece(false)} data-testid="cash-count-total-way" />
          <span>
            <strong>合計だけ入れる</strong>
          </span>
        </label>
      </fieldset>
      {byPiece ? (
        <fieldset className="books-pieces" aria-describedby="cash-count-sum">
          <legend>枚数</legend>
          {counts.map((c) => (
            <label key={c.face} className="books-piece">
              <span>{c.face.toLocaleString('en-US')}円</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={pieces[String(c.face)] ?? ''}
                onChange={(e) => setPieces((p) => ({ ...p, [String(c.face)]: e.target.value }))}
                aria-invalid={Number.isNaN(c.n)}
                data-testid={`cash-piece-${c.face}`}
              />
              <span className="pay-amount books-piece-sum">{Number.isNaN(c.n) ? '—' : yen(c.face * c.n)}</span>
            </label>
          ))}
          <p id="cash-count-sum" className="books-pieces-total" data-testid="cash-count-sum">
            合計 <strong className="pay-amount">{yen(sum)}</strong>
          </p>
        </fieldset>
      ) : (
        <label>
          数えた金額（円）
          <input type="text" inputMode="numeric" autoComplete="off" value={total} onChange={(e) => setTotal(e.target.value)} aria-invalid={error?.field === 'countedYen'} data-testid="cash-count-total" />
        </label>
      )}
      {fieldError('denominations')}
      {fieldError('countedYen')}
      <label>
        一緒に数えた人
        <input type="text" value={witnesses} maxLength={CASH_LIMITS.witnesses} onChange={(e) => setWitnesses(e.target.value)} />
        <span className="hint">記録した人の名前は自動で残ります。立ち会った人がいれば書いてください。</span>
      </label>
      <label>
        メモ
        <input type="text" value={note} maxLength={BOOKS_LIMITS.note} onChange={(e) => setNote(e.target.value)} />
      </label>
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-count-submit">
          {busy ? '記録しています…' : '実査を記録する'}
        </button>
      </div>
    </form>
  );
}
