import { useEffect, useMemo, useState } from 'react';
import {
  mendSiteType,
  newSiteFieldName,
  newSiteType,
  renameSiteField,
  sameJson,
  SITE_CARD_PLACES,
  SITE_FIELD_KINDS,
  siteManageRefusal,
  siteTypesAffectedOf,
  siteTypesAffectedWords,
  siteTypesDraftOf,
  siteTypesProblems,
  siteTypesToSend,
  isNewInForm,
  withoutSiteField,
  withSiteFieldKind,
  type SiteEditionRow,
  type SiteType,
  type SiteTypes,
  type SiteTypesAffected,
} from '../../../shared/site-editions-manage';
import { readEditionsState, rewroteOf, sendToEditor, settle, unservedNotice, useAlive } from './editionsApi';

// データの型 (v1 §3.5, §4.2; WebGenEngine's data.md §2): the kinds of things the site lists (出展, 協賛, …), each with its
// fields, the field its list is titled by, the order and the card. The declaration is replaced whole, so the form keeps
// what it does not show (a table, links, a logo, translations, notes, hints) as read, and takes out only what would
// name a field that is gone. Saving asks the editor's server first (dryRun) which things would leave the pages.

interface Loaded {
  types: unknown;
  hash: string | null;
  pluginTypes: { id: string; label: string; plugin: string }[];
  /** types.json cannot be read, or is not of the form: said, and saving replaces it. */
  problem: string | null;
}

export function TypesPanel({ edition, onDirty, onClose }: { edition: SiteEditionRow; onDirty: (d: boolean) => void; onClose: () => void }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SiteTypes | null>(null);
  const [sel, setSel] = useState(0);
  // The choices' text as typed (one per line), so an empty line being typed is not taken away at once.
  const [valueText, setValueText] = useState<Record<string, string>>({});
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState<SiteTypesAffected[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; ok: boolean; reload?: boolean } | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const alive = useAlive();

  useEffect(() => {
    let stop = false;
    void sendToEditor('GET', `/api/editions/${edition.id}/types`).then((r) => {
      if (stop) return;
      const a = r.answer;
      if (r.status === 200 && a) {
        const pluginTypes = Array.isArray(a.pluginTypes)
          ? a.pluginTypes.flatMap((p) => (p && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string' ? [{ id: (p as { id: string }).id, label: String((p as { label?: unknown }).label ?? (p as { id: string }).id), plugin: String((p as { plugin?: unknown }).plugin ?? '') }] : []))
          : [];
        setLoaded({ types: a.types ?? null, hash: typeof a.hash === 'string' ? a.hash : null, pluginTypes, problem: typeof a.problem === 'string' ? a.problem : null });
        setDraft(siteTypesDraftOf(a.types));
        setValueText({});
        setSel(0);
        setLoadError(null);
      } else setLoadError(siteManageRefusal(a, 'データの型を読み込めませんでした。'));
    });
    return () => {
      stop = true;
    };
  }, [edition.id, attempt]);

  const base = useMemo(() => (loaded ? siteTypesDraftOf(loaded.types) : null), [loaded]);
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
  if (!loaded || !draft || !base) return <p className="status loading">データの型を読み込んでいます…</p>;
  const readOnly = edition.state === 'past';
  const live = edition.state === 'live';
  const problems = siteTypesProblems(draft, loaded.pluginTypes);
  const current = draft.types[sel] ?? null;
  const setType = (t: SiteType) => setDraft({ ...draft, types: draft.types.map((x, i) => (i === sel ? t : x)) });
  const isNewField = (t: SiteType, f: SiteType['fields'][number]) => isNewInForm(t) || isNewInForm(f);

  async function check() {
    if (!draft || !loaded || problems.length > 0) return;
    setBusy(true);
    setResult(null);
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/types`, { types: siteTypesToSend(draft), expectedHash: loaded.hash, dryRun: true });
    setBusy(false);
    if (r.status === 200 && r.answer) {
      const affected = siteTypesAffectedOf(r.answer.affected);
      if (affected.length === 0 && !live) void save();
      else setConfirm(affected);
      return;
    }
    setResult({ text: r.lost ? siteManageRefusal({ reason: 'unavailable' }) : siteManageRefusal(r.answer, '確かめられませんでした。もう一度試してください。'), ok: false, reload: r.answer?.reason === 'types-changed' });
  }

  async function save() {
    if (!draft || !loaded) return;
    setConfirm(null);
    setBusy(true);
    setResult(null);
    const sent = siteTypesToSend(draft);
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/types`, { types: sent, expectedHash: loaded.hash });
    const reloadWith = (types: unknown, hash: string | null) => {
      setLoaded({ ...loaded, types, hash, problem: null });
      setDraft(siteTypesDraftOf(types));
      setValueText({});
    };
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      reloadWith(r.answer.types ?? null, typeof r.answer.hash === 'string' ? r.answer.hash : null);
      const n = rewroteOf(r.answer);
      const unserved = unservedNotice(r.answer, edition.label);
      setResult(unserved ? { text: unserved.text, ok: false } : { text: `データの型を保存しました。${n === null ? '' : `公開したページ ${n} 件を書き直しました。`}`, ok: true });
      return;
    }
    if (!r.lost) {
      setBusy(false);
      setResult({ text: siteManageRefusal(r.answer, '保存できませんでした。もう一度試してください。'), ok: false, reload: r.answer?.reason === 'types-changed' });
      return;
    }
    setWaiting('答えが届きませんでした。保存できたかどうかを確かめています…');
    const read: { got: { types: unknown; hash: string | null } | null } = { got: null };
    const outcome = await settle(async () => {
      const s = await readEditionsState();
      if (s?.switching) return 'running';
      const g = await sendToEditor('GET', `/api/editions/${edition.id}/types`);
      if (g.status !== 200 || !g.answer) return null;
      read.got = { types: g.answer.types ?? null, hash: typeof g.answer.hash === 'string' ? g.answer.hash : null };
      return sameJson(read.got.types, sent) ? 'done' : 'not-done';
    }, alive);
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done' && read.got) {
      reloadWith(read.got.types, read.got.hash);
      setResult({ text: 'データの型を保存しました（答えは届きませんでしたが、読み直して確かめました）。', ok: true });
    } else setResult({ text: outcome === 'not-done' ? '答えが届かず、データの型は保存されていませんでした。もう一度「保存する」を押してください。' : '答えが届かず、保存できたかどうかを確かめられませんでした。しばらくしてから「データの型」を開き直して確かめてください。', ok: false });
  }

  const otherTypeIds = (t: SiteType) => draft.types.filter((x) => x.id !== t.id).map((x) => x.id);
  const fieldsOf = (t: SiteType, kinds: string[]) => t.fields.filter((f) => kinds.includes(f.type));
  const problemsHere = problems.filter((p) => p.type === sel);

  const typeEditor = (t: SiteType) => {
    const newType = isNewInForm(t);
    const move = (from: number, to: number) => {
      const fields = [...t.fields];
      const [f] = fields.splice(from, 1);
      fields.splice(to, 0, f!);
      setType({ ...t, fields });
    };
    // A value left undefined takes the key out (a field never carries "required": undefined).
    const setField = (name: string, patch: Partial<SiteType['fields'][number]>) =>
      setType(
        mendSiteType({
          ...t,
          fields: t.fields.map((f) => {
            if (f.name !== name) return f;
            const next = { ...f, ...patch };
            for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
            return next;
          }),
        }),
      );
    return (
      <div className="site-type" data-testid="site-type-editor">
        <div className="site-type-head">
          <label className="site-field">
            型の名前（例：出展）
            <input value={t.label} onChange={(ev) => setType({ ...t, label: ev.target.value })} data-testid="site-type-label" />
          </label>
          <label className="site-field">
            型の id{newType ? '（英小文字で始め、英小文字・数字 16 文字まで。あとから変えられません）' : ''}
            {newType ? <input value={t.id} onChange={(ev) => setType({ ...t, id: ev.target.value.trim() })} autoComplete="off" data-testid="site-type-id" /> : <code className="site-type-code">{t.id}</code>}
          </label>
        </div>

        <fieldset className="site-type-group">
          <legend>項目</legend>
          <ol className="site-type-fields">
            {t.fields.map((f, j) => {
              const newField = isNewField(t, f);
              const known = SITE_FIELD_KINDS.some(([k]) => k === f.type);
              const key = `${sel}:${f.name}`;
              const fieldProblems = problemsHere.filter((p) => p.field === j);
              return (
                <li key={`${j}:${f.name}`} className="site-type-field" data-testid="site-type-field" data-field={f.name}>
                  <label className="site-field">
                    項目の名前
                    <input value={f.label} onChange={(ev) => setField(f.name, { label: ev.target.value })} data-testid="site-field-label" />
                  </label>
                  <label className="site-field">
                    id
                    {newField ? (
                      <input value={f.name} onChange={(ev) => setType(renameSiteField(t, f.name, ev.target.value.trim()))} autoComplete="off" spellCheck={false} data-testid="site-field-name" />
                    ) : (
                      <code className="site-type-code">{f.name}</code>
                    )}
                  </label>
                  <label className="site-field">
                    種類
                    <select
                      value={f.type}
                      disabled={!known}
                      onChange={(ev) => setType(withSiteFieldKind(t, f.name, ev.target.value, otherTypeIds(t)[0] ?? null))}
                      data-testid="site-field-kind"
                    >
                      {SITE_FIELD_KINDS.map(([k, w]) => (
                        <option key={k} value={k}>
                          {w}
                        </option>
                      ))}
                      {!known && <option value={f.type}>{f.type}</option>}
                    </select>
                  </label>
                  <label className="site-check">
                    <input type="checkbox" checked={f.required === true} onChange={(ev) => setField(f.name, ev.target.checked ? { required: true } : { required: undefined })} />
                    必須
                  </label>
                  {f.type === 'choice' && (
                    <label className="site-field site-type-wide">
                      選択肢（1 行に 1 つ）
                      <textarea
                        rows={Math.min(8, Math.max(3, (f.values ?? []).length + 1))}
                        value={valueText[key] ?? (f.values ?? []).join('\n')}
                        onChange={(ev) => {
                          setValueText({ ...valueText, [key]: ev.target.value });
                          setField(f.name, { values: ev.target.value.split('\n').map((v) => v.trim()).filter((v) => v !== '') });
                        }}
                        data-testid="site-field-values"
                      />
                    </label>
                  )}
                  {(f.type === 'text' || f.type === 'longtext') && (
                    <label className="site-field">
                      長さの上限（文字。空なら {f.type === 'text' ? 200 : 2000}）
                      <input
                        type="number"
                        min={1}
                        max={f.type === 'text' ? 500 : 5000}
                        value={f.max ?? ''}
                        onChange={(ev) => setField(f.name, { max: ev.target.value === '' ? undefined : Number(ev.target.value) })}
                      />
                    </label>
                  )}
                  {f.type === 'ref' && (
                    <label className="site-field">
                      指す型
                      <select value={f.to ?? ''} onChange={(ev) => setField(f.name, { to: ev.target.value })}>
                        {!f.to && <option value="">選んでください</option>}
                        {otherTypeIds(t).map((id) => (
                          <option key={id} value={id}>
                            {draft.types.find((x) => x.id === id)?.label || id}
                          </option>
                        ))}
                        {f.to && !otherTypeIds(t).includes(f.to) && <option value={f.to}>{f.to}（無い型）</option>}
                      </select>
                    </label>
                  )}
                  <span className="site-type-field-actions">
                    <button type="button" className="secondary" disabled={j === 0} aria-label={`「${f.label || f.name}」を上へ`} onClick={() => move(j, j - 1)}>
                      ↑
                    </button>
                    <button type="button" className="secondary" disabled={j === t.fields.length - 1} aria-label={`「${f.label || f.name}」を下へ`} onClick={() => move(j, j + 1)}>
                      ↓
                    </button>
                    <button type="button" className="secondary site-manage-remove" aria-label={`「${f.label || f.name}」を消す`} onClick={() => setType(withoutSiteField(t, f.name))} data-testid="site-field-remove">
                      消す
                    </button>
                  </span>
                  {fieldProblems.map((p, i) => (
                    <span key={i} className="site-field-error site-type-wide">
                      {p.words}
                    </span>
                  ))}
                </li>
              );
            })}
          </ol>
          <button
            type="button"
            className="secondary"
            disabled={t.fields.length >= 30}
            onClick={() => setType({ ...t, fields: [...t.fields, { name: newSiteFieldName(t), label: '', type: 'text', _new: true }] })}
            data-testid="site-field-add"
          >
            項目を足す
          </button>
        </fieldset>

        <fieldset className="site-type-group">
          <legend>一覧での出し方</legend>
          <label className="site-field">
            題名にする項目（1 行の文字）
            <select
              value={t.title ?? ''}
              onChange={(ev) => {
                const next: SiteType = { ...t };
                if (ev.target.value) next.title = ev.target.value;
                else delete next.title;
                setType(next);
              }}
              data-testid="site-type-title"
            >
              <option value="">選んでください</option>
              {fieldsOf(t, ['text']).map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label || f.name}
                </option>
              ))}
            </select>
          </label>
          <div className="site-field">
            <span>並べる順（上から順に比べます。5 つまで）</span>
            <span className="site-type-sort">
              {(t.sort ?? []).map((n, i) => (
                <span key={n} className="chip site-type-chip">
                  {i + 1}. {t.fields.find((f) => f.name === n)?.label || n}
                  <button type="button" className="quiet" aria-label={`並べる順から「${n}」を外す`} onClick={() => setType(mendSiteType({ ...t, sort: (t.sort ?? []).filter((x) => x !== n) }))}>
                    ×
                  </button>
                </span>
              ))}
              {(t.sort ?? []).length < 5 && (
                <select
                  value=""
                  aria-label="並べる順に足す項目"
                  onChange={(ev) => ev.target.value && setType({ ...t, sort: [...(t.sort ?? []), ev.target.value] })}
                >
                  <option value="">足す…</option>
                  {fieldsOf(t, ['choice', 'int', 'text'])
                    .filter((f) => !(t.sort ?? []).includes(f.name))
                    .map((f) => (
                      <option key={f.name} value={f.name}>
                        {f.label || f.name}
                      </option>
                    ))}
                </select>
              )}
            </span>
          </div>
          <div className="site-type-card">
            <span className="site-type-card-title">カード（一覧をカードで出すときの置き場所）</span>
            {SITE_CARD_PLACES.map((p) =>
              p.many ? (
                <div key={p.place} className="site-field">
                  <span>{p.label}</span>
                  <span className="site-access-chips">
                    {fieldsOf(t, p.kinds).map((f) => {
                      const chosen = Array.isArray(t.card?.meta) ? (t.card.meta as string[]) : [];
                      return (
                        <label key={f.name} className="status-option">
                          <input
                            type="checkbox"
                            checked={chosen.includes(f.name)}
                            onChange={() => {
                              const meta = chosen.includes(f.name) ? chosen.filter((x) => x !== f.name) : [...chosen, f.name];
                              setType(mendSiteType({ ...t, card: { ...(t.card ?? {}), meta } }));
                            }}
                          />
                          {f.label || f.name}
                        </label>
                      );
                    })}
                    {fieldsOf(t, p.kinds).length === 0 && <span className="hint">合う項目がありません。</span>}
                  </span>
                </div>
              ) : (
                <label key={p.place} className="site-field">
                  {p.label}
                  <select
                    value={typeof t.card?.[p.place] === 'string' ? (t.card[p.place] as string) : ''}
                    onChange={(ev) => {
                      const card = { ...(t.card ?? {}) };
                      if (ev.target.value) card[p.place] = ev.target.value;
                      else delete card[p.place];
                      setType(mendSiteType({ ...t, card }));
                    }}
                  >
                    <option value="">出さない</option>
                    {fieldsOf(t, p.kinds).map((f) => (
                      <option key={f.name} value={f.name}>
                        {f.label || f.name}
                      </option>
                    ))}
                  </select>
                </label>
              ),
            )}
          </div>
        </fieldset>
        {problemsHere
          .filter((p) => p.field === undefined)
          .map((p, i) => (
            <p key={i} className="site-field-error">
              {p.words}
            </p>
          ))}
        <div className="site-form-actions">
          <button
            type="button"
            className="secondary site-manage-remove"
            onClick={() => {
              setDraft({ ...draft, types: draft.types.filter((_, i) => i !== sel) });
              setSel(Math.max(0, sel - 1));
            }}
            data-testid="site-type-remove"
          >
            この型を消す
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="site-form site-types">
      <h4>データの型（一覧の項目）</h4>
      <p className="hint">協賛・出展など、サイトで一覧にするものの型です。項目の id と型の id は、作ったあとは変えられません（中身がその名前で保存されているため）。保存する前に、ページに出なくなる件が無いかを確かめます。</p>
      {readOnly && <p className="status info">過去のサイトは直せません。</p>}
      {loaded.problem && (
        <p className="status warning" data-testid="site-types-problem">
          このサイトのデータの型のファイルに誤りがあり、今はこのサイトを開けません（{loaded.problem}）。直して保存すると置き換えます。
        </p>
      )}
      {loaded.pluginTypes.length > 0 && (
        <p className="hint" data-testid="site-types-plugins">
          プラグインの型（ここでは直せません）：{loaded.pluginTypes.map((p) => `${p.label}（${p.id}）`).join('、')}
        </p>
      )}
      <fieldset className="site-form-group" disabled={readOnly || busy}>
        <legend className="sr-only">データの型</legend>
        <div className="site-editions filter-chips" role="group" aria-label="直す型">
          {draft.types.map((t, i) => (
            <button key={i} type="button" className="filter-chip" aria-pressed={i === sel} onClick={() => setSel(i)} data-testid="site-type-tab">
              {t.label.trim() || t.id || '（名前なし）'}
              {problems.some((p) => p.type === i) && <span className="site-field-error">（直すところあり）</span>}
            </button>
          ))}
          <button
            type="button"
            className="secondary"
            disabled={draft.types.length >= 20}
            onClick={() => {
              setDraft({ ...draft, types: [...draft.types, newSiteType([...draft.types.map((t) => t.id), ...loaded.pluginTypes.map((p) => p.id)])] });
              setSel(draft.types.length);
            }}
            data-testid="site-type-add"
          >
            型を足す
          </button>
        </div>
        {draft.types.length === 0 && <p className="empty">型はありません。{base.types.length > 0 ? '保存すると、型の宣言を外します。' : '「型を足す」から作ります。'}</p>}
        {current && typeEditor(current)}
      </fieldset>
      {waiting && <p className="status loading">{waiting}</p>}
      {result && (
        <p className={`status ${result.ok ? 'ok' : 'error'}`} role={result.ok ? 'status' : 'alert'} data-testid="site-types-result">
          {result.text}
          {result.reload && (
            <button type="button" className="secondary" onClick={() => setAttempt((n) => n + 1)}>
              読み込み直す（直した内容は捨てます）
            </button>
          )}
        </p>
      )}
      {confirm && (
        <div className="status warning site-confirm" role="alert" data-testid="site-types-confirm">
          {confirm.length > 0 && (
            <>
              <span>保存すると、次の件に影響があります。</span>
              <ul className="site-manage-details">
                {confirm.map((a) => (
                  <li key={`${a.type}:${a.reason}`}>
                    {siteTypesAffectedWords(a)}
                    {a.ids.length > 0 && <span className="site-switch-note">（{a.ids.slice(0, 5).join('、')}{a.ids.length > 5 ? ' ほか' : ''}）</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {live && <p>「{edition.label}」は公開中です。保存すると、公開中のすべてのページが書き直されます。</p>}
          {!live && <p>保存すると、このサイトの公開したページが書き直されます。</p>}
          <button type="button" onClick={() => void save()} data-testid="site-types-confirm-yes">
            {confirm.length > 0 ? 'それでも保存する' : '保存する'}
          </button>
          <button type="button" className="secondary" onClick={() => setConfirm(null)}>
            やめる
          </button>
        </div>
      )}
      {problems.length > 0 && !readOnly && <p className="status error">赤字のところを直すと保存できます。</p>}
      <div className="site-form-actions">
        {!readOnly && (
          <>
            <button type="button" disabled={!changed || problems.length > 0 || busy || confirm !== null} onClick={() => void check()} data-testid="site-types-save">
              {busy ? '確かめています…' : '保存する'}
            </button>
            {changed && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  setDraft(structuredClone(base));
                  setValueText({});
                  setSel(0);
                }}
              >
                元に戻す
              </button>
            )}
          </>
        )}
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>
          閉じる
        </button>
      </div>
    </div>
  );
}
