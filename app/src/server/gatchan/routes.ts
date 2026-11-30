import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * GATCHAN (2026-11-30): the poster tool (a large poster in A4/A3 tiles with glue margins and cut lines), served by the
 * app at /gatchan/ to committee members who are signed in (印刷 › 大判ポスター). The files are the built release kept
 * in vendor/gatchan (copied to dist/gatchan by the build); see vendor/gatchan.README.md. It runs in the browser
 * only: no API, nothing stored.
 *
 * Every file is behind the sign-in, and every response carries the tool's own policy (the worker and the wasm need
 * 'wasm-unsafe-eval' and blob:, which the app's policy does not allow). Only the files found at start are served.
 */

/**
 * Where the tool is served. The logins read the session on these routes too (discord-auth/http.ts, account/http.ts),
 * as on /api/: a page request elsewhere carries no person.
 */
export const GATCHAN_PREFIX = '/gatchan';

/** The tool's own policy, as its author set it, with forms off. */
export const GATCHAN_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};
// LICENSE, LICENSE_FOXIT and the like.
const PLAIN = 'text/plain; charset=utf-8';

interface GatchanFile {
  data: Buffer;
  type: string;
  etag: string;
  /** Named after their contents (assets/): kept by the browser. */
  hashed: boolean;
}

/** Every file under dir, by its path with forward slashes. */
export function loadGatchanFiles(dir: string | null): Map<string, GatchanFile> {
  const files = new Map<string, GatchanFile>();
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
        hashed: rel.startsWith('assets/'),
      });
    }
  };
  walk('');
  return files;
}

const page = (title: string, body: string) =>
  `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}｜医薬祭 委員会アプリ</title><body style="font-family:system-ui,sans-serif;margin:24px;line-height:1.7">${body}</body></html>`;

export type GatchanAccess = 'member' | 'not_member' | 'signed_out';

export interface GatchanRoutesOptions {
  /** The built tool (dist/gatchan); null or missing: the address explains that this server does not have it. */
  dir: string | null;
  /**
   * Who asks: a committee member, someone signed in who is not one (temporary staff, an account without Discord), or
   * someone not signed in.
   */
  access: (request: FastifyRequest) => GatchanAccess;
}

export function registerGatchanRoutes(app: FastifyInstance, options: GatchanRoutesOptions): void {
  const files = loadGatchanFiles(options.dir);

  app.get(GATCHAN_PREFIX, async (_request, reply) => reply.redirect(`${GATCHAN_PREFIX}/`, 308));

  app.get<{ Params: { '*': string } }>(`${GATCHAN_PREFIX}/*`, async (request, reply) => {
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
            'GATCHAN',
            signedOut
              ? '<h1>GATCHAN を開けません</h1><p>委員会のアカウントでログインした委員だけが使えます。ログインしてから、印刷タブの「GATCHAN を開く」から開いてください。</p><p><a href="/#/print">印刷タブを開く</a></p>'
              : '<h1>GATCHAN を開けません</h1><p>このアカウントでは使えません。GATCHAN は、Discord につながった委員のアカウントだけが使えます（臨時スタッフのアカウントでは開けません）。</p><p><a href="/#/print">印刷タブへ戻る</a></p>',
          ),
        );
    }
    if (files.size === 0) {
      return reply
        .code(404)
        .type('text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(page('GATCHAN', '<h1>GATCHAN を開けません</h1><p>このサーバーには GATCHAN が入っていません。</p><p><a href="/#/print">印刷タブへ戻る</a></p>'));
    }
    const file = files.get(rel);
    if (!file) return reply.code(404).type(PLAIN).header('Cache-Control', 'no-store').send('ファイルが見つかりません。');
    return send(request, reply, file);
  });
}

function send(request: FastifyRequest, reply: FastifyReply, file: GatchanFile) {
  // private: it is behind the sign-in, so no shared cache keeps it.
  reply
    .header('Content-Security-Policy', GATCHAN_CSP)
    .header('Cache-Control', file.hashed ? 'private, max-age=31536000, immutable' : 'private, no-cache')
    .header('ETag', file.etag);
  if (request.headers['if-none-match'] === file.etag) return reply.code(304).send();
  return reply.type(file.type).send(file.data);
}
