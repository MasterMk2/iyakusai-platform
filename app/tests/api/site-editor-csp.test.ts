import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { APP_CSP, APP_CSP_PARTS, SITE_EDITOR_CSP } from '../../src/server/http/csp.js';
import type { SiteEditorConfig } from '../../src/server/site-editor/config.js';
import { ADMIN, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The website editor's screens may load the fonts of the design screen's samples and of the editor's preview from
// Google Fonts (2026-12-05): only the answers relayed under /site-editor/ carry the wider policy; the rest of the app
// keeps its own. A stand-in for WebGenEngine's server; synthetic people only.

const OUTSIDER = 'u-csp-outsider';
const CONFIG: SiteEditorConfig = {
  upstream: 'http://wge.invalid:8080',
  key: Buffer.from('e3'.repeat(32), 'hex'),
  siteUrl: 'https://site.example.invalid/',
  editors: { everyone: false, departments: ['合成広報課'], userIds: [] },
  publishers: { departments: [], userIds: [] },
};
let app: FastifyInstance;

const fakeFetch = (async (input: string | URL | Request) => {
  const html = /\.html$/.test(String(input));
  return new Response(html ? '<!doctype html><title>合成</title>' : '{"wge":1,"ok":true}', { status: 200, headers: { 'content-type': html ? 'text/html; charset=utf-8' : 'application/json' } });
}) as typeof fetch;

beforeEach(async () => {
  const seed = await seedState();
  seed.users.push({ id: OUTSIDER, displayName: '合成 外', roleLabel: '合成内務部', email: 'outsider@example.invalid', canManageAccess: false });
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date('2026-12-05T10:00:00.000Z').toISOString(), siteEditor: { config: CONFIG, fetch: fakeFetch } });
});
afterEach(async () => {
  await app?.close();
});

const get = (url: string, who: string | null = ADMIN) => app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(who ? { cookie: `${SESSION_COOKIE}=${who}` } : {}) } });

describe("the website editor's policy (Content-Security-Policy)", () => {
  it("is the app's with Google Fonts' stylesheet and font files let in, and nothing else changed", () => {
    expect(SITE_EDITOR_CSP).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(SITE_EDITOR_CSP).toContain("font-src 'self' https://fonts.gstatic.com");
    const app = APP_CSP.split('; ');
    const editor = SITE_EDITOR_CSP.split('; ');
    expect(editor).toHaveLength(APP_CSP_PARTS.length);
    expect(editor.filter((part, i) => part !== app[i])).toEqual(["style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src 'self' https://fonts.gstatic.com"]);
    expect(APP_CSP).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });

  it("goes with the editor's screens, their parts and its API as relayed", async () => {
    for (const url of ['/site-editor/e/2027/editor/design.html', '/site-editor/editor/index.html', '/site-editor/editor/design.mjs', '/site-editor/e/2027/api/design', '/site-editor/api/ping']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-security-policy'], url).toBe(SITE_EDITOR_CSP);
    }
  });

  it("leaves the rest of the app, and the app's own refusals of the editor, with the app's policy", async () => {
    for (const [url, who] of [
      ['/api/site-editor/meta', ADMIN],
      ['/api/session', ADMIN],
      ['/api/site-editor/access', ADMIN],
      ['/', ADMIN],
      ['/site-editor/editor/index.html', OUTSIDER],
      ['/site-editor/editor/index.html', null],
      ['/site-editor/editor/nothing.php', ADMIN],
    ] as const) {
      const res = await get(url, who);
      expect(res.headers['content-security-policy'], `${who} ${url}`).toBe(APP_CSP);
    }
  });
});
