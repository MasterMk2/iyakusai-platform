import { existsSync } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { HANDLING_STATUSES, LIMITS, type ApiError, type FaultState, type SessionResponse, type SessionUser } from '../../shared/api.js';
import { BANK_CALLBACK_PATH } from '../../shared/bank.js';
import { departmentsOfLabel, TEMPORARY_STAFF_DEPARTMENT } from '../../shared/mailbox.js';
import { installAccount, type AccountRuntime } from '../account/http.js';
import { installDiscordAuth, type DiscordAuthRuntime } from '../discord-auth/http.js';
import { isTemporaryStaffLoginId } from '../discord-auth/temporary-staff.js';
import { registerAssignmentsRoutes } from '../assignments/routes.js';
import type { AssignmentsStore } from '../assignments/store.js';
import { registerBulletinRoutes } from '../bulletin/routes.js';
import type { BulletinStore } from '../bulletin/store.js';
import { registerVaultRoutes, type VaultRuntime } from '../vault/routes.js';
import { registerSiteEditorRoutes, type SiteEditorRuntime } from '../site-editor/routes.js';
import { registerDecisionRoutes } from '../decisions/routes.js';
import type { DecisionsStore } from '../decisions/store.js';
import { registerDemoBooks, type DemoBooks } from '../payments/demo.js';
import { registerDayOfRoutes } from '../dayof/routes.js';
import type { DayOfStore } from '../dayof/store.js';
import { assertMappedUsers, ConfigError, IDENTITY_HEADER, isValidIdentity, normalizeAddress, type AuthConfig, type TrustedProxyAuth } from '../auth.js';
import { MockInboundConnector, type MockConnectorOptions } from '../connector/mock.js';
import type { InboundConnector } from '../connector/types.js';
import { findUser } from '../domain/access.js';
import { syntheticCommitteeReader } from '../domain/shared-mail-policy.js';
import { accessMatrix, auditLog, releaseMockBatch, setGrant } from '../domain/admin.js';
import { getAttachment, getReceipt, getThread, labelFacets, listThreads, mailboxSummaries } from '../domain/queries.js';
import { inboxLabels, listInbox } from '../domain/inbox.js';
import { createSeedState } from '../domain/seed.js';
import type { StateStore } from '../domain/store.js';
import { applyBatches, fetchAll } from '../domain/sync.js';
import { addNote, assigneeCandidates, updateTriage } from '../domain/triage.js';
import { DomainError, type User } from '../domain/types.js';
import { attachBotDatasource, BOT_DATASOURCE_PATH } from '../datasource/bot-datasource.js';
import { WORKER_PATHS as MINUTES_WORKER_PATHS } from '../minutes/routes.js';
import { INGEST_PATH } from '../mailbox/ingest.js';
import { approvalNoticeText, type ApprovalNotifier } from '../mailbox/approval-notice.js';
import { registerMailboxRoutes, type MailboxRuntime } from '../mailbox/routes.js';
import { attachRentalDriveSync, SYNC_ACK_PATH } from '../rental/drive-sync.js';
import { registerRentalRoutes, type RentalRuntime } from '../rental/routes.js';
import { registerPwaRoutes } from '../pwa/routes.js';
import { registerPushRoutes } from '../push/routes.js';
import { availableKinds, type PushService } from '../push/service.js';
import { approvalPush, bulletinPush, linePush } from '../push/messages.js';
import { registerTaskRoutes, type TaskRuntime } from '../tasks/routes.js';
import { AssistantServiceError } from '../assistant/client.js';
import { registerAssistantRoutes, type AssistantRuntime } from '../assistant/routes.js';
import { attachmentDisposition } from './content-disposition.js';
import { registerAvailabilityRoutes, type AvailabilityOptions, type AvailabilityRuntime } from '../availability/routes.js';
import { AvailabilityService } from '../availability/service.js';
import { registerCalendarRoutes, type CalendarRuntime } from '../calendar/routes.js';
import { HttpError } from './http-error.js';
import { registerLineRoutes, type LineRuntime } from './line-routes.js';
import { discordPeople, rolloverRuntime, statePeople } from '../rollover/compose.js';
import { registerRolloverRoutes } from '../rollover/routes.js';
import type { RolloverStore } from '../rollover/store.js';
import { registerSystemStatusRoutes, type SystemStatus } from '../ops/system-status.js';
import type { OrganizationsStore } from '../organizations/store.js';
import { FILEBOX_INGEST_PATH_LIST } from '../books/filebox/ingest-routes.js';
import { DISCORD_LINE_PATHS } from '../line/discord.js';
import { registerGatchanRoutes } from '../gatchan/routes.js';
import { registerEnvelopeRoutes } from '../envelope/routes.js';
import type { ToolAccess } from '../bundled-tool/routes.js';

export const SESSION_COOKIE = 'smm_demo_persona';

export interface AppOptions {
  store: StateStore;
  clock?: () => string;
  staticDir?: string | null;
  /** GATCHAN, the poster tool (印刷 tab, 2026-11-30): its built files. Absent or missing: /gatchan/ explains it is not here. */
  gatchanDir?: string | null;
  /** The envelope tool (印刷 tab, 2026-11-30): its files. Absent or missing: /envelope/ explains it is not here. */
  envelopeDir?: string | null;
  /** Port the server listens on; the Host header must name a loopback host with exactly this port. */
  listenPort: number;
  /** Test seam: replaces the explicit mock connector (e.g. with a delayed one). */
  createConnector?: (options: MockConnectorOptions) => InboundConnector;
  /** Defaults to the loopback demo persona mode. */
  auth?: AuthConfig;
  /** LINE inbox (mock connector only). Absent: no LINE routes exist. */
  line?: LineRuntime;
  /** Task gateway to the separate Task service. Absent: the task API answers "not configured". */
  tasks?: TaskRuntime | null;
  /** Bot tab (IyakusaiBot). Absent: the assistant API answers ASSISTANT_DISABLED (404). */
  assistant?: AssistantRuntime | null;
  /** Required with auth mode "account": the login service and its composition. */
  account?: AccountRuntime;
  /** Rental ledger and phone screen. Absent: the rental API answers "not configured". */
  rental?: RentalRuntime | null;
  /** Required with auth mode "discord": the Discord account login. */
  discord?: DiscordAuthRuntime;
  /** Discord login only: the committee mailbox (SQLite). Replaces the synthetic inbox routes. */
  mailbox?: MailboxRuntime | null;
  /** The committee calendar (SQLite beside the mail, or the demo's). Absent: the calendar API answers 404. */
  calendar?: CalendarRuntime | null;
  /** Free/busy from members' Google calendars (availability.sqlite3 and Google, or the demo's). Absent: off (enabled: false). */
  availability?: AvailabilityOptions | null;
  /** The server's state for access administrators (設定 › サーバーの状態). Absent: GET /api/system/status answers 404. */
  systemStatus?: SystemStatus | null;
  /** Discord login only: key of the Bot's read-only data source (POST /v1/bot/datasource). Absent: the route does not exist. */
  botDatasourceKey?: Buffer | null;
  /** The decision register (decisions.sqlite3). Absent: the register is off (its meta route answers enabled: false). */
  decisions?: DecisionsStore | null;
  /** Demo only: contacts, organizations and payments on synthetic data (2026-11-03). Absent: those routes do not exist. */
  demoBooks?: DemoBooks | null;
  /** The notice board (bulletin.sqlite3). Absent: the board is off (its meta route answers enabled: false). */
  bulletin?: BulletinStore | null;
  /** 部署の割り振り (assignments.sqlite3). Absent: its routes do not exist (404) and the settings part is not listed. */
  assignments?: AssignmentsStore | null;
  /** Push notifications (push.sqlite3 and the key of push.json, 2026-12-04). Absent: off (meta answers enabled: false). */
  push?: PushService | null;
  /**
   * パスワード帳 (vault.sqlite3 and the key of vault.json). Absent: off (its meta route answers enabled: false). Used with
   * the Discord login (the sign-in's password time) or the demo, whose persona has always just typed the password unless
   * `demoPasswordAt` (tests) says when it did.
   */
  vault?: (VaultRuntime & { demoPasswordAt?: (userId: string) => number }) | null;
  /**
   * The website editor (site-editor.json: WebGenEngine's server and the key shared with it). Absent: off (its meta route
   * answers enabled: false, /site-editor/ does not exist). Used with the Discord login or the demo.
   */
  siteEditor?: SiteEditorRuntime | null;
  /** The festival-day board (dayof.sqlite3). Absent: its routes do not exist (404). */
  dayof?: DayOfStore | null;
  /** The year rollover (rollover.sqlite3 beside the mail, or the demo's), with the demo's organizations file. Absent: no rollover routes. */
  rollover?: { store: RolloverStore; organizations: OrganizationsStore | null } | null;
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * DNS-rebinding guard: accept only `<loopback name>:<listenPort>`. A hostile
 * name that resolves to 127.0.0.1 still carries its own name in Host and is rejected.
 */
export function isAllowedHost(host: string | undefined, listenPort: number): boolean {
  if (!host) return false;
  const match = /^(\[::1\]|[a-z0-9.]+):(\d{1,5})$/i.exec(host);
  if (!match) return false;
  return LOOPBACK_HOSTNAMES.has(match[1]!.toLowerCase()) && Number(match[2]) === listenPort;
}

const STATUS_CODE: Record<DomainError['code'], number> = {
  not_found: 404,
  forbidden: 403,
  validation: 422,
  conflict: 409,
  unauthenticated: 401,
};

export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  // blob: for the minutes recorder's own check player, which plays the recording from memory before it is sent (2026-11-10).
  "media-src 'self' blob:",
  "connect-src 'self' http://127.0.0.1:48731",
  // blob: for 印刷 › 小分け印刷 (2026-11-30): the browser's PDF viewer prints a job the page made in memory, in a
  // frame out of sight. A blob: address is made only by this page's own scripts.
  "frame-src 'self' blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

const idParam = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{16}$`));
const receiptParams = z.strictObject({ receiptId: idParam('rc') });
const threadParams = z.strictObject({ threadId: idParam('th') });
const attachmentParams = z.strictObject({ receiptId: idParam('rc'), attachmentId: z.string().regex(/^att\d{1,2}$/) });
const shortId = z.string().min(1).max(40).regex(/^[a-z0-9-]+$/);

// The deadline filter and order of the mail list (2026-11-03), with the same keys as the committee mailbox, so the
// list's 期限 and 並べ順 work here too instead of failing with 400 (the demo state has no deadlines: domain/queries.ts).
const dueQuery = {
  due: z.enum(['awaiting', 'overdue']).optional(),
  sort: z.enum(['latest', 'due']).default('latest'),
};

const threadQuery = z.strictObject({
  mailboxId: shortId.optional(),
  q: z.string().max(LIMITS.queryMaxLength).optional(),
  status: z.enum(HANDLING_STATUSES).optional(),
  label: z.string().min(1).max(LIMITS.labelMaxLength).optional(),
  assignee: shortId.optional(),
  ...dueQuery,
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(LIMITS.pageSizeMax).default(20),
});

const triageBody = z
  .strictObject({
    expectedVersion: z.number().int().min(1),
    status: z.enum(HANDLING_STATUSES).optional(),
    assigneeId: shortId.nullable().optional(),
    labels: z.array(z.string().max(200)).max(50).optional(),
  })
  .refine((b) => b.status !== undefined || b.assigneeId !== undefined || b.labels !== undefined, { message: '変更内容がありません' });

const inboxQuery = z
  .strictObject({
    source: z.enum(['all', 'email', 'line']).default('all'),
    mailboxId: shortId.optional(),
    lineAccountId: shortId.optional(),
    q: z.string().max(LIMITS.queryMaxLength).optional(),
    status: z.enum(HANDLING_STATUSES).optional(),
    label: z.string().min(1).max(LIMITS.labelMaxLength).optional(),
    assignee: shortId.optional(),
    ...dueQuery,
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(LIMITS.pageSizeMax).default(20),
  })
  .refine((q) => q.mailboxId === undefined || q.lineAccountId === undefined, { message: '受信箱と LINE アカウントは同時に指定できません' });
const inboxLabelQuery = z
  .strictObject({ source: z.enum(['all', 'email', 'line']).default('all'), mailboxId: shortId.optional(), lineAccountId: shortId.optional() })
  .refine((q) => q.mailboxId === undefined || q.lineAccountId === undefined, { message: '受信箱と LINE アカウントは同時に指定できません' });

const noteBody = z.strictObject({ body: z.string().max(LIMITS.noteMaxLength * 2) });
const sessionBody = z.strictObject({ userId: shortId });
const grantBody = z.strictObject({
  userId: shortId,
  mailboxId: shortId,
  level: z.enum(['none', 'read', 'edit']),
  expectedVersion: z.number().int().min(1),
});
const syncBody = z.strictObject({ mode: z.enum(['incremental', 'full']).default('incremental') });
const faultBody = z.strictObject({
  failNextRequests: z.number().int().min(0).max(10),
  delayNextRequests: z.number().int().min(0).max(10),
  delayMs: z.number().int().min(0).max(10_000),
  connectorFailMailboxId: shortId.nullable(),
});

class RequestError extends Error {
  readonly details: unknown;
  constructor(details: unknown) {
    super('リクエストの形式が正しくありません。');
    this.details = details;
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) throw new RequestError(result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return result.data;
}

const NO_FAULT_PATHS = [/^\/api\/health$/, /^\/api\/demo\//, /^\/api\/session$/, /^\/api\/personas$/, /^\/api\/tasks\/context$/];

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

function rawHeaderValues(request: FastifyRequest, name: string): string[] {
  const raw = request.raw.rawHeaders;
  const values: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i]!.toLowerCase() === name) values.push(raw[i + 1]!);
  return values;
}

/**
 * API classification shared by the trusted-proxy gate and the response cache policy.
 * The router decodes percent-escapes, so the matched route (e.g. for /%61pi/...) counts too.
 */
function isApiRequest(request: FastifyRequest): boolean {
  const path = request.url.split('?')[0] ?? '';
  return path.startsWith('/api/') || (request.routeOptions.url ?? '').startsWith('/api/');
}

type ProxyCheck = { ok: true; user: User | null } | { ok: false; status: number; body: ApiError };

const reject = (status: number, error: string, message: string): ProxyCheck => ({ ok: false, status, body: { error, message } });

/**
 * Trusted-proxy gate. The socket address (never a forwarded header) must be an
 * allowlisted proxy, Host must be the canonical public host, browser writes must
 * carry the exact public Origin, and exactly one valid identity header must map
 * to an active user. Cookies, X-Forwarded-* and Forwarded are never consulted.
 */
function checkProxyRequest(request: FastifyRequest, proxy: TrustedProxyAuth, lookup: (userId: string) => User | undefined): ProxyCheck {
  const remote = normalizeAddress(request.raw.socket.remoteAddress);
  const trusted = remote !== null && proxy.trustedProxies.has(remote);
  const path = request.url.split('?')[0] ?? '';
  const isApi = isApiRequest(request);
  // Liveness only (body is a constant): allowed from the proxy or a local container probe.
  if (path === '/api/health' && (request.method === 'GET' || request.method === 'HEAD') && (trusted || remote === '127.0.0.1' || remote === '::1')) {
    return { ok: true, user: null };
  }
  if (!trusted) return reject(403, 'untrusted_proxy', '許可されたリバースプロキシを経由しない要求は受け付けません。');

  const hosts = rawHeaderValues(request, 'host');
  if (hosts.length !== 1 || hosts[0]!.toLowerCase() !== proxy.publicHost) {
    return reject(421, 'invalid_host', '公開用ホスト名以外への要求は受け付けません。');
  }

  const origins = rawHeaderValues(request, 'origin');
  const fetchSite = rawHeaderValues(request, 'sec-fetch-site');
  const originOk = origins.length === 1 && origins[0] === proxy.publicOrigin;
  const siteIs = (...allowed: string[]) => fetchSite.length === 0 || (fetchSite.length === 1 && allowed.includes(fetchSite[0]!));
  if (!SAFE_METHODS.includes(request.method)) {
    // Ambient proxy credentials (e.g. Basic auth) are sent cross-site, so every write must prove the public Origin.
    if (!originOk || !siteIs('same-origin')) return reject(403, 'forbidden', '公開オリジン以外からの変更要求は受け付けません。');
  } else if (isApi && ((origins.length > 0 && !originOk) || !siteIs('same-origin', 'none'))) {
    return reject(403, 'forbidden', '別オリジンからの API 要求は受け付けません。');
  }

  // The static client bundle holds no data; serving it lets the UI explain an identity error.
  if (!isApi && (request.method === 'GET' || request.method === 'HEAD')) return { ok: true, user: null };

  const identities = rawHeaderValues(request, IDENTITY_HEADER);
  if (identities.length === 0 || identities.every((v) => v.trim() === '')) {
    return reject(401, 'unauthenticated', 'リバースプロキシで認証された利用者がありません。');
  }
  if (identities.length !== 1 || !isValidIdentity(identities[0]!)) {
    return reject(403, 'invalid_identity', '認証された利用者を一意に特定できません。');
  }
  const userId = proxy.identities.get(identities[0]!);
  const user = userId ? lookup(userId) : undefined;
  if (!user || user.disabled) return reject(403, 'unknown_identity', 'この利用者はアプリに登録されていないか、無効です。');
  return { ok: true, user };
}

const sessionUser = (u: User): SessionUser => ({ id: u.id, displayName: u.displayName, roleLabel: u.roleLabel, canManageAccess: u.canManageAccess });

/**
 * Approval notices (2026-11-11) go to the Bot as one job each, with the acting person as the actor. People without a
 * Discord actor are left out; a notice that cannot be handed over is dropped (the mail screens show the counts).
 */
function approvalNotifierFor(assistant: AssistantRuntime, publicOrigin: string | null): ApprovalNotifier {
  return (notice) => {
    const actor = assistant.bridge.taskUserFor(notice.actor.id);
    const targetIds = notice.targets.flatMap((u) => assistant.bridge.taskUserFor(u.id) ?? []).filter((id) => /^discord-\d{1,25}$/.test(id));
    if (!actor || targetIds.length === 0) return;
    void assistant.client
      .createNotice(actor, { clientOperationId: `mail-approval:${notice.requestId}:${notice.kind}:${notice.version}`, targetIds, text: approvalNoticeText(notice, publicOrigin) })
      .catch((err: unknown) => {
        // One line to look at when "no DM came": the kind, the request and why. Never a name, an address or text.
        const why = err instanceof AssistantServiceError ? `${err.kind} ${err.status}${err.body ? ` ${err.body.code}` : ''}` : 'error';
        console.warn(`メールの承認の知らせを Bot に渡せませんでした（${notice.kind} ${notice.requestId}・${why}）`);
      });
  };
}

/** The Discord notice and the push notification of an approval step, each when it is on. */
function approvalNotifiers(...notifiers: (ApprovalNotifier | null)[]): ApprovalNotifier | null {
  const on = notifiers.filter((n): n is ApprovalNotifier => n !== null);
  return on.length === 0 ? null : (notice) => on.forEach((notify) => notify(notice));
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { store } = options;
  const auth: AuthConfig = options.auth ?? { mode: 'demo' };
  const proxy = auth.mode === 'trusted-proxy' ? auth : null;
  const demo = auth.mode === 'demo';
  // Fail closed: account mode never starts without its login runtime (and never falls back to the demo).
  if (auth.mode === 'account' && (!options.account || options.account.composition !== auth.composition)) {
    throw new ConfigError('account モードのログイン構成がありません。');
  }
  if (auth.mode === 'discord' && !options.discord) throw new ConfigError('discord モードのログイン構成がありません。');
  const mailbox = options.mailbox ?? null;
  const push = options.push ?? null;
  const minutesOn = !!mailbox?.config.minutes;
  if (mailbox && (auth.mode !== 'discord' || options.line)) throw new ConfigError('委員会の受信箱は discord モードでだけ使えます（LINE の模擬受信とは併用できません）。');
  const botDatasourceKey = options.botDatasourceKey ?? null;
  if (botDatasourceKey && auth.mode !== 'discord') throw new ConfigError('Bot のデータソースは discord モードでだけ使えます。');
  let accountApi: ReturnType<typeof installAccount> | null = null;
  let discordApi: ReturnType<typeof installDiscordAuth> | null = null;
  // Refuse to start with a map that names unknown or inactive users.
  if (proxy) assertMappedUsers(proxy.identities, store.current.users);
  const proxyUsers = new WeakMap<FastifyRequest, User>();
  const clock = options.clock ?? (() => new Date().toISOString());
  const faults: FaultState = { failNextRequests: 0, delayNextRequests: 0, delayMs: 0, connectorFailMailboxId: null };
  // Sync and reset are mutually exclusive: a sync awaits the connector before it
  // applies its batches, and a reset during that await would be overwritten by stale results.
  let syncInProgress = false;
  let resetInProgress = false;

  const connectorOptions: MockConnectorOptions = {
    releasedBatch: () => store.current.mockConnector.releasedBatch,
    failingSourceKey: () => store.current.mailboxes.find((m) => m.id === faults.connectorFailMailboxId)?.sourceKey ?? null,
  };
  const connector = options.createConnector ? options.createConnector(connectorOptions) : new MockInboundConnector(connectorOptions);

  // Logging is off: request bodies may contain synthetic mail or notes and must not reach logs.
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  await app.register(cookie);

  app.addHook('onSend', async (request, reply, payload) => {
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', APP_CSP);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    const pagePath = request.url.split('?')[0];
    if (pagePath === '/card' || pagePath === BANK_CALLBACK_PATH) reply.header('Cache-Control', 'no-store');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    // The rental phone screen sets its own policy (camera for QR scanning and photos).
    // With the meeting minutes (α 2026-11-02) the app's own pages may record: the microphone and a shared tab's sound.
    if (!reply.hasHeader('Permissions-Policy')) reply.header('Permissions-Policy', minutesOn ? 'camera=(), microphone=(self), display-capture=(self), geolocation=(), payment=()' : 'camera=(), microphone=(), geolocation=(), payment=()');
    // Same API recognition as the gate; error responses (including unmatched paths) are never cacheable either.
    if (isApiRequest(request) || reply.statusCode >= 400) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  if (proxy) {
    // Every request, including static files, passes the trusted-proxy gate.
    app.addHook('onRequest', async (request, reply) => {
      const result = checkProxyRequest(request, proxy, (userId) => findUser(store.current, userId));
      if (!result.ok) return reply.code(result.status).send(result.body);
      if (result.user) proxyUsers.set(request, result.user);
    });
  } else if (auth.mode === 'account') {
    accountApi = installAccount(app, options.account!, {
      listenPort: options.listenPort,
      isAllowedLoopbackHost: isAllowedHost,
      lookupUser: (principalId) => findUser(store.current, principalId),
      sessionUser,
    });
  } else if (auth.mode === 'discord') {
    // The Bot data source path is always exempt from the browser Origin gate, so that without a key it answers 404 (no such route) like any unknown path.
    const serverToServerPaths = [
      ...(mailbox ? [INGEST_PATH] : []),
      ...(options.rental?.driveSyncKey ? [SYNC_ACK_PATH] : []),
      BOT_DATASOURCE_PATH,
      // The minutes worker (α 2026-11-02): exempt like the Bot data source, so without minutes.json it answers 404.
      ...Object.values(MINUTES_WORKER_PATHS),
    ];
    // The Bot's internal LINE routes (2026-11-02) and the 証憑 intake (2026-12-04): reached over the internal network
    // only, refused through the proxy.
    discordApi = installDiscordAuth(app, options.discord!, { listenPort: options.listenPort, isAllowedLoopbackHost: isAllowedHost, sessionUser, serverToServerPaths, internalPaths: [...DISCORD_LINE_PATHS, ...FILEBOX_INGEST_PATH_LIST] });
  } else {
    // Every request (including reads and static files) must address the loopback
    // server by a loopback name, so a DNS-rebinding origin cannot reach the API at all.
    app.addHook('onRequest', async (request, reply) => {
      if (!isAllowedHost(request.headers.host, options.listenPort)) {
        return reply.code(421).send({ error: 'invalid_host', message: 'ループバックのホスト名以外からの要求は受け付けません。' } satisfies ApiError);
      }
    });

    // Mock-auth CSRF guard: state-changing requests must be same-origin JSON.
    app.addHook('onRequest', async (request, reply) => {
      if (SAFE_METHODS.includes(request.method)) return;
      const origin = request.headers.origin;
      const fetchSite = request.headers['sec-fetch-site'];
      if ((origin && origin !== `http://${request.headers.host}`) || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) {
        return reply.code(403).send({ error: 'forbidden', message: '別オリジンからの変更要求は受け付けません。' } satisfies ApiError);
      }
    });

    // Demo fault injection (labelled in the UI). Applies before any handler runs,
    // so an injected failure never performs a partial mutation. Not installed in trusted-proxy mode.
    app.addHook('onRequest', async (request, reply) => {
      const path = request.url.split('?')[0] ?? '';
      if (!path.startsWith('/api/') || NO_FAULT_PATHS.some((re) => re.test(path))) return;
      if (faults.delayNextRequests > 0) {
        faults.delayNextRequests -= 1;
        await new Promise((resolve) => setTimeout(resolve, faults.delayMs));
      }
      if (faults.failNextRequests > 0) {
        faults.failNextRequests -= 1;
        return reply.code(503).send({ error: 'simulated_failure', message: '模擬障害: サーバーが一時的に応答できませんでした。再試行してください。' } satisfies ApiError);
      }
    });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.status).send(error.body);
    if (error instanceof DomainError) {
      const body: ApiError = { error: error.code, message: error.message };
      if (error.code === 'conflict' && error.details && typeof error.details === 'object' && 'current' in error.details) {
        body.current = (error.details as { current: ApiError['current'] }).current;
      } else if (error.details !== undefined) {
        body.details = error.details;
      }
      return reply.code(STATUS_CODE[error.code]).send(body);
    }
    if (error instanceof RequestError) {
      return reply.code(400).send({ error: 'invalid_request', message: error.message, details: error.details } satisfies ApiError);
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'invalid_request', message: 'リクエストを処理できませんでした。形式を確認してください。' } satisfies ApiError);
    }
    return reply.code(500).send({ error: 'internal', message: 'サーバー内部でエラーが発生しました。' } satisfies ApiError);
  });

  function currentUser(request: FastifyRequest): User | null {
    // Trusted-proxy identity is resolved per request; the demo cookie is never read in that mode.
    if (proxy) return proxyUsers.get(request) ?? null;
    if (accountApi) return accountApi.currentUser(request);
    if (discordApi) return discordApi.currentUser(request);
    const id = request.cookies[SESSION_COOKIE];
    const user = id ? findUser(store.current, id) : undefined;
    return user ? syntheticCommitteeReader(store.current, user) : null;
  }

  function requireUser(request: FastifyRequest): User {
    const user = currentUser(request);
    if (!user) {
      throw new DomainError('unauthenticated', proxy ? 'リバースプロキシで認証された利用者がありません。' : accountApi || discordApi ? 'ログインしてください。' : 'デモ用ペルソナを選択してください。');
    }
    return user;
  }

  function requireDemoAdmin(request: FastifyRequest, action: string): User {
    const user = requireUser(request);
    if (!user.canManageAccess) throw new DomainError('forbidden', `${action}はデモ管理者だけが実行できます。`);
    return user;
  }

  function sendNotFoundForUnknownApi(reply: FastifyReply) {
    return reply.code(404).send({ error: 'not_found', message: 'API が見つかりません。' } satisfies ApiError);
  }

  const lineRoutes = options.line
    ? registerLineRoutes(app, { line: options.line, mail: store, clock, demo, parse, requireUser, requireDemoAdmin })
    : null;

  const committeeMail = mailbox && discordApi
    ? registerMailboxRoutes(app, mailbox, {
        requireUser,
        session: (request) => discordApi!.currentSession(request),
        people: { lookup: (userId) => discordApi!.lookupUser(userId), list: () => discordApi!.listUsers() },
        discordUserIdOf: (userId) => discordApi!.discordUserIdOf(userId),
        clock,
        now: () => Date.parse(clock()),
        parse,
        publicOrigin: auth.mode === 'discord' ? auth.publicOrigin : null,
        fromTrustedProxy: (request) => discordApi!.fromTrustedProxy(request),
        decisions: options.decisions ?? null,
        approvalNotifier: approvalNotifiers(
          options.assistant ? approvalNotifierFor(options.assistant, auth.mode === 'discord' ? auth.publicOrigin : null) : null,
          push ? (notice) => void push.notify(notice.targets.map((u) => u.id), 'mail_approval', approvalPush(notice)) : null,
        ),
        lineNotifier: push ? (arrival) => void push.notify(arrival.recipients.map((u) => u.id), 'line', linePush(arrival)) : null,
      })
    : null;

  const taskRoutes = registerTaskRoutes(app, { tasks: options.tasks ?? null, mail: store, mailCases: committeeMail?.cases ?? null, line: options.line, clock, parse, requireUser });
  registerAssistantRoutes(app, {
    assistant: options.assistant ?? null,
    mailDraftBcc: options.mailbox?.config.draftBccAddress ?? null,
    parse,
    requireUser,
    // Task drafting (2026-11-09): the Bot proposes assignees from the Task service's members and the people's departments.
    taskDraft: { tasks: options.tasks ?? null, listUsers: () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled)), now: () => new Date(clock()) },
  });
  // The committee calendar (2026-11-03): events, the yearly schedule, the home reminders, the personal iCal feed (see calendar/routes.ts).
  registerCalendarRoutes(app, options.calendar ?? null, {
    requireUser,
    isTemporary: (user, request) => !!discordApi && (departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || (request !== null && discordApi.currentSession(request)?.temporaryStaff === true)),
    lookupUser: (userId) => (discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId)),
    listUsers: () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled)),
    tasks: options.tasks ?? null,
    fromTrustedProxy: (request) => (discordApi ? discordApi.fromTrustedProxy(request) : false),
    clock,
    parse,
  });
  if (options.calendar) app.addHook('onClose', async () => options.calendar!.store.close());
  // Free/busy (2026-11-20): members' own Google calendars, busy periods only, seen by whom each member chose (see availability/routes.ts).
  const isTemporaryPerson = (user: User, request: FastifyRequest | null) =>
    isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || (!!discordApi && request !== null && discordApi.currentSession(request)?.temporaryStaff === true);
  const committeeUsers = () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled));
  let availability: AvailabilityRuntime | null = null;
  if (options.availability) {
    const given = options.availability;
    const service = new AvailabilityService({
      store: given.store,
      source: given.source,
      refreshMinutes: given.refreshMinutes,
      horizonDays: given.horizonDays,
      serviceAccount: given.serviceAccount,
      clock,
      isActiveMember: (userId) => committeeUsers().some((u) => u.id === userId && !u.disabled && !isTemporaryPerson(u, null)),
    });
    availability = { store: given.store, service };
    given.onService?.(service);
    if (given.autoRefresh !== false) service.start();
    app.addHook('onClose', async () => service.stop());
  }
  registerAvailabilityRoutes(app, availability, {
    requireUser,
    isTemporary: isTemporaryPerson,
    lookupUser: (userId) => (discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId)),
    listUsers: committeeUsers,
    taskUserFor: (userId) => options.tasks?.bridge.taskUserFor(userId) ?? null,
    clock,
    parse,
  });

  // The app's one service worker (2026-12-04), for the common app and the rental screen alike: before the rental routes,
  // and whether or not the rental screen is configured.
  registerPwaRoutes(app, { staticDir: options.staticDir ?? null });
  await registerRentalRoutes(app, { rental: options.rental ?? null, requireUser, lookupUser: (userId) => (discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId)), listUsers: () => discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled) });
  // Decision register (2026-11-03): committee members only. Temporary staff and a Discord-less account are refused, reads too.
  registerDecisionRoutes(app, options.decisions ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (user.disabled || isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT)) return null;
      if (discordApi && (discordApi.discordUserIdOf(user.id) === null || discordApi.currentSession(request)?.discordUserId.startsWith('staff:'))) return null;
      return user;
    },
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // Notice board (2026-11-11): committee members as for the decision register. A notice for chosen departments is shown to their members only.
  const isBoardMember = (u: User) => !u.disabled && !isTemporaryStaffLoginId(u.id) && !departmentsOfLabel(u.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT);
  registerBulletinRoutes(app, options.bulletin ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      const session = discordApi?.currentSession(request) ?? null;
      if (discordApi && (discordApi.discordUserIdOf(user.id) === null || session?.temporaryStaff === true || session?.discordUserId.startsWith('staff:'))) return null;
      return { user, departments: departmentsOfLabel(user.roleLabel) };
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, departments: departmentsOfLabel(u.roleLabel) })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
    onAnnounced: push ? (row, recipientIds) => void push.notify(recipientIds, 'bulletin', bulletinPush(row)) : null,
  });
  // Push notifications (2026-12-04): committee members as for the notice board. The kinds a person can turn on are the
  // ones their permissions let them receive now. The service exists with the Discord login only (runtime.ts), or a test's.
  registerPushRoutes(app, push, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      const session = discordApi?.currentSession(request) ?? null;
      if (discordApi && (discordApi.discordUserIdOf(user.id) === null || session?.temporaryStaff === true || session?.discordUserId.startsWith('staff:'))) return null;
      return user;
    },
    kindsOf: (user) =>
      availableKinds((kind) => (kind === 'mail_approval' ? committeeMail !== null : kind === 'line' ? committeeMail?.lineReader?.(user) === true : options.bulletin != null)),
    parse,
  });
  // 部署の割り振り (2026-12-04): the master administrators (マスター管理者) only keep which 部・課 each member is in; the
  // other access administrators are answered 404 like everyone else. Without the Discord login there are no masters,
  // and the demo's administrator stands in. The members listed are the notice board's. The roles are not changed.
  registerAssignmentsRoutes(app, options.assignments ?? null, {
    requireUser,
    isManager: (user, request) => {
      if (!user.canManageAccess || !isBoardMember(user)) return false;
      if (!discordApi) return true;
      const session = discordApi.currentSession(request);
      if (!session || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return false;
      return options.discord!.service.isMasterAccount(session.discordUserId);
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel) })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // パスワード帳 (2026-11-23): committee members as for the notice board, with the time the password was last typed on
  // this device (see vault/routes.ts). Only with the Discord login or the demo: the other sign-ins have no such time.
  const vault = options.vault ?? null;
  registerVaultRoutes(app, vault && (discordApi || demo) ? vault : null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      const departments = departmentsOfLabel(user.roleLabel);
      if (discordApi) {
        const session = discordApi.currentSession(request);
        if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
        return { user, departments, passwordAt: session.passwordAt };
      }
      if (!demo) return null;
      return { user, departments, passwordAt: vault?.demoPasswordAt?.(user.id) ?? Date.parse(clock()) };
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel) })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // The website editor (2026-11-23): committee members as for the notice board, then by site-editor.json's editors and
  // publishers (see site-editor/routes.ts). Only with the Discord login or the demo.
  const siteEditor = options.siteEditor ?? null;
  await registerSiteEditorRoutes(app, siteEditor && (discordApi || demo) ? siteEditor : null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      if (discordApi) {
        const session = discordApi.currentSession(request);
        if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
      } else if (!demo) return null;
      return { user, departments: departmentsOfLabel(user.roleLabel) };
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel) })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  if (demo && options.demoBooks) registerDemoBooks(app, options.demoBooks, { requireUser, lookupUser: (userId) => findUser(store.current, userId), listUsers: () => store.current.users.filter((u) => !u.disabled), clock, parse });
  // Festival-day board (2026-11-03, dayof/routes.ts). Members as for the decision register above; temporary staff read the notices marked for them.
  registerDayOfRoutes(app, options.dayof ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (user.disabled) return null;
      const session = discordApi?.currentSession(request) ?? null;
      if (isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || session?.temporaryStaff === true || session?.discordUserId.startsWith('staff:')) return { user, staff: true };
      return discordApi && discordApi.discordUserIdOf(user.id) === null ? null : { user, staff: false };
    },
    listUsers: () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled)),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    decisions: options.decisions ?? null,
    calendar: options.calendar?.store ?? null,
    rental: options.rental ?? null,
    clock,
    parse,
  });
  // Year rollover (2026-11-04): access administrators only, on the settings screen (see rollover/routes.ts).
  if (options.rollover) {
    const people = discordApi ? discordPeople(discordApi) : statePeople(store);
    registerRolloverRoutes(app, rolloverRuntime({
      store: options.rollover.store,
      organizations: committeeMail?.organizations ?? (demo ? options.demoBooks?.organizations : null) ?? options.rollover.organizations,
      calendar: options.calendar?.store ?? null,
      decisions: options.decisions ?? null,
      tasks: options.tasks ?? null,
      people,
      mail: committeeMail && mailbox ? { kind: 'committee', store: mailbox.store, mailboxes: mailbox.config.mailboxes } : { kind: 'synthetic', store },
      line: committeeMail?.line && discordApi ? { kind: 'committee', store: committeeMail.line, people: () => discordApi!.listUsers() } : options.line ? { kind: 'synthetic', store: options.line.store, mail: store } : null,
      rental: options.rental ? { store: options.rental.store, allMembersAdmin: options.rental.allMembersAdmin ?? false } : null,
    }), {
      requireUser,
      isTemporary: (user, request) => isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || (!!discordApi && discordApi.currentSession(request)?.temporaryStaff === true),
      clock,
      parse,
    });
  }
  // The server's state (2026-11-21): every member but the festival day's temporary staff, on the settings screen and
  // in the header of a PC (see ops/system-status.ts).
  if (options.systemStatus) {
    registerSystemStatusRoutes(app, options.systemStatus, {
      viewer: (request) => {
        const user = requireUser(request);
        const temporary =
          isTemporaryStaffLoginId(user.id) ||
          departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) ||
          (!!discordApi && discordApi.currentSession(request)?.temporaryStaff === true);
        return user.disabled || temporary ? null : user;
      },
    });
  }
  // Copy to Google Drive: signed requests of the committee's Apps Script, Discord login only (the gate lets its report through).
  if (options.rental?.driveSyncKey) {
    if (auth.mode !== 'discord') throw new ConfigError('物品の Drive 同期は discord モードでだけ使えます。');
    attachRentalDriveSync(app, { store: options.rental.store, key: options.rental.driveSyncKey });
  }

  if (botDatasourceKey && discordApi) {
    attachBotDatasource(app, {
      key: botDatasourceKey,
      rental: options.rental ?? null,
      mailbox,
      tasks: options.tasks ?? null,
      decisions: options.decisions ?? null,
      origin: auth.mode === 'discord' ? auth.publicOrigin : null,
      displayName: (userId) => discordApi!.rosterNameOf(userId),
      now: () => Date.parse(clock()),
    });
  }

  // ---- public
  app.get('/api/health', async () => ({ ok: true }));

  if (proxy) {
    // No persona list, login or logout: identity comes only from the trusted proxy.
    app.get('/api/session', async (request): Promise<SessionResponse> => ({
      demoAuthentication: false,
      authMode: 'trusted-proxy',
      user: sessionUser(requireUser(request)),
    }));
  } else if (demo) {
    app.get('/api/personas', async () =>
      store.current.users.map((u) => ({ id: u.id, displayName: u.displayName, roleLabel: u.roleLabel })),
    );

    app.get('/api/session', async (request): Promise<SessionResponse> => {
      const user = currentUser(request);
      return { demoAuthentication: true, user: user ? sessionUser(user) : null };
    });

    app.post('/api/session', async (request, reply): Promise<SessionResponse> => {
      const { userId } = parse(sessionBody, request.body);
      const user = findUser(store.current, userId);
      if (!user) throw new DomainError('validation', '存在しないペルソナです。');
      reply.setCookie(SESSION_COOKIE, user.id, { path: '/', httpOnly: true, sameSite: 'strict' });
      return { demoAuthentication: true, user: sessionUser(user) };
    });

    app.delete('/api/session', async (_request, reply) => {
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { demoAuthentication: true, user: null };
    });
  }

  // ---- mail (all reads/mutations derive from the current user's grants). The committee mailbox
  // (Discord login with SMM_MAIL_DIR) serves these paths itself.
  if (!committeeMail) {
    app.get('/api/mailboxes', async (request) => {
      const user = requireUser(request);
      return store.read((s) => mailboxSummaries(s, user));
    });

    app.get('/api/threads', async (request) => {
      const user = requireUser(request);
      const query = parse(threadQuery, request.query);
      return store.read((s) => listThreads(s, user, query));
    });

    app.get('/api/threads/:threadId', async (request) => {
      const user = requireUser(request);
      const { threadId } = parse(threadParams, request.params);
      return store.read((s) => getThread(s, user, threadId));
    });

    app.get('/api/receipts/:receiptId', async (request) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      return store.read((s) => getReceipt(s, user, receiptId));
    });

    app.get('/api/receipts/:receiptId/attachments/:attachmentId', async (request, reply) => {
      const user = requireUser(request);
      const { receiptId, attachmentId } = parse(attachmentParams, request.params);
      const attachment = store.read((s) => getAttachment(s, user, receiptId, attachmentId));
      // Always a download, never rendered inline by the app origin.
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', attachmentDisposition(attachment.filename, 'attachment.bin'));
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
      return reply.send(Buffer.from(attachment.content, 'utf8'));
    });

    app.get('/api/receipts/:receiptId/assignees', async (request) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      return store.read((s) => assigneeCandidates(s, user, receiptId));
    });

    app.patch('/api/receipts/:receiptId/triage', async (request) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      const body = parse(triageBody, request.body);
      return store.transact((s) => updateTriage(s, user, receiptId, body, clock()));
    });

    app.post('/api/receipts/:receiptId/notes', async (request, reply) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      const { body } = parse(noteBody, request.body);
      const note = store.transact((s) => addNote(s, user, receiptId, body, clock()));
      return reply.code(201).send(note);
    });

    // ---- integrated inbox (email + LINE, each under its own ACL)
    app.get('/api/inbox', async (request) => {
      const user = requireUser(request);
      const query = parse(inboxQuery, request.query);
      const reads = lineRoutes ? (options.line!.reads ?? null) : null;
      return listInbox(store.current, lineRoutes ? options.line!.store.current : null, user, query, reads ? { places: reads.placesOf(user.id), since: reads.since } : null);
    });

    app.get('/api/inbox/labels', async (request) => {
      const user = requireUser(request);
      const scope = parse(inboxLabelQuery, request.query);
      return inboxLabels(store.current, lineRoutes ? options.line!.store.current : null, user, scope);
    });

    app.get('/api/labels', async (request) => {
      const user = requireUser(request);
      const { mailboxId } = parse(z.strictObject({ mailboxId: shortId.optional() }), request.query);
      return store.read((s) => labelFacets(s, user, mailboxId));
    });

    // ---- demo administration (grants, mock connector)
    app.get('/api/admin/access', async (request) => {
      const user = requireUser(request);
      return store.read((s) => accessMatrix(s, user));
    });

    app.put('/api/admin/access', async (request) => {
      const user = requireUser(request);
      const body = parse(grantBody, request.body);
      return store.transact((s) => setGrant(s, user, body, clock()));
    });

    app.get('/api/admin/audit', async (request) => {
      const user = requireUser(request);
      return store.read((s) => auditLog(s, user));
    });

    app.post('/api/admin/mock/release', async (request) => {
      const user = requireUser(request);
      const releasedBatch = store.transact((s) => releaseMockBatch(s, user, clock()));
      return { releasedBatch };
    });

    app.post('/api/admin/sync', async (request) => {
      const user = requireUser(request);
      if (!user.canManageAccess) throw new DomainError('forbidden', 'モック同期はデモ管理者だけが実行できます。');
      const { mode } = parse(syncBody, request.body);
      if (syncInProgress) throw new DomainError('conflict', '同期を実行中です。完了を待ってから再実行してください。');
      if (resetInProgress) throw new DomainError('conflict', 'サンプルを初期化中です。完了を待ってから再実行してください。');
      syncInProgress = true;
      try {
        const batches = await fetchAll(store.current, connector, mode);
        return store.transact((s) => applyBatches(s, connector.id, batches, user.id, clock()));
      } finally {
        syncInProgress = false;
      }
    });
  }

  // ---- demo controls (clearly labelled as demo-only in the UI). Not registered in
  // trusted-proxy or account mode, so they answer 404 there even for an administrator.
  if (demo) {
    app.get('/api/demo/faults', async (request) => {
      requireDemoAdmin(request, '障害シミュレーション');
      return faults;
    });

    app.put('/api/demo/faults', async (request) => {
      requireDemoAdmin(request, '障害シミュレーション');
      const body = parse(faultBody, request.body);
      if (body.connectorFailMailboxId !== null && !store.current.mailboxes.some((m) => m.id === body.connectorFailMailboxId)) {
        throw new DomainError('validation', '存在しない受信箱です。');
      }
      Object.assign(faults, body);
      return faults;
    });

    app.post('/api/demo/reset', async (request) => {
      requireDemoAdmin(request, 'サンプルのリセット');
      if (syncInProgress) throw new DomainError('conflict', 'モック同期を実行中のためリセットできません。同期の完了後に再実行してください。');
      if (resetInProgress) throw new DomainError('conflict', 'サンプルを初期化中です。');
      if (lineRoutes?.busy()) throw new DomainError('conflict', 'LINE の模擬送信を処理中のためリセットできません。完了後に再実行してください。');
      resetInProgress = true;
      try {
        store.replace(await createSeedState(clock()));
        lineRoutes?.reset(clock());
        taskRoutes.reset();
        Object.assign(faults, { failNextRequests: 0, delayNextRequests: 0, delayMs: 0, connectorFailMailboxId: null });
        return { ok: true };
      } finally {
        resetInProgress = false;
      }
    });
  }

  app.all('/api/*', async (_request, reply) => sendNotFoundForUnknownApi(reply));

  // The tools of 印刷 served as files (2026-11-30), GATCHAN and the envelope tool: committee members as for the notice
  // board (no temporary staff, a Discord account). Behind the trusted proxy a page request carries no identity here
  // (checkProxyRequest), so it is refused there.
  const memberToolAccess = (request: FastifyRequest): ToolAccess => {
    const user = currentUser(request);
    if (!user) return 'signed_out';
    if (user.disabled || isTemporaryPerson(user, request)) return 'not_member';
    if (discordApi) {
      const session = discordApi.currentSession(request);
      if (!session) return 'signed_out';
      if (discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return 'not_member';
    }
    return 'member';
  };
  registerGatchanRoutes(app, { dir: options.gatchanDir ?? null, access: memberToolAccess });
  registerEnvelopeRoutes(app, { dir: options.envelopeDir ?? null, access: memberToolAccess });

  if (options.staticDir && existsSync(options.staticDir)) {
    await app.register(fastifyStatic, { root: options.staticDir, index: 'index.html' });
    // Sign-in and first registration (the link in the registration DM) open the same screen. The bank sends the browser
    // back to /bank/callback with the one-time code in the query: the same screen, never stored (bank/routes.ts).
    for (const path of ['/register', '/login', '/card', BANK_CALLBACK_PATH]) app.get(path, async (_request, reply) => {
      if (path === '/card' || path === BANK_CALLBACK_PATH) reply.header('Cache-Control', 'no-store');
      return reply.sendFile('index.html');
    });
  }

  return app;
}
