import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * A browser tool kept as plain files and served by the app under its own address, behind the sign-in of a committee
 * member (印刷, 2026-11-30). The tool runs in the browser only: no API, nothing stored on the server. Every response
 * carries the tool's own policy, and only the files found at start are served (a request path never reaches the disk).
 *
 * The envelope tool (envelope/routes.ts) uses it. GATCHAN (gatchan/routes.ts) has the same shape, written before this.
 */

export type ToolAccess = 'member' | 'not_member' | 'signed_out';

export interface BundledTool {
  /** Its address, e.g. '/envelope'. The logins read the session on it too (discord-auth/http.ts, account/http.ts). */
  prefix: string;
  /** Its name on the pages that say it cannot be opened. */
  name: string;
  /** The label of its link in the 印刷 tab, for those pages. */
  link: string;
  /** Its own Content-Security-Policy, on every response. */
  csp: string;
  /** Files whose names change with their contents, kept by the browser for a year. Default: none. */
  immutable?: (rel: string) => boolean;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};
// LICENSE and the like.
const PLAIN = 'text/plain; charset=utf-8';

interface ToolFile {
  data: Buffer;
  type: string;
  etag: string;
  immutable: boolean;
}

/** Every file under dir, by its path with forward slashes. None when dir has no index.html. */
export function loadToolFiles(dir: string | null, tool: BundledTool): Map<string, ToolFile> {
  const files = new Map<string, ToolFile>();
  if (!dir || !existsSync(path.join(dir, 'index.html'))) return files;
  const walk = (sub: string) => {
    for (const name of readdirSync(path.join(dir, sub))) {
      const rel = sub ? `${sub}/${name}` : name;
      const abs = path.join(dir, rel);
      if (statSync(abs).isDirectory()) {
        walk(rel);
        continue;
      }
      const data = readFileSync(abs);
      files.set(rel, {
        data,
        type: TYPES[path.extname(name).toLowerCase()] ?? PLAIN,
        etag: `"${createHash('sha256').update(data).digest('hex')}"`,
        immutable: tool.immutable?.(rel) ?? false,
      });
    }
  };
  walk('');
  return files;
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const page = (title: string, body: string) =>
  `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}｜医薬祭 委員会アプリ</title><body style="font-family:system-ui,sans-serif;margin:24px;line-height:1.7">${body}</body></html>`;

export interface BundledToolOptions {
  /** The tool's files; null or missing: the address explains that this server does not have it. */
  dir: string | null;
  /**
   * Who asks: a committee member, someone signed in who is not one (temporary staff, an account without Discord), or
   * someone not signed in.
   */
  access: (request: FastifyRequest) => ToolAccess;
}

export function registerBundledTool(app: FastifyInstance, tool: BundledTool, options: BundledToolOptions): void {
  const files = loadToolFiles(options.dir, tool);
  const name = escapeHtml(tool.name);
  const link = escapeHtml(tool.link);
  const cannot = `<h1>${name}を開けません</h1>`;

  app.get(tool.prefix, async (_request, reply) => reply.redirect(`${tool.prefix}/`, 308));

  app.get<{ Params: { '*': string } }>(`${tool.prefix}/*`, async (request, reply) => {
    const rel = request.params['*'] || 'index.html';
    const document = rel === 'index.html';
    // The sign-in first: nothing (not even whether a file exists) for someone who is not a member.
    const access = options.access(request);
    if (access !== 'member') {
      const signedOut = access === 'signed_out';
      reply.header('Cache-Control', 'no-store').code(signedOut ? 401 : 403);
      if (!document) return reply.type(PLAIN).send(signedOut ? 'ログインしてください。' : 'このアカウントでは使えません。');
      return reply
        .type('text/html; charset=utf-8')
        .send(
          page(
            name,
            signedOut
              ? `${cannot}<p>委員会のアカウントでログインした委員だけが使えます。ログインしてから、印刷タブの「${link}」から開いてください。</p><p><a href="/#/print">印刷タブを開く</a></p>`
              : `${cannot}<p>このアカウントでは使えません。${name}は、Discord につながった委員のアカウントだけが使えます（臨時スタッフのアカウントでは開けません）。</p><p><a href="/#/print">印刷タブへ戻る</a></p>`,
          ),
        );
    }
    if (files.size === 0) {
      return reply
        .code(404)
        .type('text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(page(name, `${cannot}<p>このサーバーには${name}が入っていません。</p><p><a href="/#/print">印刷タブへ戻る</a></p>`));
    }
    const file = files.get(rel);
    if (!file) return reply.code(404).type(PLAIN).header('Cache-Control', 'no-store').send('ファイルが見つかりません。');
    return send(request, reply, tool, file);
  });
}

function send(request: FastifyRequest, reply: FastifyReply, tool: BundledTool, file: ToolFile) {
  // private: it is behind the sign-in, so no shared cache keeps it.
  reply
    .header('Content-Security-Policy', tool.csp)
    .header('Cache-Control', file.immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache')
    .header('ETag', file.etag);
  if (request.headers['if-none-match'] === file.etag) return reply.code(304).send();
  return reply.type(file.type).send(file.data);
}
