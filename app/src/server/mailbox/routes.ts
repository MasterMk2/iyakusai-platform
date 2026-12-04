import { dirname } from 'node:path';
import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HANDLING_STATUSES, LIMITS } from '../../shared/api.js';
import type { InboxResponse } from '../../shared/line.js';
import { MAIL_ATTACHMENTS_MAX, MAIL_BODY_MAX, MAIL_SUBJECT_MAX, REAUTH_REQUIRED, type MailApprovalMarksResponse, type MailSendOptions, type MailSentResponse, type MailStatusResponse } from '../../shared/mailbox.js';
import { DUE_DATE_PATTERN } from '../../shared/mailDue.js';
import { fiscalYearOf, tokyoDate } from '../../shared/books.js';
import { registerBankRoutes } from '../bank/routes.js';
import { BANK_SWEEP_INTERVAL_MS, BankService } from '../bank/service.js';
import { registerBooksRoutes } from '../books/routes.js';
import { sheetTabs } from '../books/sheet-tabs.js';
import { SheetsSync, SheetsWriter } from '../books/sheets.js';
import { BooksStore } from '../books/store.js';
import { booksOf } from '../books/views.js';
import { registerContactRoutes } from '../contacts/routes.js';
import { ContactsStore } from '../contacts/store.js';
import type { DecisionsStore } from '../decisions/store.js';
import { registerOrganizationRoutes } from '../organizations/routes.js';
import { OrganizationsStore } from '../organizations/store.js';
import { accountingPermissionsOf, registerPaymentRoutes } from '../payments/routes.js';
import { PaymentsStore } from '../payments/store.js';
import { registerMinutesRoutes } from '../minutes/routes.js';
import { MinutesStore } from '../minutes/store.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { attachmentDisposition } from '../http/content-disposition.js';
import { HttpError } from '../http/http-error.js';
import { registerLineRoutes } from '../http/line-routes.js';
import { LineFileRefused, openCommitteeLine, type CommitteeLine } from '../line/committee-runtime.js';
import { openLineReads } from '../line/reads.js';
import type { LinePushConnector } from '../line/connector.js';
import { departmentsOfLabel, TEMPORARY_STAFF_DEPARTMENT } from '../../shared/mailbox.js';
import type { Fetch } from '../line/messaging-api.js';
import { collectLineItems, lineLabelFacets, namesFrom } from '../line/queries.js';
import { canReadLine } from '../line/access.js';
import type { CommitteeAddresses } from './addresses.js';
import type { OutgoingAttachment } from './compose.js';
import type { MailboxConfig, MailSendConfig } from './config.js';
import { fetchPublicImage, type RemoteImageFetch } from './images.js';
import { attachMailIngest } from './ingest.js';
import { MailApprovals } from './approval.js';
import type { ApprovalNotifier } from './approval-notice.js';
import { registerApprovalFormRoutes, registerApprovalRoutes, type ApprovalRouteDeps } from './approval-routes.js';
import { openMailDrafts, registerMailDraftRoutes } from './drafts.js';
import { MailSender } from './send.js';
import { registerSignatureRoutes, SignatureStore } from './signature.js';
import { DEFAULT_ORGANIZATION } from '../../shared/signature.js';
import { MailboxService, type People } from './service.js';
import { smtpTransport, type MailTransport } from './smtp.js';
import type { MailboxStore } from './store.js';

// Browser routes of the committee mailbox (Discord login). The same paths and answers as the synthetic
// inbox, so the existing screens work, plus the status, re-entry and edit-grant routes. Every mail route
// first checks the signed-in account, the trial list and the idle limit: after `idleHours` without mail
// use on a device, mail opens only after the password is typed again on it (POST /api/auth/reauth).
// Sending (2026-10-26) exists only when the configuration has "send"; it needs a send grant on the From mailbox.

export interface MailboxRuntime {
  store: MailboxStore;
  config: MailboxConfig;
  addresses: CommitteeAddresses;
  /** Replaces SMTP (tests). */
  transport?: MailTransport;
  /** Replaces the contacts file next to mail.sqlite3 (tests). */
  contacts?: ContactsStore;
  /** Replaces the minutes file in the mail folder (tests). */
  minutes?: MinutesStore;
  /** Replaces signatures.json in the mail folder (tests). */
  signatures?: SignatureStore;
  /** Replaces fetching images on other servers for a mail's HTML (tests). */
  remoteImages?: RemoteImageFetch;
  /** Replaces the organizations file next to mail.sqlite3 (tests). */
  organizations?: OrganizationsStore;
  /** Replaces the payments file next to organizations.sqlite3 (tests). */
  payments?: PaymentsStore;
  /** Replaces the books file next to payments.sqlite3, and the spreadsheet's HTTP (tests). */
  books?: BooksStore;
  sheetsFetch?: typeof fetch;
  /** Replaces the bank's HTTP (tests). */
  bankFetch?: typeof fetch;
  /** Replace LINE's HTTP (the receiver and the Messaging API) or its push connector (tests). */
  lineFetch?: Fetch;
  lineConnector?: LinePushConnector;
}

/** The sign-in of one request, as the Discord login resolved it (server-side only). */
export interface MailSession {
  sessionKey: string;
  passwordAt: number;
  discordUserId: string;
}

export interface MailboxRouteDeps {
  requireUser: (request: FastifyRequest) => User;
  session: (request: FastifyRequest) => MailSession | null;
  people: People;
  /** Discord ID of an account (the trial list names Discord accounts). */
  discordUserIdOf: (userId: string) => string | null;
  clock: () => string;
  now?: () => number;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  /** SMM_PUBLIC_ORIGIN: where LINE fetches sent images when line.json has no send.publicBaseUrl (2026-11-02). */
  publicOrigin?: string | null;
  /** The request came through the trusted reverse proxy (socket address); the internal routes refuse it. */
  fromTrustedProxy?: (request: FastifyRequest) => boolean;
  /** The decision register, for the minutes' decision items (null or absent: the register is off). */
  decisions?: DecisionsStore | null;
  /** Tells people on Discord about the approval before sending (2026-11-11); absent: the screens' counts only. */
  approvalNotifier?: ApprovalNotifier | null;
  /** Tells the readers of an official LINE conversation that messages arrived (push notifications, 2026-12-04). */
  lineNotifier?: LineArrivalNotifier | null;
}

/** New received messages of one conversation, and who may read it now. */
export interface LineArrival {
  accountId: string;
  conversationId: string;
  /** The conversation's name (the 団体 and its representative), never the text. */
  title: string;
  count: number;
  recipients: User[];
}
export type LineArrivalNotifier = (arrival: LineArrival) => void;

/** A message sent longer ago than this is not news (the feed catching up after a stop): no notification. */
export const LINE_NOTICE_MAX_AGE_MS = 6 * 3_600_000;

/** Mail as a source of committee tasks (the task routes check it before linking or showing a task's origin). */
export interface MailCaseSource {
  readable(user: User, messageId: string): boolean;
  provenance(user: User, messageId: string): { label: string; href: string } | null;
}

const shortId = z.string().min(1).max(40).regex(/^[a-z0-9-]+$/);
const messageParams = z.strictObject({ receiptId: z.string().regex(/^rc_[0-9a-f]{16}$/) });
const threadParams = z.strictObject({ threadId: z.string().regex(/^th_[0-9a-f]{16}$/) });
const imagesQuery = z.strictObject({ remote: z.enum(['1']).optional() });
const attachmentParams = z.strictObject({ receiptId: z.string().regex(/^rc_[0-9a-f]{16}$/), attachmentId: z.string().regex(/^att\d{1,3}$/) });
const page = { page: z.coerce.number().int().min(1).max(10_000).default(1), pageSize: z.coerce.number().int().min(1).max(LIMITS.pageSizeMax).default(20) };
const filters = {
  mailboxId: shortId.optional(),
  q: z.string().max(LIMITS.queryMaxLength).optional(),
  status: z.enum(HANDLING_STATUSES).optional(),
  label: z.string().min(1).max(LIMITS.labelMaxLength).optional(),
  assignee: z.string().min(1).max(40).regex(/^[a-z0-9-]+$/).optional(),
  // Deadlines (2026-11-03): threads awaiting a reply or past a deadline; the nearest deadline first.
  due: z.enum(['awaiting', 'overdue']).optional(),
  sort: z.enum(['latest', 'due']).default('latest'),
};
const dueDay = z.string().regex(DUE_DATE_PATTERN);
const threadQuery = z.strictObject({ ...filters, ...page });
// 送信箱 (2026-11-23): the From mailbox or members' own addresses, a search, the signed-in person's own, and the ones
// that may not have gone out.
const sentQuery = z
  .strictObject({ mailboxId: shortId.optional(), personal: z.enum(['1']).optional(), q: z.string().max(LIMITS.queryMaxLength).optional(), mine: z.enum(['1']).optional(), state: z.enum(['problem']).optional(), ...page })
  .refine((q) => !(q.mailboxId && q.personal), { message: '受信箱と個人のアドレスは同時に指定できません' });
const inboxQuery = z.strictObject({ ...filters, ...page, source: z.enum(['all', 'email', 'line']).default('all'), lineAccountId: shortId.optional() });
// `source` narrows the labels to one tab's kind (2026-11-03: メール and 公式LINE are separate tabs).
const labelQuery = z.strictObject({ source: z.enum(['all', 'email', 'line']).default('all'), mailboxId: shortId.optional(), lineAccountId: shortId.optional() });
const triageBody = z
  .strictObject({
    expectedVersion: z.number().int().min(1),
    status: z.enum(HANDLING_STATUSES).optional(),
    assigneeId: z.string().min(1).max(40).regex(/^[a-z0-9-]+$/).nullable().optional(),
    labels: z.array(z.string().max(200)).max(50).optional(),
  })
  .refine((b) => b.status !== undefined || b.assigneeId !== undefined || b.labels !== undefined, { message: '変更内容がありません' });
const threadStatusBody = z.strictObject({ status: z.enum(HANDLING_STATUSES) });
const noteBody = z.strictObject({ body: z.string().max(LIMITS.noteMaxLength * 2) });
// eslint-disable-next-line no-control-regex
const department = z.string().trim().min(1).max(40).regex(/^[^\u0000-\u001f\u007f・]+$/);
// A person (userId) or a department, and one of edit / send / review / approval (2026-11-11: review is the grant to
// approve waiting mail; approval marks a person whose mail always waits for one, so it has no department form).
const GRANT_KINDS = ['edit', 'send', 'review', 'approval'] as const;
const grantBody = z
  .strictObject({
    userId: z.string().min(1).max(40).regex(/^[a-z0-9-]+$/).optional(),
    department: department.optional(),
    mailboxId: shortId,
    edit: z.boolean().optional(),
    send: z.boolean().optional(),
    review: z.boolean().optional(),
    approval: z.boolean().optional(),
  })
  .refine((b) => GRANT_KINDS.filter((k) => b[k] !== undefined).length === 1, { message: 'edit・send・review・approval のどれか 1 つを指定してください' })
  .refine((b) => (b.userId === undefined) !== (b.department === undefined), { message: 'userId か department のどちらか 1 つを指定してください' })
  .refine((b) => b.approval === undefined || b.department === undefined, { message: '承認必須は委員ごとに指定してください' });
// 承認必須 for many people and mailboxes at once (2026-11-23): the selected people times the chosen mailboxes.
const approvalMarksBody = z.strictObject({
  items: z.array(z.strictObject({ userId: z.string().min(1).max(40).regex(/^[a-z0-9-]+$/), mailboxId: shortId })).min(1).max(2000),
  approval: z.boolean(),
  restore: z.boolean().optional(),
});
const recipientList = z.array(z.string().max(400)).max(100);
const sendBody = z.strictObject({
  clientToken: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  mailboxId: shortId,
  to: recipientList,
  cc: recipientList,
  bcc: recipientList,
  subject: z.string().max(MAIL_SUBJECT_MAX * 2),
  body: z.string().max(MAIL_BODY_MAX * 2),
  replyToReceiptId: z.string().regex(/^rc_[0-9a-f]{16}$/).nullable(),
  markThreadDone: z.boolean(),
  // Optional: screens opened before 2026-10-26 do not send it.
  replyTo: z.string().max(400).nullable().optional(),
  // Reply deadline (2026-11-03), optional: screens opened before it do not send it.
  replyDue: dueDay.nullable().optional(),
});
const dueBody = z
  .strictObject({ expectedVersion: z.number().int().min(1), responseDue: dueDay.nullable().optional(), replyDue: dueDay.nullable().optional() })
  .refine((b) => b.responseDue !== undefined || b.replyDue !== undefined, { message: '変更内容がありません' });

// eslint-disable-next-line no-control-regex
const FILENAME_CONTROL = /[\u0000-\u001f\u007f]/g;
const attachmentName = (name: string | undefined) => (name ?? '').replace(FILENAME_CONTROL, '').replace(/[\\/]/g, '_').trim().slice(0, 200) || 'attachment';
const attachmentType = (type: string | undefined) => {
  const t = (type ?? '').toLowerCase().trim();
  return /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/.test(t) ? t : 'application/octet-stream';
};

/** Multipart errors of the send form, as validation answers the screen shows. */
function sendFormError(err: unknown, send: MailSendConfig): never {
  if (err instanceof DomainError || err instanceof HttpError) throw err;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT') {
    throw new DomainError('validation', `添付ファイルは ${MAIL_ATTACHMENTS_MAX} 個・合わせて ${Math.floor(send.maxAttachmentBytes / 1024 / 1024)} MB までです。`, { field: 'attachments' });
  }
  throw new DomainError('validation', '送信データを読み取れませんでした。画面を読み込み直してから、もう一度送ってください。');
}

const USE_RECORD_INTERVAL_MS = 60_000;
const FORGET_USE_AFTER_MS = 15 * 86_400_000;

export function registerMailboxRoutes(app: FastifyInstance, rt: MailboxRuntime, deps: MailboxRouteDeps): { service: MailboxService; cases: MailCaseSource; organizations: OrganizationsStore | null; line: CommitteeLine['store'] | null; lineReader: ((user: User) => boolean) | null } {
  const service = new MailboxService(rt.store, rt.addresses, deps.people, rt.config.send?.mailboxIds ?? null, deps.clock);
  const sendConfig = rt.config.send;
  // EHLO says the app's public host (2026-11-03, review M6); the SMTP account itself is in the configuration.
  const ehloHost = deps.publicOrigin ? new URL(deps.publicOrigin).hostname : undefined;
  const sender = sendConfig ? new MailSender(rt.store, rt.addresses, { ...rt.config, send: sendConfig }, rt.transport ?? smtpTransport({ ...sendConfig.smtp, ...(ehloHost ? { ehloHost } : {}) }), service) : null;
  // Approval before sending (2026-11-11): exists with sending.
  const approvals = sender ? new MailApprovals(rt.store, rt.addresses, deps.people, service, sender, deps.approvalNotifier ?? null) : null;
  const now = deps.now ?? Date.now;
  const idleMs = rt.config.idleHours * 3_600_000;
  const preview = new Set(rt.config.previewDiscordUserIds);
  const opens = (discordUserId: string) => preview.size === 0 || preview.has(discordUserId);

  attachMailIngest(app, { store: rt.store, config: rt.config, addresses: rt.addresses, now });

  // Committee contacts (2026-10-26): their own file in the mail folder, with the same people and sign-in. They
  // start here because the Discord login hands the mailbox its people and sessions; the shared server files
  // (http/app.ts, runtime.ts) stay as they are deployed.
  // A contacts file that cannot be opened turns off the contacts only (503), never the mailbox.
  let contacts: ContactsStore | null = rt.contacts ?? null;
  if (!contacts) {
    try {
      const opened = new ContactsStore(rt.config.dataDir);
      contacts = opened;
      app.addHook('onClose', async () => opened.close());
    } catch {
      contacts = null;
    }
  }
  registerContactRoutes(app, contacts, { requireUser: deps.requireUser, session: deps.session, people: deps.people, discordUserIdOf: deps.discordUserIdOf, clock: deps.clock, parse: deps.parse });

  // The signature's settings (2026-11-10): signatures.json in the mail folder. A file that cannot be read turns off
  // the settings only (503); the forms then sign with the name alone.
  let signatures: SignatureStore | null = rt.signatures ?? null;
  if (!signatures) {
    try {
      signatures = SignatureStore.open(rt.config.dataDir);
    } catch (err) {
      console.error(`署名の設定: ${(err as Error).message} 署名の設定は使えません（ファイルは変更していません）。`);
      signatures = null;
    }
  }
  const organization = sendConfig?.fromName ?? DEFAULT_ORGANIZATION;
  registerSignatureRoutes(app, signatures, { signedIn: (request) => signedIn(request).user, parse: deps.parse, clock: deps.clock, organization });

  // Organizations (団体の台帳, 2026-11-03): their own file next to contacts.sqlite3. A batch mail goes through the same
  // sending service and the same sign-in gate as the mail screens (mailGate). A file that cannot be opened turns off
  // organizations only (503).
  let organizations: OrganizationsStore | null = rt.organizations ?? null;
  if (!organizations) {
    try {
      const opened = new OrganizationsStore(rt.config.dataDir);
      organizations = opened;
      app.addHook('onClose', async () => opened.close());
    } catch {
      organizations = null;
    }
  }
  // Payments (入金確認, 2026-11-03): their own file next to organizations.sqlite3, with the accounting permissions. A file
  // that cannot be opened turns off the payments only (503). Opened before the organizations' routes, whose history
  // shows the amounts of a payment only to the people with 会計を見る.
  let payments: PaymentsStore | null = rt.payments ?? null;
  if (!payments) {
    try {
      const opened = new PaymentsStore(rt.config.dataDir);
      payments = opened;
      app.addHook('onClose', async () => opened.close());
    } catch {
      payments = null;
    }
  }
  const paymentsStore = payments;
  const paymentsVisible = (user: User) => paymentsStore !== null && accountingPermissionsOf(paymentsStore, user).includes('accounting.view');
  registerOrganizationRoutes(app, organizations, { requireUser: deps.requireUser, session: deps.session, people: deps.people, discordUserIdOf: deps.discordUserIdOf, clock: deps.clock, parse: deps.parse, contacts, sender, mailGate: (request) => reader(request, true), mailPeek: (request) => reader(request, false), mail: service, attachmentBytes: sendConfig?.maxAttachmentBytes ?? 0, now: deps.now ?? Date.now, paymentsVisible });

  // The bank connection (bank.json), made here because the payments read the statement from it too.
  const bank = rt.config.bank ? new BankService(rt.config.bank, { fetch: rt.bankFetch ?? fetch, now, clock: deps.clock }) : null;
  registerPaymentRoutes(app, payments, { requireUser: deps.requireUser, session: deps.session, people: deps.people, discordUserIdOf: deps.discordUserIdOf, clock: deps.clock, parse: deps.parse, organizations, contacts, now: deps.now ?? Date.now, bank });

  // Books (会計の帳簿, 2026-11-05): their own file next to payments.sqlite3, with the payments' accounting permissions,
  // and the master spreadsheet when books-sheets.json is set up. A file that cannot be opened turns off the books only
  // (503); a spreadsheet that cannot be written leaves the books working (its status shows why).
  let books: BooksStore | null = rt.books ?? null;
  if (!books) {
    try {
      const opened = new BooksStore(rt.config.dataDir);
      books = opened;
      app.addHook('onClose', async () => opened.close());
    } catch {
      books = null;
    }
  }
  let booksSheets: SheetsSync | null = null;
  if (books && rt.config.booksSheets) {
    const store = books;
    const sheetsConfig = rt.config.booksSheets;
    const nameOf = (userId: string) => deps.people.lookup(userId)?.displayName ?? '（不明な利用者）';
    const sync = new SheetsSync(
      new SheetsWriter(sheetsConfig, rt.sheetsFetch ?? fetch, now),
      () => sheetTabs(store, booksOf(store, nameOf), sheetsConfig.tabPrefix, fiscalYearOf(tokyoDate(now()), store.fiscalStartMonth()), deps.clock()),
      () => store.revision(),
      { get: () => store.sheetsState(), set: (s) => store.setSheetsState(s) },
      deps.clock,
      sheetsConfig.debounceSeconds * 1000,
    );
    booksSheets = sync;
    app.addHook('onClose', async () => sync.close());
    // After a restart: catch up with what changed while the app was down (or write the sheet the first time).
    if (store.sheetsState().lastOkAt === null || sync.pending()) sync.request();
  }
  registerBooksRoutes(app, books, {
    requireUser: deps.requireUser,
    session: deps.session,
    people: deps.people,
    discordUserIdOf: deps.discordUserIdOf,
    clock: deps.clock,
    parse: deps.parse,
    payments,
    organizations,
    now,
    sheets: booksSheets,
    sheetsUrl: rt.config.booksSheets ? `https://docs.google.com/spreadsheets/d/${rt.config.booksSheets.spreadsheetId}/edit` : null,
    permissionsOf: (user) => (paymentsStore ? accountingPermissionsOf(paymentsStore, user) : []),
    refundKey: rt.config.booksRefund?.key ?? null,
    fileboxIngest: rt.config.booksFileboxIngest ?? null,
    ...(deps.fromTrustedProxy ? { fromTrustedProxy: deps.fromTrustedProxy } : {}),
  });

  // The bank connection (GMO あおぞらネット銀行 API, 2026-11-06), when bank.json is next to the mail configuration:
  // the tokens encrypted in the mail folder, with the payments' accounting permissions (bank/routes.ts). Without
  // bank.json the status says "not configured" to those who may see it, and nothing else exists.
  if (bank) {
    // Expired tokens are renewed or deleted on a timer, not only when someone next uses the connection.
    const sweep = () => void bank.sweep().catch(() => undefined);
    const first = setTimeout(sweep, 30_000);
    const every = setInterval(sweep, BANK_SWEEP_INTERVAL_MS);
    first.unref();
    every.unref();
    app.addHook('onClose', async () => {
      clearTimeout(first);
      clearInterval(every);
    });
  }
  registerBankRoutes(app, bank, {
    requireUser: deps.requireUser,
    session: deps.session,
    people: deps.people,
    discordUserIdOf: deps.discordUserIdOf,
    clock: deps.clock,
    parse: deps.parse,
    permissionsOf: (user) => (paymentsStore ? accountingPermissionsOf(paymentsStore, user) : []),
  });

  // Meeting minutes (α, 2026-11-02), when minutes.json is next to the mail configuration: their own file in the
  // mail folder, with the same people and sign-in as the contacts. A file that cannot be opened turns off the
  // minutes only (503).
  if (rt.config.minutes) {
    let minutes: MinutesStore | null = rt.minutes ?? null;
    if (!minutes) {
      try {
        const opened = new MinutesStore(rt.config.minutes.dataDir);
        minutes = opened;
        app.addHook('onClose', async () => opened.close());
      } catch {
        minutes = null;
      }
    }
    registerMinutesRoutes(app, rt.config.minutes, minutes, { requireUser: deps.requireUser, session: deps.session, people: deps.people, discordUserIdOf: deps.discordUserIdOf, clock: deps.clock, ...(deps.now ? { now: deps.now } : {}), parse: deps.parse, decisions: deps.decisions ?? null });
  }

  // The official LINE account (2026-10-28), when line.json is next to the mail configuration. It shares the mail
  // screens' sign-in, trial list and idle limit, and shows in the same inbox. A state file that cannot be read
  // turns off LINE only, never the mailbox.
  let line: CommitteeLine | null = null;
  if (rt.config.line) {
    try {
      line = openCommitteeLine(rt.config.line, { ...(rt.lineFetch ? { fetch: rt.lineFetch } : {}), ...(rt.lineConnector ? { connector: rt.lineConnector } : {}), now });
    } catch (err) {
      if (!(err instanceof LineFileRefused)) throw err;
      console.error(err.message);
    }
  }
  // Where each person last read each conversation, beside line-state.json (2026-11-13): the conversation's line and the
  // list's unread counts.
  const lineReads = line ? openLineReads(dirname(rt.config.line!.dataFile), deps.clock()) : null;
  if (lineReads) app.addHook('onClose', async () => lineReads.close());
  if (line) {
    const opened = line;
    const lineConfig = rt.config.line!;
    // Images need an https address LINE can reach: send.publicBaseUrl, else the app's public origin.
    const origin = deps.publicOrigin && deps.publicOrigin.startsWith('https://') ? deps.publicOrigin : null;
    const imageBaseUrl = lineConfig.send ? (lineConfig.send.publicBaseUrl ?? origin) : null;
    /** The committee member of a Discord account (contract C): signed-in accounts only, never temporary staff. */
    const memberByDiscordId = (discordUserId: string): User | null => {
      if (!opens(discordUserId)) return null;
      const user = deps.people.list().find((p) => !p.disabled && deps.discordUserIdOf(p.id) === discordUserId);
      return user && !departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) ? user : null;
    };
    const handle = registerLineRoutes(app, {
      line: { store: opened.store, connector: opened.connector, seed: () => opened.store.current, inboundImages: opened.inboundImages, reads: lineReads },
      mail: {
        get current() {
          return { users: deps.people.list() };
        },
      },
      clock: deps.clock,
      demo: false,
      parse: deps.parse,
      requireUser: (request) => reader(request, true),
      requireDemoAdmin: () => {
        throw notFound();
      },
      committee: {
        people: () => deps.people.list(),
        imageBaseUrl,
        media: opened.media,
        files: opened.files,
        discord: lineConfig.discord
          ? { auth: lineConfig.discord.auth, threadMapFile: lineConfig.discord.threadMapFile, memberByDiscordId, fromTrustedProxy: deps.fromTrustedProxy ?? (() => false), ...(deps.now ? { now: deps.now } : {}) }
          : null,
      },
    });
    if (deps.lineNotifier) {
      const notify = deps.lineNotifier;
      // Received messages from the webhook feed only (never the history file or a legacy export), one notice per
      // conversation and pass, to the people who may read it now (the mail screens' sign-in and the LINE grants).
      opened.feed.onImported = (messages) => {
        const at = now();
        const counts = new Map<string, number>();
        for (const m of messages) {
          if (m.provenance.source === 'event_feed' && at - Date.parse(m.sentAt) <= LINE_NOTICE_MAX_AGE_MS) counts.set(m.conversationId, (counts.get(m.conversationId) ?? 0) + 1);
        }
        if (counts.size === 0) return;
        const state = opened.store.current;
        const members = deps.people.list().filter((p) => {
          const discordUserId = deps.discordUserIdOf(p.id);
          return !p.disabled && discordUserId !== null && opens(discordUserId);
        });
        for (const [conversationId, count] of counts) {
          const conv = state.conversations.find((c) => c.id === conversationId);
          if (!conv) continue;
          const recipients = members.filter((p) => canReadLine(state, p, conv.accountId));
          if (recipients.length > 0) notify({ accountId: conv.accountId, conversationId, title: conv.title, count, recipients });
        }
      };
    }
    opened.feed.start();
    opened.history?.start();
    const sweep = setInterval(() => handle.sweepMedia(), 3_600_000);
    sweep.unref();
    app.addHook('onClose', async () => {
      clearInterval(sweep);
      opened.history?.stop();
      await opened.feed.stop();
    });
  }
  const lineNames = () => namesFrom({ users: deps.people.list() });

  function signedIn(request: FastifyRequest): { user: User; session: MailSession } {
    const user = deps.requireUser(request);
    const session = deps.session(request);
    if (!session || user.disabled) throw new DomainError('unauthenticated', 'ログインしてください。');
    return { user, session };
  }

  const idle = (session: MailSession, at: number) => at - Math.max(session.passwordAt, rt.store.lastUse(session.sessionKey) ?? 0) > idleMs;

  /** The mail reader of this request. `use` marks mail as used on this device (lists, mail, edits). */
  function reader(request: FastifyRequest, use: boolean): User {
    const { user, session } = signedIn(request);
    if (!opens(session.discordUserId)) throw notFound();
    const at = now();
    if (idle(session, at)) {
      throw new HttpError(401, { error: REAUTH_REQUIRED, message: `メールを開くには、パスワードをもう一度入力してください（この端末で ${rt.config.idleHours} 時間メールを使っていなかったため）。` });
    }
    if (use && at - (rt.store.lastUse(session.sessionKey) ?? 0) > USE_RECORD_INTERVAL_MS) rt.store.recordUse(session.sessionKey, at, at - FORGET_USE_AFTER_MS);
    return user;
  }

  function administrator(request: FastifyRequest): User {
    const { user } = signedIn(request);
    if (!user.canManageAccess) throw new DomainError('forbidden', '受信箱の権限を扱えるのは権限管理者だけです。');
    return user;
  }

  app.get('/api/mail/status', async (request): Promise<MailStatusResponse> => {
    const { session } = signedIn(request);
    const canOpen = opens(session.discordUserId);
    const reauthRequired = canOpen && idle(session, now());
    const open = canOpen && !reauthRequired;
    // The approval counts exist only with sending (absent otherwise, as on a server before 2026-11-11).
    return { enabled: true, canOpen, reauthRequired, idleHours: rt.config.idleHours, unhandledTotal: open ? service.unhandledTotal() : null, ...(approvals ? { approvals: open ? approvals.counts(deps.requireUser(request)) : null } : {}), ...(open ? { sentBox: true as const } : {}) };
  });

  // Mailbox names and counts (home screen and side bar): needs the idle limit, but is not mail use.
  app.get('/api/mailboxes', async (request) => {
    const { session } = signedIn(request);
    if (!opens(session.discordUserId)) return [];
    return service.mailboxSummaries(reader(request, false));
  });

  // The home screen's deadline lists (2026-11-03): mail only; not mail use, like the mailbox list.
  app.get('/api/mail/due', async (request) => {
    const user = reader(request, false);
    return service.dueSummary(user);
  });

  app.get('/api/threads', async (request) => {
    const user = reader(request, true);
    return service.listThreads(user, deps.parse(threadQuery, request.query));
  });

  // 送信箱 (2026-11-23): mail sent from the committee mailboxes, read like the thread list.
  app.get('/api/mail/sent', async (request): Promise<MailSentResponse> => {
    const user = reader(request, true);
    return service.listSent(user, deps.parse(sentQuery, request.query), (address) => signatures?.ownerOf(address) ?? null);
  });

  app.get('/api/inbox', async (request): Promise<InboxResponse> => {
    const user = reader(request, true);
    const q = deps.parse(inboxQuery, request.query);
    if (q.mailboxId !== undefined && q.lineAccountId !== undefined) throw new DomainError('validation', '受信箱と LINE アカウントは同時に指定できません');
    if (q.lineAccountId !== undefined && !line) throw notFound();
    const withMail = q.source !== 'line' && q.lineAccountId === undefined;
    // Deadlines (2026-11-03) are mail only: a deadline filter or order leaves the LINE conversations out.
    const lineItems =
      line && q.source !== 'email' && q.mailboxId === undefined && q.due === undefined && q.sort === 'latest'
        ? collectLineItems(line.store.current, lineNames(), user, { accountId: q.lineAccountId, q: q.q, status: q.status, label: q.label, assignee: q.assignee }, lineReads ? { places: lineReads.placesOf(user.id), since: lineReads.since } : null)
        : [];
    if (lineItems.length === 0) {
      const list = withMail ? service.listThreads(user, q) : { items: [], total: 0 };
      return { items: list.items.map((t) => ({ source: 'email' as const, ...t })), total: list.total, page: q.page, pageSize: q.pageSize, counts: { email: list.total, line: 0 }, lineEnabled: !!line };
    }
    // Both, newest first: the page is cut from the mail that can reach it (the first page x size threads) and LINE.
    const start = (q.page - 1) * q.pageSize;
    const mail = withMail ? service.listThreads(user, { ...q, page: 1, pageSize: start + q.pageSize }) : { items: [], total: 0 };
    const merged: InboxResponse['items'] = [...mail.items.map((t) => ({ source: 'email' as const, ...t })), ...lineItems];
    const latest = (i: InboxResponse['items'][number]) => (i.source === 'email' ? i.latestReceivedAt : i.latestAt);
    merged.sort((a, b) => latest(b).localeCompare(latest(a)));
    return { items: merged.slice(start, start + q.pageSize), total: mail.total + lineItems.length, page: q.page, pageSize: q.pageSize, counts: { email: mail.total, line: lineItems.length }, lineEnabled: true };
  });

  app.get('/api/inbox/labels', async (request) => {
    const user = reader(request, false);
    const q = deps.parse(labelQuery, request.query);
    if (q.lineAccountId !== undefined && !line) throw notFound();
    const mail = q.lineAccountId === undefined && q.source !== 'line' ? service.labelFacets(user, q.mailboxId) : [];
    if (!line || q.mailboxId !== undefined || q.source === 'email') return mail;
    const counts = new Map(mail.map((f) => [f.label, f.count]));
    for (const f of lineLabelFacets(line.store.current, user, q.lineAccountId)) counts.set(f.label, (counts.get(f.label) ?? 0) + f.count);
    return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label, 'ja'));
  });

  app.get('/api/labels', async (request) => {
    const user = reader(request, false);
    const { mailboxId } = deps.parse(z.strictObject({ mailboxId: shortId.optional() }), request.query);
    return service.labelFacets(user, mailboxId);
  });

  app.get('/api/threads/:threadId', async (request) => {
    const user = reader(request, true);
    const { threadId } = deps.parse(threadParams, request.params);
    return service.getThread(user, threadId);
  });

  app.patch('/api/threads/:threadId/status', async (request) => {
    const user = reader(request, true);
    const { threadId } = deps.parse(threadParams, request.params);
    const { status } = deps.parse(threadStatusBody, request.body);
    return service.setThreadStatus(user, threadId, status, deps.clock());
  });

  app.get('/api/receipts/:receiptId', async (request) => {
    const user = reader(request, true);
    const { receiptId } = deps.parse(messageParams, request.params);
    return service.getReceipt(user, receiptId);
  });

  app.get('/api/receipts/:receiptId/attachments/:attachmentId', async (request, reply) => {
    const user = reader(request, true);
    const { receiptId, attachmentId } = deps.parse(attachmentParams, request.params);
    const attachment = service.attachment(user, receiptId, attachmentId);
    // Always a download, never rendered by the app's origin.
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', attachmentDisposition(attachment.filename, 'attachment.bin'));
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(attachment.content);
  });

  // The mail's own images, and with ?remote=1 those on other servers (fetched here, never by the browser).
  app.get('/api/receipts/:receiptId/images', async (request) => {
    const user = reader(request, true);
    const { receiptId } = deps.parse(messageParams, request.params);
    const { remote } = deps.parse(imagesQuery, request.query);
    return service.receiptImages(user, receiptId, remote === '1', rt.remoteImages ?? fetchPublicImage);
  });

  app.get('/api/receipts/:receiptId/assignees', async (request) => {
    const user = reader(request, true);
    const { receiptId } = deps.parse(messageParams, request.params);
    return service.assigneeCandidates(user, receiptId);
  });

  app.patch('/api/receipts/:receiptId/triage', async (request) => {
    const user = reader(request, true);
    const { receiptId } = deps.parse(messageParams, request.params);
    return service.updateTriage(user, receiptId, deps.parse(triageBody, request.body), deps.clock());
  });

  // Deadlines of one message (2026-11-03): needs the mailbox edit grant; the version must be the current one.
  app.patch('/api/receipts/:receiptId/due', async (request) => {
    const user = reader(request, true);
    const { receiptId } = deps.parse(messageParams, request.params);
    return service.updateDue(user, receiptId, deps.parse(dueBody, request.body), deps.clock());
  });

  app.post('/api/receipts/:receiptId/notes', async (request, reply) => {
    const user = reader(request, true);
    const { receiptId } = deps.parse(messageParams, request.params);
    const { body } = deps.parse(noteBody, request.body);
    return reply.code(201).send(service.addNote(user, receiptId, body, deps.clock()));
  });

  // ---- edit grants (access administrators). Names and grants only, no mail content.
  app.get('/api/mail/admin/access', async (request) => {
    administrator(request);
    return service.accessMatrix();
  });

  app.put('/api/mail/admin/access', async (request) => {
    const user = administrator(request);
    const body = deps.parse(grantBody, request.body);
    if (body.department !== undefined) {
      const kind = body.review !== undefined ? 'review' : body.send !== undefined ? 'send' : 'edit';
      return service.setDepartmentGrant(user, body.department, body.mailboxId, kind, (body.review ?? body.send ?? body.edit)!, deps.clock());
    }
    if (body.review !== undefined) return service.setApprovalGrant(user, body.userId!, body.mailboxId, 'review', body.review, deps.clock());
    if (body.approval !== undefined) return service.setApprovalGrant(user, body.userId!, body.mailboxId, 'approval', body.approval, deps.clock());
    if (body.send !== undefined) return service.setSendGrant(user, body.userId!, body.mailboxId, body.send, deps.clock());
    return service.setGrant(user, body.userId!, body.mailboxId, body.edit!, deps.clock());
  });

  app.put('/api/mail/admin/access/approval', async (request): Promise<MailApprovalMarksResponse> => {
    const user = administrator(request);
    const body = deps.parse(approvalMarksBody, request.body);
    return service.setApprovalMarks(user, body.items, body.approval, body.restore ?? false, deps.clock());
  });

  // ---- sending (only with "send" in the configuration)

  // The mailboxes this person writes from: the ones they send from at once and, in mailbox order with them, the ones
  // where their mail waits for an approval (2026-11-11). The send options and the drafts (2026-12-04) use the same.
  const fromChoices = (user: User) => {
    if (!sender) return [];
    const approval = service.writeMailboxes(user).approval;
    const direct = new Set(sender.options(user).from.map((f) => f.mailboxId));
    return rt.addresses.mailboxes.filter((m) => direct.has(m.id) || approval.has(m.id)).map((m) => ({ mailboxId: m.id, name: m.name, address: m.address }));
  };

  // What this person can send: names and addresses only, so it is not mail use (like the mailbox list).
  app.get('/api/mail/send/options', async (request): Promise<MailSendOptions> => {
    const user = reader(request, false);
    if (!sender) return { enabled: false, from: [], fromName: '', bcc: null, maxAttachmentBytes: 0, maxRecipients: 0, senderName: user.displayName };
    // The committee's signature (2026-11-10); without its settings file, the name alone.
    const signature = signatures?.parts(user, organization) ?? { organization, name: user.displayName, title: '', address: '', contactEmail: '', personalEmail: '' };
    const options = sender.options(user);
    const approval = service.writeMailboxes(user).approval;
    const from = fromChoices(user);
    const editable = service.grantedMailboxes(user, 'edit');
    return { ...options, from, approvalMailboxIds: from.filter((f) => approval.has(f.mailboxId)).map((f) => f.mailboxId), dueMailboxIds: from.filter((f) => editable.has(f.mailboxId)).map((f) => f.mailboxId), signature };
  });

  // One message: the "message" part (JSON, MailSendRequest) and up to ten "attachments" files.
  if (sender && sendConfig) {
    /** The "message" part (JSON) and the "attachments" files of a send form. */
    const readForm = async (request: FastifyRequest): Promise<{ message: unknown; files: OutgoingAttachment[] }> => {
      if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data 形式で送信してください。');
      let message: unknown;
      const files: OutgoingAttachment[] = [];
      let total = 0;
      try {
        for await (const part of request.parts()) {
          if (part.fieldname === 'message' && part.type === 'field' && message === undefined && !part.valueTruncated) {
            try {
              message = JSON.parse(String(part.value));
            } catch {
              throw new DomainError('validation', '送信データを読み取れませんでした。');
            }
          } else if (part.fieldname === 'attachments' && part.type === 'file') {
            const content = await part.toBuffer();
            total += content.length;
            if (total > sendConfig.maxAttachmentBytes) throw new DomainError('validation', `添付ファイルは合わせて ${Math.floor(sendConfig.maxAttachmentBytes / 1024 / 1024)} MB までです。`, { field: 'attachments' });
            files.push({ filename: attachmentName(part.filename), contentType: attachmentType(part.mimetype), content });
          } else {
            throw new DomainError('validation', '送信フィールドを確認してください。');
          }
        }
      } catch (err) {
        sendFormError(err, sendConfig);
      }
      if (message === undefined) throw new DomainError('validation', '送信データ（message）がありません。');
      return { message, files };
    };
    // Drafts (2026-12-04): their own file beside mail.sqlite3; without it the compose window keeps the text in memory.
    const drafts = openMailDrafts(rt.config.dataDir);
    if (drafts) {
      app.addHook('onClose', async () => drafts.close());
      registerMailDraftRoutes(app, { drafts, reader, fromChoices, mailboxName: (id) => rt.addresses.mailboxes.find((m) => m.id === id)?.name ?? null, parse: deps.parse, clock: deps.clock });
    }
    // A mail sent or asked for takes its draft (the same send token) with it: a draft left after a send could be
    // changed and "sent" again with that token, which only answers the first send.
    const sentDraft = (user: User, clientToken: string) => drafts?.deleteByToken(user.id, clientToken);
    const approvalDeps: ApprovalRouteDeps | null = approvals ? { approvals, reader, parse: deps.parse, now, readForm, onAsked: sentDraft } : null;
    if (approvalDeps) registerApprovalRoutes(app, approvalDeps);
    void app.register(async (scope) => {
      await scope.register(multipart, {
        limits: { fileSize: sendConfig.maxAttachmentBytes, files: MAIL_ATTACHMENTS_MAX, fields: 1, fieldSize: 512 * 1024, parts: MAIL_ATTACHMENTS_MAX + 1 },
      });
      const bodyLimit = sendConfig.maxAttachmentBytes + 1024 * 1024;
      scope.post('/api/mail/send', { bodyLimit }, async (request) => {
        const user = reader(request, true);
        const { message, files } = await readForm(request);
        const body = deps.parse(sendBody, message);
        const result = await sender.sendMail(user, body, files, new Date(now()));
        sentDraft(user, body.clientToken);
        return result;
      });
      if (approvalDeps) registerApprovalFormRoutes(scope, approvalDeps, bodyLimit);
    });
  }

  // Task links show a message's subject; the trial list applies, the idle limit does not (no session here).
  const caseReader = (user: User) => {
    const discordUserId = user.disabled ? null : deps.discordUserIdOf(user.id);
    return !!discordUserId && opens(discordUserId);
  };
  const cases: MailCaseSource = {
    readable: (user, messageId) => caseReader(user) && service.provenance(user, messageId) !== null,
    provenance: (user, messageId) => (caseReader(user) ? service.provenance(user, messageId) : null),
  };
  // For the notification settings (2026-12-04): may this member read the official LINE now (the mail screens' sign-in and
  // the LINE grants)?
  const committeeLine = line;
  const lineReader = committeeLine
    ? (user: User) => {
        const discordUserId = deps.discordUserIdOf(user.id);
        const state = committeeLine.store.current;
        return !user.disabled && discordUserId !== null && opens(discordUserId) && state.accounts.some((a) => canReadLine(state, user, a.id));
      }
    : null;
  // The year rollover (rollover/) reads these stores; it never opens a second copy of their files.
  return { service, cases, organizations, line: line?.store ?? null, lineReader };
}
