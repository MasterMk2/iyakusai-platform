import { useCallback, useMemo, useRef, useState } from 'react';
import { yen } from '../../../../shared/books';
import type { YayoiLedgerEntryView, YayoiLedgerExportResponse, YayoiLedgerPlan } from '../../../../shared/books-yayoi';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf, YearSelect } from '../common';
import { YayoiLedgerImport } from './YayoiLedgerImport';
import { YayoiOpeningsCheckSection } from './YayoiLedgerImportParts';
import { YayoiBridgesForm, YayoiExportList, YayoiFixList } from './YayoiLedgerParts';
import './yayoi-ledger.css';

// 弥生 after the switch to the single-entry book (版 '2', P1y-4, 2026-12-04), at the same place as before
// (#/books/yayoi, 会計の確定). Most used first: the preview of the year's export (how many 弥生 journals, which
// transactions go in two, what stops it) and the export with its file; then what 弥生 is to fix by hand; then the bridge
// accounts (つなぎの科目) and the files written before. One read (GET …/plan) feeds the whole screen; every write
// reads it again (the bridges change the plan's hash). Under it, the import from 弥生 (YayoiLedgerImport.tsx: its own
// reads; an import reads the plan again, since what was imported is not written back) and 弥生's opening balances
// compared with the book (YayoiLedgerImportParts.tsx). 借方・貸方 appear on 弥生's journal lines only, as 弥生 shows them. The design:
// _目録/設計/会計機能の拡張_20261203/P1y_弥生との往復の形_v1.md §4 (the committee's drive).

/** The transactions shown at first in the preview's list (then by this many more). */
const PAGE = 50;

interface TxGroup {
  txId: string;
  number: string;
  memo: string;
  pieces: YayoiLedgerEntryView[];
}

/** How a transaction goes to 弥生 in this export, in words. */
function shapeOf(g: TxGroup): { text: string; split: boolean; half: boolean } {
  const kinds = new Set(g.pieces.map((p) => p.piece));
  if (kinds.has('accrual') && kinds.has('payment')) return { text: '2 本（発生と決済）', split: true, half: false };
  if (kinds.has('accrual')) return { text: '発生の 1 本だけ', split: false, half: true };
  if (kinds.has('payment')) return { text: '決済の 1 本だけ', split: false, half: true };
  return { text: '1 本', split: false, half: false };
}

const PIECE_WORDS: Record<YayoiLedgerEntryView['piece'], string> = { both: '1 本', whole: '1 本', accrual: '発生', payment: '決済' };

export function YayoiLedgerSection({ year, onYear, onChanged }: { year: number; onYear: (year: number) => void; onChanged: () => void }) {
  const [to, setTo] = useState('');
  const [refresh, setRefresh] = useState(0);
  const loadPlan = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      const q = new URLSearchParams({ fiscalYear: String(year) });
      if (to) q.set('to', to);
      return api<YayoiLedgerPlan>('GET', `/api/books/ledger/yayoi/plan?${q.toString()}`, undefined, signal);
    },
    [year, to, refresh],
  );
  const plan = useLoader(loadPlan);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState<{ id: string; count: number; fiscalYear: number } | null>(null);
  const [shownTx, setShownTx] = useState(PAGE);
  const [bridgesOpen, setBridgesOpen] = useState(false);
  const bridgesRef = useRef<HTMLDetailsElement>(null);
  /** After a write: the plan (and the counts on the switch) are read again. */
  const reload = useCallback(() => {
    setRefresh((n) => n + 1);
    onChanged();
  }, [onChanged]);

  const p = plan.data;
  const groups = useMemo(() => {
    const byTx = new Map<string, TxGroup>();
    for (const e of p?.entries ?? []) {
      let g = byTx.get(e.txId);
      if (!g) byTx.set(e.txId, (g = { txId: e.txId, number: e.number, memo: e.memo, pieces: [] }));
      g.pieces.push(e);
    }
    return [...byTx.values()];
  }, [p]);
  const split = groups.filter((g) => shapeOf(g).split).length;
  const half = groups.filter((g) => shapeOf(g).half).length;
  const missing = p?.missingBridges ?? [];
  const unencodable = p?.unencodable ?? [];
  // A bridge account missing stops the export: the settings open where they can be chosen (each time it starts).
  const [seenMissing, setSeenMissing] = useState(0);
  if (missing.length !== seenMissing) {
    setSeenMissing(missing.length);
    if (missing.length > 0 && seenMissing === 0) setBridgesOpen(true);
  }

  const openBridges = () => {
    setBridgesOpen(true);
    requestAnimationFrame(() => {
      bridgesRef.current?.scrollIntoView({ block: 'start' });
      bridgesRef.current?.querySelector('select')?.focus();
    });
  };

  const exportNow = async () => {
    if (busy || !p || plan.loading) return;
    setBusy(true);
    setError(null);
    try {
      // The preview's own year and day go with its hash: what was looked at is what is written (409 otherwise).
      const res = await api<YayoiLedgerExportResponse>('POST', '/api/books/ledger/yayoi/export', { fiscalYear: p.fiscalYear, to: p.to, planHash: p.planHash });
      setExported({ id: res.exportId, count: res.count, fiscalYear: p.fiscalYear });
      reload();
    } catch (err) {
      const f = failureOf(err);
      setError(f.message);
      if (f.conflict) setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  const blocked = missing.length > 0 ? '書き出す前に、上の「つなぎの科目を選ぶ」から科目を選んでください。' : unencodable.length > 0 ? '書き出す前に、上に出ている弥生が読めない文字を、帳簿で直してください。' : null;
  const canExport = !!p && !busy && !plan.loading && p.count > 0 && blocked === null;

  return (
    <div className="pay-view yl" data-testid="yayoi-ledger">
      <div className="pay-head">
        <div className="pane-title">
          <h2>弥生会計連携</h2>
          <span className="pane-sub">帳簿と弥生会計のあいだで、仕訳を書き出す・取り込む</span>
        </div>
        <div className="actions">
          <YearSelect
            year={year}
            onChange={(y) => {
              onYear(y);
              setExported(null);
              setError(null);
              setShownTx(PAGE);
            }}
          />
        </div>
      </div>

      <section className="books-report" aria-labelledby="yl-out">
        <h3 id="yl-out">弥生へ書き出す</h3>
        <p className="hint">帳簿の取引を、弥生会計の「弥生インポート形式」のファイルにします。弥生会計の仕訳のインポートで読み込んでください。弥生にもうある半分（弥生から来たもの・前に書き出したもの）は書かず、一度書き出したものは次から出ません。</p>
        <p className="hint">発生日と日付が違う取引は 2 本にします。発生日に「科目／つなぎの科目」、日付に「つなぎの科目／口座」です。年度と日付は、弥生に入る仕訳の日付で選びます。</p>
        <label className="books-inline-field">
          この日までの仕訳
          <input
            type="date"
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
              setShownTx(PAGE);
            }}
            data-testid="yayoi-ledger-to"
          />
        </label>
        {to && (
          <button type="button" className="link-button pay-link yl-inline" onClick={() => setTo('')}>
            日付で区切らない
          </button>
        )}
        <LoadStatus loader={plan} what="書き出す仕訳" />
        {p && (
          <>
            {exported && (
              <p className="status ok yl-done" role="status" data-testid="yayoi-ledger-done">
                <span>
                  {exported.fiscalYear}年度の仕訳 {exported.count} 本を書き出しました。ファイルを保存して、弥生会計で読み込んでください。
                </span>
                <a className="button" href={`/api/books/ledger/yayoi/exports/${encodeURIComponent(exported.id)}`} download data-testid="yayoi-ledger-download">
                  ファイルを保存する
                </a>
              </p>
            )}
            {missing.length > 0 && (
              <div className="status error" role="alert" data-testid="yayoi-ledger-missing">
                <p>つなぎの科目が決まらない仕訳が {missing.length} 本あるため、書き出せません。間に入れる科目を選んでください。</p>
                <ul>
                  {missing.slice(0, 10).map((m) => (
                    <li key={`${m.txId}:${m.piece}`}>
                      {m.number}（{PIECE_WORDS[m.piece]}・{m.date}）：「{m.roleLabel}」の科目がありません
                    </li>
                  ))}
                  {missing.length > 10 && <li>ほか {missing.length - 10} 本</li>}
                </ul>
                <button type="button" className="secondary" onClick={openBridges} data-testid="yayoi-ledger-choose-bridges">
                  つなぎの科目を選ぶ
                </button>
              </div>
            )}
            {unencodable.length > 0 && (
              <div className="status error" role="alert" data-testid="yayoi-ledger-unencodable">
                <p>弥生が読めない文字があります。帳簿で取引を直してから書き出してください。</p>
                <ul>
                  {unencodable.map((u, i) => (
                    <li key={i}>
                      {u.number} の{u.field}「{u.chars}」
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="books-export" data-testid="yayoi-ledger-summary">
              {p.count === 0 ? (
                <p>{p.fiscalYear}年度で、弥生にまだ無い仕訳はありません（書き出し済みか、弥生から来たものです）。</p>
              ) : (
                <>
                  <p>
                    {p.fiscalYear}年度{p.to ? `（${p.to} まで）` : ''}で、弥生にまだ無い仕訳 <strong>{p.count} 本</strong>（取引 {groups.length} 件）
                  </p>
                  <ul className="books-counts">
                    <li data-testid="yayoi-ledger-split">発生と決済の 2 本に分ける取引 {split} 件</li>
                    <li data-testid="yayoi-ledger-half">片方の半分だけを書く取引 {half} 件</li>
                  </ul>
                </>
              )}
              <div className="actions">
                <button type="button" disabled={!canExport} aria-describedby={blocked ? 'yl-blocked' : undefined} onClick={() => void exportNow()} data-testid="yayoi-ledger-export">
                  {busy ? '書き出しています…' : p.count === 0 ? '書き出す仕訳はありません' : `${p.count} 本を書き出す`}
                </button>
              </div>
              {blocked && p.count > 0 && (
                <p className="hint" id="yl-blocked">
                  {blocked}
                </p>
              )}
            </div>
            {error && (
              <p className="status error" role="alert" data-testid="yayoi-ledger-error">
                {error}
              </p>
            )}
            {groups.length > 0 && (
              // Open at first while the list is short; a long one waits to be opened (the button stays above it).
              <details className="books-more" open={groups.length <= 20 ? true : undefined} data-testid="yayoi-ledger-entries">
                <summary>
                  書く仕訳を見る（{p.count} 本・取引 {groups.length} 件）
                </summary>
                <p className="hint">左が借方、右が貸方です（弥生の仕訳の形）。「発生の 1 本だけ」「決済の 1 本だけ」の取引は、もう片方が弥生にあるか、ほかの年度・この日より後の日付に入ります。</p>
                <ul className="yl-txs">
                  {groups.slice(0, shownTx).map((g) => {
                    const shape = shapeOf(g);
                    return (
                      <li key={g.txId} className="yl-tx" data-testid="yayoi-ledger-tx" data-number={g.number}>
                        <span className="yl-tx-head">
                          <strong>{g.number}</strong>
                          <span className="pay-badge">{shape.text}</span>
                          <span className="yl-memo">{g.memo || '（摘要なし）'}</span>
                        </span>
                        <ul className="yl-lines">
                          {g.pieces.map((e) => (
                            <li key={e.piece} className="yl-line" data-testid="yayoi-ledger-line" data-piece={e.piece}>
                              <span className="yl-piece">{e.piece === 'accrual' || e.piece === 'payment' ? PIECE_WORDS[e.piece] : ''}</span>
                              <span className="yl-date">{e.date}</span>
                              <span className="yl-accounts">
                                <AccountText title={e.debit} /> ／ <AccountText title={e.credit} />
                              </span>
                              <span className="num">{yen(e.amountYen)}</span>
                            </li>
                          ))}
                        </ul>
                      </li>
                    );
                  })}
                </ul>
                {groups.length > shownTx && (
                  <button type="button" className="secondary" onClick={() => setShownTx((n) => n + PAGE)} data-testid="yayoi-ledger-more">
                    さらに表示（あと {groups.length - shownTx} 件）
                  </button>
                )}
              </details>
            )}
            <YayoiFixList items={p.toFix} onFixed={reload} onStale={() => setRefresh((n) => n + 1)} />
            <YayoiBridgesForm
              ref={bridgesRef}
              settings={p.bridges}
              missingRoles={[...new Set(missing.map((m) => m.role))]}
              open={bridgesOpen}
              onToggle={setBridgesOpen}
              onSaved={reload}
              onStale={() => setRefresh((n) => n + 1)}
            />
            <YayoiExportList exports={p.exports} />
          </>
        )}
      </section>

      <YayoiLedgerImport onImported={reload} />
      <YayoiOpeningsCheckSection />
    </div>
  );
}

/** The words the server puts for a bridge account not found yet (yayoi-ledger/routes.ts). */
const BRIDGE_UNSET = '（つなぎの科目が未設定）';

/** An account as 弥生 gets it; the bridge account not found yet stands out (the export waits for it). */
function AccountText({ title }: { title: string }) {
  return title === BRIDGE_UNSET ? <strong className="yl-warn">{title}</strong> : <span>{title}</span>;
}
