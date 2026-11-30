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

/** A post as the editor's server lists it (GET /site-editor/api/pages, WebGenEngine's blog.md). */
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

export interface SiteEditorPagesResponse {
  ok: boolean;
  pages: SiteEditorPage[];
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

/** The editor opened on one post. */
export function siteEditorPostHref(id: string): string {
  return `${SITE_EDITOR_PREFIX}/editor/index.html#p=${encodeURIComponent(id)}`;
}

/** Newest first: by the post's date, then by the last save; a post without a date last. */
export function sortSitePages(pages: SiteEditorPage[]): SiteEditorPage[] {
  return [...pages].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.savedAt ?? 0) - (a.savedAt ?? 0) || a.id.localeCompare(b.id));
}
