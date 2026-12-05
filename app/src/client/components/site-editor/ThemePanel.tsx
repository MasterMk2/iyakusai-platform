import { useEffect, useState } from 'react';
import {
  sameJson,
  SITE_THEME_GROUPS,
  siteColorForPicker,
  siteColorFromPicker,
  siteManageRefusal,
  siteThemeProblems,
  siteThemeValue,
  withSiteThemeValue,
  type SiteEditionRow,
  type SiteTheme,
  type SiteThemeField,
} from '../../../shared/site-editions-manage';
import { readEditionsState, rewroteOf, sendToEditor, settle, unservedNotice, useAlive } from './editionsApi';

// テーマ (v1 §3.4, §4.2): the edition's colours, sizes, looks chosen by name and the sizes of square logos, as a form.
// The theme file is replaced whole, so the form changes only the fields it shows and keeps everything else as read:
// the fonts and where they are loaded from (font.stylesheet) are the design screen's (書体), never changed here.

interface Loaded {
  theme: SiteTheme | null;
  hash: string | null;
  defaults: SiteTheme;
  /** The theme file cannot be read (it is not JSON): the default is shown, and saving replaces it. */
  problem: string | null;
}

export function ThemePanel({ edition, onDirty, onClose }: { edition: SiteEditionRow; onDirty: (d: boolean) => void; onClose: () => void }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SiteTheme | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [asking, setAsking] = useState<'save' | 'default' | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; ok: boolean; reload?: boolean } | null>(null);
  const [fieldError, setFieldError] = useState<{ key: string; text: string } | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const alive = useAlive();

  useEffect(() => {
    let stop = false;
    void sendToEditor('GET', `/api/editions/${edition.id}/theme`).then((r) => {
      if (stop) return;
      const a = r.answer;
      if (r.status === 200 && a && a.default && typeof a.default === 'object') {
        const theme = a.theme && typeof a.theme === 'object' ? (a.theme as SiteTheme) : null;
        setLoaded({ theme, hash: typeof a.hash === 'string' ? a.hash : null, defaults: a.default as SiteTheme, problem: typeof a.problem === 'string' ? a.problem : null });
        setDraft(structuredClone(theme ?? (a.default as SiteTheme)));
        setLoadError(null);
      } else setLoadError(siteManageRefusal(a, 'テーマを読み込めませんでした。'));
    });
    return () => {
      stop = true;
    };
  }, [edition.id, attempt]);

  const base = loaded ? (loaded.theme ?? loaded.defaults) : null;
  const changed = !!base && !!draft && !sameJson(base, draft);
  useEffect(() => onDirty(changed), [changed, onDirty]);
  if (loadError)
    return (
      <p className="status error" role="alert">
        {loadError}
        <button type="button" className="secondary" onClick={() => setAttempt((n) => n + 1)}>
          もう一度読み込む
        </button>
      </p>
    );
  if (!loaded || !draft || !base) return <p className="status loading">テーマを読み込んでいます…</p>;
  const readOnly = edition.state === 'past';
  const problems = siteThemeProblems(draft);
  const bad = Object.keys(problems).length > 0;
  const live = edition.state === 'live';

  async function save(theme: SiteTheme | null) {
    if (!loaded) return;
    setAsking(null);
    setBusy(true);
    setResult(null);
    setFieldError(null);
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/theme`, { theme, expectedHash: loaded.hash });
    const savedWords = (n: number | null) => `${theme === null ? '既定のテーマに戻しました。' : 'テーマを保存しました。'}${n === null ? '' : `公開したページ ${n} 件を書き直しました。`}`;
    const reloadWith = (t: SiteTheme | null, hash: string | null) => {
      setLoaded({ ...loaded, theme: t, hash, problem: null });
      setDraft(structuredClone(t ?? loaded.defaults));
    };
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      const t = r.answer.theme && typeof r.answer.theme === 'object' ? (r.answer.theme as SiteTheme) : null;
      reloadWith(t, typeof r.answer.hash === 'string' ? r.answer.hash : null);
      const unserved = unservedNotice(r.answer, edition.label);
      setResult(unserved ? { text: unserved.text, ok: false } : { text: savedWords(rewroteOf(r.answer)), ok: true });
      return;
    }
    if (!r.lost) {
      setBusy(false);
      const a = r.answer;
      if (a?.reason === 'theme-invalid' && typeof a.key === 'string') setFieldError({ key: a.key, text: typeof a.message === 'string' ? a.message : '使えない値です。' });
      setResult({ text: siteManageRefusal(a, '保存できませんでした。もう一度試してください。'), ok: false, reload: a?.reason === 'theme-changed' });
      return;
    }
    setWaiting('答えが届きませんでした。保存できたかどうかを確かめています…');
    const read: { got: { theme: SiteTheme | null; hash: string | null } | null } = { got: null };
    const outcome = await settle(async () => {
      const s = await readEditionsState();
      if (s?.switching) return 'running';
      const g = await sendToEditor('GET', `/api/editions/${edition.id}/theme`);
      if (g.status !== 200 || !g.answer) return null;
      read.got = { theme: g.answer.theme && typeof g.answer.theme === 'object' ? (g.answer.theme as SiteTheme) : null, hash: typeof g.answer.hash === 'string' ? g.answer.hash : null };
      return sameJson(read.got.theme, theme) ? 'done' : 'not-done';
    }, alive);
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done' && read.got) {
      reloadWith(read.got.theme, read.got.hash);
      setResult({ text: `${savedWords(null)}（答えは届きませんでしたが、読み直して確かめました）`, ok: true });
    } else setResult({ text: outcome === 'not-done' ? '答えが届かず、テーマは保存されていませんでした。もう一度「保存する」を押してください。' : '答えが届かず、保存できたかどうかを確かめられませんでした。しばらくしてから「テーマ」を開き直して確かめてください。', ok: false });
  }

  const input = (f: SiteThemeField) => {
    const key = f.path.join('.');
    const value = siteThemeValue(draft, f.path);
    const set = (v: string) => setDraft(withSiteThemeValue(draft, f, v));
    const problem = problems[key] ?? (fieldError?.key === key ? fieldError.text : null);
    const id = `site-theme-${edition.id}-${key.replace(/\W/g, '-')}`;
    return (
      <div key={key} className={`site-field site-theme-field${f.kind === 'color' ? ' site-theme-color' : ''}`} data-testid="site-theme-field" data-key={key}>
        <label htmlFor={id}>
          {f.label}
          {f.optional && <span className="site-field-note">（任意）</span>}
        </label>
        {f.kind === 'choice' ? (
          <select id={id} value={value} onChange={(ev) => set(ev.target.value)}>
            {f.optional && <option value="">既定</option>}
            {(f.choices ?? []).map(([v, w]) => (
              <option key={v} value={v}>
                {w}
              </option>
            ))}
          </select>
        ) : f.kind === 'weight' ? (
          <select id={id} value={value} onChange={(ev) => set(ev.target.value)}>
            <option value="">既定</option>
            {['100', '200', '300', '400', '500', '600', '700', '800', '900'].map((w) => (
              <option key={w} value={w}>
                {w}
                {w === '400' ? '（標準）' : w === '700' ? '（太字）' : ''}
              </option>
            ))}
            {value !== '' && !/^[1-9]00$/.test(value) && <option value={value}>{value}</option>}
          </select>
        ) : (
          <span className="site-theme-input">
            {f.kind === 'color' && (
              <input type="color" aria-label={`${f.label}を色で選ぶ`} value={siteColorForPicker(value) ?? '#000000'} onChange={(ev) => set(siteColorFromPicker(ev.target.value, value))} />
            )}
            <input id={id} value={value} onChange={(ev) => set(ev.target.value.trim())} placeholder={f.optional ? '空なら既定' : undefined} autoComplete="off" spellCheck={false} />
          </span>
        )}
        {problem && <span className="site-field-error">{problem}</span>}
      </div>
    );
  };

  return (
    <form
      className="site-form site-theme"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (bad || !changed) return;
        if (live) setAsking('save');
        else void save(draft);
      }}
      noValidate
    >
      <h4>テーマ（色・大きさ・飾り）</h4>
      <p className="hint">
        {loaded.theme === null ? '今は既定のテーマです。保存すると、このサイトのテーマになります。' : ''}
        書体（本文と見出しの文字の形）は、この画面ではなく「書体」で選びます。
      </p>
      {readOnly && <p className="status info">過去のサイトは直せません。</p>}
      {loaded.problem && (
        <p className="status warning" data-testid="site-theme-problem">
          このサイトのテーマのファイルが読めません（{loaded.problem}）。既定のテーマを出しています。保存すると置き換えます。
        </p>
      )}
      <fieldset className="site-form-group" disabled={readOnly || busy}>
        <legend className="sr-only">テーマ</legend>
        {SITE_THEME_GROUPS.map((g) => (
          <fieldset key={g.title} className="site-theme-group">
            <legend>{g.title}</legend>
            <div className="site-theme-grid">{g.fields.map(input)}</div>
          </fieldset>
        ))}
      </fieldset>
      {waiting && <p className="status loading">{waiting}</p>}
      {result && (
        <p className={`status ${result.ok ? 'ok' : 'error'}`} role={result.ok ? 'status' : 'alert'} data-testid="site-theme-result">
          {result.text}
          {result.reload && (
            <button type="button" className="secondary" onClick={() => setAttempt((n) => n + 1)}>
              読み込み直す（直した内容は捨てます）
            </button>
          )}
        </p>
      )}
      {asking && (
        <div className="status warning site-confirm" role="alert" data-testid="site-theme-confirm">
          <p>
            {asking === 'default' ? 'このサイトのテーマを消して、既定のテーマに戻します。' : ''}
            {live ? `「${edition.label}」は公開中です。保存すると、公開中のすべてのページが書き直されます。` : '保存すると、このサイトの公開したページが書き直されます。'}
          </p>
          <button type="button" onClick={() => void save(asking === 'default' ? null : draft)} data-testid="site-theme-confirm-yes">
            {asking === 'default' ? '既定に戻す' : '保存する'}
          </button>
          <button type="button" className="secondary" onClick={() => setAsking(null)}>
            やめる
          </button>
        </div>
      )}
      {bad && !readOnly && <p className="status error">赤字の欄を直すと保存できます。</p>}
      <div className="site-form-actions">
        {!readOnly && (
          <>
            <button type="submit" disabled={!changed || bad || busy || asking !== null} data-testid="site-theme-save">
              {busy ? '保存しています…' : '保存する'}
            </button>
            {changed && (
              <button type="button" className="secondary" disabled={busy} onClick={() => setDraft(structuredClone(base))}>
                元に戻す
              </button>
            )}
            {loaded.theme !== null && (
              <button type="button" className="secondary" disabled={busy || asking !== null} onClick={() => setAsking('default')} data-testid="site-theme-default">
                既定のテーマに戻す
              </button>
            )}
          </>
        )}
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>
          閉じる
        </button>
      </div>
    </form>
  );
}
