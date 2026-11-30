import { useState } from 'react';
import { SITE_EDITOR_FIXED_SCOPES, siteEditorScopeName, type SiteEditorRule, type SiteEditorScopeRule } from '../../../shared/site-editor';

// The choosers of who may write and who may publish (the Webサイト tab, access administrators only): one rule's
// fields, used for the whole site and for each kind of thing, and the list of kinds that may have a rule of their own
// (2026-11-30, 編集の分担 G8; docs/site-editor.md §3).

interface Choices {
  departments: string[];
  /** The people to offer, with those chosen before who are no longer members (so they can be taken off). */
  peopleIds: (chosen: string[]) => string[];
  personLabel: (id: string) => string;
}

/** The inputs' names: the whole site's keep the names they always had. */
export interface RuleFieldNames {
  scope: string;
  editorDept: string;
  editorPerson: string;
  publisherDept: string;
  publisherPerson: string;
}

const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

function Chips({ name, all, chosen, onToggle, label = (v) => v }: { name: string; all: string[]; chosen: string[]; onToggle: (v: string) => void; label?: (v: string) => string }) {
  return (
    <div className="site-access-chips">
      {all.length === 0 && <span className="hint">候補がありません。</span>}
      {all.map((v) => (
        <label key={v} className="status-option">
          <input type="checkbox" name={name} checked={chosen.includes(v)} onChange={() => onToggle(v)} />
          {label(v)}
        </label>
      ))}
    </div>
  );
}

/** One rule: who may write (everyone, or departments and people) and who may publish (departments and people). */
export function RuleFields({ rule, onChange, names, choices }: { rule: SiteEditorRule; onChange: (next: SiteEditorRule) => void; names: RuleFieldNames; choices: Choices }) {
  const setEditors = (next: Partial<SiteEditorRule['editors']>) => onChange({ ...rule, editors: { ...rule.editors, ...next } });
  const setPublishers = (next: Partial<SiteEditorRule['publishers']>) => onChange({ ...rule, publishers: { ...rule.publishers, ...next } });
  return (
    <>
      <fieldset className="site-access-group">
        <legend>書ける人</legend>
        <div className="site-access-chips">
          <label className="status-option">
            <input type="radio" name={names.scope} checked={rule.editors.everyone} onChange={() => setEditors({ everyone: true })} />
            委員全員
          </label>
          <label className="status-option">
            <input type="radio" name={names.scope} checked={!rule.editors.everyone} onChange={() => setEditors({ everyone: false })} />
            選んだ部局と人だけ
          </label>
        </div>
        {!rule.editors.everyone && (
          <>
            <p className="site-access-sub">部局</p>
            <Chips name={names.editorDept} all={choices.departments} chosen={rule.editors.departments} onToggle={(v) => setEditors({ departments: toggle(rule.editors.departments, v) })} />
            <p className="site-access-sub">人</p>
            <Chips name={names.editorPerson} all={choices.peopleIds(rule.editors.userIds)} chosen={rule.editors.userIds} onToggle={(v) => setEditors({ userIds: toggle(rule.editors.userIds, v) })} label={choices.personLabel} />
          </>
        )}
      </fieldset>

      <fieldset className="site-access-group">
        <legend>公開できる人</legend>
        <p className="site-access-sub">部局（役員会など）</p>
        <Chips name={names.publisherDept} all={choices.departments} chosen={rule.publishers.departments} onToggle={(v) => setPublishers({ departments: toggle(rule.publishers.departments, v) })} />
        <p className="site-access-sub">人</p>
        <Chips name={names.publisherPerson} all={choices.peopleIds(rule.publishers.userIds)} chosen={rule.publishers.userIds} onToggle={(v) => setPublishers({ userIds: toggle(rule.publishers.userIds, v) })} label={choices.personLabel} />
      </fieldset>
    </>
  );
}

/** The data types the editor's server declares (its /api/ping), as far as they could be read. */
export type TypesState = { state: 'loading' } | { state: 'error'; retry: () => void } | { state: 'ok'; types: { id: string; label: string }[] };

/** A rule in a few words, for its row: who writes, who publishes. */
function summary(rule: SiteEditorRule, personLabel: (id: string) => string): string {
  const few = (names: string[]) => (names.length === 0 ? '権限管理者だけ' : names.length <= 3 ? names.join('・') : `${names.slice(0, 3).join('・')} ほか ${names.length - 3}`);
  const writers = rule.editors.everyone ? '委員全員' : few([...rule.editors.departments, ...rule.editors.userIds.map(personLabel)]);
  return `書ける：${writers}／公開：${few([...rule.publishers.departments, ...rule.publishers.userIds.map(personLabel)])}`;
}

/**
 * The kinds of things, each following the whole site's rule until it is split off: then its own rule, chosen the same
 * way, applies to it alone. Taking the split away goes back to the whole site's rule. Nothing changes until 保存する.
 */
export function ScopeRules({
  scopes,
  onChange,
  whole,
  types,
  choices,
}: {
  scopes: Record<string, SiteEditorScopeRule>;
  onChange: (next: Record<string, SiteEditorScopeRule>) => void;
  /** The whole site's rule as drafted: a kind split off starts from it, so splitting alone changes nothing. */
  whole: SiteEditorRule;
  types: TypesState;
  choices: Choices;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const declared = types.state === 'ok' ? types.types : [];
  const declaredIds = new Set(declared.map((t) => `type:${t.id}`));
  const rows: { scope: string; label?: string; gone?: boolean }[] = [
    ...SITE_EDITOR_FIXED_SCOPES.map((scope) => ({ scope })),
    ...declared.map((t) => ({ scope: `type:${t.id}`, label: t.label })),
    // A type split off before that the editor's server no longer declares (or could not say now): kept, so it can be taken away.
    ...Object.keys(scopes)
      .filter((s) => s.startsWith('type:') && !declaredIds.has(s))
      .map((s) => ({ scope: s, label: scopes[s]!.label, gone: types.state === 'ok' })),
  ];

  const split = (scope: string, label: string | undefined) => {
    onChange({ ...scopes, [scope]: { editors: whole.editors, publishers: whole.publishers, ...(label ? { label } : {}) } });
    setOpen(scope);
  };
  const join = (scope: string) => {
    const next = { ...scopes };
    delete next[scope];
    onChange(next);
    if (open === scope) setOpen(null);
  };

  return (
    <section className="site-scopes" aria-labelledby="site-scopes-title" data-testid="site-scopes">
      <h4 id="site-scopes-title">範囲ごとに分ける</h4>
      <p className="hint">分けた範囲には、その範囲で選んだ人だけが効きます（上の「書ける人」「公開できる人」は効きません）。分けていない範囲は上のとおりです。権限管理者は、どの範囲も書くことと公開ができます。</p>
      <ul className="site-scope-list">
        {rows.map(({ scope, label, gone }) => {
          const rule = scopes[scope];
          const name = siteEditorScopeName(scope, label);
          const isOpen = !!rule && open === scope;
          return (
            <li key={scope} className="site-scope" data-testid="site-scope" data-scope={scope}>
              <div className="site-scope-head">
                <span className="site-scope-name">
                  {name}
                  {gone && <span className="site-scope-gone">（編集サーバーに今はない型）</span>}
                </span>
                <span className="site-scope-rule">{rule ? summary(rule, choices.personLabel) : '全体の決まりどおり'}</span>
                <span className="site-scope-actions">
                  {rule ? (
                    <>
                      <button type="button" className="secondary" aria-expanded={isOpen} aria-label={`${name}の決まりを${isOpen ? '閉じる' : '変える'}`} onClick={() => setOpen(isOpen ? null : scope)}>
                        {isOpen ? '閉じる' : '変える'}
                      </button>
                      <button type="button" className="secondary" aria-label={`${name}を全体の決まりに戻す`} onClick={() => join(scope)}>
                        全体の決まりに戻す
                      </button>
                    </>
                  ) : (
                    <button type="button" className="secondary" aria-label={`${name}を分ける`} onClick={() => split(scope, label)}>
                      分ける
                    </button>
                  )}
                </span>
              </div>
              {isOpen && rule && (
                <div className="site-scope-fields" role="group" aria-label={`${name}の書ける人・公開できる人`}>
                  <RuleFields
                    rule={rule}
                    onChange={(next) => onChange({ ...scopes, [scope]: { ...rule, ...next } })}
                    names={{ scope: `${scope}-editors-scope`, editorDept: `${scope}-editor-dept`, editorPerson: `${scope}-editor-person`, publisherDept: `${scope}-publisher-dept`, publisherPerson: `${scope}-publisher-person` }}
                    choices={choices}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {types.state === 'loading' && <p className="status loading">データの型を読み込んでいます…</p>}
      {types.state === 'error' && (
        <p className="status error">
          編集サーバーにつながらないため、データの型を読み込めませんでした。記事・ページ・共通の部分は分けられます。
          <button type="button" className="secondary" onClick={types.retry}>
            もう一度読み込む
          </button>
        </p>
      )}
      {types.state === 'ok' && declared.length === 0 && <p className="hint" data-testid="site-scopes-no-types">データの型ごとに分けるには、編集サーバーに型の宣言（types.json）が要ります。今は型が無いので、記事・ページ・共通の部分だけを分けられます。</p>}
    </section>
  );
}
