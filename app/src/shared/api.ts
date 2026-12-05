// API contract shared by the server and the browser client.
// Only authorized, display-ready data appears here. Hidden delivery metadata
// (connector keys, provider IDs, raw headers) is deliberately absent.

import type { MessageDueView, ThreadDueView } from './mailDue.js';

export const HANDLING_STATUSES = ['unhandled', 'in_progress', 'on_hold', 'done', 'not_needed'] as const;
/** 完了 and 対応不要 (2026-12-04: nothing to decide or answer) both close a mail: no deadline is overdue on them. */
export const CLOSED_STATUSES: readonly HandlingStatus[] = ['done', 'not_needed'];
export type HandlingStatus = (typeof HANDLING_STATUSES)[number];

export const STATUS_LABELS: Record<HandlingStatus, string> = {
  unhandled: '未対応',
  in_progress: '対応中',
  on_hold: '保留',
  done: '完了',
  not_needed: '対応不要',
};

export type AccessLevel = 'none' | 'read' | 'edit';

export const LIMITS = {
  labelMaxLength: 20,
  labelsPerReceipt: 8,
  noteMaxLength: 2000,
  queryMaxLength: 100,
  pageSizeMax: 100,
} as const;

/** Rows per page the thread list offers; the first is the default. */
export const PAGE_SIZE_CHOICES = [5, 10, 20, 50, 100] as const;

export interface SessionUser {
  id: string;
  displayName: string;
  roleLabel: string;
  canManageAccess: boolean;
}

export interface DemoSessionResponse {
  demoAuthentication: true;
  user: SessionUser | null;
}

/** Identity verified by an allowlisted reverse proxy. Data is still synthetic mock data. */
export interface ProxySessionResponse {
  demoAuthentication: false;
  authMode: 'trusted-proxy';
  user: SessionUser;
}

/**
 * Account login (verified Discord binding + effective Group membership, own password).
 * `mock` = loopback composition with synthetic providers; `production` = operator providers.
 */
export interface AccountSessionResponse {
  demoAuthentication: false;
  authMode: 'account';
  composition: 'production' | 'mock';
  user: SessionUser | null;
  passwordPolicy: { minLength: number; maxLength: number };
}

/**
 * Discord account login of the common app: registration from Discord `/register`, sign-in with the
 * student ID (or iy- ID) and password, sessions kept on the device for `sessionDays`.
 */
export interface DiscordSessionResponse {
  demoAuthentication: false;
  authMode: 'discord';
  user: SessionUser | null;
  account: {
    initialLoginId: string;
    studentId: string | null;
    temporaryStaff: boolean;
    departments: string[];
    signIn: SignInSummary;
    /** The login e-mail an access administrator registered (2026-11-30); absent from older servers. */
    loginEmail?: string | null;
  } | null;
  /** The Bot host could not be reached; the last confirmed membership is being used. */
  degraded: boolean;
  passwordPolicy: { minLength: number; maxLength: number };
  sessionDays: number;
  /** Login by e-mail is on (a code to the registered address, or that address with the password). Absent: off. */
  emailLogin?: boolean;
}

/** POST /api/auth/email/code: the same answer whether or not the address is registered. */
export interface EmailCodeResponse {
  ok: true;
  challengeId: string;
  expiresInSeconds: number;
}

/** POST /api/auth/login-email/code: a code went to the new address (2026-12-01). */
export interface OwnEmailCodeResponse {
  ok: true;
  challengeId: string;
  expiresInSeconds: number;
}

/** Login e-mail addresses for access administrators (GET and POST /api/auth/admin/login-emails). */
export interface LoginEmailsResponse {
  /** Login by e-mail is on in this server (the addresses can be registered before it is). */
  enabled: boolean;
  people: {
    account: string;
    name: string;
    studentId: string | null;
    departments: string[];
    email: string | null;
    setAt: string | null;
    setByName: string | null;
    /** The viewer may change it: another access administrator's address is changed by masters only. */
    editable: boolean;
  }[];
}

export type LoginEmailOutcome = 'set' | 'cleared' | 'unchanged' | 'unknown_account' | 'invalid_email' | 'taken' | 'duplicate_in_input' | 'protected';

/** One line of a registration from the roster: what it would do (preview) or did. */
export interface LoginEmailResult {
  line: number;
  loginId: string;
  email: string;
  account: string | null;
  name: string | null;
  outcome: LoginEmailOutcome;
}

export interface LoginEmailsUpdateResponse extends LoginEmailsResponse {
  applied: boolean;
  results: LoginEmailResult[];
}

export type SessionResponse = DemoSessionResponse | ProxySessionResponse | AccountSessionResponse | DiscordSessionResponse;

/** Shown at sign-in: the sign-in before this one and the wrong passwords for the account since then. */
export interface SignInSummary {
  previousLoginAt: string | null;
  failedSince: number;
}

export type LoginEventKind =
  | 'login_ok'
  | 'login_failed'
  | 'login_blocked'
  | 'password_failed'
  | 'register_ok'
  | 'register_failed'
  | 'register_blocked'
  | 'code_issued'
  | 'code_bulk_issued'
  | 'email_code_issued'
  | 'email_code_failed'
  | 'email_login_ok'
  | 'login_email_changed';

/** Sign-in records for access administrators (GET /api/auth/admin/activity). No secrets. */
export interface LoginActivityResponse {
  accounts: {
    initialLoginId: string;
    name: string | null;
    studentId: string | null;
    status: 'pending' | 'active' | 'retired';
    lastLoginAt: string | null;
    /** Last request with a valid session or sign-in (written every few minutes, so up to 5 minutes behind). */
    lastAccessAt: string | null;
    failedSinceLogin: number;
    failures24h: number;
    limited: boolean;
    pendingCode: { expiresAt: string; bulk: boolean; attempts: number } | null;
    sessions: number;
  }[];
  events: {
    at: string;
    kind: LoginEventKind;
    /** The typed login ID (only when it has the shape of one). */
    loginId: string | null;
    account: string | null;
    name: string | null;
    client: string | null;
    reason: string | null;
  }[];
  days: number;
  limits: { accountTriesPer10Min: number; accountFailuresPerDay: number; clientFailures: number; clientWindowMinutes: number };
}

/** マスター管理者・権限設定者・なし。 */
export type AccessManagerRole = 'master' | 'setter' | 'none';

/**
 * Who manages access (GET /api/auth/admin/managers, access administrators). Masters choose the setters and the other
 * masters (PUT, masters only).
 */
export interface AccessManagersResponse {
  /** The viewer is a master and may change the roles. */
  canEdit: boolean;
  version: number;
  people: {
    account: string;
    name: string;
    studentId: string | null;
    departments: string[];
    status: 'pending' | 'active' | 'retired';
    role: AccessManagerRole;
    /** A setter by the server's private configuration, which this screen cannot change. */
    byConfig: boolean;
    self: boolean;
  }[];
  history: { at: string; actorName: string; targetName: string; before: AccessManagerRole; after: AccessManagerRole }[];
}

export interface Persona {
  id: string;
  displayName: string;
  roleLabel: string;
}

export interface MailboxSummary {
  id: string;
  name: string;
  address: string;
  access: Exclude<AccessLevel, 'none'>;
  threadCount: number;
  unhandledCount: number;
}

export interface Address {
  name: string | null;
  address: string;
}

export interface ThreadListItem {
  threadId: string;
  mailbox: { id: string; name: string };
  /** Committee mailbox: every mailbox the thread's messages are in (the message is stored once). */
  mailboxes?: { id: string; name: string }[];
  subject: string;
  latestReceivedAt: string;
  receiptCount: number;
  matchCount: number;
  snippet: string;
  senders: string[];
  statuses: HandlingStatus[];
  labels: string[];
  assignees: string[];
  /** Committee mail: the viewer may set the status of the whole thread (PATCH /api/threads/:threadId/status). */
  canSetStatus?: boolean;
  /** Committee mail: the deadlines of the thread (2026-11-03). */
  due?: ThreadDueView;
}

export interface ThreadListResponse {
  items: ThreadListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AttachmentView {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface NoteView {
  id: string;
  authorName: string;
  createdAt: string;
  body: string;
}

export interface HistoryView {
  id: string;
  at: string;
  actorName: string;
  /** 'due' and 'reply_wait' are the committee mail's deadlines (2026-11-03). */
  action: 'assignee' | 'status' | 'labels' | 'note_added' | 'due' | 'reply_wait';
  from: string | null;
  to: string | null;
}

export interface TriageView {
  version: number;
  status: HandlingStatus;
  assignee: { id: string; displayName: string; hasMailboxAccess?: boolean } | null;
  labels: string[];
}

export interface ReceiptView {
  receiptId: string;
  threadId: string;
  mailbox: { id: string; name: string; address: string };
  /**
   * Committee mailbox: every mailbox this message is in. Handling is per message, and To/Cc are shown
   * as written in the mail. Absent in the synthetic test version (per-mailbox receipts, hidden addresses).
   */
  mailboxes?: { id: string; name: string; address: string }[];
  access: Exclude<AccessLevel, 'none'>;
  /** Committee mail: signed-in members may change assignees and labels without a mailbox edit grant. */
  canEditAssignmentAndLabels?: boolean;
  /** Committee mail: signed-in members may also change the status without a grant (notes still need one). */
  canEditStatus?: boolean;
  receivedAt: string;
  subject: string;
  from: Address;
  /**
   * Committee mail: where answers should go, as the mail's Reply-To and X-Original-From said (2026-11-27). Mail a
   * Google Group passed on shows the group's own address in From ("'名前' via システム課" <system@…>); its author is
   * here. Absent when the mail had neither header or was stored before.
   */
  replyTo?: Address[];
  originalFrom?: Address | null;
  /** Committee mail: From is a committee address with "via" in its name, i.e. a group rewrote it and the author is not From. */
  viaGroup?: boolean;
  /** Recipient display policy: only this receipt's mailbox address and non-app addresses. */
  to: Address[];
  cc: Address[];
  text: string;
  hasHtml: boolean;
  /** Sanitized HTML; render only inside a sandboxed iframe. */
  sanitizedHtml: string | null;
  blockedRemoteResources: number;
  /**
   * Committee mail: images in the HTML the mail carries itself (cid:, shown from its attachments) and images on
   * other servers (shown only when the reader asks). Absent in the synthetic test version.
   */
  inlineImages?: number;
  remoteImages?: number;
  attachments: AttachmentView[];
  triage: TriageView;
  /** Committee mail: the deadlines of this message (2026-11-03). */
  due?: MessageDueView;
  notes: NoteView[];
  history: HistoryView[];
}

/** GET /api/receipts/:id/images: the sanitized HTML with the images it could show as data: URIs. */
export interface ReceiptImagesView {
  sanitizedHtml: string;
  /** Images shown, and images that could not be (missing, not an image, too large, or not reachable). */
  shown: number;
  failed: number;
  remote: boolean;
}

export interface ThreadStatusResponse {
  threadId: string;
  /** Statuses of the thread's messages after the change. */
  statuses: HandlingStatus[];
  /** Messages whose status changed (0 when all already had it). */
  changed: number;
}

export interface ThreadDetailResponse {
  threadId: string;
  mailbox: { id: string; name: string; address: string };
  mailboxes?: { id: string; name: string; address: string }[];
  subject: string;
  receipts: ReceiptView[];
}

export interface AssigneeCandidate {
  id: string;
  displayName: string;
}

export interface LabelFacet {
  label: string;
  count: number;
}

export interface AccessMatrixResponse {
  users: Persona[];
  mailboxes: { id: string; name: string; address: string }[];
  grants: { userId: string; mailboxId: string; level: AccessLevel }[];
  version: number;
}

export interface AuditEntry {
  id: string;
  at: string;
  actorName: string;
  action: string;
  detail: string;
}

export interface SyncReport {
  mailboxes: { mailboxId: string; imported: number; duplicates: number; rejected: number; failed: boolean; error?: string }[];
  imported: number;
  duplicates: number;
  rejected: number;
  failed: number;
}

export interface FaultState {
  failNextRequests: number;
  delayNextRequests: number;
  delayMs: number;
  connectorFailMailboxId: string | null;
}

export interface ApiError {
  error: string;
  message: string;
  details?: unknown;
  current?: TriageView;
}
