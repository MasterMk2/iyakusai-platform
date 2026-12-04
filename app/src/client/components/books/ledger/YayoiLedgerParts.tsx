import { useCallback, useState, type Ref } from 'react';
import { yen, type AccountView } from '../../../../shared/books';
import { BRIDGE_ROLES, type BridgeRole, type YayoiBridgeSettings, type YayoiLedgerExportView, type YayoiLedgerFixView } from '../../../../shared/books-yayoi';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';

// The parts of 弥生 after the switch (版 '2', P1y-4) under the export: what 弥生 is to fix by hand (弥生で手で直す),
// the bridge accounts (つなぎの科目) and the files written before. Each write is followed by a new read of the plan
// (the parent's onFixed・onSaved); a 409 says the screen is old, and the plan is read again (onStale).

/** What 弥生 has that changed here since: each fixed in 弥生 by hand, then marked so (shown again if it changes again). */
export function YayoiFixList({ items, onFixed, onStale }: { items: YayoiLedgerFixView[]; onFixed: () => void; onStale: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (items.length === 0 && !error) return null;

  const fixed = async (f: YayoiLedgerFixView) => {
    if (busy) return;
    const key = `${f.subject}:${f.subjectId}`;
    setBusy(key);
    setError(null);
    try {
      await api('POST', '/api/books/ledger/yayoi/fixed', { subject: f.subject, subjectId: f.subjectId, digest: f.digest });
      onFixed();
    } catch (err) {
      const failure = failureOf(err);
      setError(failure.message);
      if (failure.conflict) onStale();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="books-changed yl-fixes" data-testid="yayoi-ledger-fixes">
      <h4>弥生で手で直す（{items.length} 件）</h4>
      <p className="hint">弥生にあるものが、帳簿であとから変わりました。二重にならないよう、もう一度は書き出しません。弥生の同じ仕訳（摘要の末尾に番号があります）を直してから「弥生で直した」を押してください。直したあとでまた変わると、また出ます。</p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <ul className="pay-plan">
        {items.map((f) => {
          const key = `${f.subject}:${f.subjectId}`;
          return (
            <li key={key} data-testid="yayoi-ledger-fix" data-subject-id={f.subjectId}>
              <span className="pay-plan-head">
                <span>
                  <strong>{f.label}</strong> · {f.date} · {yen(f.amountYen)}
                </span>
              </span>
              <span>{f.why}</span>
              <span className="actions">
                <button type="button" className="secondary" disabled={busy !== null} onClick={() => void fixed(f)} data-testid="yayoi-ledger-fixed">
                  {busy === key ? '記録しています…' : '弥生で直した'}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The accounts that can bridge: a 資産 or 負債 that is not a money account (the server checks it again). */
const canBridge = (a: AccountView) => !a.money && (a.kind === 'asset' || a.kind === 'liability');

/**
 * The bridge accounts (つなぎの科目): one choice a kind, the default being the account of the kind's name. Opened by
 * the parent when an export waits for one; the accounts are read when it is opened.
 */
export function YayoiBridgesForm({
  ref,
  settings,
  missingRoles,
  open,
  onToggle,
  onSaved,
  onStale,
}: {
  ref?: Ref<HTMLDetailsElement>;
  settings: YayoiBridgeSettings;
  missingRoles: BridgeRole[];
  open: boolean;
  onToggle: (open: boolean) => void;
  onSaved: () => void;
  onStale: () => void;
}) {
  const saved = (role: BridgeRole) => settings.bridges.find((b) => b.role === role)?.chosenId ?? '';
  const fromSettings = () => Object.fromEntries(BRIDGE_ROLES.map((r) => [r, saved(r)])) as Record<BridgeRole, string>;
  const [chosen, setChosen] = useState<Record<BridgeRole, string>>(fromSettings);
  // The settings read again (after a save here, or someone else's): the choices start again from what is kept.
  const [seen, setSeen] = useState(settings.version);
  if (seen !== settings.version) {
    setSeen(settings.version);
    setChosen(fromSettings());
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; role: BridgeRole | null } | null>(null);
  /** The version a save here made: the form waits for the plan read again with it, then says it was saved. */
  const [savedVersion, setSavedVersion] = useState<number | null>(null);
  const waiting = savedVersion !== null && settings.version < savedVersion;
  const loadAccounts = useCallback(
    (signal: AbortSignal) => (open ? api<{ accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal) : Promise.resolve(null)),
    [open],
  );
  const accounts = useLoader(loadAccounts);
  const changed = BRIDGE_ROLES.some((r) => chosen[r] !== saved(r));

  const save = async () => {
    if (busy || waiting || !changed) return;
    setBusy(true);
    setError(null);
    setSavedVersion(null);
    try {
      const res = await api<YayoiBridgeSettings>('PUT', '/api/books/ledger/yayoi/bridges', {
        expectedVersion: settings.version,
        accounts: Object.fromEntries(BRIDGE_ROLES.map((r) => [r, chosen[r] || null])),
      });
      setSavedVersion(res.version);
      onSaved();
    } catch (err) {
      const f = failureOf(err);
      const role = BRIDGE_ROLES.find((r) => f.field === `accounts.${r}`) ?? null;
      setError({ message: f.message, role });
      if (f.conflict) onStale();
    } finally {
      setBusy(false);
    }
  };

  const list = accounts.data?.accounts ?? [];
  return (
    <details ref={ref} className="books-more yl-bridges-box" open={open} onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)} data-testid="yayoi-ledger-bridges">
      <summary>弥生への書き出しで使う科目（つなぎの科目）</summary>
      {open && (
        <div className="yl-bridges">
          <p className="hint">発生日と日付が違う取引を 2 本に分けるとき、間に入れる科目です。既定のままなら、その名前の科目を使います（立替の返金は、立替精算の設定の立替金の科目を先に使います）。口座でない資産・負債の科目から選べます。</p>
          <LoadStatus loader={accounts} what="科目" compact />
          {savedVersion !== null && !waiting && !changed && (
            <p className="status ok" role="status">
              保存しました。
            </p>
          )}
          {error && error.role === null && (
            <p className="status error" role="alert">
              {error.message}
            </p>
          )}
          {settings.bridges.map((b) => {
            const id = `yl-bridge-${b.role}`;
            const current = list.find((a) => a.id === chosen[b.role]);
            // An account chosen before and no longer able to bridge (turned off, changed kind) stays listed as chosen.
            const options = list.filter((a) => (a.active && canBridge(a)) || a.id === chosen[b.role]);
            const lacking = missingRoles.includes(b.role);
            return (
              <div key={b.role} className="yl-bridge" data-testid={`yayoi-ledger-bridge-${b.role}`}>
                <label htmlFor={id}>{b.label}</label>
                <select
                  id={id}
                  value={chosen[b.role]}
                  disabled={busy || waiting || !accounts.data}
                  aria-invalid={error?.role === b.role || lacking ? true : undefined}
                  aria-describedby={`${id}-now`}
                  onChange={(e) => {
                    setChosen((c) => ({ ...c, [b.role]: e.target.value }));
                    setSavedVersion(null);
                  }}
                >
                  <option value="">既定（{b.defaultName}）</option>
                  {chosen[b.role] && !current && <option value={chosen[b.role]}>{b.usedId === chosen[b.role] && b.usedTitle ? b.usedTitle : '（選んだ科目）'}</option>}
                  {options.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.title}
                    </option>
                  ))}
                </select>
                <p className="hint" id={`${id}-now`}>
                  今使う科目：{b.usedTitle ?? <strong className="yl-warn">見つかりません（この種類の取引は書き出せません）</strong>}
                </p>
                {error?.role === b.role && (
                  <p className="status error" role="alert">
                    {error.message}
                  </p>
                )}
              </div>
            );
          })}
          <div className="actions">
            <button type="button" disabled={busy || waiting || !changed} onClick={() => void save()} data-testid="yayoi-ledger-bridges-save">
              {busy || waiting ? '保存しています…' : changed ? '保存する' : '変えた科目はありません'}
            </button>
          </div>
          {settings.updatedAt && (
            <p className="hint">
              最後に変えた人：{settings.updatedByName ?? '（不明）'}・{fmtDate(settings.updatedAt)}
            </p>
          )}
        </div>
      )}
    </details>
  );
}

/** The files written after the switch (newest first; the server keeps the last 20 listed): each can be saved again. */
export function YayoiExportList({ exports }: { exports: YayoiLedgerExportView[] }) {
  if (exports.length === 0) return null;
  return (
    <details className="books-more" data-testid="yayoi-ledger-exports">
      <summary>これまでの書き出し（新しい順に {exports.length} 回）</summary>
      <ul className="pay-plan">
        {exports.map((x) => (
          <li key={x.id} data-testid="yayoi-ledger-export-row">
            <span className="pay-plan-head">
              <span>
                {fmtDate(x.at)} · {x.actorName} · {x.fiscalYear}年度 · {x.journals} 本{x.from ? `（${x.from}〜${x.to ?? x.from}）` : ''}
              </span>
              <a className="link-button pay-link yl-link" href={`/api/books/ledger/yayoi/exports/${encodeURIComponent(x.id)}`} download data-testid="yayoi-ledger-save-again">
                もう一度保存
              </a>
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
