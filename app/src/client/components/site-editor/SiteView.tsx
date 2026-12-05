import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  siteEditionsOf,
  siteEditionStateName,
  siteEditorBase,
  siteEditorPostHref,
  siteLangName,
  sitePageRows,
  sortSitePages,
  SITE_EDITOR_PREFIX,
  type SiteEditorAccess,
  type SiteEditorAccessResponse,
  type SiteEditorDeletedPagesResponse,
  type SiteEditorMetaResponse,
  type SiteEditorPagesResponse,
  type SiteEditorResult,
  type SiteEditorScopeRule,
  type SiteEditorSitePage,
  type SiteEditorVersion,
} from '../../../shared/site-editor';
import { api, ApiFailure, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { RuleFields, ScopeRules, type TypesState } from './AccessRules';
import { EditionsManager } from './EditionsManager';
import './site-editor.css';

/**
 * The Webサイト tab (2026-11-23; before, a part of the settings): the site's own pages (2026-12-03, since iyakusai.com is
 * written by the editor) and the blog's posts, whether each is on the site, the way to write a new post, and for the
 * access administrators who may write and who may publish. The tab is there only for people who may write (and access
 * administrators), once the server says the editor is on (App.tsx). The editor itself opens in a browser tab of its own
 * (WebGenEngine, behind this app: docs/site-editor.md); coming back here reads the lists again.
 */
export function SiteView() {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SiteEditorMetaResponse>('GET', '/api/site-editor/meta', undefined, signal);
    },
    [refresh],
  );
  const meta = useLoader(load);
  const m = meta.data;
  // A server without the editor (404), an error, or a person who may not write: the page says why it is empty.
  const absent = meta.error !== null || (!!m && (!m.enabled || (!m.canEdit && !m.canAdminister)));
  // The site's editions (2026-12-04): next year's site is made beside this year's. Asked once the editor is on for this
  // person; an editor's server that keeps none answers 404, and the tab is then as it was (the live site only).
  const askEditions = !!m && !absent;
  // Read again after the access administrators change them (年のサイトの管理, 2026-12-05).
  const [editionsRefresh, setEditionsRefresh] = useState(0);
  const loadEditions = useCallback(
    (signal: AbortSignal) => {
      void editionsRefresh;
      // The answer as it came (the managing part reads more of it); null from a server that keeps none (404).
      return askEditions
        ? api<unknown>('GET', `${SITE_EDITOR_PREFIX}/api/editions`, undefined, signal).then(
            (answer): { answer: unknown } => ({ answer: answer ?? {} }),
            (err: unknown) => {
              if (err instanceof ApiFailure && err.status === 404) return { answer: null };
              throw err;
            },
          )
        : Promise.resolve(null);
    },
    [askEditions, editionsRefresh],
  );
  const editionsLoaded = useLoader(loadEditions);
  const editions = useMemo(() => siteEditionsOf(editionsLoaded.data?.answer ?? null), [editionsLoaded.data]);
  const [chosen, choose] = useState<string | null>(rememberedEdition);
  // The one chosen, if the server still has it; else the live one. None without editions.
  const edition = editions.find((e) => e.id === chosen) ?? editions.find((e) => e.state === 'live') ?? null;
  const pick = (id: string) => {
    choose(id);
    rememberEdition(id);
  };
  // A past edition is read only (the editor's server refuses its changes); next year's is written, its posts too (to
  // see their look), but the blog runs on across the years: posts for readers are written on the live site.
  const state = edition?.state ?? 'live';
  // The posts are listed for a person who may write them; with kinds split off (2026-11-30), someone may write other
  // kinds only, and opens the editor for those.
  const editPosts = !!m && (m.canEditPosts ?? m.canEdit);
  // The site's pages likewise (2026-12-03).
  const editPages = !!m && (m.canEditPages ?? m.canEdit);
  const base = siteEditorBase(edition?.id);
  const editorUrl = edition ? `${base}/editor/posts.html` : (m?.editorUrl ?? `${SITE_EDITOR_PREFIX}/editor/posts.html`);
  const siteUrl = edition ? (edition.url ?? (state === 'live' ? (m?.siteUrl ?? null) : null)) : (m?.siteUrl ?? null);
  const liveLabel = editions.find((e) => e.state === 'live')?.label ?? '公開中のサイト';
  // The lists wait for the editions (one short request), so they are read once, from the right edition; reading the
  // editions again later (after a change of them) keeps the lists on the screen.
  const listsReady = askEditions && editionsLoaded.data !== null;
  return (
    <main className="main site-main" aria-label="Webサイト">
      {meta.loading && !m && <p className="status loading">読み込んでいます…</p>}
      {absent && (
        <section className="site-panel" data-testid="site-absent">
          <h2 className="site-title">Webサイト</h2>
          <p className="hint">このサーバーでは Webサイトの編集を使っていないか、あなたには書く権限がありません。書けるようにするには、権限管理者に依頼してください。</p>
        </section>
      )}
      {!absent && m && (
        <section className="site-panel" aria-labelledby="site-title" data-testid="site-panel">
          <div className="site-head">
            <h2 id="site-title" className="site-title">
              Webサイト
            </h2>
            <div className="site-head-actions">
              {siteUrl && (
                <a className="button secondary" href={siteUrl} target="_blank" rel="noopener noreferrer" data-testid="site-view">
                  サイトを見る
                </a>
              )}
              {/* The editor's own list: the header and footer, the things of the data types, a new page. The main
                  button stays 新しい記事を書く for a person who writes posts (the same list, its form at the top); on
                  next year's site, where posts for readers are not written, it is the editor itself. */}
              {m.canEdit && state !== 'past' && (
                <a className={editPosts && state === 'live' ? 'button secondary' : 'button'} href={editorUrl} target="_blank" rel="noopener" data-testid="site-open">
                  エディタを開く
                </a>
              )}
              {editPosts && state === 'live' && (
                <a className="button" href={editorUrl} target="_blank" rel="noopener" data-testid="site-new">
                  新しい記事を書く
                </a>
              )}
            </div>
          </div>
          {editions.length > 1 && edition && (
            <div className="site-editions filter-chips" role="group" aria-label="直すサイト" data-testid="site-editions">
              {editions.map((e) => (
                <button key={e.id} type="button" className="filter-chip" aria-pressed={e.id === edition.id} onClick={() => pick(e.id)} data-testid={`site-edition-${e.id}`}>
                  {e.label}
                  <span className="option-count">（{siteEditionStateName(e.state)}）</span>
                </button>
              ))}
            </div>
          )}
          {edition && state === 'preparing' && (
            <p className="status info site-edition-note" data-testid="site-edition-note">
              「{edition.label}」は準備中です。公開すると、試しの場所{edition.url ? `（${edition.url}）` : ''}に出ます。検索には出ませんが、URL を知っている人は見られます。
            </p>
          )}
          {edition && state === 'past' && (
            <p className="status info site-edition-note" data-testid="site-edition-note">
              「{edition.label}」は過去のサイトです。読むだけで、直すことはできません。
            </p>
          )}
          {editionsLoaded.error && (
            <p className="status error" role="alert">
              サイトの版の一覧を読み込めませんでした。{editionsLoaded.error.message}
              <button type="button" className="secondary" onClick={editionsLoaded.retry}>
                もう一度読み込む
              </button>
            </p>
          )}
          {state === 'past' ? null : state === 'preparing' && (editPosts || editPages) ? (
            // Next year's site: its pages are written here; the blog runs on across the years, so posts are written on
            // the live site (one word about posts, not the live site's).
            <p className="hint" data-testid="site-preparing-hint">
              {editPages && 'ページはエディタ（別のタブ）で書きます。書いた内容は自動で下書きに保存され、「公開」を押すまで試しの場所には出ません。'}
              {editPosts && `記事は「${liveLabel}」（公開中のサイト）で書きます。`}
            </p>
          ) : editPosts ? (
            <p className="hint">
              {m.canPublish ? 'あなたは書くことと公開（非公開に戻すことも）ができます。' : '書いた記事は、公開できる人か権限管理者が公開します。'}
              {editPages ? '記事もページもエディタ（別のタブ）で書きます。' : '記事はエディタ（別のタブ）で書きます。'}書いた内容は自動で下書きに保存され、「公開」を押すまでサイトには出ません。
            </p>
          ) : (
            m.canEdit && (
              <p className="hint" data-testid="site-scoped-hint">
                あなたが書けるのは、権限管理者が範囲ごとに分けたうちの、あなたが選ばれている範囲だけです（記事は書けません）。エディタ（別のタブ）で開きます。
              </p>
            )
          )}
          {!listsReady && !editionsLoaded.error && <p className="status loading">読み込んでいます…</p>}
          {listsReady && (editPosts || editPages) && <SiteLists key={edition?.id ?? ''} base={base} readOnly={state === 'past'} newPosts={state === 'live'} editPosts={editPosts} editPages={editPages} canPublish={m.canPublish} />}
          {/* The years' sites themselves (2026-12-05): made, set up, switched, for the access administrators only. */}
          {m.canAdminister && editionsLoaded.data && (
            <EditionsManager answer={editionsLoaded.data.answer} onChanged={() => setEditionsRefresh((n) => n + 1)} onPick={pick} />
          )}
          {/* One rule for every edition: said so where there is a choice of site, so it is not taken for the chosen one's. */}
          {m.canAdminister && <AccessEditor onSaved={() => setRefresh((n) => n + 1)} common={editions.length > 1} />}
        </section>
      )}
    </main>
  );
}

// The edition last chosen on the tab, kept in this browser only (a convenience: without it, the live one).
const EDITION_KEY = 'smm.site.edition';
function rememberedEdition(): string | null {
  try {
    return window.localStorage.getItem(EDITION_KEY);
  } catch {
    return null;
  }
}
function rememberEdition(id: string) {
  try {
    window.localStorage.setItem(EDITION_KEY, id);
  } catch {
    // not kept: the live one next time
  }
}

/**
 * A change sent to the editor's server through this app, as the editor sends it (the server refuses one without
 * X-WGE-Request), to the edition whose paths start at $base.
 */
async function changeOnEditor(base: string, path: string, body: object = {}): Promise<SiteEditorResult> {
  try {
    const res = await fetch(`${base}${path}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-WGE-Request': '1' }, body: JSON.stringify(body) });
    const json = (await res.json().catch(() => null)) as SiteEditorResult | null;
    return json && typeof json.ok === 'boolean' ? json : { ok: false };
  } catch (err) {
    return { ok: false, message: toFailure(err).message };
  }
}

const dayOf = (ms: number) => new Date(ms).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' });

type PagesLoader = ReturnType<typeof useLoader<SiteEditorPagesResponse>>;

/**
 * The site's pages and the blog's posts, from one list of the editor's server (GET /api/pages: the posts as `pages`, a
 * site's pages apart as `sitePages`). Read again when the person comes back from the editor's browser tab.
 */
function SiteLists({ base, readOnly, newPosts, editPosts, editPages, canPublish }: { base: string; readOnly: boolean; newPosts: boolean; editPosts: boolean; editPages: boolean; canPublish: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SiteEditorPagesResponse>('GET', `${base}/api/pages`, undefined, signal);
    },
    [refresh, base],
  );
  const pages = useLoader(load);
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') setRefresh((n) => n + 1);
    };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, []);
  // A blog alone has no pages of its own (no `sitePages`): then there is nothing to list for them.
  const sitePages = editPages ? pages.data?.sitePages : undefined;
  return (
    <>
      {sitePages && <SitePageList base={base} pages={sitePages} />}
      {/* Without the posts' list, which says these itself, the state of the one request is said here. */}
      {!editPosts && pages.error && (
        <p className="status error" role="alert">
          ページの一覧を読み込めませんでした。{pages.error.message}
          <button type="button" className="secondary" onClick={pages.retry}>
            もう一度読み込む
          </button>
        </p>
      )}
      {!editPosts && !pages.data && !pages.error && <p className="status loading">ページの一覧を読み込んでいます…</p>}
      {editPosts && <PostList base={base} readOnly={readOnly} newPosts={newPosts} pages={pages} refresh={refresh} onChanged={() => setRefresh((n) => n + 1)} canPublish={canPublish} />}
    </>
  );
}

/**
 * The site's own pages (2026-12-03): each opens in the editor; its translations are in its row. Changing them (deleting,
 * taking one off the site, a new page, the header and footer) is the editor's: a page of the site is never taken off from
 * here by a slip.
 */
function SitePageList({ base, pages }: { base: string; pages: SiteEditorSitePage[] }) {
  const rows = useMemo(() => sitePageRows(pages), [pages]);
  const published = pages.filter((p) => p.published).length;
  const withTranslations = rows.some((r) => r.translations.length > 0);
  const titleOf = (p: SiteEditorSitePage) => p.title?.trim() || '（題名なし）';
  return (
    <section className="site-posts site-pages" aria-labelledby="site-pages-title" data-testid="site-pages">
      <h3 id="site-pages-title">
        サイトのページ<span className="site-count">{`${pages.length} 件・公開中 ${published} 件`}</span>
      </h3>
      {rows.length === 0 && <p className="empty">まだページはありません。「エディタを開く」から作ります。</p>}
      {rows.length > 0 && (
        <ul className="site-post-list" data-testid="site-page-list">
          {rows.map(({ page, translations }) => {
            // A translation whose original is gone says its language (the editor lists it the same way).
            const orphan = !!page.of && page.of !== page.id;
            return (
              <li key={page.id} className="site-post site-page" data-testid="site-page">
                <a className="site-post-title" href={siteEditorPostHref(page.id, base)} target="_blank" rel="noopener" lang={orphan ? page.lang : undefined}>
                  {titleOf(page)}
                  {orphan && page.lang && <span className="site-page-lang-note">（{siteLangName(page.lang)}版）</span>}
                </a>
                <span className="site-post-date site-page-path">{page.path}</span>
                <span className={`chip ${page.published ? 'site-chip-live' : 'site-chip-draft'}`}>{page.published ? '公開中' : '下書き'}</span>
                {translations.length > 0 && (
                  <span className="site-page-langs">
                    {translations.map((t) => {
                      const name = `${siteLangName(t.lang ?? '')}版`;
                      const state = !t.published ? '下書き' : t.stale ? '元のページより古い' : null;
                      return (
                        <a key={t.id} href={siteEditorPostHref(t.id, base)} target="_blank" rel="noopener" aria-label={`「${titleOf(page)}」の${name}を開く${state ? `（${state}）` : ''}`} data-testid="site-page-translation">
                          {name}
                          {state && <span className="site-page-lang-note">（{state}）</span>}
                        </a>
                      );
                    })}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > 0 && (
        <p className="hint">
          題名を押すと、そのページがエディタ（別のタブ）で開きます。{withTranslations ? '翻訳は、その行の「英語版」などから開きます。' : ''}
          ヘッダー・フッターと一覧の項目（協賛など）、新しいページは「エディタを開く」から直します。
        </p>
      )}
    </section>
  );
}

/**
 * The posts, newest first. A draft can be deleted (2026-11-24): the editor's server keeps it, so deleting asks nothing
 * first and offers 元に戻す instead; a published post is made a draft first, so deleting never changes the site. A
 * person who may publish makes a published post a draft with 非公開に戻す (2026-11-26, WebGenEngine #26): it leaves the
 * site at once, so it asks first.
 */
function PostList({ base, readOnly, newPosts, pages, refresh, onChanged, canPublish }: { base: string; readOnly: boolean; newPosts: boolean; pages: PagesLoader; refresh: number; onChanged: () => void; canPublish: boolean }) {
  const loadDeleted = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SiteEditorDeletedPagesResponse>('GET', `${base}/api/deleted-pages`, undefined, signal);
    },
    [refresh, base],
  );
  const deleted = useLoader(loadDeleted);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; ok: boolean; undo?: { id: string; title: string } } | null>(null);
  // The post whose 非公開に戻す waits for a yes in its row.
  const [asking, setAsking] = useState<string | null>(null);
  const list = useMemo(() => sortSitePages(pages.data?.pages ?? []), [pages.data]);
  const published = list.filter((p) => p.published).length;
  const gone = deleted.data?.pages ?? [];

  // Asked in the row first (the post leaves the site at once). The live version is read then, so a post published
  // again meanwhile is not taken off by an old list.
  async function unpublish(id: string, title: string) {
    setAsking(null);
    setBusy(id);
    setNotice(null);
    let res: SiteEditorResult;
    try {
      const versions = await api<{ ok: boolean; versions: SiteEditorVersion[] }>('GET', `${base}/api/pages/${encodeURIComponent(id)}/versions`);
      const live = versions.versions.find((v) => v.live);
      res = live ? await changeOnEditor(base, `/api/pages/${encodeURIComponent(id)}/undo-publish`, { versionId: live.id, unpublish: true }) : { ok: false, reason: 'not-published' };
    } catch (err) {
      res = { ok: false, message: toFailure(err).message };
    }
    setBusy(null);
    onChanged();
    // An editor's server older than WebGenEngine #26 ignores "unpublish" and goes back to the version before.
    if (res.ok && res.published) {
      setNotice({ text: `「${title}」は 1 つ前の公開版に戻っただけで、まだ公開中です。編集サーバーの版が古いため、システム課に連絡してください。`, ok: false });
      return;
    }
    if (res.ok) {
      setNotice({ text: `「${title}」を非公開に戻しました。下書きとして一覧にあります。`, ok: true });
      return;
    }
    const why: Record<string, string> = {
      'not-published': 'この記事はすでに公開されていません。',
      'not-live': 'ほかの人が公開し直したため、非公開に戻せませんでした。もう一度押してください。',
    };
    setNotice({ text: (res.reason && why[res.reason]) ?? res.message ?? '非公開に戻せませんでした。もう一度押してください。', ok: false });
  }

  async function change(id: string, action: 'delete' | 'restore', title: string) {
    setBusy(id);
    setNotice(null);
    const res = await changeOnEditor(base, `/api/pages/${encodeURIComponent(id)}/${action}`);
    setBusy(null);
    onChanged();
    if (res.ok) {
      setNotice(action === 'delete' ? { text: `「${title}」を削除しました。`, ok: true, undo: { id, title } } : { text: `「${title}」を元に戻しました。下書きとして一覧にあります。`, ok: true });
      return;
    }
    const why: Record<string, string> = {
      published: canPublish ? 'この記事は公開中のため削除できません。「非公開に戻す」を押してから削除してください。' : 'この記事は公開中のため削除できません。公開できる人か権限管理者に、非公開に戻してもらってから削除してください。',
      deleted: 'この記事はすでに削除されています。',
      'not-deleted': 'この記事はすでに一覧に戻っています。',
    };
    setNotice({ text: (res.reason && why[res.reason]) ?? res.message ?? (action === 'delete' ? '削除できませんでした。もう一度押してください。' : '元に戻せませんでした。もう一度押してください。'), ok: false });
  }

  return (
    <section className="site-posts" aria-labelledby="site-posts-title">
      <h3 id="site-posts-title">
        記事<span className="site-count">{pages.data ? `${list.length} 件・公開中 ${published} 件` : ''}</span>
      </h3>
      {notice && (
        <p className={`status ${notice.ok ? 'info' : 'error'}`} role="status" data-testid="site-notice">
          {notice.text}
          {notice.undo && (
            <button type="button" className="secondary" disabled={busy !== null} onClick={() => void change(notice.undo!.id, 'restore', notice.undo!.title)} data-testid="site-undo">
              元に戻す
            </button>
          )}
        </p>
      )}
      {pages.error && (
        <p className="status error" role="alert">
          記事の一覧を読み込めませんでした。{pages.error.message}
          <button type="button" className="secondary" onClick={pages.retry}>
            もう一度読み込む
          </button>
        </p>
      )}
      {!pages.data && !pages.error && <p className="status loading">記事の一覧を読み込んでいます…</p>}
      {pages.data && list.length === 0 && <p className="empty">{newPosts ? 'まだ記事はありません。「新しい記事を書く」から始めます。' : 'まだ記事はありません。'}</p>}
      {list.length > 0 && (
        <ul className="site-post-list" data-testid="site-posts">
          {list.map((p) => (
            <li key={p.id} className="site-post" data-testid="site-post">
              <a className="site-post-title" href={siteEditorPostHref(p.id, base)} target="_blank" rel="noopener">
                {p.title?.trim() || '（題名なし）'}
              </a>
              <span className="site-post-date">{p.date ? p.date.replaceAll('-', '/') : '日付なし'}</span>
              <span className={`chip ${p.published ? 'site-chip-live' : 'site-chip-draft'}`}>{p.published ? '公開中' : '下書き'}</span>
              {!p.published && !readOnly && (
                <button type="button" className="secondary site-post-delete" disabled={busy !== null} aria-label={`「${p.title?.trim() || '題名なし'}」を削除`} onClick={() => void change(p.id, 'delete', p.title?.trim() || '題名なし')} data-testid="site-post-delete">
                  {busy === p.id ? '削除しています…' : '削除'}
                </button>
              )}
              {p.published && canPublish && !readOnly && (
                <button type="button" className="secondary site-post-unpublish" disabled={busy !== null || asking === p.id} aria-label={`「${p.title?.trim() || '題名なし'}」を非公開に戻す`} onClick={() => { setNotice(null); setAsking(p.id); }} data-testid="site-post-unpublish">
                  {busy === p.id ? '戻しています…' : '非公開に戻す'}
                </button>
              )}
              {asking === p.id && (
                <div className="status warning site-post-confirm" role="alert" data-testid="site-unpublish-confirm">
                  <p>「{p.title?.trim() || '題名なし'}」を非公開に戻しますか？ サイトから外れます。書いた内容は下書きに残り、エディタでもう一度公開すれば戻ります。</p>
                  <button type="button" disabled={busy !== null} onClick={() => void unpublish(p.id, p.title?.trim() || '題名なし')} data-testid="site-unpublish-yes">
                    非公開に戻す
                  </button>{' '}
                  <button type="button" className="secondary" onClick={() => setAsking(null)} data-testid="site-unpublish-no">
                    やめる
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {list.length > 0 && !readOnly && <p className="hint">題名を押すと、その記事がエディタ（別のタブ）で開きます。下書きは「削除」で一覧から外せます。{canPublish ? '公開中の記事は「非公開に戻す」で下書きにしてから削除します。' : '公開中の記事を非公開に戻せるのは、公開できる人と権限管理者です。'}</p>}
      {deleted.error && (
        <p className="status error">
          削除した記事を読み込めませんでした。{deleted.error.message}
          <button type="button" className="secondary" onClick={deleted.retry}>
            もう一度読み込む
          </button>
        </p>
      )}
      {gone.length > 0 && !readOnly && (
        <details className="site-trash" data-testid="site-trash">
          <summary>削除した記事（{gone.length} 件）</summary>
          <p className="hint">元に戻すと、下書きとして一覧に戻ります。</p>
          <ul className="site-post-list">
            {gone.map((p) => (
              <li key={p.id} className="site-post site-trash-post" data-testid="site-trash-post">
                <span className="site-post-title">{p.title.trim() || '（題名なし）'}</span>
                <span className="site-post-date">{dayOf(p.deletedAt)} に削除</span>
                <button type="button" className="secondary" disabled={busy !== null} aria-label={`「${p.title.trim() || '題名なし'}」を元に戻す`} onClick={() => void change(p.id, 'restore', p.title.trim() || '題名なし')} data-testid="site-trash-restore">
                  {busy === p.id ? '戻しています…' : '元に戻す'}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

type Draft = Pick<SiteEditorAccess, 'editors' | 'publishers'> & { scopes: Record<string, SiteEditorScopeRule> };

const draftOf = (a: SiteEditorAccess): Draft => ({ editors: a.editors, publishers: a.publishers, scopes: a.scopes ?? {} });
/** Two drafts that choose the same (the kinds in any order). */
const sameDraft = (a: Draft, b: Draft) => {
  const keyed = (d: Draft) => JSON.stringify([d.editors, d.publishers, Object.keys(d.scopes).sort().map((k) => [k, d.scopes[k]!.editors, d.scopes[k]!.publishers])]);
  return keyed(a) === keyed(b);
};

/** Who may write and who may publish, for the access administrators: for the whole site, and for kinds split off. */
function AccessEditor({ onSaved, common }: { onSaved: () => void; common: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SiteEditorAccessResponse>('GET', '/api/site-editor/access', undefined, signal);
    },
    [refresh],
  );
  const loaded = useLoader(load);
  // The split by kind of thing, where the server turns it on (site-editor.json `scopes`); else the screen is as before.
  const scopesOn = loaded.data?.scopesEnabled === true;
  // The data types, as the editor's server declares them (a server without them, or an older one, has none). Asked
  // only where the split is on.
  const loadTypes = useCallback(
    (signal: AbortSignal) => (scopesOn ? api<{ ok?: boolean; types?: { id: string; label: string }[] }>('GET', `${SITE_EDITOR_PREFIX}/api/ping`, undefined, signal) : Promise.resolve(null)),
    [scopesOn],
  );
  const ping = useLoader(loadTypes);
  const types: TypesState = ping.error
    ? { state: 'error', retry: ping.retry }
    : !ping.data
      ? { state: 'loading' }
      : { state: 'ok', types: (Array.isArray(ping.data.types) ? ping.data.types : []).filter((t) => typeof t?.id === 'string' && typeof t?.label === 'string') };
  const data = loaded.data;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [seen, setSeen] = useState<number | null>(null);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState('');
  if (data && seen !== data.access.version) {
    setSeen(data.access.version);
    setDraft(draftOf(data.access));
  }
  const people = useMemo(() => {
    const q = filter.trim().normalize('NFKC').toLowerCase();
    return (data?.choices.people ?? []).filter((p) => !q || p.name.normalize('NFKC').toLowerCase().includes(q) || p.departments.some((d) => d.includes(q)));
  }, [data, filter]);
  if (loaded.error) return <p className="status error">書ける人・公開できる人を読み込めませんでした。{toFailure(loaded.error).message}</p>;
  if (!data || !draft) return null;

  const changed = !sameDraft(draft, draftOf(data.access));

  async function save() {
    if (!draft || !data) return;
    setSaving(true);
    setMessage(null);
    // A data type's name goes with its rule, as the editor's server says it now, for the words of a refusal.
    const labels = new Map(types.state === 'ok' ? types.types.map((t) => [`type:${t.id}`, t.label]) : []);
    const scopes = Object.fromEntries(
      Object.entries(draft.scopes).map(([scope, r]) => {
        const label = scope.startsWith('type:') ? (labels.get(scope) ?? r.label) : undefined;
        return [scope, { editors: r.editors, publishers: r.publishers, ...(label ? { label } : {}) }];
      }),
    );
    try {
      await api<SiteEditorAccessResponse>('PUT', '/api/site-editor/access', { editors: draft.editors, publishers: draft.publishers, ...(scopesOn ? { scopes } : {}), expectedVersion: data.access.version });
      setMessage({ text: '保存しました。次に開いたときから効きます。', ok: true });
      setRefresh((n) => n + 1);
      onSaved();
    } catch (err) {
      setMessage({ text: toFailure(err).message, ok: false });
    } finally {
      setSaving(false);
    }
  }

  const nameOf = new Map(data.choices.people.map((p) => [p.id, p.name]));
  const choices = {
    departments: data.choices.departments,
    // People chosen before who are no longer members stay listed, so they can be taken off.
    peopleIds: (chosen: string[]) => [...new Set([...people.map((p) => p.id), ...chosen.filter((id) => !nameOf.has(id))])],
    personLabel: (id: string) => nameOf.get(id) ?? '（委員でなくなった人）',
  };

  return (
    <section className="site-access" aria-labelledby="site-access-title" data-testid="site-access">
      <h3 id="site-access-title">{common ? '書ける人・公開できる人（全部の年のサイトに共通）' : '書ける人・公開できる人'}</h3>
      {common && (
        <p className="hint" data-testid="site-access-common">
          ここで選ぶ人と範囲ごとの分け方は、上で選んだ年だけでなく、どの年のサイトにも同じように効きます。
        </p>
      )}
      <p className="hint">権限管理者は、選ばなくても書くことと公開ができます。{data.access.updatedAt ? `最後の変更：${new Date(data.access.updatedAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}（${data.access.updatedByName ?? '不明'}）` : 'まだ画面から変えていません（サーバーの設定の値です）。'}</p>

      <RuleFields
        rule={draft}
        onChange={(next) => setDraft({ ...draft, editors: next.editors, publishers: next.publishers })}
        names={{ scope: 'site-editors-scope', editorDept: 'site-editor-dept', editorPerson: 'site-editor-person', publisherDept: 'site-publisher-dept', publisherPerson: 'site-publisher-person' }}
        choices={choices}
      />

      <label className="site-access-filter">
        人の絞り込み
        <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="名前や部局で絞り込む" />
      </label>

      {scopesOn && <ScopeRules scopes={draft.scopes} onChange={(scopes) => setDraft({ ...draft, scopes })} whole={draft} types={types} choices={choices} />}

      <div className="site-access-actions">
        <button type="button" onClick={() => void save()} disabled={!changed || saving} data-testid="site-access-save">
          {saving ? '保存しています…' : '保存する'}
        </button>
        {changed && (
          <button type="button" className="secondary" onClick={() => setDraft(draftOf(data.access))}>
            元に戻す
          </button>
        )}
      </div>
      {message && (
        <p className={`status ${message.ok ? 'info' : 'error'}`} role="status">
          {message.text}
        </p>
      )}
    </section>
  );
}
