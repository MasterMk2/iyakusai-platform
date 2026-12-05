import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BOOKS_LIMITS, JOURNAL_ID, receiptName, sniffReceiptType } from '../../../shared/books.js';
import { FILEBOX_FEATURE, FILEBOX_ID, FILEBOX_LIMITS, FILEBOX_STATES, validateFileboxFields, type FileboxCandidates, type FileboxFields, type FileboxItemView, type FileboxTarget } from '../../../shared/books-filebox.js';
import { isTemporaryStaffLoginId } from '../../discord-auth/temporary-staff.js';
import { DomainError, type User } from '../../domain/types.js';
import { NonceMemory } from '../../line/discord.js';
import { MAX_SKEW_MS, verifySignature } from '../../tasks/signing.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode } from '../ledger/mode.js';
import { fileboxIngestActor, type FileboxIngestKey } from './ingest-config.js';
import type { FileboxRow, FileboxStore } from './store.js';

// The 証憑 intake (2026-12-04, the chair's decisions "C" and "①"): the same box as the screen (filebox/routes.ts), for
// programs that hold a key instead of a sign-in — the bulk import of the receipts already kept in the Drive and in
// Discord, then the Bot's own intake of the files posted there.
// - Reached from inside only (the Bot's container, a script on the server): the paths are internal (http/app.ts), so
//   a request through the trusted reverse proxy (the internet) is 404 whatever it carries.
// - Every call is signed with svc-auth/v1 (tasks/signing.ts) by one key of books-filebox-ingest.json: the client is
//   `filebox-ingest:<id>`, no actor, the time within 30 seconds, a nonce once, over the exact path and the body bytes.
// - The key decides who the calls are recorded as (ingest-config.ts): 自動取り込み（<id>）, or the member it is bound to,
//   with that member's own permissions. "attach": false keys put files in and describe their own files only.
// - A file is taken once a place: `ref` (where it came from, e.g. the Drive file's SHA-256 or a Discord message) is
//   kept with it, and the same `ref` again answers "duplicate" without a second file.
// - Without books-filebox-ingest.json the routes do not exist; while the part is switched off they answer 404.
// Every path is POST with a JSON body: items (put a file in), list, update (describe), candidates, attach.

export const FILEBOX_INGEST_PATHS = {
  items: '/internal/books/filebox/items',
  list: '/internal/books/filebox/list',
  update: '/internal/books/filebox/update',
  candidates: '/internal/books/filebox/candidates',
  attach: '/internal/books/filebox/attach',
} as const;
export const FILEBOX_INGEST_PATH_LIST: readonly string[] = Object.values(FILEBOX_INGEST_PATHS);

const CLIENT_PREFIX = 'filebox-ingest:';
const BASE64_OF = (bytes: number) => Math.ceil(bytes / 3) * 4;
const ITEM_BODY_MAX = BASE64_OF(BOOKS_LIMITS.receiptBytes) + BASE64_OF(FILEBOX_LIMITS.thumbBytes) + 64 * 1024;
const SMALL_BODY_MAX = 64 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const REF = /^[\x21-\x7e]{1,200}$/;
const TX_ID = /^tx_[0-9a-f]{16}$/;

type Code = 'unauthorized' | 'forbidden' | 'not_found' | 'invalid' | 'conflict' | 'unavailable';
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: Code,
    message: string,
  ) {
    super(message);
  }
}

export interface FileboxIngestHelpers {
  files: FileboxStore;
  itemFields: (row: FileboxRow) => Omit<FileboxItemView, 'canEdit' | 'canIgnore' | 'canAttach' | 'canOpenFile' | 'canFillThumb'>;
  view: (row: FileboxRow, user: User) => FileboxItemView;
  mayEdit: (user: User, row: FileboxRow) => boolean;
  candidatesFor: (row: FileboxRow, query: string | undefined) => FileboxCandidates;
  refusing: <T>(fn: () => T) => T;
}

/** Checks the signature of a call; the key it was made with, or null (one answer for every failure). */
export function signedKey(
  request: { url: string; headers: Record<string, unknown>; rawHeaders: string[]; body: Buffer },
  keys: readonly FileboxIngestKey[],
  path: string,
  nonces: NonceMemory,
  at: number,
): { key: FileboxIngestKey; text: string } | null {
  if (request.headers.origin !== undefined || request.url !== path) return null;
  const seen = new Set<string>();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const k = request.rawHeaders[i]!.toLowerCase();
    if (!k.startsWith('x-svc-')) continue;
    if (seen.has(k)) return null;
    seen.add(k);
  }
  const allowed = ['x-svc-client', 'x-svc-timestamp', 'x-svc-nonce', 'x-svc-signature'];
  if ([...seen].some((k) => !allowed.includes(k))) return null;
  const read = (name: string) => (typeof request.headers[name] === 'string' ? (request.headers[name] as string) : null);
  const client = read('x-svc-client');
  const timestamp = read('x-svc-timestamp');
  const nonce = read('x-svc-nonce');
  const signature = read('x-svc-signature');
  if (!client?.startsWith(CLIENT_PREFIX) || !timestamp || !/^\d{13}$/.test(timestamp) || Math.abs(at - Number(timestamp)) > MAX_SKEW_MS || !nonce || !/^[-_A-Za-z0-9]{24,128}$/.test(nonce) || !signature) return null;
  const key = keys.find((k) => k.id === client.slice(CLIENT_PREFIX.length));
  if (!key) return null;
  const text = request.body.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(request.body)) return null;
  if (!verifySignature(key.key, { client, method: 'POST', path, timestamp, nonce, actor: '', body: text }, signature)) return null;
  if (!nonces.spend(nonce, Number(timestamp), at)) return null;
  return { key, text };
}

/** Base64 of at most `max` bytes, decoded; null for anything else. */
function decoded(text: string | undefined, max: number): Buffer | null {
  if (text === undefined || text.length === 0 || text.length % 4 !== 0 || text.length > BASE64_OF(max) || !BASE64.test(text)) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.length > 0 && bytes.length <= max ? bytes : null;
}

const itemsBody = z.strictObject({ ref: z.string().regex(REF), name: z.string().min(1).max(200), data: z.string(), thumb: z.string().optional(), fields: z.unknown().optional() });
const listBody = z.strictObject({ state: z.enum(['all', ...FILEBOX_STATES]).default('all'), page: z.number().int().min(1).max(10_000).default(1), ref: z.string().regex(REF).optional() });
const updateBody = z.strictObject({ id: z.string().regex(FILEBOX_ID), expectedVersion: z.number().int().min(1), fields: z.unknown() });
const candidatesBody = z.strictObject({ id: z.string().regex(FILEBOX_ID), q: z.string().max(FILEBOX_LIMITS.query).optional() });
const target = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('journal'), id: z.string().regex(JOURNAL_ID) }), z.strictObject({ kind: z.literal('tx'), id: z.string().regex(TX_ID) })]);
const attachBody = z.strictObject({ id: z.string().regex(FILEBOX_ID), expectedVersion: z.number().int().min(1), target });

export function registerFileboxIngestRoutes(app: FastifyInstance, ctx: BooksRouteContext, h: FileboxIngestHelpers): void {
  const config = ctx.deps.fileboxIngest ?? null;
  const fromTrustedProxy = ctx.deps.fromTrustedProxy;
  if (!config || !fromTrustedProxy) return;
  const { files } = h;
  const nonces = new NonceMemory();

  /** The member a key is bound to, while they are a committee member; a key without one is null. */
  const memberOf = (key: FileboxIngestKey): User | null => {
    if (key.as === null) return null;
    const user = ctx.deps.people.lookup(key.as);
    if (!user || user.disabled || isTemporaryStaffLoginId(user.id) || ctx.deps.discordUserIdOf(user.id) === null) {
      throw new Refusal(403, 'forbidden', `鍵「${key.id}」の持ち主が委員として見つかりません。設定（books-filebox-ingest.json）を確かめてください。`);
    }
    return user;
  };
  const actorOf = (key: FileboxIngestKey, member: User | null) => member?.id ?? fileboxIngestActor(key.id);
  /** Attaching: a key with "attach", and its member's 会計の確定 when it has one. */
  const mayAttach = (key: FileboxIngestKey, member: User | null) => key.attach && (member === null || ctx.can(member, 'accounting.confirm'));
  /** A key without a member sees every file; a member's key what that member sees on the screen. */
  const visible = (member: User | null, row: FileboxRow) => member === null || ctx.can(member, 'accounting.view') || row.created_by === member.id;
  const out = (key: FileboxIngestKey, member: User | null, row: FileboxRow): FileboxItemView => {
    if (member) return h.view(row, member);
    const own = row.created_by === actorOf(key, null);
    return { ...h.itemFields(row), canEdit: own || key.attach, canIgnore: false, canAttach: key.attach && row.state === 'open', canOpenFile: false, canFillThumb: false };
  };
  const rowOf = (member: User | null, id: string): FileboxRow => {
    const row = files.item(id);
    if (!row || !visible(member, row)) throw new Refusal(404, 'not_found', 'この証憑は見つかりません。');
    return row;
  };
  const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
    const r = schema.safeParse(body);
    if (!r.success) throw new Refusal(400, 'invalid', '要求の形が正しくありません。');
    return r.data;
  };
  const fields = (raw: unknown): FileboxFields | null => (raw === undefined ? null : h.refusing(() => validateFileboxFields(raw)));

  const handlers: Record<keyof typeof FILEBOX_INGEST_PATHS, (key: FileboxIngestKey, member: User | null, body: unknown) => Record<string, unknown>> = {
    items: (key, member, body) => {
      if (member && !ctx.can(member, 'accounting.filebox')) throw new Refusal(403, 'forbidden', `鍵「${key.id}」の持ち主に「証憑を入れる」の権限がありません。`);
      const b = parse(itemsBody, body);
      const known = files.itemOfOrigin(b.ref);
      if (known) return { status: 'duplicate', item: out(key, member, known) };
      const data = decoded(b.data, BOOKS_LIMITS.receiptBytes);
      const type = data ? sniffReceiptType(data) : null;
      if (!data || !type) throw new Refusal(422, 'invalid', `証憑は写真（JPEG・PNG・WebP）か PDF の base64 にしてください（${BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB まで）。`);
      let thumb: { data: Buffer; type: string } | null = null;
      if (b.thumb !== undefined) {
        const t = decoded(b.thumb, FILEBOX_LIMITS.thumbBytes);
        const tt = t ? sniffReceiptType(t) : null;
        if (!t || !tt || tt === 'application/pdf') throw new Refusal(422, 'invalid', '一覧用の小さい画像は写真の base64 にしてください（256 KB まで）。');
        thumb = { data: t, type: tt };
      }
      const f = fields(b.fields);
      let row: FileboxRow;
      try {
        row = h.refusing(() => files.add({ name: receiptName(b.name, type), type, data }, f, actorOf(key, member), ctx.deps.clock(), thumb, b.ref));
      } catch (err) {
        // The same place sent twice at once: the second finds the first.
        const again = files.itemOfOrigin(b.ref);
        if (again) return { status: 'duplicate', item: out(key, member, again) };
        throw err;
      }
      ctx.changed();
      return { status: 'stored', item: out(key, member, row) };
    },
    list: (key, member, body) => {
      const b = parse(listBody, body);
      if (b.ref !== undefined) {
        const row = files.itemOfOrigin(b.ref);
        return { items: row && visible(member, row) ? [out(key, member, row)] : [] };
      }
      const own = member && !ctx.can(member, 'accounting.view') ? member.id : null;
      const counts = files.counts(own);
      const pageSize = FILEBOX_LIMITS.pageSize;
      const page = Math.min(b.page, Math.max(1, Math.ceil(counts[b.state] / pageSize)));
      return { items: files.list(b.state, (page - 1) * pageSize, pageSize, own).map((r) => out(key, member, r)), counts, total: counts[b.state], page, pageSize, bookMode: bookMode(ctx.store) === 'ledger' ? '2' : '1' };
    },
    update: (key, member, body) => {
      const b = parse(updateBody, body);
      const row = rowOf(member, b.id);
      const may = member ? h.mayEdit(member, row) : row.created_by === actorOf(key, null) || key.attach;
      if (!may) throw new Refusal(403, 'forbidden', `鍵「${key.id}」では、この証憑の内容を直せません。`);
      const f = fields(b.fields)!;
      const saved = h.refusing(() => files.update(b.id, b.expectedVersion, f, actorOf(key, member), ctx.deps.clock()));
      if (!saved) throw new Refusal(404, 'not_found', 'この証憑は見つかりません。');
      ctx.changed();
      return { item: out(key, member, saved) };
    },
    candidates: (key, member, body) => {
      if (!mayAttach(key, member)) throw new Refusal(403, 'forbidden', `鍵「${key.id}」には帳簿へ添付する許可がありません。`);
      const b = parse(candidatesBody, body);
      return { ...h.candidatesFor(rowOf(member, b.id), b.q) };
    },
    attach: (key, member, body) => {
      if (!mayAttach(key, member)) throw new Refusal(403, 'forbidden', `鍵「${key.id}」には帳簿へ添付する許可がありません。`);
      const b = parse(attachBody, body);
      rowOf(member, b.id);
      const saved = h.refusing(() => files.attach(b.id, b.expectedVersion, b.target as FileboxTarget, actorOf(key, member), ctx.deps.clock()));
      if (!saved) throw new Refusal(404, 'not_found', 'この証憑は見つかりません。');
      ctx.changed();
      return { item: out(key, member, saved) };
    },
  };

  const refusalOf = (err: unknown): Refusal => {
    if (err instanceof Refusal) return err;
    if (err instanceof DomainError) {
      switch (err.code) {
        case 'not_found':
          return new Refusal(404, 'not_found', err.message);
        case 'forbidden':
          return new Refusal(403, 'forbidden', err.message);
        case 'validation':
          return new Refusal(422, 'invalid', err.message);
        case 'conflict':
          return new Refusal(409, 'conflict', err.message);
        default:
          break;
      }
    }
    console.error('証憑の取り込みで失敗しました。', err instanceof Error ? err.name : 'error');
    return new Refusal(503, 'unavailable', '今は受け付けられません。しばらくしてからやり直してください。');
  };

  const answer = (reply: FastifyReply, status: number, body: Record<string, unknown>) => reply.code(status).header('Cache-Control', 'no-store').send(body);

  void app.register(async (scope) => {
    // The signature covers the body's bytes: they are kept as they came, not parsed by the JSON parser.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: ITEM_BODY_MAX }, (_request, body, done) => done(null, body));
    for (const [name, path] of Object.entries(FILEBOX_INGEST_PATHS) as [keyof typeof FILEBOX_INGEST_PATHS, string][]) {
      scope.post(path, { bodyLimit: name === 'items' ? ITEM_BODY_MAX : SMALL_BODY_MAX }, async (request: FastifyRequest, reply: FastifyReply) => {
        // Through the reverse proxy means from the internet: as if there were no such route, key or not.
        if (fromTrustedProxy(request)) return answer(reply, 404, { error: 'not_found', message: 'API が見つかりません。' });
        const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const admitted = signedKey({ url: request.url, headers: request.headers, rawHeaders: request.raw.rawHeaders, body }, config.keys, path, nonces, ctx.deps.now());
        if (!admitted) return answer(reply, 401, { ok: false, code: 'unauthorized', message: '署名か鍵が正しくありません。' });
        if (!ctx.featureOn(FILEBOX_FEATURE)) return answer(reply, 404, { ok: false, code: 'not_found', message: '証憑は使っていません（会計の機能の切り替え）。' });
        let parsed: unknown;
        try {
          parsed = JSON.parse(admitted.text);
        } catch {
          return answer(reply, 400, { ok: false, code: 'invalid', message: '要求の形が正しくありません。' });
        }
        try {
          const member = memberOf(admitted.key);
          return answer(reply, 200, { ok: true, ...handlers[name](admitted.key, member, parsed) });
        } catch (err) {
          const r = refusalOf(err);
          return answer(reply, r.status, { ok: false, code: r.code, message: r.message });
        }
      });
    }
  });
}
