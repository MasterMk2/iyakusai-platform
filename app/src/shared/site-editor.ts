// The website editor (2026-11-23): WebGenEngine's editor, behind this app. The app signs people in and decides who may
// edit or publish; the editor's own server (a container of its own) answers only the requests the app signs
// (docs/site-editor.md).

/** Every path of the editor is under this prefix: outside /api/, so the editor's own requests need no X-SMM-CSRF. */
export const SITE_EDITOR_PREFIX = '/site-editor';

/** The client ID the app signs the editor's requests with (svc-auth/v1); the editor's server is told the same. */
export const SITE_EDITOR_CLIENT = 'iyakusai-app';

export interface SiteEditorMetaResponse {
  /** site-editor.json is in place and this person is a committee member who could be named in it. */
  enabled: boolean;
  /** May open the editor: writes the whole site, or at least one kind of thing (2026-11-30, the scopes). */
  canEdit: boolean;
  /** Publishing posts (the list on the tab) and taking a publish back; implies canEditPosts. */
  canPublish: boolean;
  /**
   * Writing posts, when the access administrators split the editing by kind of thing (scopes); absent without scopes,
   * when it is canEdit. The tab lists the posts only for a person who may write them.
   */
  canEditPosts?: boolean;
  /**
   * Writing the site's pages (2026-12-03), when the access administrators split the editing by kind of thing; absent
   * without the split, when it is canEdit. The tab lists the site's pages only for a person who may write them.
   */
  canEditPages?: boolean;
  /** An access administrator: chooses who may write and who may publish. */
  canAdminister: boolean;
  /** The editor's page in this app (the list of posts), for a person who may edit. */
  editorUrl: string | null;
  /** Where the published site is seen, for a person who may edit, when the configuration says. */
  siteUrl: string | null;
}

/** Who may write (edit) and who may publish: the whole site's rule, or one kind of thing's. */
export interface SiteEditorRule {
  /** Writing: every committee member, or only the departments and people listed. */
  editors: { everyone: boolean; departments: string[]; userIds: string[] };
  /** Publishing (and taking a publish back): the departments and people listed. Access administrators always may. */
  publishers: { departments: string[]; userIds: string[] };
}

/** One kind of thing's own rule (2026-11-30, 編集の分担 G8). */
export interface SiteEditorScopeRule extends SiteEditorRule {
  /** A data type's name as the editor's server gave it when the rule was chosen, for the refusals (types only). */
  label?: string;
}

/**
 * What the editing can be split by (2026-11-30): the blog's posts, the site's pages, the parts every page shares (header,
 * footer), and each data type (`type:<the type's id>`, the id as WebGenEngine's data.md §2 allows).
 */
export const SITE_EDITOR_SCOPE_PATTERN = /^(?:posts|pages|parts|type:[a-z][a-z0-9]{0,15})$/;
export const SITE_EDITOR_FIXED_SCOPES = ['posts', 'pages', 'parts'] as const;

/** A kind of thing as the settings screen names it. */
export function siteEditorScopeName(scope: string, label?: string | null): string {
  if (scope === 'posts') return 'ブログの記事';
  if (scope === 'pages') return 'サイトのページ';
  if (scope === 'parts') return '共通の部分（ヘッダー・フッター）';
  return `データ「${label || scope.slice('type:'.length)}」`;
}

/** Who may write (edit) and who may publish (2026-11-23): chosen by the access administrators on the settings screen. */
export interface SiteEditorAccess extends SiteEditorRule {
  /**
   * Rules of their own for some kinds of things (2026-11-30): such a kind follows only its own rule; the others follow
   * the whole site's (editors, publishers). Absent or empty: one rule for everything, as before.
   */
  scopes?: Record<string, SiteEditorScopeRule>;
  /** 0 until the first save on the screen (then the configuration's lists apply). */
  version: number;
  updatedAt: string | null;
  updatedByName: string | null;
}

export interface SiteEditorAccessResponse {
  access: SiteEditorAccess;
  /**
   * The editing may be split by kind of thing on this server (site-editor.json `scopes: true`, 2026-11-30); absent: the
   * screen offers no split.
   */
  scopesEnabled?: true;
  choices: {
    departments: string[];
    people: { id: string; name: string; departments: string[] }[];
  };
}

export const SITE_EDITOR_LIMITS = { departments: 50, people: 200, scopes: 40, label: 40 } as const;

/** The website's tab inside the app (2026-11-23; #/settings/site, its first address under the settings, opens it too). */
export const SITE_HREF = '#/site';

/** A post as the editor's server lists it (GET /site-editor/api/pages, WebGenEngine's blog.md); a site's page has more. */
export interface SiteEditorPage {
  id: string;
  /** Null for a page that has no title yet. */
  title: string | null;
  /** YYYY-MM-DD, or null. */
  date: string | null;
  /** On the site now. */
  published: boolean;
  /** Last save of the draft, in milliseconds. */
  savedAt: number | null;
}

/**
 * A site's page as the editor's server lists it (2026-12-03): a site with a blog lists them apart from the posts
 * (`sitePages`, WebGenEngine's site.md §9), each with where it is written and, on a site in more than one language, its
 * language and the page it translates (i18n.md §8).
 */
export interface SiteEditorSitePage extends SiteEditorPage {
  /** Where it is written when next published (index.html, en/access.html, …). */
  path: string;
  /** Where it is on the site now; null when it is not published. */
  livePath?: string | null;
  /** Its language, on a site in more than one language. */
  lang?: string;
  /** The page it translates. */
  of?: string | null;
  /** Behind its original: the original was published again after this translation was. */
  stale?: boolean | null;
}

export interface SiteEditorPagesResponse {
  ok: boolean;
  pages: SiteEditorPage[];
  /** A site's own pages, apart from the posts (a site with a blog only); absent for a blog alone. */
  sitePages?: SiteEditorSitePage[];
}

/** A deleted post (GET /site-editor/api/deleted-pages, 2026-11-24): kept by the editor's server until it is restored. */
export interface SiteEditorDeletedPage {
  id: string;
  title: string;
  date: string | null;
  /** When it was deleted, in milliseconds. */
  deletedAt: number;
}

export interface SiteEditorDeletedPagesResponse {
  ok: boolean;
  pages: SiteEditorDeletedPage[];
}

/** The editor's server's own answer to a change (WebGenEngine's server.md §2): `ok`, else a reason and maybe words. */
export interface SiteEditorResult {
  ok: boolean;
  reason?: string;
  message?: string;
  /** After undo-publish: the version now live, or null when nothing is published. */
  published?: { id: number } | null;
}

/** One version of a page, newest first (GET /site-editor/api/pages/{id}/versions). */
export interface SiteEditorVersion {
  id: number;
  kind: 'publish' | 'auto';
  at: number;
  revision: number;
  live: boolean;
}

/** The editor opened on one post (or page), of the edition whose paths start at $base (siteEditorBase). */
export function siteEditorPostHref(id: string, base: string = SITE_EDITOR_PREFIX): string {
  return `${base}/editor/index.html#p=${encodeURIComponent(id)}`;
}

/**
 * One edition of the site (2026-12-04, WebGenEngine's editions.md §1): a whole site the editor's server keeps (pages,
 * header and footer, data, pictures, its look). One is live, at the site's root; next year's is prepared beside it at a
 * place search engines are told to leave alone; one switched out is kept in a folder of the site, to read only.
 */
export interface SiteEditorEdition {
  /** Lower-case letters, digits and hyphens (2027). */
  id: string;
  /** What the screens call it (2027 年のサイト). */
  label: string;
  state: 'live' | 'preparing' | 'past';
  /** Where it is seen: the site, the place it is prepared at, or its folder of the site; null when there is none. */
  url: string | null;
}

/** GET /site-editor/api/editions (WebGenEngine's editions.md §6): 404 from a server that keeps none (one site, as before). */
export interface SiteEditorEditionsResponse {
  ok: boolean;
  editions: SiteEditorEdition[];
}

export const SITE_EDITION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Where an edition's paths are (its editor, lists, pictures): /site-editor/e/<id>; without one, the live site's, as before. */
export function siteEditorBase(edition?: string | null): string {
  return edition ? `${SITE_EDITOR_PREFIX}/e/${edition}` : SITE_EDITOR_PREFIX;
}

const EDITION_ORDER = { live: 0, preparing: 1, past: 2 } as const;

/**
 * The editions the tab offers, from the editor's server's answer: those it can name (an id of the right form, a label, a
 * known state), the live one first, then the ones being prepared, then the past ones, each as the server listed them.
 * None (an empty list) when the answer has no live one: the tab then works on the live site as before.
 */
export function siteEditionsOf(answer: unknown): SiteEditorEdition[] {
  const list = answer && typeof answer === 'object' && Array.isArray((answer as { editions?: unknown }).editions) ? (answer as { editions: unknown[] }).editions : [];
  const editions: SiteEditorEdition[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const { id, label, state, url } = e as Record<string, unknown>;
    if (typeof id !== 'string' || !SITE_EDITION_ID_PATTERN.test(id) || editions.some((x) => x.id === id)) continue;
    if (state !== 'live' && state !== 'preparing' && state !== 'past') continue;
    const name = typeof label === 'string' && label.trim() ? label.trim() : id;
    editions.push({ id, label: name, state, url: typeof url === 'string' && /^https?:\/\//.test(url) ? url : null });
  }
  if (editions.filter((e) => e.state === 'live').length !== 1) return [];
  return editions.map((e, i) => [e, i] as const).sort(([a, i], [b, j]) => EDITION_ORDER[a.state] - EDITION_ORDER[b.state] || i - j).map(([e]) => e);
}

/** An edition's state as the tab says it. */
export function siteEditionStateName(state: SiteEditorEdition['state']): string {
  return state === 'live' ? '公開中' : state === 'preparing' ? '準備中' : '過去';
}

/** One row of the site's pages on the tab: a page and the translations of it. */
export interface SitePageRow {
  page: SiteEditorSitePage;
  translations: SiteEditorSitePage[];
}

/**
 * The site's pages as the tab lists them (2026-12-03), in the editor's order (the top page first, then by where each is
 * written): each page with its translations in its row; a translation whose original is not in the list has a row of its
 * own.
 */
export function sitePageRows(pages: SiteEditorSitePage[]): SitePageRow[] {
  const ids = new Set(pages.map((p) => p.id));
  const translations = new Map<string, SiteEditorSitePage[]>();
  for (const p of pages) if (p.of && p.of !== p.id && ids.has(p.of)) translations.set(p.of, [...(translations.get(p.of) ?? []), p]);
  return pages.filter((p) => !(p.of && p.of !== p.id && ids.has(p.of))).map((page) => ({ page, translations: translations.get(page.id) ?? [] }));
}

/** A language as the tab names it (英語版, …); a language without a name here by its code. */
export function siteLangName(lang: string): string {
  const names: Record<string, string> = { ja: '日本語', en: '英語', zh: '中国語', ko: '韓国語' };
  return names[lang] ?? lang;
}

/** Newest first: by the post's date, then by the last save; a post without a date last. */
export function sortSitePages(pages: SiteEditorPage[]): SiteEditorPage[] {
  return [...pages].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.savedAt ?? 0) - (a.savedAt ?? 0) || a.id.localeCompare(b.id));
}
