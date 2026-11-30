import { useCallback, useEffect, useState } from 'react';
import type { LoginEmailOutcome, LoginEmailResult, LoginEmailsResponse, LoginEmailsUpdateResponse } from '../../shared/api';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';

/** What a line of the roster will do (preview) and did (applied). */
const OUTCOME: Record<LoginEmailOutcome, { preview: string; applied: string; problem: boolean }> = {
  set: { preview: '登録する', applied: '登録しました', problem: false },
  cleared: { preview: '外す', applied: '外しました', problem: false },
  unchanged: { preview: '変更なし（同じアドレスが登録済み）', applied: '変更なし', problem: false },
  unknown_account: { preview: 'このログインIDの委員が見つかりません（利用登録が済んでいない人も含みます）', applied: '登録していません：委員が見つかりません', problem: true },
  invalid_email: { preview: 'メールアドレスの形が正しくありません', applied: '登録していません：アドレスの形が正しくありません', problem: true },
  taken: { preview: 'ほかの委員が使っているアドレスです', applied: '登録していません：ほかの委員が使っています', problem: true },
  duplicate_in_input: { preview: '同じ人か同じアドレスが前の行にあります', applied: '登録していません：前の行と重複しています', problem: true },
  protected: { preview: '権限設定者・マスター管理者のアドレスは、マスター管理者だけが変えられます', applied: '登録していません：マスター管理者だけが変えられます', problem: true },
};

/** Most lines one registration takes (the server's limit). */
const MAX_LINES = 500;

/**
 * One line of the pasted roster: the login ID (student ID or iy- ID) first, the address anywhere after it (a name
 * between them is fine). Separated by tabs, commas or spaces, as a spreadsheet copies them. Lines without an address
 * (a header, a blank line) are not lines to register.
 */
export function parseRoster(text: string): { entries: { loginId: string; email: string }[]; skipped: number } {
  const entries: { loginId: string; email: string }[] = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.normalize('NFKC').trim();
    if (!line) continue;
    const words = line.split(/[\t,，、\s]+/).filter(Boolean);
    const email = [...words].reverse().find((w) => w.includes('@'));
    if (!email || words[0]!.includes('@')) {
      skipped += 1;
      continue;
    }
    entries.push({ loginId: words[0]!, email });
  }
  return { entries, skipped };
}

/**
 * Login e-mail addresses (2026-11-30), for access administrators: who has one, registering them from the committee
 * roster (paste, check, then apply) and removing one (a member who left). A registered address signs in by a code
 * sent to it, or with the password, even while Discord or the Bot is down.
 */
export function LoginEmailPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      try {
        return await api<LoginEmailsResponse>('GET', '/api/auth/admin/login-emails', undefined, signal);
      } catch (error) {
        // A server from before the login e-mail answers 404: the part leaves the list.
        if (toFailure(error).status === 404) return null;
        throw error;
      }
    },
    [refresh],
  );
  const loaded = useLoader(load);
  const [saved, setSaved] = useState<LoginEmailsResponse | null>(null);
  const data = saved ?? loaded.data;
  const [text, setText] = useState('');
  const [checked, setChecked] = useState<{ text: string; results: LoginEmailResult[]; applied: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [filter, setFilter] = useState('');

  const absent = !loaded.loading && !loaded.error && !data;
  useEffect(() => {
    if (!loaded.loading) onAvailable?.(!absent);
  }, [loaded.loading, absent, onAvailable]);
  if (absent) return null;

  const roster = parseRoster(text);
  const tooMany = roster.entries.length > MAX_LINES;
  // A check is for the text as it was then: changing the text asks for a new check before applying.
  const current = checked && checked.text === text ? checked : null;
  const applicable = current && !current.applied ? current.results.filter((r) => r.outcome === 'set' || r.outcome === 'cleared').length : 0;

  async function submit(apply: boolean) {
    setBusy(apply ? 'apply' : 'check');
    setMessage(null);
    try {
      const answer = await api<LoginEmailsUpdateResponse>('POST', '/api/auth/admin/login-emails', { entries: roster.entries, apply });
      setChecked({ text, results: answer.results, applied: answer.applied });
      if (apply) {
        setSaved(answer);
        const done = answer.results.filter((r) => r.outcome === 'set' || r.outcome === 'cleared').length;
        const problems = answer.results.filter((r) => OUTCOME[r.outcome].problem).length;
        setMessage({ text: `${done} 人のアドレスを反映しました。${problems ? `登録できなかった行が ${problems} 行あります（下の一覧）。` : ''}`, error: false });
      }
    } catch (error) {
      setMessage({ text: toFailure(error).message, error: true });
    } finally {
      setBusy(null);
    }
  }

  async function remove(person: LoginEmailsResponse['people'][number]) {
    setBusy(person.account);
    setMessage(null);
    try {
      const answer = await api<LoginEmailsUpdateResponse>('POST', '/api/auth/admin/login-emails', { entries: [{ loginId: person.account, email: '' }], apply: true });
      setSaved(answer);
      const outcome = answer.results[0]?.outcome;
      if (outcome === 'cleared' || outcome === 'unchanged') setMessage({ text: `${person.name} さんのアドレスを外しました。そのアドレスで入っていた端末もログアウトします。`, error: false });
      else setMessage({ text: `${person.name} さんのアドレスを外せませんでした：${outcome ? OUTCOME[outcome].preview : '理由が分かりません'}`, error: true });
    } catch (error) {
      setMessage({ text: toFailure(error).message, error: true });
    } finally {
      setBusy(null);
    }
  }

  const needle = filter.normalize('NFKC').trim().toLowerCase();
  const people = (data?.people ?? []).filter((p) => !needle || `${p.name} ${p.studentId ?? ''} ${p.email ?? ''} ${p.departments.join(' ')}`.normalize('NFKC').toLowerCase().includes(needle));
  const registered = data?.people.filter((p) => p.email).length ?? 0;

  return (
    <section className="admin login-emails" aria-labelledby="login-emails-title" data-testid="login-emails">
      <h3 id="login-emails-title">ログイン用メール</h3>
      <p className="hint">
        登録した委員は、そのアドレスに届くコード、またはそのアドレスとパスワードでログインできます。Discord や Bot が止まっていても入れます（Discord
        でまだ在籍を確かめられないあいだは、最後に確かめた登録のまま入れます）。
      </p>
      <p className="hint">
        アドレスを登録できる人は、その委員として入れることになります。委員会の名簿で確かめたアドレスだけを入れ、やめた人のアドレスはすぐに外してください。権限設定者・マスター管理者のアドレスは、マスター管理者だけが変えられます。
      </p>
      <LoadStatus loader={loaded} what="ログイン用メール" compact />
      {data && !data.enabled && (
        <p className="status warning" role="status">
          このサーバーでは、メールでのログインはまだ有効になっていません。アドレスは先に登録しておけます（有効にするのはサーバーの設定です）。
        </p>
      )}
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'} data-testid="login-emails-message">
          {message.text}
        </p>
      )}
      {data && (
        <>
          <div className="account-form login-emails-import">
            <h4>名簿から登録する</h4>
            <label>
              1 行に 1 人：学籍番号（または iy- で始まるログインID）とメールアドレス
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                spellCheck={false}
                autoCapitalize="none"
                placeholder={'例）21110002\tmember@example.com'}
                data-testid="login-emails-text"
              />
            </label>
            <p className="hint">
              表計算ソフトの列をそのまま貼れます（タブ・カンマ・空白で区切り。間に名前の列があっても構いません）。アドレスの無い行（見出しなど）は読み飛ばします。
              {roster.entries.length > 0 && ` いま ${roster.entries.length} 行${roster.skipped ? `（読み飛ばし ${roster.skipped} 行）` : ''}。`}
            </p>
            {tooMany && <p className="status error">一度に登録できるのは {MAX_LINES} 行までです。分けて登録してください。</p>}
            <div className="login-emails-actions">
              <button type="button" className={current && !current.applied ? 'secondary' : undefined} disabled={busy !== null || roster.entries.length === 0 || tooMany} onClick={() => void submit(false)}>
                {busy === 'check' ? '確かめています…' : '内容を確かめる'}
              </button>
              <button type="button" disabled={busy !== null || !applicable} onClick={() => void submit(true)} data-testid="login-emails-apply">
                {busy === 'apply' ? '反映しています…' : applicable ? `${applicable} 人分を反映する` : '反映する'}
              </button>
            </div>
            {checked && checked.text !== text && <p className="hint">貼った内容が変わりました。もう一度「内容を確かめる」を押してください。</p>}
          </div>
          {current && (
            <div className="login-emails-results" data-testid="login-emails-results">
              <h4>{current.applied ? '反映の結果' : '確かめた結果（まだ反映していません）'}</h4>
              <ul className="rows">
                {current.results.map((r) => (
                  <li key={r.line} className={OUTCOME[r.outcome].problem ? 'login-emails-problem' : undefined}>
                    <span>
                      {r.line} 行目：{r.name ?? r.loginId}
                      {r.email ? ` → ${r.email}` : ''}
                    </span>
                    <span className={OUTCOME[r.outcome].problem ? 'login-emails-problem-text' : 'hint'}>
                      {OUTCOME[r.outcome].problem ? '⚠ ' : ''}
                      {current.applied ? OUTCOME[r.outcome].applied : OUTCOME[r.outcome].preview}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="rental-access-heading">
            <h4>委員ごとのアドレス</h4>
            <p className="hint">
              登録済み {registered} 人／利用登録の済んだ委員 {data.people.length} 人
            </p>
          </div>
          <label className="rental-access-search">
            名前・学籍番号・アドレスで絞り込み
            <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          {people.length ? (
            <ul className="rows login-emails-people">
              {people.map((p) => (
                <li key={p.account}>
                  <div className="login-emails-person">
                    <strong>{p.name}</strong>
                    <span className="hint">{[p.studentId, p.departments.join('・') || '委員'].filter(Boolean).join('・')}</span>
                  </div>
                  <div className="login-emails-address">
                    {p.email ? <span className="login-emails-email">{p.email}</span> : <span className="hint">未登録</span>}
                    {p.setAt && <span className="hint">{`${fmtDate(p.setAt)}${p.setByName ? `・${p.setByName}` : ''}`}</span>}
                  </div>
                  {p.email && p.editable && (
                    <button type="button" className="secondary" disabled={busy !== null} onClick={() => void remove(p)} aria-label={`${p.name} さんのアドレスを外す`}>
                      {busy === p.account ? '外しています…' : '外す'}
                    </button>
                  )}
                  {!p.editable && <span className="hint">マスター管理者だけが変えられます</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">{data.people.length ? '該当する委員がいません。絞り込みを変えてください。' : '利用登録の済んだ委員がいません。'}</p>
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setSaved(null);
              setRefresh((n) => n + 1);
            }}
          >
            読み込み直す
          </button>
        </>
      )}
    </section>
  );
}
