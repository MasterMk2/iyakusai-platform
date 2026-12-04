import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  draftSnippet,
  MAIL_DRAFT_ATTACHMENT_NAMES_MAX,
  MAIL_DRAFT_BODY_MAX,
  MAIL_DRAFT_ID_PATTERN,
  MAIL_DRAFT_NOTE_MAX,
  MAIL_DRAFT_RECIPIENTS_MAX,
  MAIL_DRAFT_SUBJECT_MAX,
  MAIL_DRAFT_TOKEN_PATTERN,
  MAIL_DRAFTS_MAX,
  type MailDraftContent,
  type MailDraftsResponse,
  type MailDraftView,
} from '../../shared/mailDrafts.js';
import { DomainError, notFound, type User } from '../domain/types.js';

// Drafts of mail (2026-12-04, shared/mailDrafts.ts): one SQLite file beside mail.sqlite3, apart from it so the
// mailbox's own file (and the deploy's check of its tables) is not changed, and so a draft that cannot be saved never
// stops the mailbox. Only the author reads or changes a draft; another person's draft answers as not found.
// Saving is a whole replace of the content with the version the screen read (two tabs never overwrite each other
// unseen). Files are not kept (only their names): a draft stays small, and so does the backup and the deploy's check.

export const MAIL_DRAFTS_FILE = 'mail-drafts.sqlite3';
const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drafts(
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  mailbox_id TEXT NOT NULL,
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS drafts_author ON drafts(author_id, updated_at);
`;

interface DraftRow {
  id: string;
  author_id: string;
  version: number;
  mailbox_id: string;
  content_json: string;
  created_at: string;
  updated_at: string;
}

const view = (row: DraftRow): MailDraftView => ({ id: row.id, version: row.version, content: JSON.parse(row.content_json) as MailDraftContent, createdAt: row.created_at, updatedAt: row.updated_at });

export class MailDraftStore {
  readonly db: DatabaseSync;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, MAIL_DRAFTS_FILE));
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      this.db.exec(SCHEMA);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
      if (!version) this.db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(SCHEMA_VERSION);
      else if (version.value !== SCHEMA_VERSION) throw new Error('mail drafts schema version');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  list(authorId: string): MailDraftView[] {
    return (this.db.prepare('SELECT * FROM drafts WHERE author_id=? ORDER BY updated_at DESC, id').all(authorId) as unknown as DraftRow[]).map(view);
  }

  get(authorId: string, id: string): MailDraftView | null {
    const row = this.db.prepare('SELECT * FROM drafts WHERE id=? AND author_id=?').get(id, authorId) as DraftRow | undefined;
    return row ? view(row) : null;
  }

  create(authorId: string, content: MailDraftContent, now: string): MailDraftView {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const count = (this.db.prepare('SELECT count(*) AS n FROM drafts WHERE author_id=?').get(authorId) as { n: number }).n;
      if (count >= MAIL_DRAFTS_MAX) throw new DomainError('validation', `下書きは ${MAIL_DRAFTS_MAX} 件まで保存できます。使わない下書きを「下書き」から破棄してください。`, { field: 'drafts' });
      const id = `md_${randomBytes(8).toString('hex')}`;
      this.db.prepare('INSERT INTO drafts(id,author_id,version,mailbox_id,content_json,created_at,updated_at) VALUES(?,?,1,?,?,?,?)').run(id, authorId, content.mailboxId, JSON.stringify(content), now, now);
      this.db.exec('COMMIT');
      return this.get(authorId, id)!;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Replaces the content when the stored version is the one the screen saved last; otherwise 409 with the newer version. */
  update(authorId: string, id: string, expectedVersion: number, content: MailDraftContent, now: string): MailDraftView {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT version FROM drafts WHERE id=? AND author_id=?').get(id, authorId) as { version: number } | undefined;
      if (!row) throw notFound();
      if (row.version !== expectedVersion) throw new DomainError('conflict', 'この下書きは、別の画面か端末で先に保存されました。', { version: row.version });
      this.db.prepare('UPDATE drafts SET version=version+1, mailbox_id=?, content_json=?, updated_at=? WHERE id=? AND author_id=?').run(content.mailboxId, JSON.stringify(content), now, id, authorId);
      this.db.exec('COMMIT');
      return this.get(authorId, id)!;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** The author's drafts with this send token (the mail was sent or an approval asked for). */
  deleteByToken(authorId: string, clientToken: string): number {
    const rows = this.db.prepare('SELECT id, content_json FROM drafts WHERE author_id=?').all(authorId) as { id: string; content_json: string }[];
    const ids = rows.filter((r) => (JSON.parse(r.content_json) as MailDraftContent).clientToken === clientToken).map((r) => r.id);
    for (const id of ids) this.db.prepare('DELETE FROM drafts WHERE id=? AND author_id=?').run(id, authorId);
    return ids.length;
  }

  delete(authorId: string, id: string): boolean {
    return Number(this.db.prepare('DELETE FROM drafts WHERE id=? AND author_id=?').run(id, authorId).changes) > 0;
  }
}

/** Opens the drafts beside mail.sqlite3; a file that cannot be opened turns off the drafts only (the window then keeps the text in memory). */
export function openMailDrafts(root: string): MailDraftStore | null {
  try {
    return new MailDraftStore(root);
  } catch {
    console.error('メールの下書きの保存ファイル（mail-drafts.sqlite3）を開けないか、形式が正しくないため、下書きの保存だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
    return null;
  }
}

const text = (max: number) => z.string().max(max);
const contentSchema = z
  .object({
    mailboxId: z.string().min(1).max(200),
    to: text(MAIL_DRAFT_RECIPIENTS_MAX),
    cc: text(MAIL_DRAFT_RECIPIENTS_MAX),
    bcc: text(MAIL_DRAFT_RECIPIENTS_MAX),
    replyTo: text(MAIL_DRAFT_RECIPIENTS_MAX),
    subject: text(MAIL_DRAFT_SUBJECT_MAX),
    body: text(MAIL_DRAFT_BODY_MAX),
    replyDue: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]),
    dueSentence: z.boolean(),
    note: text(MAIL_DRAFT_NOTE_MAX),
    clientToken: z.string().regex(MAIL_DRAFT_TOKEN_PATTERN),
    attachments: z.array(z.object({ filename: z.string().min(1).max(255), size: z.number().int().min(0).max(1024 * 1024 * 1024) }).strict()).max(MAIL_DRAFT_ATTACHMENT_NAMES_MAX),
  })
  .strict();
const createSchema = z.object({ content: contentSchema }).strict();
const updateSchema = z.object({ expectedVersion: z.number().int().min(1), content: contentSchema }).strict();
/** A body of the longest mail (100,000 characters of Japanese is about 300 KB) and the other fields fit; the app's default is 64 KB. */
const bodyLimit = 1024 * 1024;

export interface MailDraftRouteDeps {
  drafts: MailDraftStore;
  /** The signed-in member past the mailbox's lock; use: whether it counts as using the mail (the idle limit). */
  reader: (request: FastifyRequest, use: boolean) => User;
  /** The mailboxes this person may write from now (send at once or ask for an approval), with their names. */
  fromChoices: (user: User) => { mailboxId: string; name: string }[];
  /** Every committee mailbox's name, for a draft whose From is no longer one this person writes from. */
  mailboxName: (mailboxId: string) => string | null;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  clock: () => string;
}

/** GET/POST /api/mail/drafts, GET/PUT/DELETE /api/mail/drafts/:id: the person's own drafts only. */
export function registerMailDraftRoutes(app: FastifyInstance, deps: MailDraftRouteDeps): void {
  const idOf = (request: FastifyRequest) => {
    const id = (request.params as { id: string }).id;
    if (!MAIL_DRAFT_ID_PATTERN.test(id)) throw notFound();
    return id;
  };
  const checkFrom = (user: User, content: MailDraftContent) => {
    if (!deps.fromChoices(user).some((f) => f.mailboxId === content.mailboxId)) {
      throw new DomainError('validation', 'この差出人からはメールを書けません。差出人を選び直してください。', { field: 'mailboxId' });
    }
  };

  // The list is read with the mailbox in the background (the count beside 下書き): it does not count as using mail.
  app.get('/api/mail/drafts', async (request): Promise<MailDraftsResponse> => {
    const user = deps.reader(request, false);
    const drafts = deps.drafts.list(user.id).map((d) => ({
      id: d.id,
      version: d.version,
      mailboxId: d.content.mailboxId,
      mailboxName: deps.mailboxName(d.content.mailboxId),
      to: d.content.to,
      subject: d.content.subject,
      snippet: draftSnippet(d.content.body),
      attachments: d.content.attachments.length,
      updatedAt: d.updatedAt,
    }));
    return { drafts, max: MAIL_DRAFTS_MAX };
  });

  app.get('/api/mail/drafts/:id', async (request): Promise<MailDraftView> => {
    const user = deps.reader(request, true);
    const draft = deps.drafts.get(user.id, idOf(request));
    if (!draft) throw notFound();
    return draft;
  });

  app.post('/api/mail/drafts', { bodyLimit }, async (request, reply) => {
    const user = deps.reader(request, true);
    const body = deps.parse(createSchema, request.body);
    checkFrom(user, body.content);
    return reply.code(201).send(deps.drafts.create(user.id, body.content, deps.clock()));
  });

  app.put('/api/mail/drafts/:id', { bodyLimit }, async (request): Promise<MailDraftView> => {
    const user = deps.reader(request, true);
    const id = idOf(request);
    const body = deps.parse(updateSchema, request.body);
    if (!deps.drafts.get(user.id, id)) throw notFound();
    checkFrom(user, body.content);
    return deps.drafts.update(user.id, id, body.expectedVersion, body.content, deps.clock());
  });

  app.delete('/api/mail/drafts/:id', async (request) => {
    const user = deps.reader(request, true);
    if (!deps.drafts.delete(user.id, idOf(request))) throw notFound();
    return { deleted: true };
  });
}
