import { SITE_EDITOR_SCOPE_PATTERN, type SiteEditorAccess, type SiteEditorRule } from '../../shared/site-editor.js';

// Splitting the editing by kind of thing (2026-11-30, 編集の分担 G8; docs/site-editor.md §3.1). The kinds are the blog's
// posts, the site's pages, the parts every page shares and each data type. A kind with a rule of its own follows only
// that rule; the others follow the whole site's (editors, publishers). Access administrators may always do everything.
// Without kinds of their own every kind follows the whole site's rule, which is the editor before the split.
//
// The relay tells the kind of a page from its id where the id says (part-…, data-<type>-…, top), else it is a post or a
// site's page. When those two would give the person the same answer nothing more is asked; when not, the editor's own
// list of pages tells (one request), and a page not made yet tells by what it is made with (a path or a date).

export interface ScopeViewer {
  user: { id: string; canManageAccess: boolean };
  departments: string[];
}

export interface Rights {
  canEdit: boolean;
  canPublish: boolean;
}

/** What one rule lets a person do: access administrators both; publishing implies writing. */
export function ruleRights(rule: SiteEditorRule, viewer: ScopeViewer): Rights {
  const named = (p: { departments: string[]; userIds: string[] }) => p.userIds.includes(viewer.user.id) || p.departments.some((d) => viewer.departments.includes(d));
  const canPublish = viewer.user.canManageAccess || named(rule.publishers);
  return { canEdit: canPublish || rule.editors.everyone || named(rule.editors), canPublish };
}

/** In one kind of thing: its own rule when it has one (`own`), else the whole site's. */
export function scopeRights(access: SiteEditorAccess, viewer: ScopeViewer, scope: string): Rights & { own: boolean } {
  const rule = access.scopes?.[scope];
  return { ...ruleRights(rule ?? access, viewer), own: !!rule };
}

/** Whether the person may open the editor at all: the whole site's rule, or any kind's own rule, lets them write. */
export function canEditAnything(access: SiteEditorAccess, viewer: ScopeViewer): boolean {
  return ruleRights(access, viewer).canEdit || Object.values(access.scopes ?? {}).some((rule) => ruleRights(rule, viewer).canEdit);
}

// A data type's thing: data-<type>-<name> (WebGenEngine's data.md §3; the type's id as Data.php's TYPE_ID).
const THING = /^data-([a-z][a-z0-9]{0,15})-/;

/** The kinds a page may be by its id: one when the id says, else a post or a site's page. */
export function candidateScopes(pageId: string): string[] {
  if (pageId.startsWith('part-')) return ['parts'];
  const thing = THING.exec(pageId);
  if (thing) return [`type:${thing[1]}`];
  // The top page is the site's own page (a blog alone has none to edit: its server refuses it).
  if (pageId === 'top') return ['pages'];
  return ['posts', 'pages'];
}

export interface Verdict {
  scope: string;
  ok: boolean;
  /** The kind's own rule decided (else the whole site's). */
  own: boolean;
  /** What was missing when refused: the writing right, or (with it) the publishing right. */
  missing: 'edit' | 'publish';
}

export function verdictIn(access: SiteEditorAccess, viewer: ScopeViewer, scope: string, need: 'edit' | 'publish'): Verdict {
  const r = scopeRights(access, viewer, scope);
  return { scope, ok: need === 'publish' ? r.canPublish : r.canEdit, own: r.own, missing: r.canEdit ? 'publish' : 'edit' };
}

/** The kinds agree: all let the person, or all refuse by the whole site's rule (the same words either way). */
export function settled(verdicts: Verdict[]): boolean {
  return verdicts.every((v) => v.ok) || verdicts.every((v) => !v.ok && !v.own);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A post or a site's page, as GET /api/pages (or /api/deleted-pages) lists it; null when it cannot be told.
 * - A site with a blog lists the posts as `pages` and its pages as `sitePages` (WebGenEngine's site.md §9).
 * - Otherwise a page in the list says what it is (`kind`, or the `path` a site's page has); with neither it is a blog
 *   alone's post (that list has `parts`), or the plain editor's page. The deleted pages of those say neither.
 */
export function kindInList(list: unknown, pageId: string, deleted: boolean): 'posts' | 'pages' | null {
  if (!isObject(list) || list.ok !== true) return null;
  const find = (key: string) => (Array.isArray(list[key]) ? (list[key] as unknown[]).find((p): p is Record<string, unknown> => isObject(p) && p.id === pageId) : undefined);
  if (Array.isArray(list.sitePages)) {
    if (find('pages')) return 'posts';
    if (find('sitePages')) return 'pages';
    return null;
  }
  if (deleted) return null;
  const page = find('pages');
  if (!page) return null;
  if (page.kind === 'post') return 'posts';
  if (page.kind === 'page') return 'pages';
  if ('path' in page) return 'pages';
  return 'parts' in list ? 'posts' : 'pages';
}

/**
 * A page not made yet, by what `load` makes it with: a site's page is given its path, a post its date (WebGenEngine's
 * posts.html; its server too tells a page by the key `path`, whatever its value). Null when the body says neither.
 */
export function kindOfNew(body: unknown): 'posts' | 'pages' | null {
  if (!Buffer.isBuffer(body)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const meta = isObject(parsed) ? parsed.meta : null;
  if (!isObject(meta)) return null;
  if ('path' in meta) return 'pages';
  if ('date' in meta) return 'posts';
  return null;
}

/** The kind as the refusals say it, after この. */
function nounOf(scope: string, label: string | undefined): string {
  if (scope === 'posts') return '記事';
  if (scope === 'pages') return 'ページ';
  if (scope === 'parts') return '共通の部分（ヘッダー・フッター）';
  return `「${label || scope.slice('type:'.length)}」の件`;
}

/** Who a kind's own rule names, without naming anyone chosen by name. */
function whoOf(p: { departments: string[]; userIds: string[] }): string {
  const who: string[] = [];
  if (p.departments.length > 0) who.push(`${p.departments.join('・')}の人`);
  if (p.userIds.length > 0) who.push('指名された人');
  who.push('権限管理者');
  return who.join('と');
}

/** The words of a refusal by a kind's own rule, naming the kind (the editor shows them as they are). */
export function scopeRefusal(access: SiteEditorAccess, verdict: Verdict): string {
  const rule = access.scopes?.[verdict.scope];
  if (!rule || !SITE_EDITOR_SCOPE_PATTERN.test(verdict.scope)) return 'この操作をする権限がありません。権限管理者に依頼してください。';
  const noun = nounOf(verdict.scope, rule.label);
  if (verdict.missing === 'publish') return `この${noun}の公開（非公開に戻すことも）ができるのは、${whoOf(rule.publishers)}だけです。書いた内容は下書きとして保存されています。`;
  return `この${noun}は、${whoOf(rule.editors)}だけが直せます。必要なときは権限管理者に頼んでください。`;
}
