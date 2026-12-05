import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { compareDepartments } from '../../shared/departments.js';
import {
  SITE_EDITOR_CLIENT,
  SITE_EDITOR_LIMITS,
  SITE_EDITOR_PREFIX,
  SITE_EDITOR_SCOPE_PATTERN,
  type SiteEditorAccess,
  type SiteEditorAccessResponse,
  type SiteEditorMetaResponse,
  type SiteEditorScopeRule,
} from '../../shared/site-editor.js';
import { DomainError, type User } from '../domain/types.js';
import { SITE_EDITOR_CSP } from '../http/csp.js';
import { signedBytesHeaders } from '../tasks/signing.js';
import { effectiveAccess, type SiteEditorAccessStore } from './access.js';
import type { SiteEditorConfig } from './config.js';
import { canEditAnything, candidateScopes, kindInList, kindOfNew, ruleRights, scopeRefusal, scopeRights, settled, verdictIn } from './scopes.js';

// The website editor over HTTP (2026-11-23). WebGenEngine's editor and save API run in a container of their own (the
// "upstream"), which answers only the requests this app signs (svc-auth/v1, the person's account ID as the actor). Here:
// - only the editor's own paths go through, each by its method and an exact pattern (no query, escape or dot segment);
// - the editor and its saves need the writing right, publishing and taking a publish back the publishing right;
//   deleting a post and restoring it need the writing right (2026-11-24): the editor's server deletes only a post that
//   is not published, and keeps it until it is restored (WebGenEngine's blog.md), so the site never changes by it;
// - the site's plugins (their list, turning one on and off) are for access administrators only (2026-11-30): turning
//   one on gives it the rights it asks for and writes every published page again (WebGenEngine's plugins.md §5);
// - the upstream gets the body's bytes and two headers (the JSON type and the editor's X-WGE-Request), never a cookie;
// - the answer is its status, an allowed type and the body: no redirect is followed, with a time and a size limit.
// The published site is not served by this app: it has an origin of its own, so what members write there never shares
// this origin with the mail or the password book. Refusals of the editor's API carry `wge: 1`, a reason and a message,
// which the editor shows as they are and does not retry (WebGenEngine docs/design/server.md §6).
// Who may write and publish is chosen by the access administrators (GET/PUT /api/site-editor/access, access.ts), for the
// whole site and, since 2026-11-30, for some kinds of things of their own (scopes.ts): a page's paths then need the
// right in its kind; the other paths (the editor's files, the lists, pictures) need the writing right somewhere.
// Editions (2026-12-04, WebGenEngine's editions.md): every path above may also be under /e/<id>, the same path of one
// edition of the site (next year's beside this year's), signed with it; the rights are the same in every edition.
// GET /site-editor/api/editions lists them for the tab.
// Managing the editions (2026-12-05, 来年のWebサイト「システム内で完結」v1 §3, §4.1): making one, its settings, theme and
// data types, taking one off, switching and taking a switch back, and the design (fonts) of an edition, for access
// administrators only. Their writes run on to the end on the editor's server when the app stops waiting (§3.7), so the
// app waits longer for them (300 s), and the tab reads the list again when no answer comes. The look of a switch and
// publishing the design (or taking it back) are waited for as long.

export interface SiteEditorRuntime {
  config: SiteEditorConfig;
  /** The access administrators' choice (site-editor-access.json); absent: the configuration's lists, not changeable. */
  access?: SiteEditorAccessStore | null;
  /** Test seam: replaces the global fetch. */
  fetch?: typeof fetch;
  /** Test seam: replaces SITE_EDITOR_TIMEOUTS. */
  timeouts?: { normal: number; slow: number };
}

export interface SiteEditorViewer {
  user: User;
  /** Department names from the person's roles. */
  departments: string[];
}

export interface SiteEditorRouteDeps {
  /** The signed-in committee member, or null for a person who may not use the editor. Throws when nobody is signed in. */
  viewer: (request: FastifyRequest) => SiteEditorViewer | null;
  /** The committee members who could be chosen (no temporary staff, no disabled accounts). */
  members: () => { id: string; name: string; departments: string[] }[];
  /** The roster name of an account, or a placeholder (never an ID). */
  nameOf: (userId: string) => string;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

type Kind = 'page' | 'file' | 'api';

const PAGE_ID = '[a-z0-9][a-z0-9-]{0,63}';
// An edition of the site (2026-12-04, WebGenEngine's editions.md §1, §6): a whole site the editor's server keeps beside
// the live one (next year's). Its paths are the same under /e/<id>; without it they are the live edition's, as before.
const EDITION_ID = '[a-z0-9][a-z0-9-]{0,63}';
const E = `(?:/e/${EDITION_ID})?`;
// A plugin's id, as WebGenEngine's Plugins::ID.
const PLUGIN_ID = '[a-z][a-z0-9-]{0,31}';
const FILE = '(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\.(?:html|mjs|js|css|json|txt|svg)';
const P = SITE_EDITOR_PREFIX;
// The first match wins: the editor's pages before the files. Every path needs the writing right; `need` adds the
// publishing right, or being an access administrator. A path with a page's id (`page`) needs them in the page's kind.
// `slow`: a write the editor's server runs on to the end however long it takes (§3.7), the look of a switch, and the
// design's publishing (every page written again); waited for longer.
const ROUTES: { method: 'GET' | 'POST'; pattern: RegExp; kind: Kind; need?: 'publish' | 'manage'; page?: true; slow?: true }[] = [
  { method: 'GET', pattern: new RegExp(`^${P}${E}/editor/(?:index\\.html|posts\\.html)?$`), kind: 'page' },
  { method: 'GET', pattern: new RegExp(`^${P}${E}/(?:editor|source)/${FILE}$`), kind: 'file' },
  // The pictures of the pages, for the editor's preview (WebGenEngine's blog.md): images only, never SVG.
  { method: 'GET', pattern: new RegExp(`^${P}${E}/media/[0-9a-f]{16}\\.(?:jpg|png|gif|webp)$`), kind: 'file' },
  { method: 'GET', pattern: new RegExp(`^${P}${E}/api/(?:ping|pages|deleted-pages)$`), kind: 'api' },
  { method: 'POST', pattern: new RegExp(`^${P}${E}/api/pages/${PAGE_ID}/(?:load|draft|meta|delete|restore)$`), kind: 'api', page: true },
  { method: 'POST', pattern: new RegExp(`^${P}${E}/api/media$`), kind: 'api' },
  { method: 'GET', pattern: new RegExp(`^${P}${E}/api/pages/${PAGE_ID}/versions(?:/\\d{1,9})?$`), kind: 'api', page: true },
  { method: 'POST', pattern: new RegExp(`^${P}${E}/api/pages/${PAGE_ID}/(?:publish|undo-publish)$`), kind: 'api', need: 'publish', page: true },
  // The site's plugins (WebGenEngine's plugins.md §3.1): the list, and turning one on or off.
  { method: 'GET', pattern: new RegExp(`^${P}${E}/api/plugins$`), kind: 'api', need: 'manage' },
  { method: 'POST', pattern: new RegExp(`^${P}${E}/api/plugins/${PLUGIN_ID}/(?:enable|disable)$`), kind: 'api', need: 'manage' },
  // The editions (WebGenEngine's editions.md §6): which there are, for the tab to choose one. The editor's server's, never
  // an edition's (no /e/<id>); 404 from a server without them.
  { method: 'GET', pattern: new RegExp(`^${P}/api/editions$`), kind: 'api' },
  // Managing them (システム内で完結 v1 §3): making one; its settings, theme and data types; taking one being prepared
  // off; the look of a switch, the switch and taking the last one back. The editor's server's, never an edition's.
  { method: 'POST', pattern: new RegExp(`^${P}/api/editions$`), kind: 'api', need: 'manage', slow: true },
  { method: 'POST', pattern: new RegExp(`^${P}/api/editions/undo-switch$`), kind: 'api', need: 'manage', slow: true },
  { method: 'GET', pattern: new RegExp(`^${P}/api/editions/${EDITION_ID}/(?:settings|theme|types)$`), kind: 'api', need: 'manage' },
  { method: 'POST', pattern: new RegExp(`^${P}/api/editions/${EDITION_ID}/(?:settings|theme|types|remove|switch)$`), kind: 'api', need: 'manage', slow: true },
  // The look of a switch reads both whole sites (2026-12-05: waited for as long as the switch).
  { method: 'POST', pattern: new RegExp(`^${P}/api/editions/${EDITION_ID}/switch/preview$`), kind: 'api', need: 'manage', slow: true },
  // The site's design (its fonts; WebGenEngine's design.md §5), of an edition too: what the editor's design.html asks.
  // Publishing it and taking it back write every published page again, as a theme does (slow).
  { method: 'GET', pattern: new RegExp(`^${P}${E}/api/design$`), kind: 'api', need: 'manage' },
  { method: 'POST', pattern: new RegExp(`^${P}${E}/api/design/draft$`), kind: 'api', need: 'manage' },
  { method: 'POST', pattern: new RegExp(`^${P}${E}/api/design/(?:publish|undo-publish)$`), kind: 'api', need: 'manage', slow: true },
];
// The edition (its /e/<id>, or none), the page and what is done to it, on a path the table above let through with `page`.
const PAGE_PATH = new RegExp(`^${P}((?:/e/${EDITION_ID})?)/api/pages/(${PAGE_ID})/([a-z-]+)`);
// An edition's own first address: its editor's list, as /site-editor/ is the live one's.
const EDITION_HOME = new RegExp(`^${P}/e/(${EDITION_ID})/?$`);

const TYPES = new Map([
  ['text/html', 'text/html; charset=utf-8'],
  ['text/javascript', 'text/javascript; charset=utf-8'],
  ['text/css', 'text/css; charset=utf-8'],
  ['application/json', 'application/json; charset=utf-8'],
  ['text/plain', 'text/plain; charset=utf-8'],
  ['image/svg+xml', 'image/svg+xml'],
  ['image/jpeg', 'image/jpeg'],
  ['image/png', 'image/png'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
]);
// The editor's server answers these itself; anything else (a redirect, its refusal of the signature) is our fault.
const PASSED = new Set([200, 201, 400, 404, 405, 409, 413, 415, 422, 500, 503]);
/** How long the app waits for the editor's server: most paths, and the writes that run on to the end (`slow`). */
export const SITE_EDITOR_TIMEOUTS = { normal: 20_000, slow: 300_000 } as const;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const SAID = {
  unauthenticated: 'ログインが切れています。統合アプリでログインし直してから、もう一度開いてください。書いた内容はこの画面に残っています。',
  edit: 'Webサイトを編集する権限がありません。権限管理者に依頼してください。',
  publish: '公開する権限がありません。公開は、公開の権限を持つ人か権限管理者に頼んでください。書いた内容は下書きとして保存されています。',
  manage: '年のサイトの管理（作る・設定・入れ替えなど）、書体のデザイン、プラグインを使えるのは、権限管理者だけです。必要なときは権限管理者に頼んでください。',
  unavailable: 'Webサイトの編集サーバーにつながりません。しばらくしてからもう一度試してください。続くときはシステム課に知らせてください。',
  notFound: 'ページが見つかりません。',
};

/** What the whole site's rule lets a person do: access administrators both; else as the lists that apply now say. */
export function siteEditorRights(access: SiteEditorAccess, viewer: SiteEditorViewer): { canEdit: boolean; canPublish: boolean } {
  return ruleRights(access, viewer);
}

function refuse(reply: FastifyReply, kind: Kind, status: number, reason: string, message: string) {
  reply.code(status).header('Cache-Control', 'no-store');
  if (kind === 'api') return reply.send({ wge: 1, ok: false, reason, message });
  if (kind === 'file') return reply.send({ error: reason, message });
  // The editor's pages open in a tab of their own: a short page with the way back, instead of JSON.
  return reply
    .type('text/html; charset=utf-8')
    .send(`<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Webサイトの編集</title></head><body><p>${message}</p><p><a href="/">統合アプリへ</a></p></body></html>`);
}

// eslint-disable-next-line no-control-regex
const line = z.string().min(1).max(100).refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
const ruleBody = {
  editors: z.strictObject({ everyone: z.boolean(), departments: z.array(line).max(SITE_EDITOR_LIMITS.departments), userIds: z.array(line).max(SITE_EDITOR_LIMITS.people) }),
  publishers: z.strictObject({ departments: z.array(line).max(SITE_EDITOR_LIMITS.departments), userIds: z.array(line).max(SITE_EDITOR_LIMITS.people) }),
};
const accessBody = z.strictObject({
  ...ruleBody,
  // The kinds' own rules (2026-11-30). Left out: the ones kept stay as they are (a screen opened before they existed
  // never takes them away); {} takes them all away.
  scopes: z
    .record(z.string().regex(SITE_EDITOR_SCOPE_PATTERN), z.strictObject({ ...ruleBody, label: line.max(SITE_EDITOR_LIMITS.label).optional() }))
    .refine((s) => Object.keys(s).length <= SITE_EDITOR_LIMITS.scopes)
    .optional(),
  expectedVersion: z.number().int().min(0),
});

/** The editor's routes. A null runtime answers the meta route only (enabled: false); the rest do not exist. */
export async function registerSiteEditorRoutes(app: FastifyInstance, runtime: SiteEditorRuntime | null, deps: SiteEditorRouteDeps): Promise<void> {
  const accessNow = () => effectiveAccess(runtime!.config, runtime!.access ?? null, deps.nameOf);

  app.get('/api/site-editor/meta', async (request): Promise<SiteEditorMetaResponse> => {
    const viewer = deps.viewer(request);
    if (!runtime || !viewer) return { enabled: false, canEdit: false, canPublish: false, canAdminister: false, editorUrl: null, siteUrl: null };
    const access = accessNow();
    // The tab lists the posts and the site's pages (2026-12-03): publishing there is publishing posts. Without kinds of
    // their own all of them are the whole site's.
    const canEdit = canEditAnything(access, viewer);
    const posts = scopeRights(access, viewer, 'posts');
    const sitePages = scopeRights(access, viewer, 'pages');
    return {
      enabled: true,
      canEdit,
      canPublish: posts.canPublish,
      canAdminister: viewer.user.canManageAccess,
      editorUrl: canEdit ? `${P}/editor/posts.html` : null,
      siteUrl: canEdit ? runtime.config.siteUrl : null,
      ...(Object.keys(access.scopes ?? {}).length > 0 ? { canEditPosts: posts.canEdit, canEditPages: sitePages.canEdit } : {}),
    };
  });
  if (!runtime) return;
  const { config } = runtime;
  const send = runtime.fetch ?? fetch;
  const timeouts = runtime.timeouts ?? SITE_EDITOR_TIMEOUTS;
  let keyWarned = false;

  // ---- who may write and publish (access administrators)

  const administrator = (request: FastifyRequest): SiteEditorViewer => {
    const viewer = deps.viewer(request);
    if (!viewer || !viewer.user.canManageAccess) throw new DomainError('forbidden', 'Webサイトを書ける人・公開できる人を選べるのは権限管理者だけです。');
    return viewer;
  };
  const accessResponse = (): SiteEditorAccessResponse => {
    const people = deps.members();
    return {
      access: accessNow(),
      // The split by kind of thing is offered only where site-editor.json turns it on (config.ts).
      ...(config.scopes === true ? { scopesEnabled: true as const } : {}),
      choices: {
        departments: [...new Set(people.flatMap((p) => p.departments))].sort(compareDepartments),
        people: [...people].sort((a, b) => a.name.localeCompare(b.name, 'ja')),
      },
    };
  };

  app.get('/api/site-editor/access', async (request): Promise<SiteEditorAccessResponse> => {
    administrator(request);
    return accessResponse();
  });

  app.put('/api/site-editor/access', async (request): Promise<SiteEditorAccessResponse> => {
    const viewer = administrator(request);
    const b = deps.parse(accessBody, request.body);
    const store = runtime.access;
    if (!store) throw new DomainError('conflict', 'このサーバーでは、書ける人・公開できる人を画面から変えられません（site-editor.json で決めています）。');
    if (b.scopes !== undefined && config.scopes !== true) throw new DomainError('conflict', 'このサーバーでは、範囲ごとに分けられません（site-editor.json で有効になっていません）。全体の書ける人・公開できる人だけを保存してください。');
    const current = accessNow();
    if (current.version !== b.expectedVersion) throw new DomainError('conflict', 'ほかの人が先に変更しました。読み込み直してから、もう一度選んでください。');
    // A new choice names today's members and their departments; a name already chosen may stay (someone who left, a
    // department whose role was renamed), so a save never fails over it. The same for every kind's own rule.
    const people = deps.members();
    // The kinds as kept, also while the split is off (they stay for when it is turned on again).
    const currentScopes = store.read()?.scopes ?? {};
    const nextScopes = b.scopes ?? currentScopes;
    const rulesNow = [current, ...Object.values(currentScopes)];
    const rulesNext = [b, ...Object.values(nextScopes)];
    const knownDepartments = new Set([...people.flatMap((p) => p.departments), ...rulesNow.flatMap((r) => [...r.editors.departments, ...r.publishers.departments])]);
    const knownPeople = new Set([...people.map((p) => p.id), ...rulesNow.flatMap((r) => [...r.editors.userIds, ...r.publishers.userIds])]);
    const unique = (list: string[]) => [...new Set(list)];
    for (const d of rulesNext.flatMap((r) => [...r.editors.departments, ...r.publishers.departments])) if (!knownDepartments.has(d)) throw new DomainError('validation', `委員の所属に「${d}」がありません。`);
    for (const id of rulesNext.flatMap((r) => [...r.editors.userIds, ...r.publishers.userIds])) if (!knownPeople.has(id)) throw new DomainError('validation', '委員の中にいない人が選ばれています。読み込み直してください。');
    const scopes: Record<string, SiteEditorScopeRule> = {};
    for (const [scope, r] of Object.entries(nextScopes)) {
      scopes[scope] = {
        editors: { everyone: r.editors.everyone, departments: unique(r.editors.departments), userIds: unique(r.editors.userIds) },
        publishers: { departments: unique(r.publishers.departments), userIds: unique(r.publishers.userIds) },
        // A data type's name, for the refusals; the other kinds have names of their own.
        ...(scope.startsWith('type:') && r.label ? { label: r.label } : {}),
      };
    }
    store.write(
      {
        editors: { everyone: b.editors.everyone, departments: unique(b.editors.departments), userIds: unique(b.editors.userIds) },
        publishers: { departments: unique(b.publishers.departments), userIds: unique(b.publishers.userIds) },
        scopes,
        updatedAt: deps.clock(),
        updatedBy: viewer.user.id,
      },
      current.version + 1,
    );
    return accessResponse();
  });

  // ---- the editor itself

  /**
   * A post or a site's page, asked of the editor's server: its list of pages (of the deleted pages, to restore one),
   * else, for a page made now, what it is made with. Null when neither tells; 'unavailable' when the list cannot be read.
   * The list is the page's own edition's ($edition: its /e/<id>, or "" for the live one).
   */
  const kindOf = async (edition: string, pageId: string, action: string, body: unknown, actor: string): Promise<'posts' | 'pages' | null | 'unavailable'> => {
    const path = `${edition}${action === 'restore' ? '/api/deleted-pages' : '/api/pages'}`;
    let list: unknown;
    try {
      const res = await send(`${config.upstream}${path}`, {
        method: 'GET',
        headers: signedBytesHeaders(config.key, { client: SITE_EDITOR_CLIENT, method: 'GET', path, body: Buffer.alloc(0), actor, now: Date.parse(deps.clock()) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeouts.normal),
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return 'unavailable';
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_RESPONSE_BYTES) return 'unavailable';
      list = JSON.parse(bytes.toString('utf8'));
    } catch {
      return 'unavailable';
    }
    return kindInList(list, pageId, action === 'restore') ?? (action === 'load' ? kindOfNew(body) : null);
  };

  app.get(P, async (_request, reply) => reply.redirect(`${P}/editor/posts.html`, 302));
  await app.register(async (scope) => {
    // The body goes on as the bytes it came in (they are signed); only JSON is accepted, as the editor sends.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_REQUEST_BYTES }, (_request, body, done) => done(null, body));
    scope.route({
      method: ['GET', 'POST'],
      url: `${P}/*`,
      bodyLimit: MAX_REQUEST_BYTES,
      handler: async (request, reply) => {
        const raw = request.raw.url ?? '';
        if (request.method === 'GET' && raw === `${P}/`) return reply.redirect(`${P}/editor/posts.html`, 302);
        const home = request.method === 'GET' ? EDITION_HOME.exec(raw) : null;
        if (home) return reply.redirect(`${P}/e/${home[1]}/editor/posts.html`, 302);
        const route = ROUTES.find((r) => r.method === request.method && r.pattern.test(raw));
        if (!route) return refuse(reply, raw.startsWith(`${P}/api/`) ? 'api' : 'file', 404, 'not-found', SAID.notFound);

        let viewer: SiteEditorViewer | null;
        try {
          viewer = deps.viewer(request);
        } catch (err) {
          if (err instanceof DomainError && err.code === 'unauthenticated') return refuse(reply, route.kind, 401, 'unauthenticated', SAID.unauthenticated);
          throw err;
        }
        const access = accessNow();
        if (!viewer || !canEditAnything(access, viewer)) return refuse(reply, route.kind, 403, 'forbidden', SAID.edit);
        const page = route.page ? PAGE_PATH.exec(raw) : null;
        if (page) {
          // In the page's kind (scopes.ts). The kinds a page may be: when they disagree for this person, the editor's
          // list tells which it is (once); when it cannot tell, the person must be let in every one of them.
          // The same rule in every edition (2026-12-04: who may publish next year's site is who may publish this one's).
          const [, edition, pageId, action] = page as unknown as [string, string, string, string];
          let verdicts = candidateScopes(pageId).map((scope) => verdictIn(access, viewer, scope, route.need === 'publish' ? 'publish' : 'edit'));
          if (verdicts.length > 1 && !settled(verdicts)) {
            const kind = await kindOf(edition, pageId, action, request.body, viewer.user.id);
            if (kind === 'unavailable') return refuse(reply, route.kind, 502, 'unavailable', SAID.unavailable);
            if (kind) verdicts = verdicts.filter((v) => v.scope === kind);
          }
          const refused = verdicts.find((v) => !v.ok);
          if (refused) return refuse(reply, route.kind, 403, 'forbidden', refused.own ? scopeRefusal(access, refused) : refused.missing === 'publish' ? SAID.publish : SAID.edit);
        }
        if (route.need === 'manage' && !viewer.user.canManageAccess) return refuse(reply, route.kind, 403, 'forbidden', SAID.manage);

        const body = request.method === 'POST' ? request.body : Buffer.alloc(0);
        if (!Buffer.isBuffer(body)) return refuse(reply, route.kind, 400, 'bad-request', 'リクエストの形式が正しくありません。');
        const path = raw.slice(P.length);
        const headers = signedBytesHeaders(config.key, { client: SITE_EDITOR_CLIENT, method: request.method, path, body, actor: viewer.user.id, now: Date.parse(deps.clock()) });
        if (request.method === 'POST') {
          headers['content-type'] = 'application/json';
          if (request.headers['x-wge-request'] === '1') headers['x-wge-request'] = '1';
        }

        let upstream: Response;
        try {
          upstream = await send(`${config.upstream}${path}`, {
            method: request.method,
            headers,
            body: request.method === 'POST' ? new Uint8Array(body) : undefined,
            redirect: 'manual',
            signal: AbortSignal.timeout(route.slow ? timeouts.slow : timeouts.normal),
          });
        } catch {
          return refuse(reply, route.kind, 502, 'unavailable', SAID.unavailable);
        }
        const length = Number(upstream.headers.get('content-length') ?? '0');
        if (!PASSED.has(upstream.status) || length > MAX_RESPONSE_BYTES) {
          if (upstream.status === 403 && !keyWarned) {
            // Said once, without the person: the two sides do not share the key or the client ID, or a clock is off.
            keyWarned = true;
            console.error('Webサイトの編集サーバーが署名を受け付けませんでした。site-editor.json の鍵と、編集サーバーの WGE_SVC_KEY_FILE・WGE_SVC_CLIENT・時計を確かめてください。');
          }
          await upstream.body?.cancel().catch(() => undefined);
          return refuse(reply, route.kind, 502, 'unavailable', SAID.unavailable);
        }
        let bytes: Buffer;
        try {
          bytes = Buffer.from(await upstream.arrayBuffer());
        } catch {
          return refuse(reply, route.kind, 502, 'unavailable', SAID.unavailable);
        }
        if (bytes.length > MAX_RESPONSE_BYTES) return refuse(reply, route.kind, 502, 'unavailable', SAID.unavailable);
        const type = TYPES.get((upstream.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()) ?? 'application/octet-stream';
        // The editor's own policy: the app's, with the fonts of the design screen and the preview (SITE_EDITOR_CSP).
        return reply.code(upstream.status).header('Content-Type', type).header('Cache-Control', 'no-store').header('Content-Security-Policy', SITE_EDITOR_CSP).send(bytes);
      },
    });
  });
}
