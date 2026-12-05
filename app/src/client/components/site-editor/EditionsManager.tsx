import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { siteEditionStateName, siteEditorBase } from '../../../shared/site-editor';
import {
  sameJson,
  siteCreateOutcome,
  siteEditionIdProblem,
  siteEditionLabelProblem,
  siteEditionsStateOf,
  siteManageRefusal,
  siteOneLineProblem,
  siteRemoveOutcome,
  siteSettingsOf,
  siteSettingsProblems,
  siteSwitchProblemsOf,
  siteSwitchProblemWords,
  siteUndoOutcome,
  type SiteEditionRow,
  type SiteEditionsState,
  type SiteLastSwitch,
  type SiteManageAnswer,
  type SiteSettingKey,
  type SiteSettings,
} from '../../../shared/site-editions-manage';
import { dayOf, readEditionsState, rewroteOf, sendToEditor, settle, timeOf, unservedNotice, useAlive, type Notice } from './editionsApi';
import { SwitchPanel } from './SwitchPanel';
import { ThemePanel } from './ThemePanel';
import { TypesPanel } from './TypesPanel';

// 年のサイトの管理 (2026-12-05, 来年のWebサイト「システム内で完結」v1 §4.2): on the Webサイト tab, for access administrators
// only. The site's editions (this year's, next year's being prepared, past ones) with what each may have done: its
// settings, theme and data types, its fonts (the editor's design screen), and for one being prepared, the switch and
// taking it off; making a new one; taking the last switch back. Each opens under its row. The editor's server does the
// work (docs/site-editor.md §2.1); when its answer does not come, the list read again says what happened.

export type PanelKind = 'settings' | 'theme' | 'types' | 'switch' | 'remove';
type Open = { kind: PanelKind; id: string } | { kind: 'create' } | { kind: 'undo' } | null;

export function EditionsManager({ answer, onChanged, onPick }: { answer: unknown; onChanged: () => void; onPick: (id: string) => void }) {
  // null: the editor's server keeps no editions yet (its list is 404): the first one is made with a name for today's.
  const state = useMemo<SiteEditionsState | null>(() => (answer === null ? null : siteEditionsStateOf(answer)), [answer]);
  const [open, setOpen] = useState<Open>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  // A panel with changes not saved yet (theme, data types, settings): leaving it asks first.
  const dirty = useRef(false);
  const setDirty = useCallback((d: boolean) => {
    dirty.current = d;
  }, []);
  const show = (next: Open) => {
    if (dirty.current && !window.confirm('直した内容がまだ保存されていません。捨てて別の画面を開きますか？')) return;
    dirty.current = false;
    // A new thing to do: the line about the last one goes (it would be read as this one's while it runs).
    if (next) setNotice(null);
    setOpen(next);
  };
  const done = (n: Notice | null, changed: boolean) => {
    dirty.current = false;
    setOpen(null);
    setNotice(n);
    if (changed) onChanged();
  };
  const isOpen = (kind: PanelKind, id: string) => open !== null && open.kind === kind && 'id' in open && open.id === id;
  const toggle = (kind: PanelKind, id: string) => show(isOpen(kind, id) ? null : { kind, id });
  const editions = state?.editions ?? [];
  const live = editions.find((e) => e.state === 'live') ?? null;
  const last = state?.lastSwitch ?? null;
  const labelOf = (id: string) => editions.find((e) => e.id === id)?.label ?? id;

  // An editor's server older than the ways of managing (its list says no `switching`): nothing is offered, so a switch
  // is never made there without what is chosen here (taking files off the root, the pages that send on).
  if (state && !state.manageable)
    return (
      <section className="site-manage" aria-labelledby="site-manage-title" data-testid="site-manage">
        <h3 id="site-manage-title">年のサイトの管理</h3>
        <p className="status warning" data-testid="site-manage-old">
          Webサイトの編集サーバーの版が古いため、ここからは年のサイトを操作できません（作る・設定・入れ替えなど）。システム課に知らせてください。年のサイトを選んで書くことは、今までどおりできます。
        </p>
      </section>
    );

  return (
    <section className="site-manage" aria-labelledby="site-manage-title" data-testid="site-manage">
      <h3 id="site-manage-title">年のサイトの管理</h3>
      <p className="hint">来年のサイトを作って準備し、できたら今のサイトと入れ替えます。ここは権限管理者だけに出ています。</p>
      {notice && (
        <div className={`status ${notice.tone}`} role="status" data-testid="site-manage-notice">
          <span>{notice.text}</span>
          {notice.details && notice.details.length > 0 && (
            <ul className="site-manage-details">
              {notice.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          {notice.pick && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onPick(notice.pick!);
                setNotice(null);
                window.scrollTo({ top: 0 });
              }}
              data-testid="site-manage-pick"
            >
              このサイトを直す
            </button>
          )}
        </div>
      )}
      {state?.switching && (
        <p className="status warning" data-testid="site-manage-switching">
          今、サイトの入れ替えか保存が動いています。終わるまで、ほかの操作は待ってください。
          <button type="button" className="secondary" onClick={onChanged}>
            読み込み直す
          </button>
        </p>
      )}

      {state === null ? (
        <p className="hint" data-testid="site-manage-none">
          まだ年ごとのサイトはありません。最初の年のサイトを作ると、今のサイトにも id と名札を付け、今のサイトは「公開中」、新しいサイトは「準備中」になります。
        </p>
      ) : (
        <ul className="site-edition-list" data-testid="site-manage-list">
          {editions.map((e) => (
            <li key={e.id} className="site-edition" data-testid="site-manage-edition" data-edition={e.id}>
              <EditionSummary edition={e} />
              <div className="site-edition-actions">
                {(['settings', 'theme', 'types'] as const).map((kind) => (
                  <button key={kind} type="button" className="secondary" aria-expanded={isOpen(kind, e.id)} aria-label={`「${e.label}」の${PANEL_NAMES[kind]}`} onClick={() => toggle(kind, e.id)} data-testid={`site-manage-${kind}`}>
                    {PANEL_NAMES[kind]}
                  </button>
                ))}
                {e.state !== 'past' && (
                  <a className="button secondary" href={`${siteEditorBase(e.id)}/editor/design.html`} target="_blank" rel="noopener" aria-label={`「${e.label}」の書体（別のタブで開く）`} data-testid="site-manage-design">
                    書体
                  </a>
                )}
                {e.state === 'preparing' && (
                  <>
                    <button type="button" className="secondary" aria-expanded={isOpen('switch', e.id)} aria-label={`「${e.label}」を公開中と入れ替える`} onClick={() => toggle('switch', e.id)} data-testid="site-manage-switch">
                      入れ替える
                    </button>
                    <button type="button" className="secondary site-manage-remove" aria-expanded={isOpen('remove', e.id)} aria-label={`「${e.label}」を外す`} onClick={() => toggle('remove', e.id)} data-testid="site-manage-remove">
                      外す
                    </button>
                  </>
                )}
              </div>
              {open && 'id' in open && open.id === e.id && (
                <div className="site-edition-panel" role="group" aria-label={`「${e.label}」の${PANEL_NAMES[open.kind]}`} data-testid={`site-manage-panel-${open.kind}`}>
                  {open.kind === 'settings' && <SettingsPanel edition={e} onDirty={setDirty} onDone={done} />}
                  {open.kind === 'theme' && <ThemePanel edition={e} onDirty={setDirty} onClose={() => show(null)} />}
                  {open.kind === 'types' && <TypesPanel edition={e} onDirty={setDirty} onClose={() => show(null)} />}
                  {open.kind === 'switch' && live && <SwitchPanel edition={e} live={live} lastSwitch={last} onDone={done} onCancel={() => show(null)} />}
                  {open.kind === 'remove' && <RemovePanel edition={e} onDone={done} onCancel={() => show(null)} />}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {last && !last.undone && state && (
        <div className="site-last-switch" data-testid="site-last-switch">
          <p>
            直前の入れ替え：{timeOf(last.at)} に「{labelOf(last.from)}」から「{labelOf(last.to)}」へ入れ替えました。「{labelOf(last.from)}」は過去のフォルダ {last.archivePath}/ にあります。
          </p>
          <button type="button" className="secondary" aria-expanded={open?.kind === 'undo'} onClick={() => show(open?.kind === 'undo' ? null : { kind: 'undo' })} data-testid="site-manage-undo">
            この入れ替えを取り消す
          </button>
          {open?.kind === 'undo' && (
            <div className="site-edition-panel" role="group" aria-label="入れ替えの取り消し" data-testid="site-manage-panel-undo">
              <UndoPanel last={last} labelOf={labelOf} onDone={done} onCancel={() => show(null)} />
            </div>
          )}
        </div>
      )}

      <div className="site-manage-create">
        {open?.kind === 'create' ? (
          <div className="site-edition-panel" role="group" aria-label="年のサイトを作る" data-testid="site-manage-panel-create">
            <CreatePanel state={state} live={live} onDone={done} onCancel={() => show(null)} />
          </div>
        ) : (
          <button type="button" className="secondary" onClick={() => show({ kind: 'create' })} data-testid="site-manage-create">
            年のサイトを作る
          </button>
        )}
      </div>
    </section>
  );
}

const PANEL_NAMES: Record<PanelKind, string> = { settings: '設定', theme: 'テーマ', types: 'データの型', switch: '入れ替え', remove: '外す' };

function EditionSummary({ edition: e }: { edition: SiteEditionRow }) {
  return (
    <div className="site-edition-head">
      <span className="site-edition-name">{e.label}</span>
      <span className={`chip site-edition-state site-edition-${e.state}`}>{siteEditionStateName(e.state)}</span>
      <span className="site-edition-meta">
        <span>id：{e.id}</span>
        {e.url ? (
          <a href={e.url} target="_blank" rel="noopener noreferrer">
            {e.url}
          </a>
        ) : (
          <span>{e.state === 'preparing' ? '試しの場所なし' : 'URL なし'}</span>
        )}
        {e.createdAt !== null && <span>作った日 {dayOf(e.createdAt)}</span>}
        {e.switchedAt !== null && <span>入れ替えた日 {dayOf(e.switchedAt)}</span>}
        {e.archivePath && <span>過去のフォルダ {e.archivePath}/</span>}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- 作る

function CreatePanel({ state, live, onDone, onCancel }: { state: SiteEditionsState | null; live: SiteEditionRow | null; onDone: (n: Notice | null, changed: boolean) => void; onCancel: () => void }) {
  const first = state === null;
  const editions = state?.editions ?? [];
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [from, setFrom] = useState<string>(live?.id ?? '');
  const [firstId, setFirstId] = useState('');
  const [firstLabel, setFirstLabel] = useState('');
  const [copyLook, setCopyLook] = useState(true);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const alive = useAlive();

  // The site's name starts as the live one's (a copy to change).
  useEffect(() => {
    if (!live) return;
    let stop = false;
    void sendToEditor('GET', `/api/editions/${live.id}/settings`).then((r) => {
      const settings = r.status === 200 && r.answer ? siteSettingsOf(r.answer.settings) : null;
      if (!stop && settings?.name) setName((n) => (n === '' ? settings.name : n));
    });
    return () => {
      stop = true;
    };
  }, [live]);

  const problems = {
    id: siteEditionIdProblem(id, [...editions.map((e) => e.id), ...(first && firstId ? [firstId] : [])]),
    label: siteEditionLabelProblem(label),
    firstId: first ? siteEditionIdProblem(firstId, []) : null,
    firstLabel: first ? siteEditionLabelProblem(firstLabel) : null,
    name: name.trim() === '' ? null : siteOneLineProblem(name.trim(), 120),
  };
  const bad = Object.values(problems).some((p) => p !== null);

  async function make() {
    setTried(true);
    if (bad || busy) return;
    setBusy(true);
    setError(null);
    const filesFrom = first ? (copyLook ? firstId : '') : from;
    const body = {
      id,
      label: label.trim(),
      ...(first ? { first: { id: firstId, label: firstLabel.trim() } } : {}),
      ...(name.trim() !== '' ? { site: { name: name.trim() } } : {}),
      // 写さない: no filesFrom at all (null would be an edition that is not there).
      ...(filesFrom ? { filesFrom } : {}),
    };
    const r = await sendToEditor('POST', '/api/editions', body);
    const made: Notice = { text: `「${label.trim()}」を作りました。準備中です。ページを書くには、上の「直すサイト」でこのサイトを選びます。`, tone: 'ok', pick: id };
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      onDone(made, true);
      return;
    }
    if (!r.lost) {
      setBusy(false);
      setError(siteManageRefusal(r.answer, '作れませんでした。もう一度試してください。'));
      return;
    }
    setWaiting('答えが届きませんでした。作れたかどうかを一覧で確かめています…');
    const outcome = await settle(async () => {
      const s = await readEditionsState();
      return s ? siteCreateOutcome(s, id) : null;
    }, alive);
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done') onDone(made, true);
    else if (outcome === 'not-done') setError('答えが届かず、年のサイトは作られていませんでした。もう一度「作る」を押してください。');
    else setError('答えが届かず、作れたかどうかを確かめられませんでした。しばらくしてから一覧を読み込み直して確かめてください。');
  }

  const field = (key: keyof typeof problems) => (tried && problems[key] ? <span className="site-field-error">{problems[key]}</span> : null);
  return (
    <form
      className="site-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void make();
      }}
      noValidate
    >
      <h4>年のサイトを作る</h4>
      {first && (
        <fieldset className="site-form-group">
          <legend>今のサイト（公開中のまま）</legend>
          <p className="hint">今のサイトにも id と名札を付けます。今のサイトの中身は変わりません。</p>
          <label className="site-field">
            今のサイトの id
            <input value={firstId} onChange={(ev) => setFirstId(ev.target.value.trim())} placeholder="例：2026" autoComplete="off" data-testid="site-create-first-id" />
            {field('firstId')}
          </label>
          <label className="site-field">
            今のサイトの名札
            <input value={firstLabel} onChange={(ev) => setFirstLabel(ev.target.value)} placeholder="例：2026 年のサイト" autoComplete="off" data-testid="site-create-first-label" />
            {field('firstLabel')}
          </label>
        </fieldset>
      )}
      <label className="site-field">
        id（英小文字・数字・ハイフン。あとから変えられません）
        <input value={id} onChange={(ev) => setId(ev.target.value.trim())} placeholder="例：2027" autoComplete="off" data-testid="site-create-id" />
        {field('id')}
      </label>
      <label className="site-field">
        名札（画面での呼び名）
        <input value={label} onChange={(ev) => setLabel(ev.target.value)} placeholder="例：2027 年のサイト" autoComplete="off" data-testid="site-create-label" />
        {field('label')}
      </label>
      <label className="site-field">
        サイトの名前（ページの題名やヘッダーに出る名前）
        <input
          value={name}
          onChange={(ev) => {
            setNameTouched(true);
            setName(ev.target.value);
          }}
          placeholder={first ? '空のままなら今のサイトと同じ' : ''}
          autoComplete="off"
          data-testid="site-create-name"
        />
        {!nameTouched && !first && <span className="hint">公開中のサイトの名前を写しています。英語の名前・アイコンなどの設定も写ります（あとで「設定」で直せます）。</span>}
        {field('name')}
      </label>
      {first ? (
        <label className="site-check">
          <input type="checkbox" checked={copyLook} onChange={(ev) => setCopyLook(ev.target.checked)} />
          今のサイトの見た目（テーマ・データの型・プラグイン）を写す
        </label>
      ) : (
        <label className="site-field">
          見た目（テーマ・データの型・プラグイン）を写す元
          <select value={from} onChange={(ev) => setFrom(ev.target.value)} data-testid="site-create-from">
            {editions.map((e) => (
              <option key={e.id} value={e.id}>
                {e.label}（{siteEditionStateName(e.state)}）
              </option>
            ))}
            <option value="">写さない（既定の見た目で始める）</option>
          </select>
        </label>
      )}
      <p className="hint">ページ・ヘッダー・フッター・一覧の件は写りません（白紙から作ります）。プラグインは写りますが、新しいサイトで有効にし直します。</p>
      {waiting && <p className="status loading">{waiting}</p>}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="site-form-actions">
        <button type="submit" disabled={busy} data-testid="site-create-submit">
          {busy ? '作っています…' : '作る'}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          やめる
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- 設定

const LANG_CHOICES: [string, string][] = [
  ['', '日本語だけ'],
  ['ja,en', '日本語と英語（日本語が主）'],
  ['en,ja', '英語と日本語（英語が主）'],
];

function SettingsPanel({ edition, onDirty, onDone }: { edition: SiteEditionRow; onDirty: (d: boolean) => void; onDone: (n: Notice | null, changed: boolean) => void }) {
  const [loaded, setLoaded] = useState<{ settings: SiteSettings; fromEnvironment: boolean; problem: string | null } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SiteSettings | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const alive = useAlive();

  useEffect(() => {
    let stop = false;
    void sendToEditor('GET', `/api/editions/${edition.id}/settings`).then((r) => {
      if (stop) return;
      if (r.status === 200 && r.answer) {
        const settings = siteSettingsOf(r.answer.settings);
        setLoaded({ settings, fromEnvironment: r.answer.fromEnvironment === true, problem: typeof r.answer.problem === 'string' ? r.answer.problem : null });
        setDraft(settings);
        setLoadError(null);
      } else setLoadError(siteManageRefusal(r.answer, '設定を読み込めませんでした。'));
    });
    return () => {
      stop = true;
    };
  }, [edition.id, attempt]);

  const changed = !!loaded && !!draft && !sameJson(loaded.settings, draft);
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
  if (!loaded || !draft) return <p className="status loading">設定を読み込んでいます…</p>;
  const readOnly = loaded.fromEnvironment || edition.state === 'past';
  // A settings file that cannot be read gives no kind of site to keep (WebGenEngine then checks the values only).
  const problems = siteSettingsProblems(draft, loaded.problem ? undefined : loaded.settings);
  const set = (k: SiteSettingKey, v: string) => setDraft({ ...draft, [k]: v });
  const err = (k: SiteSettingKey) => (problems[k] ? <span className="site-field-error">{problems[k]}</span> : null);

  async function save() {
    if (!draft || Object.keys(problems).length > 0) return;
    setAsking(false);
    setBusy(true);
    setError(null);
    const sent = draft;
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/settings`, { settings: sent });
    const rewrote = (n: number | null) => (n === null ? '' : `公開したページ ${n} 件を書き直しました。`);
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      onDone(unservedNotice(r.answer, edition.label) ?? { text: `「${edition.label}」の設定を保存しました。${rewrote(rewroteOf(r.answer))}`, tone: 'ok' }, true);
      return;
    }
    if (!r.lost) {
      setBusy(false);
      setError(siteManageRefusal(r.answer, '保存できませんでした。もう一度試してください。'));
      return;
    }
    setWaiting('答えが届きませんでした。保存できたかどうかを確かめています…');
    const outcome = await settle(async () => {
      const s = await readEditionsState();
      if (s?.switching) return 'running';
      const g = await sendToEditor('GET', `/api/editions/${edition.id}/settings`);
      return g.status === 200 && g.answer ? (sameJson(siteSettingsOf(g.answer.settings), sent) ? 'done' : 'not-done') : null;
    }, alive);
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done') onDone({ text: `「${edition.label}」の設定を保存しました（答えは届きませんでしたが、読み直して確かめました）。`, tone: 'ok' }, true);
    else setError(outcome === 'not-done' ? '答えが届かず、設定は保存されていませんでした。もう一度「保存する」を押してください。' : '答えが届かず、保存できたかどうかを確かめられませんでした。しばらくしてから「設定」を開き直して確かめてください。');
  }

  return (
    <form
      className="site-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (edition.state === 'live') setAsking(true);
        else void save();
      }}
      noValidate
    >
      <h4>サイトの設定</h4>
      {loaded.fromEnvironment && (
        <p className="status info" data-testid="site-settings-env">
          この年のサイトの設定は、サーバーの設定で決まっています。画面からは変えられません（変えるときはシステム課に頼みます）。
        </p>
      )}
      {!loaded.fromEnvironment && edition.state === 'past' && <p className="status info">過去のサイトは直せません。</p>}
      {loaded.problem && (
        <p className="status warning" data-testid="site-settings-problem">
          この年のサイトの設定ファイルに誤りがあり、今はこのサイトを開けません（{loaded.problem}）。直して保存すると置き換えます。
        </p>
      )}
      <fieldset className="site-form-group" disabled={readOnly || busy}>
        <legend className="sr-only">サイトの設定</legend>
        <label className="site-field">
          サイトの名前
          <input value={draft.name} onChange={(ev) => set('name', ev.target.value)} data-testid="site-settings-name" />
          {err('name')}
        </label>
        <label className="site-field">
          言語
          <select value={draft.langs} onChange={(ev) => set('langs', ev.target.value)} data-testid="site-settings-langs">
            {LANG_CHOICES.map(([v, w]) => (
              <option key={v} value={v}>
                {w}
              </option>
            ))}
            {!LANG_CHOICES.some(([v]) => v === draft.langs) && <option value={draft.langs}>{draft.langs}</option>}
          </select>
          {err('langs')}
        </label>
        {draft.langs === 'ja,en' && (
          <label className="site-field">
            英語の名前（英語のページに出す名前。空なら上の名前）
            <input value={draft.nameEn} onChange={(ev) => set('nameEn', ev.target.value)} lang="en" />
            {err('nameEn')}
          </label>
        )}
        {draft.langs === 'en,ja' && (
          <label className="site-field">
            日本語の名前（日本語のページに出す名前。空なら上の名前）
            <input value={draft.nameJa} onChange={(ev) => set('nameJa', ev.target.value)} />
            {err('nameJa')}
          </label>
        )}
        <label className="site-field">
          ブログの名前（空ならブログなし）
          <input value={draft.blogTitle} onChange={(ev) => set('blogTitle', ev.target.value)} data-testid="site-settings-blog" />
          {loaded.settings.blogTitle === '' && draft.blogTitle !== '' && !problems.blogTitle && (
            <span className="hint">ブログを付けられるのは、記事になるページ（書き出し先の無いページ）が無いときだけです。あれば保存のときに断られます。</span>
          )}
          {err('blogTitle')}
        </label>
        <label className="site-field">
          アイコン（サイトの根からの道か URL。例：/img/icon.png）
          <input value={draft.icon} onChange={(ev) => set('icon', ev.target.value)} inputMode="url" />
          {err('icon')}
        </label>
        <label className="site-field">
          SNS で共有したときの画像（同じ形）
          <input value={draft.image} onChange={(ev) => set('image', ev.target.value)} inputMode="url" />
          {err('image')}
        </label>
        <label className="site-field">
          ページの種類（SNS に伝えるもの）
          <select value={draft.pageType} onChange={(ev) => set('pageType', ev.target.value)}>
            <option value="">サイト（website・既定）</option>
            <option value="article">記事（article）</option>
            {draft.pageType !== '' && draft.pageType !== 'article' && <option value={draft.pageType}>{draft.pageType}</option>}
          </select>
          {err('pageType')}
        </label>
      </fieldset>
      {waiting && <p className="status loading">{waiting}</p>}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {asking && (
        <div className="status warning site-confirm" role="alert" data-testid="site-settings-confirm">
          <p>「{edition.label}」は公開中です。保存すると、公開中のすべてのページが書き直されます。</p>
          <button type="button" onClick={() => void save()} data-testid="site-settings-confirm-yes">
            保存する
          </button>
          <button type="button" className="secondary" onClick={() => setAsking(false)}>
            やめる
          </button>
        </div>
      )}
      {!readOnly && (
        <div className="site-form-actions">
          <button type="submit" disabled={!changed || busy || asking || Object.keys(problems).length > 0} data-testid="site-settings-save">
            {busy ? '保存しています…' : '保存する'}
          </button>
          {changed && (
            <button type="button" className="secondary" disabled={busy} onClick={() => setDraft(loaded.settings)}>
              元に戻す
            </button>
          )}
        </div>
      )}
    </form>
  );
}

// ---------------------------------------------------------------- 外す

function RemovePanel({ edition, onDone, onCancel }: { edition: SiteEditionRow; onDone: (n: Notice | null, changed: boolean) => void; onCancel: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const alive = useAlive();
  const removedNotice = (to: string | null): Notice => ({
    text: `「${edition.label}」を外しました。データは消さずにサーバーに退避しています${to ? `（退避先：${to}）` : ''}。戻すときはシステム課に頼んでください。`,
    tone: 'ok',
  });

  async function remove() {
    if (typed !== edition.id || busy) return;
    setBusy(true);
    setError(null);
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/remove`, { confirm: typed });
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      onDone(removedNotice(typeof r.answer.removedTo === 'string' ? r.answer.removedTo : null), true);
      return;
    }
    if (!r.lost) {
      setBusy(false);
      setError(siteManageRefusal(r.answer, '外せませんでした。もう一度試してください。'));
      return;
    }
    setWaiting('答えが届きませんでした。外せたかどうかを一覧で確かめています…');
    const outcome = await settle(async () => {
      const s = await readEditionsState();
      return s ? siteRemoveOutcome(s, edition.id) : null;
    }, alive);
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done') onDone(removedNotice(null), true);
    else setError(outcome === 'not-done' ? '答えが届かず、外れていませんでした。もう一度「外す」を押してください。' : '答えが届かず、外せたかどうかを確かめられませんでした。しばらくしてから一覧を読み込み直して確かめてください。');
  }

  return (
    <form
      className="site-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void remove();
      }}
    >
      <h4>「{edition.label}」を外す</h4>
      <p>
        外すと一覧から消え、このサイトのページ・画像・テーマは、消さずにサーバーの退避場所へ移します。画面から戻すことはできません（戻すときはシステム課に頼みます）。
      </p>
      <label className="site-field">
        確かめのため、外すサイトの id「{edition.id}」を打ってください
        <input value={typed} onChange={(ev) => setTyped(ev.target.value.trim())} autoComplete="off" data-testid="site-remove-confirm" />
      </label>
      {waiting && <p className="status loading">{waiting}</p>}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="site-form-actions">
        <button type="submit" className="danger" disabled={typed !== edition.id || busy} data-testid="site-remove-submit">
          {busy ? '外しています…' : '外す'}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          やめる
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- 取り消し

interface UndoLook {
  ready: boolean;
  problems: ReturnType<typeof siteSwitchProblemsOf>;
  back: number;
  stay: number;
  /** The pages that send on to the past folder that taking back takes away, and the files taken off the root it puts back. */
  stubs: number;
  retired: string[];
}

function UndoPanel({ last, labelOf, onDone, onCancel }: { last: SiteLastSwitch; labelOf: (id: string) => string; onDone: (n: Notice | null, changed: boolean) => void; onCancel: () => void }) {
  const [look, setLook] = useState<UndoLook | null>(null);
  const [lookError, setLookError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const alive = useAlive();
  const from = labelOf(last.from);
  const to = labelOf(last.to);
  const lookOf = (a: SiteManageAnswer): UndoLook => ({
    ready: a.ready === true,
    problems: siteSwitchProblemsOf(a.problems),
    back: Array.isArray(a.postsBack) ? a.postsBack.length : 0,
    stay: Array.isArray(a.postsStay) ? a.postsStay.length : 0,
    stubs: a.stubs && typeof a.stubs === 'object' && typeof (a.stubs as { count?: unknown }).count === 'number' ? (a.stubs as { count: number }).count : 0,
    retired: Array.isArray(a.retired) ? a.retired.filter((x): x is string => typeof x === 'string') : [],
  });

  useEffect(() => {
    let stop = false;
    void sendToEditor('POST', '/api/editions/undo-switch', { dryRun: true }).then((r) => {
      if (stop) return;
      if (r.status === 200 && r.answer) setLook(lookOf(r.answer));
      else setLookError(siteManageRefusal(r.answer, '取り消しの下見ができませんでした。'));
    });
    return () => {
      stop = true;
    };
  }, [attempt]);

  const undone: Notice = { text: `入れ替えを取り消しました。公開中は「${from}」に戻り、「${to}」は準備中に戻りました。`, tone: 'ok' };
  async function undo() {
    setBusy(true);
    setError(null);
    const r = await sendToEditor('POST', '/api/editions/undo-switch', {});
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      const a = r.answer;
      const list = (k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);
      const left = list('leftInArchive');
      const details = [
        typeof a.stubsRemoved === 'number' && a.stubsRemoved > 0 ? `案内ページ ${a.stubsRemoved} 件を消しました。` : null,
        list('retiredBack').length > 0 ? `根から外したファイル ${list('retiredBack').length} 件を根に戻しました。` : null,
        ...(left.length > 0 ? [`過去のフォルダ ${last.archivePath}/ に、入れ替えで書いたもの以外のファイルが残っています：${left.join('、')}`] : []),
      ].filter((x): x is string => x !== null);
      onDone({ ...undone, details }, true);
      return;
    }
    if (!r.lost) {
      setBusy(false);
      if (r.status === 409 && r.answer?.reason === 'not-ready') {
        setLook(lookOf(r.answer));
        setError('取り消しの準備が整っていません。下の問題を直してください。');
      } else if (r.status === 500 && r.answer?.reason === 'undo-failed') {
        const errors = Array.isArray(r.answer.errors) ? r.answer.errors.filter((x): x is string => typeof x === 'string') : [];
        onDone(
          {
            text:
              r.answer.recovered === true
                ? `取り消しに失敗しました。途中まで変えたものは入れ替えたあとの形に戻し、公開中は「${to}」のままです。システム課に知らせてください。`
                : '取り消しに失敗し、元の形に戻しきれていません。すぐにシステム課に知らせてください。',
            tone: 'error',
            details: [...(typeof r.answer.message === 'string' ? [r.answer.message] : []), ...errors],
          },
          true,
        );
      } else setError(siteManageRefusal(r.answer, '取り消せませんでした。もう一度試してください。'));
      return;
    }
    setWaiting('答えが届きませんでした。取り消せたかどうかを一覧で確かめています…（数分かかることがあります）');
    const outcome = await settle(
      async () => {
        const s = await readEditionsState();
        return s ? siteUndoOutcome(last, s) : null;
      },
      alive,
      () => setWaiting('取り消しの最中です。終わるまで待っています…'),
    );
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done') onDone({ ...undone, text: `${undone.text}（答えは届きませんでしたが、一覧を読み直して確かめました）` }, true);
    else setError(outcome === 'not-done' ? '答えが届かず、取り消しは行われていませんでした。もう一度試してください。' : '答えが届かず、取り消せたかどうかを確かめられませんでした。しばらくしてから一覧を読み込み直して確かめてください。');
  }

  return (
    <div className="site-form">
      <h4>入れ替えの取り消し</h4>
      <p>
        取り消すと、公開中のサイトが「{from}」に戻り、「{to}」は準備中に戻ります。過去のフォルダ {last.archivePath}/ からは、入れ替えで書いたファイルを消します。
      </p>
      {lookError && (
        <p className="status error" role="alert">
          {lookError}
          <button type="button" className="secondary" onClick={() => setAttempt((n) => n + 1)}>
            もう一度下見する
          </button>
        </p>
      )}
      {!look && !lookError && <p className="status loading">取り消しの下見をしています…</p>}
      {look && (
        <div data-testid="site-undo-look">
          <ul className="site-manage-details">
            <li>ブログの記事 {look.back} 件を「{from}」へ戻します（入れ替えのあとに書いた記事も戻ります）。</li>
            {look.stay > 0 && <li>準備中から残した記事 {look.stay} 件は「{to}」に残ります。</li>}
            {look.stubs > 0 && <li>入れ替えで置いた案内ページ {look.stubs} 件を消し、前にあった案内ページは戻します。</li>}
            {look.retired.length > 0 && <li>入れ替えで根から外したファイル {look.retired.length} 件（{look.retired.slice(0, 3).join('、')}{look.retired.length > 3 ? ' ほか' : ''}）を根に戻します。</li>}
          </ul>
          {look.problems.length > 0 && (
            <div className="status error" role="alert">
              <span>このままでは取り消せません。</span>
              <ul className="site-manage-details">
                {look.problems.map((p, i) => (
                  <li key={i}>{siteSwitchProblemWords(p)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {waiting && <p className="status loading">{waiting}</p>}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="site-form-actions">
        <button type="button" className="danger" disabled={!look?.ready || busy} onClick={() => void undo()} data-testid="site-undo-submit">
          {busy ? '取り消しています…' : '取り消す'}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          やめる
        </button>
      </div>
    </div>
  );
}
