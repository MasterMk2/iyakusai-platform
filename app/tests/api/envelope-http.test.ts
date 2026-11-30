import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { ENVELOPE_CSP } from '../../src/server/envelope/routes.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The envelope tool at /envelope/ (印刷, 2026-11-30): every file behind the sign-in of a committee member, with the
// tool's own policy. The demo composition (persona cookie) and a small stand-in of the tool's files.

const MEMBER = 'u-editor-a';
const TEMP = 'u-temp-staff';

let dir: string;
let app: FastifyInstance;

const FILES: Record<string, string> = {
  'index.html': '<!doctype html><title>封筒印刷ツール</title><script src="js/app.js"></script>',
  'js/app.js': 'console.log(1)',
  'css/app.css': 'body{}',
  'fonts/ZenKakuGothicNew-Regular.ttf': 'font',
  'fonts/OFL.txt': 'licence',
  LICENSE: 'MIT',
  'THIRD_PARTY_NOTICES.txt': 'notices',
};

async function build(envelopeDir: string | null = dir) {
  const seed = await seedState();
  seed.users.push({ id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false });
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, envelopeDir });
}

const get = (userId: string | null, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}), ...headers } });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-envelope-'));
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  // A file beside the tool, which must never be reachable through it.
  writeFileSync(path.join(dir, '..', `${path.basename(dir)}-outside.txt`), 'contents-of-a-file-beside-5c1e');
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(dir, '..', `${path.basename(dir)}-outside.txt`), { force: true });
});

describe('the envelope tool over HTTP', () => {
  it('shows nothing, not even whether a file exists, to someone who is not signed in or is temporary staff', async () => {
    await build();
    const cases = [
      { who: null, status: 401, page: 'ログインしてから、印刷タブの「封筒印刷ツールを開く」から開いてください。', file: 'ログインしてください。' },
      // Signed in but not a member: told so, not asked to sign in again.
      { who: TEMP, status: 403, page: 'このアカウントでは使えません。封筒印刷ツールは', file: 'このアカウントでは使えません。' },
    ];
    for (const c of cases) {
      const page = await get(c.who, '/envelope/');
      expect(page.statusCode).toBe(c.status);
      expect(page.headers['content-type']).toMatch(/^text\/html/);
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.body).toContain('<h1>封筒印刷ツールを開けません</h1>');
      expect(page.body).toContain(c.page);
      expect(page.body).toContain('href="/#/print"');
      expect(page.body).not.toContain('<script');
      for (const url of ['/envelope/js/app.js', '/envelope/fonts/ZenKakuGothicNew-Regular.ttf', '/envelope/no-such-file.js']) {
        const res = await get(c.who, url);
        expect(res.statusCode, url).toBe(c.status);
        expect(res.body, url).toBe(c.file);
      }
    }
  });

  it('serves a member every file with the tool’s own policy, the right types and a private cache', async () => {
    await build();
    const moved = await get(MEMBER, '/envelope');
    expect(moved.statusCode).toBe(308);
    expect(moved.headers.location).toBe('/envelope/');

    const page = await get(MEMBER, '/envelope/');
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe(FILES['index.html']);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['cache-control']).toBe('private, no-cache');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['content-security-policy']).toBe(ENVELOPE_CSP);
    // Nothing leaves the page: its fonts by fetch from here only, no script from elsewhere, no eval.
    expect(ENVELOPE_CSP).toContain("script-src 'self';");
    expect(ENVELOPE_CSP).toContain("connect-src 'self';");
    expect(ENVELOPE_CSP).toContain("form-action 'none'");
    expect(ENVELOPE_CSP).toContain("frame-ancestors 'none'");
    expect((await get(MEMBER, '/envelope/index.html')).body).toBe(FILES['index.html']);

    const types: Record<string, string> = {
      'js/app.js': 'text/javascript; charset=utf-8',
      'css/app.css': 'text/css; charset=utf-8',
      'fonts/ZenKakuGothicNew-Regular.ttf': 'font/ttf',
      'fonts/OFL.txt': 'text/plain; charset=utf-8',
      LICENSE: 'text/plain; charset=utf-8',
      'THIRD_PARTY_NOTICES.txt': 'text/plain; charset=utf-8',
    };
    for (const [rel, type] of Object.entries(types)) {
      const res = await get(MEMBER, `/envelope/${rel}`);
      expect(res.statusCode, rel).toBe(200);
      expect(res.headers['content-type'], rel).toBe(type);
      expect(res.headers['content-security-policy'], rel).toBe(ENVELOPE_CSP);
      // The tool's file names do not change with their contents: always checked again.
      expect(res.headers['cache-control'], rel).toBe('private, no-cache');
      expect(res.rawPayload.equals(Buffer.from(FILES[rel]!)), rel).toBe(true);
    }

    const first = await get(MEMBER, '/envelope/fonts/ZenKakuGothicNew-Regular.ttf');
    expect(first.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect((await get(MEMBER, '/envelope/fonts/ZenKakuGothicNew-Regular.ttf', { 'if-none-match': String(first.headers.etag) })).statusCode).toBe(304);
  });

  it('serves only the files found at start: no way out of the folder, and no app page for an unknown path', async () => {
    await build();
    const outside = `${path.basename(dir)}-outside.txt`;
    for (const url of [
      '/envelope/no-such-file.js',
      `/envelope/../${outside}`,
      `/envelope/%2e%2e/${outside}`,
      `/envelope/js/..%2f..%2f${outside}`,
      `/envelope/..%5c${outside}`,
      '/envelope/js/',
      '/envelope//etc/passwd',
    ]) {
      const res = await get(MEMBER, url);
      expect([404, 400], url).toContain(res.statusCode);
      expect(res.body, url).not.toContain('contents-of-a-file-beside-5c1e');
    }
  });

  it('says so when the server has no envelope tool', async () => {
    await build(null);
    expect((await get(null, '/envelope/')).statusCode).toBe(401);
    const res = await get(MEMBER, '/envelope/');
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('このサーバーには封筒印刷ツールが入っていません。');
  });
});
