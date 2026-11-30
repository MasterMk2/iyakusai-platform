import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { ENVELOPE_CSP } from '../../src/server/envelope/routes.js';
import { buildApp } from '../../src/server/http/app.js';
import { MEMBER, OTHER, PASSWORD, register, setup, testConfig } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The envelope tool at /envelope/ under the Discord login, as in production (2026-11-30): the session cookie of a
// member opens it; a member with the 臨時スタッフ role is told this account cannot use it; no session, sign in.
// Synthetic IDs only.

const ROLE_STAFF = '1000000000000002099';
let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-envelope-discord-'));
  const tool = path.join(dir, 'envelope');
  mkdirSync(path.join(tool, 'fonts'), { recursive: true });
  writeFileSync(path.join(tool, 'index.html'), '<!doctype html><title>封筒印刷ツール</title>');
  writeFileSync(path.join(tool, 'fonts', 'ZenKakuGothicNew-Regular.ttf'), 'font');
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
  ctx = setup({ config: testConfig({ departmentRoleIds: { [ROLE_STAFF]: '臨時スタッフ' } }) });
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    envelopeDir: tool,
  });
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(cookie ? { cookie } : {}) } });

async function signIn(uid: string, studentId: string, roles: string[] = []) {
  await register(ctx, uid, studentId, roles);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: TEST_HOST, origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1', 'content-type': 'application/json' },
    payload: JSON.stringify({ loginId: studentId, password: PASSWORD }),
  });
  expect(login.statusCode, login.body).toBe(200);
  const set = login.headers['set-cookie'];
  return String(Array.isArray(set) ? set[0] : set).split(';')[0]!;
}

describe('the envelope tool under the Discord login', () => {
  it('opens for a member’s session, tells temporary staff this account cannot use it, and asks the signed out to sign in', async () => {
    expect((await get('/envelope/')).statusCode).toBe(401);
    expect((await get('/envelope/fonts/ZenKakuGothicNew-Regular.ttf')).statusCode).toBe(401);

    const member = await signIn(MEMBER, '21000002');
    const page = await get('/envelope/', member);
    expect(page.statusCode, page.body).toBe(200);
    expect(page.headers['content-security-policy']).toBe(ENVELOPE_CSP);
    const font = await get('/envelope/fonts/ZenKakuGothicNew-Regular.ttf', member);
    expect(font.statusCode).toBe(200);
    expect(font.headers['content-type']).toBe('font/ttf');

    const staff = await signIn(OTHER, '21000003', [ROLE_STAFF]);
    const refused = await get('/envelope/', staff);
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain('このアカウントでは使えません。');
    expect((await get('/envelope/fonts/ZenKakuGothicNew-Regular.ttf', staff)).statusCode).toBe(403);

    // A session cookie that is not (or no longer) valid is the same as none.
    expect((await get('/envelope/', `${member.split('=')[0]}=not-a-session`)).statusCode).toBe(401);
  });
});
