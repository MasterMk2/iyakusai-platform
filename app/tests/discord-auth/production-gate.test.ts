// 運用の discord モードを、公開オリジンと信頼するリバースプロキシを設定した形（運用と同じ分岐）で組み、入口の検査を確かめる。
// ほかの discord の試験は discord の実行時設定を publicOrigin: null（ループバックの分岐）で組んでいて、運用の分岐を通らない。
// アドレスは文書用の範囲（RFC 5737）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { seedState, TEST_PORT } from '../helpers.js';
import { MEMBER, register, setup } from './helpers.js';

const ORIGIN = 'https://app.example.invalid';
const HOST = 'app.example.invalid';
const PROXY = '192.0.2.2';
const CROSS_READ = '別オリジンからの API 要求は受け付けません。';
const CROSS_WRITE = '公開オリジン以外からの変更要求は受け付けません。';

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;
let cookie: string;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'discord-production-gate-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎' } }));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>common</title>');
  ctx = setup();
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    auth: { mode: 'discord', publicOrigin: ORIGIN, publicHost: HOST, trustedProxies: new Set([PROXY]) },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: ORIGIN, publicHost: HOST, trustedProxies: new Set([PROXY]) },
  });
  const { sessionToken } = await register(ctx, MEMBER, '21123456');
  cookie = `__Host-iy_session=${sessionToken}`;
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

type Method = 'GET' | 'POST';

async function call(method: Method, url: string, headers: Record<string, string> = {}, remoteAddress = PROXY) {
  const res = await app.inject({
    method,
    url,
    remoteAddress,
    headers: {
      host: HOST,
      cookie,
      ...(method === 'POST' ? { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-smm-csrf': '1', 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(method === 'POST' ? { payload: '{}' } : {}),
  });
  let json: { error?: string; message?: string; user?: unknown } | null = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, headers: res.headers, json };
}

// 「/api/」の文字を % で書いた経路。ルーターは同じ API に振り分けるので、入口の検査も同じでなければならない。
const API_PATHS = ['/api', '/%61pi', '/%61%70%69'];

describe('discord mode behind the reverse proxy', () => {
  it('lets a signed-in member reach the API through the proxy with the canonical Host', async () => {
    const ok = await call('GET', '/api/session');
    expect(ok.status).toBe(200);
    expect(ok.json?.user).not.toBeNull();
    expect(ok.headers['cache-control']).toBe('no-store');
    expect((await call('GET', '/api/session', { host: HOST.toUpperCase() })).json?.user).not.toBeNull();
    expect((await call('GET', '/api/session', { 'sec-fetch-site': 'none' })).status).toBe(200);
  });

  it('refuses a socket that is not the proxy and a Host other than the public one', async () => {
    for (const remote of ['192.0.2.3', '198.51.100.10']) {
      const res = await call('GET', '/api/session', { 'x-forwarded-for': PROXY }, remote);
      expect(res.status, remote).toBe(403);
      expect(res.json?.error, remote).toBe('untrusted_proxy');
    }
    for (const host of ['evil.example', `${HOST}:443`, `${HOST}.evil.example`, `localhost:${TEST_PORT}`]) {
      const res = await call('GET', '/api/session', { host, 'x-forwarded-host': HOST });
      expect(res.status, host).toBe(421);
      expect(res.json?.error, host).toBe('invalid_host');
    }
  });

  it('refuses cross-site API reads however the API path is written', async () => {
    for (const prefix of API_PATHS) {
      expect((await call('GET', `${prefix}/session`)).json?.user, prefix).not.toBeNull();
      const cases: Record<string, string>[] = [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }];
      for (const headers of cases) {
        const res = await call('GET', `${prefix}/session`, headers);
        expect(res.status, `${prefix} ${JSON.stringify(headers)}`).toBe(403);
        expect(res.json?.message, `${prefix} ${JSON.stringify(headers)}`).toBe(CROSS_READ);
        expect(res.headers['cache-control'], prefix).toBe('no-store');
      }
    }
  });

  it('requires the public Origin and the CSRF header on API writes however the API path is written', async () => {
    for (const prefix of API_PATHS) {
      const cases: Record<string, string>[] = [{ 'x-smm-csrf': '' }, { origin: 'https://evil.example' }, { 'sec-fetch-site': 'same-site' }];
      for (const headers of cases) {
        const res = await call('POST', `${prefix}/auth/logout`, headers);
        expect(res.status, `${prefix} ${JSON.stringify(headers)}`).toBe(403);
        expect(res.json?.message, `${prefix} ${JSON.stringify(headers)}`).toBe(CROSS_WRITE);
      }
    }
    // 検査を通った書き込みは届き、セッションは残る（ログアウトはこの試験の最後に一度だけ）
    expect((await call('GET', '/api/session')).json?.user).not.toBeNull();
  });

  it('refuses a query string on the sign-in API however the API path is written', async () => {
    for (const prefix of API_PATHS) {
      const res = await call('POST', `${prefix}/auth/logout?next=/`);
      expect(res.status, prefix).toBe(400);
      expect(res.json?.error, prefix).toBe('invalid_request');
    }
    expect((await call('GET', '/api/session')).json?.user).not.toBeNull();
  });

  it('has no demo routes', async () => {
    for (const [method, url] of [['GET', '/api/personas'], ['POST', '/api/session'], ['GET', '/api/demo/faults'], ['POST', '/api/demo/reset'], ['GET', '/%61pi/personas']] as const) {
      const res = await call(method, url);
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.headers['set-cookie'], url).toBeUndefined();
    }
  });

  it('signs out a member who left the Discord server once the membership cache expires', async () => {
    expect((await call('GET', '/api/session')).json?.user).not.toBeNull();
    ctx.host.members.get(MEMBER)!.active = false;
    // 在籍の確認は memberCacheMinutes（試験の設定で 10 分）のあいだ使い回す
    expect((await call('GET', '/api/session')).json?.user).not.toBeNull();
    ctx.clock.now += 10 * 60_000 + 1;
    expect((await call('GET', '/api/session')).json?.user).toBeNull();
  });
});
