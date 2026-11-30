import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { emailCodeSender, LOGIN_CODE_HEADER } from '../../src/server/discord-auth/email-code.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { parseRawMail } from '../../src/server/mailbox/parse.js';
import { isSignInMail } from '../../src/server/mailbox/restricted.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, setup } from './helpers.js';

// Login by e-mail over HTTP on loopback (2026-11-30). Synthetic addresses only.

const ORIGIN = `http://${TEST_HOST}`;
const MEMBER_MAIL = 'member@example.invalid';

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

async function build(emailLogin: boolean) {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-email-login-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [CHAIR]: '合成 委員長' } }));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>common</title>');
  ctx = setup({ emailLogin });
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
  });
}

afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST', url: string, options: { body?: unknown; cookie?: string; csrf?: boolean } = {}) {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: ORIGIN } : {}),
      ...(method !== 'GET' && options.csrf !== false ? { 'x-smm-csrf': '1' } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, headers: res.headers, json: json as any, body: res.body };
}

const cookieOf = (setCookie: string | string[] | undefined) => String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;

async function people() {
  const chair = await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  return { chairCookie: `__Host-iy_session=${chair.sessionToken}`, memberCookie: `__Host-iy_session=${member.sessionToken}` };
}

describe('login by e-mail over HTTP', () => {
  it('registers addresses from the roster: administrators only, with a preview', async () => {
    await build(true);
    const { chairCookie, memberCookie } = await people();
    expect((await call('GET', '/api/auth/admin/login-emails', { cookie: memberCookie })).status).toBe(403);
    expect((await call('GET', '/api/auth/admin/login-emails')).status).toBe(401);
    const body = { entries: [{ loginId: '21110002', email: MEMBER_MAIL }], apply: false };
    expect((await call('POST', '/api/auth/admin/login-emails', { cookie: memberCookie, body })).status).toBe(403);
    expect((await call('POST', '/api/auth/admin/login-emails', { cookie: chairCookie, body, csrf: false })).status).toBe(403);
    const preview = await call('POST', '/api/auth/admin/login-emails', { cookie: chairCookie, body });
    expect(preview.json).toMatchObject({ applied: false, enabled: true, results: [{ line: 1, outcome: 'set', name: '合成 太郎', account: 'iy-00000002' }] });
    expect(preview.json.people.find((p: { account: string }) => p.account === 'iy-00000002').email).toBeNull();
    const applied = await call('POST', '/api/auth/admin/login-emails', { cookie: chairCookie, body: { ...body, apply: true } });
    expect(applied.json.people.find((p: { account: string }) => p.account === 'iy-00000002')).toMatchObject({ email: MEMBER_MAIL, setByName: '合成 委員長' });
    expect((await call('GET', '/api/session', { cookie: memberCookie })).json).toMatchObject({ emailLogin: true, account: { loginEmail: MEMBER_MAIL } });
    expect((await call('POST', '/api/auth/admin/login-emails', { cookie: chairCookie, body: { entries: [], apply: true } })).status).toBe(400);
  });

  it('sends a code, then signs in only in the browser that asked', async () => {
    await build(true);
    await people();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: MEMBER_MAIL }], true);
    const asked = await call('POST', '/api/auth/email/code', { body: { email: 'Member@Example.invalid' } });
    expect(asked.status).toBe(202);
    expect(asked.headers['cache-control']).toContain('no-store');
    const setCookie = String(asked.headers['set-cookie']);
    expect(setCookie).toMatch(/^__Host-iy_email_login=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(asked.body).not.toContain(cookieOf(asked.headers['set-cookie']).split('=')[1]);
    await ctx.service.settleEmailCodes();
    const code = ctx.mail.lastCode(MEMBER_MAIL);
    const challengeId = asked.json.challengeId as string;

    expect((await call('POST', '/api/auth/email/login', { body: { challengeId, code } })).status).toBe(401);
    const login = await call('POST', '/api/auth/email/login', { cookie: cookieOf(asked.headers['set-cookie']), body: { challengeId, code } });
    expect(login.status).toBe(200);
    const session = cookieOf((login.headers['set-cookie'] as string[]).find((c) => c.startsWith('__Host-iy_session=')));
    expect((login.headers['set-cookie'] as string[]).some((c) => c.startsWith('__Host-iy_email_login=;'))).toBe(true);
    expect((await call('GET', '/api/session', { cookie: session })).json.user.displayName).toBe('合成 太郎');
  });

  it('keeps the code on its way when the same browser asks again within a minute (no new mail goes out)', async () => {
    await build(true);
    await people();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: MEMBER_MAIL }], true);
    const first = await call('POST', '/api/auth/email/code', { body: { email: MEMBER_MAIL } });
    await ctx.service.settleEmailCodes();
    const code = ctx.mail.lastCode(MEMBER_MAIL);
    const again = await call('POST', '/api/auth/email/code', { body: { email: MEMBER_MAIL } });
    await ctx.service.settleEmailCodes();
    expect(again.status).toBe(202);
    expect(ctx.mail.sent).toHaveLength(1);
    // The second request replaced the browser's cookie: the screen keeps the first request instead (DiscordLogin.tsx).
    expect((await call('POST', '/api/auth/email/login', { cookie: cookieOf(again.headers['set-cookie']), body: { challengeId: first.json.challengeId, code } })).status).toBe(401);
    expect((await call('POST', '/api/auth/email/login', { cookie: cookieOf(first.headers['set-cookie']), body: { challengeId: first.json.challengeId, code } })).status).toBe(200);
  });

  it('shows setters which addresses only a master may change', async () => {
    await build(true);
    const { chairCookie } = await people();
    const setter = await register(ctx, OTHER, '21110003', [ROLE_GENERAL_AFFAIRS]);
    const setterCookie = `__Host-iy_session=${setter.sessionToken}`;
    const editable = (r: { json: { people: { account: string; editable: boolean }[] } }) => Object.fromEntries(r.json.people.map((p) => [p.account, p.editable]));
    expect(editable(await call('GET', '/api/auth/admin/login-emails', { cookie: setterCookie }))).toEqual({ 'iy-00000001': false, 'iy-00000002': true, 'iy-00000003': true });
    expect(editable(await call('GET', '/api/auth/admin/login-emails', { cookie: chairCookie }))).toEqual({ 'iy-00000001': true, 'iy-00000002': true, 'iy-00000003': true });
  });

  it('answers an unknown address the same, and takes the address with the password as a login ID', async () => {
    await build(true);
    await people();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: MEMBER_MAIL }], true);
    const unknown = await call('POST', '/api/auth/email/code', { body: { email: 'nobody@example.invalid' } });
    const known = await call('POST', '/api/auth/email/code', { body: { email: MEMBER_MAIL } });
    expect(unknown.status).toBe(known.status);
    expect(Object.keys(unknown.json).sort()).toEqual(Object.keys(known.json).sort());
    expect(unknown.json.expiresInSeconds).toBe(known.json.expiresInSeconds);
    expect((await call('POST', '/api/auth/email/code', { body: { email: 'not an address' } })).status).toBe(400);
    expect((await call('POST', '/api/auth/login', { body: { loginId: MEMBER_MAIL, password: PASSWORD } })).status).toBe(200);
  });

  it("lets a member set their own address: the password, then the code sent to it, in the same session", async () => {
    await build(true);
    const { memberCookie, chairCookie } = await people();
    expect((await call('POST', '/api/auth/login-email/code', { body: { email: MEMBER_MAIL, password: PASSWORD } })).status).toBe(401);
    expect((await call('POST', '/api/auth/login-email/code', { cookie: memberCookie, body: { email: 'not an address', password: PASSWORD } })).status).toBe(400);
    expect((await call('POST', '/api/auth/login-email/code', { cookie: memberCookie, body: { email: MEMBER_MAIL, password: PASSWORD }, csrf: false })).status).toBe(403);
    const asked = await call('POST', '/api/auth/login-email/code', { cookie: memberCookie, body: { email: MEMBER_MAIL, password: PASSWORD } });
    expect(asked.status).toBe(202);
    expect(asked.json.challengeId).toMatch(/^oc_[a-f0-9]{32}$/);
    const code = ctx.mail.lastCode(MEMBER_MAIL);
    expect(ctx.mail.sent.at(-1)!.purpose).toBe('confirm');
    // Another account's session cannot use it.
    expect((await call('POST', '/api/auth/login-email/confirm', { cookie: chairCookie, body: { challengeId: asked.json.challengeId, code } })).status).toBe(400);
    const confirmed = await call('POST', '/api/auth/login-email/confirm', { cookie: memberCookie, body: { challengeId: asked.json.challengeId, code } });
    expect(confirmed.json).toEqual({ loginEmail: MEMBER_MAIL });
    expect((await call('GET', '/api/session', { cookie: memberCookie })).json.account.loginEmail).toBe(MEMBER_MAIL);
    const again = await call('POST', '/api/auth/login-email/code', { cookie: chairCookie, body: { email: MEMBER_MAIL, password: PASSWORD } });
    expect(again.status).toBe(409);
    expect(again.json.message).toContain('ほかの委員');
  });

  it('is not there when no mailbox sends the codes', async () => {
    await build(false);
    await people();
    expect((await call('GET', '/api/session')).json.emailLogin).toBe(false);
    expect((await call('POST', '/api/auth/email/code', { body: { email: MEMBER_MAIL } })).status).toBe(404);
    expect((await call('POST', '/api/auth/email/login', { body: { challengeId: 'ec_' + '0'.repeat(32), code: '12345678' } })).status).toBe(404);
    const memberCookie = `__Host-iy_session=${(await ctx.service.login({ loginId: '21110002', password: PASSWORD })).sessionToken}`;
    expect((await call('POST', '/api/auth/login-email/code', { cookie: memberCookie, body: { email: MEMBER_MAIL, password: PASSWORD } })).status).toBe(404);
  });
});

describe('the code mail', () => {
  it('carries the mark the collectors skip, is a sign-in mail, and has no archive copy', async () => {
    const sent: { from: string; to: string[]; raw: Buffer }[] = [];
    const send = emailCodeSender({
      transport: { send: async (envelope, raw) => void sent.push({ ...envelope, raw }) },
      from: { name: '医薬祭実行委員会', address: 'contact@committee.example' },
      now: () => new Date('2026-11-30T12:00:00Z'),
    });
    await send({ to: MEMBER_MAIL, code: '12345678', minutes: 10 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([MEMBER_MAIL]);
    expect(sent[0]!.raw.toString('latin1')).toContain(`${LOGIN_CODE_HEADER}: 1`);
    expect(sent[0]!.raw.toString('latin1')).not.toMatch(/^Bcc:/im);
    const parsed = await parseRawMail(sent[0]!.raw);
    expect(parsed.loginCode).toBe(true);
    expect(parsed.text).toContain('12345678');
    expect(isSignInMail(parsed.subject, parsed.from.address, parsed.text, [])).toBe(true);

    // The code that confirms a member's own address carries the same mark and is a sign-in mail as well.
    await send({ to: MEMBER_MAIL, code: '87654321', minutes: 10, purpose: 'confirm' });
    const confirm = await parseRawMail(sent[1]!.raw);
    expect(confirm.subject).toBe('医薬祭 統合システムのメールアドレスの確認コード');
    expect(confirm.loginCode).toBe(true);
    expect(confirm.text).toContain('確認コード: 87654321');
    expect(isSignInMail(confirm.subject, confirm.from.address, confirm.text, [])).toBe(true);
  });
});
