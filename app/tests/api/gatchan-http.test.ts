import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { GATCHAN_CSP } from '../../src/server/gatchan/routes.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// GATCHAN at /gatchan/ (印刷, 2026-11-30): every file behind the sign-in of a committee member, with the tool's own
// policy. The demo composition (persona cookie) and a small stand-in of the built files.

const MEMBER = 'u-editor-a';
const TEMP = 'u-temp-staff';

let dir: string;
let app: FastifyInstance;

const FILES: Record<string, string> = {
  'index.html': '<!doctype html><title>GATCHAN</title><script type="module" src="./assets/index-abc123.js"></script>',
  'assets/index-abc123.js': 'console.log(1)',
  'assets/pdf.worker.min-abc123.mjs': 'export {}',
  'pdfjs/wasm/openjpeg.wasm': '\0asm',
  'pdfjs/wasm/LICENSE_OPENJPEG': 'license text',
  'pdfjs/cmaps/H.bcmap': '\u0001\u0002',
  'pdfjs/standard_fonts/LiberationSans-Regular.ttf': 'font',
  'THIRD_PARTY_NOTICES.txt': 'notices',
};

async function build(gatchanDir: string | null = dir) {
  const seed = await seedState();
  seed.users.push({ id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false });
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, gatchanDir });
}

const get = (userId: string | null, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}), ...headers } });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-gatchan-'));
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  // A file beside the tool, which must never be reachable through it.
  writeFileSync(path.join(dir, '..', `${path.basename(dir)}-outside.txt`), 'contents-of-a-file-beside-7f3a');
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(dir, '..', `${path.basename(dir)}-outside.txt`), { force: true });
});

describe('GATCHAN over HTTP', () => {
  it('shows nothing, not even whether a file exists, to someone who is not signed in or is temporary staff', async () => {
    await build();
    const cases = [
      { who: null, status: 401, page: 'ログインしてから、印刷タブの', file: 'ログインしてください。' },
      // Signed in but not a member: told so, not asked to sign in again.
      { who: TEMP, status: 403, page: 'このアカウントでは使えません。', file: 'このアカウントでは使えません。' },
    ];
    for (const c of cases) {
      const page = await get(c.who, '/gatchan/');
      expect(page.statusCode).toBe(c.status);
      expect(page.headers['content-type']).toMatch(/^text\/html/);
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.body).toContain(c.page);
      expect(page.body).toContain('href="/#/print"');
      expect(page.body).not.toContain('GATCHAN</title><script');
      for (const url of ['/gatchan/assets/index-abc123.js', '/gatchan/pdfjs/wasm/openjpeg.wasm', '/gatchan/no-such-file.js']) {
        const res = await get(c.who, url);
        expect(res.statusCode, url).toBe(c.status);
        expect(res.body, url).toBe(c.file);
      }
    }
  });

  it('serves a member every file with the tool’s own policy, the right types and a private cache', async () => {
    await build();
    const moved = await get(MEMBER, '/gatchan');
    expect(moved.statusCode).toBe(308);
    expect(moved.headers.location).toBe('/gatchan/');

    const page = await get(MEMBER, '/gatchan/');
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe(FILES['index.html']);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['cache-control']).toBe('private, no-cache');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['x-frame-options']).toBe('DENY');
    // One policy, the tool's: the worker compiles wasm, which the app's own policy does not allow.
    expect(page.headers['content-security-policy']).toBe(GATCHAN_CSP);
    expect(GATCHAN_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(GATCHAN_CSP).toContain("frame-ancestors 'none'");
    expect((await get(MEMBER, '/gatchan/index.html')).body).toBe(FILES['index.html']);

    const types: Record<string, string> = {
      'assets/index-abc123.js': 'text/javascript; charset=utf-8',
      'assets/pdf.worker.min-abc123.mjs': 'text/javascript; charset=utf-8',
      'pdfjs/wasm/openjpeg.wasm': 'application/wasm',
      'pdfjs/wasm/LICENSE_OPENJPEG': 'text/plain; charset=utf-8',
      'pdfjs/cmaps/H.bcmap': 'application/octet-stream',
      'pdfjs/standard_fonts/LiberationSans-Regular.ttf': 'font/ttf',
      'THIRD_PARTY_NOTICES.txt': 'text/plain; charset=utf-8',
    };
    for (const [rel, type] of Object.entries(types)) {
      const res = await get(MEMBER, `/gatchan/${rel}`);
      expect(res.statusCode, rel).toBe(200);
      expect(res.headers['content-type'], rel).toBe(type);
      // Every response, the worker's included (a worker takes the policy of its own script).
      expect(res.headers['content-security-policy'], rel).toBe(GATCHAN_CSP);
      expect(res.headers['cache-control'], rel).toBe(rel.startsWith('assets/') ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      expect(res.rawPayload.equals(Buffer.from(FILES[rel]!)), rel).toBe(true);
    }

    const first = await get(MEMBER, '/gatchan/assets/index-abc123.js');
    expect(first.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect((await get(MEMBER, '/gatchan/assets/index-abc123.js', { 'if-none-match': String(first.headers.etag) })).statusCode).toBe(304);
  });

  it('serves only the files found at start: no way out of the folder, and no app page for an unknown path', async () => {
    await build();
    const outside = `${path.basename(dir)}-outside.txt`;
    for (const url of [
      '/gatchan/no-such-file.js',
      `/gatchan/../${outside}`,
      `/gatchan/%2e%2e/${outside}`,
      `/gatchan/assets/..%2f..%2f${outside}`,
      `/gatchan/..%5c${outside}`,
      '/gatchan/assets/',
      '/gatchan//etc/passwd',
    ]) {
      const res = await get(MEMBER, url);
      expect([404, 400], url).toContain(res.statusCode);
      expect(res.body, url).not.toContain('contents-of-a-file-beside-7f3a');
    }
  });

  it('says so when the server has no GATCHAN', async () => {
    await build(null);
    expect((await get(null, '/gatchan/')).statusCode).toBe(401);
    const res = await get(MEMBER, '/gatchan/');
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('このサーバーには GATCHAN が入っていません。');
  });
});
