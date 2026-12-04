import { useCallback, useState, type FormEvent } from 'react';
import { yen } from '../../../../shared/books';
import { CASH_DENOMINATIONS, CASH_LIMITS, type CashBalance, type CashCountView, type CashScreen } from '../../../../shared/books-cash';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf, newClientToken, type Failure } from '../common';
import { WitnessSelect } from './cashParts';

// 実査: counting the safe. The pieces of each note and coin add up here; the book's balance of the account at the end
// of the day comes from the server (ledger/read.ts moneyBalance, the same figure as the 出納帳), and the difference is
// shown before the count is kept, so its reason can be written at once. A count is never changed or deleted (a wrong
// one is counted again).

const diffWords = (d: number) => (d === 0 ? '差はありません' : d > 0 ? `現金が帳簿より ${yen(d)} 多い` : `現金が帳簿より ${yen(-d)} 少ない`);

export function CashCount({ screen, onChanged }: { screen: CashScreen; onChanged: () => void }) {
  const accounts = screen.cashAccounts;
  const [accountId, setAccountId] = useState(accounts.find((a) => a.active)?.accountId ?? accounts[0]?.accountId ?? '');
  const [countedOn, setCountedOn] = useState(screen.today);
  const [last, setLast] = useState<CashCountView | null>(null);

  if (accounts.length === 0) return <p className="status warning">現金の口座がありません。「設定」で現金の口座を選んでください。</p>;

  return (
    <div className="cash-pane" data-testid="cash-count">
      {screen.me.canEdit ? (
        <CountForm screen={screen} accountId={accountId} onAccount={setAccountId} countedOn={countedOn} onCountedOn={setCountedOn} onSaved={(c) => {
          setLast(c);
          onChanged();
        }} />
      ) : (
        <p className="hint">実査を記録するには「会計の確定」の権限が要ります。これまでの記録は下で見られます。</p>
      )}
      {last && (
        <p className={`status ${last.differenceYen === 0 ? 'ok' : 'warning'}`} role="status" data-testid="cash-count-result">
          {`${last.countedOn} の実査を記録しました。数えた額 ${yen(last.countedYen)}・帳簿 ${yen(last.bookYen)}・${diffWords(last.differenceYen)}。`}
        </p>
      )}
      <section className="cash-block" aria-labelledby="cash-counts-head">
        <h3 id="cash-counts-head">{`${screen.fiscalYear}年度の実査`}</h3>
        {screen.counts.length === 0 ? (
          <p className="hint">まだ記録がありません。</p>
        ) : (
          <ul className="cash-list" data-testid="cash-count-list">
            {screen.counts.map((c) => (
              <li key={c.id} className="cash-row" data-testid="cash-count-row">
                <div className="cash-row-main">
                  <div className="cash-row-what">
                    <span className="cash-row-head">
                      <span>{c.countedOn}</span>
                      <span>{c.accountTitle}</span>
                      <span className={`pay-badge ${c.differenceYen === 0 ? 'paid' : 'partial'}`}>{c.differenceYen === 0 ? '一致' : '差あり'}</span>
                    </span>
                    <strong className="cash-row-title">{`数えた額 ${yen(c.countedYen)}・帳簿 ${yen(c.bookYen)}`}</strong>
                    {c.differenceYen !== 0 && <span className="cash-sub">{`${diffWords(c.differenceYen)}：${c.reason}`}</span>}
                    <span className="cash-sub">
                      {`数えた人 ${c.countedByName}`}
                      {c.witnessName && `・立ち会った人 ${c.witnessName}`}
                      {`・記録 ${fmtDate(c.createdAt)}`}
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function CountForm({
  screen,
  accountId,
  onAccount,
  countedOn,
  onCountedOn,
  onSaved,
}: {
  screen: CashScreen;
  accountId: string;
  onAccount: (id: string) => void;
  countedOn: string;
  onCountedOn: (day: string) => void;
  onSaved: (c: CashCountView) => void;
}) {
  const [pieces, setPieces] = useState<Record<string, string>>({});
  const [witnessId, setWitnessId] = useState('');
  const [reason, setReason] = useState('');
  const [token, setToken] = useState(newClientToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [refresh, setRefresh] = useState(0);
  const loadBalance = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<CashBalance>('GET', `/api/books/ledger/cash/balance?accountId=${encodeURIComponent(accountId)}&date=${encodeURIComponent(countedOn)}`, undefined, signal);
    },
    [accountId, countedOn, refresh],
  );
  const balance = useLoader(loadBalance);

  const counts = CASH_DENOMINATIONS.map((face) => {
    const t = (pieces[String(face)] ?? '').normalize('NFKC').trim();
    return { face, n: t === '' ? 0 : /^\d+$/.test(t) && Number(t) <= CASH_LIMITS.pieces ? Number(t) : NaN };
  });
  const bad = counts.some((c) => Number.isNaN(c.n));
  const sum = counts.reduce((s, c) => s + (Number.isNaN(c.n) ? 0 : c.face * c.n), 0);
  const book = balance.data && balance.dataIsCurrent ? balance.data : null;
  const diff = book ? sum - book.bookYen : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (bad) {
      setError({ message: `枚数は 0 から ${CASH_LIMITS.pieces.toLocaleString('ja-JP')} までの数字で入れてください（無い金種は空のままで構いません）。`, field: 'denominations', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const denominations = Object.fromEntries(counts.filter((c) => c.n > 0).map((c) => [String(c.face), c.n]));
      const res = await api<{ count: CashCountView }>('POST', '/api/books/ledger/cash/counts', { clientToken: token, count: { accountId, countedOn, denominations, witnessId: witnessId || null, reason } });
      setPieces({});
      setReason('');
      setWitnessId('');
      setToken(newClientToken());
      onSaved(res.count);
    } catch (err) {
      setError(failureOf(err));
      // The book may have moved since it was read (a movement put in meanwhile): read it again.
      setRefresh((n) => n + 1);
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
    <form className="pay-form cash-form" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="cash-count-head" data-testid="cash-count-form">
      <h3 id="cash-count-head">金庫を数える（実査）</h3>
      {screen.cashAccounts.length > 1 && (
        <label>
          数える口座
          <select value={accountId} onChange={(e) => onAccount(e.target.value)} data-testid="cash-count-account">
            {screen.cashAccounts.map((a) => (
              <option key={a.accountId} value={a.accountId}>
                {a.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {fieldError('accountId')}
      <label>
        数えた日
        <input type="date" value={countedOn} max={screen.today} onChange={(e) => onCountedOn(e.target.value)} aria-invalid={error?.field === 'countedOn'} data-testid="cash-count-date" />
      </label>
      {fieldError('countedOn')}
      <fieldset className="cash-pieces" aria-describedby="cash-count-sum">
        <legend>金種ごとの枚数</legend>
        {counts.map((c) => (
          <label key={c.face} className="cash-piece">
            <span className="cash-piece-face">{`${c.face.toLocaleString('ja-JP')}円`}</span>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={pieces[String(c.face)] ?? ''}
              onChange={(e) => setPieces((p) => ({ ...p, [String(c.face)]: e.target.value }))}
              aria-invalid={Number.isNaN(c.n)}
              aria-label={`${c.face.toLocaleString('ja-JP')}円の枚数`}
              data-testid={`cash-piece-${c.face}`}
            />
            <span className="cash-piece-sum">{Number.isNaN(c.n) ? '—' : yen(c.face * c.n)}</span>
          </label>
        ))}
      </fieldset>
      {fieldError('denominations')}
      <dl className="cash-figures" id="cash-count-sum" aria-live="polite">
        <dt>数えた合計</dt>
        <dd data-testid="cash-count-sum">{yen(sum)}</dd>
        <dt>{`帳簿の残高（${countedOn} の終わり）`}</dt>
        <dd data-testid="cash-count-book">{book ? yen(book.bookYen) : '…'}</dd>
        <dt>差</dt>
        <dd data-testid="cash-count-diff" className={diff === null ? '' : diff === 0 ? 'cash-ok' : 'cash-warn'}>
          {diff === null ? '…' : diffWords(diff)}
        </dd>
      </dl>
      {!book && <LoadStatus loader={balance} what="帳簿の残高" compact />}
      {book && book.pendingCount > 0 && <p className="hint">{`この日までの出し入れのうち ${book.pendingCount} 件は確認待ちです（帳簿の残高には入っています）。`}</p>}
      <label>
        差の理由{diff !== null && diff !== 0 ? <span className="cash-required">（必須）</span> : <span className="hint cash-optional">（差があるとき）</span>}
        <input type="text" value={reason} maxLength={CASH_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} data-testid="cash-count-reason" />
        <span className="hint">記帳し忘れた出し入れが無いか、まず「出し入れ」と「出納帳」を確かめてください。分からなければ「原因不明」と書き、あとで直します。</span>
      </label>
      {fieldError('reason')}
      <WitnessSelect people={screen.witnesses} meId={screen.me.id} value={witnessId} onChange={setWitnessId} required={false} invalid={error?.field === 'witnessId'} testId="cash-count-witness" />
      {fieldError('witnessId')}
      {error && (error.field === null || !['accountId', 'countedOn', 'denominations', 'reason', 'witnessId'].includes(error.field)) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <p className="hint">数えた人（あなた）と記録の日時は自動で残ります。記録は直したり消したりできません（間違えたら数え直して記録します）。</p>
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-count-submit">
          {busy ? '記録しています…' : '実査を記録する'}
        </button>
      </div>
    </form>
  );
}
