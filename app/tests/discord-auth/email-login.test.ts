import { describe, expect, it } from 'vitest';
import { AccessManagerError, AccountError, EMAIL_CODE_MS, EMAIL_SEND_GAP_MS } from '../../src/server/discord-auth/service.js';
import { AccountStore, validateAccountState, type AccountState } from '../../src/server/discord-auth/store.js';
import { normalizeLoginEmail } from '../../src/shared/login-email.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, setup } from './helpers.js';

// Login by e-mail (2026-11-30): addresses registered by access administrators from the roster, a one-time code sent to
// the address or the address with the password, and both working on the stored account while the Bot host is down.
// Synthetic addresses only.

const MEMBER_MAIL = 'member@example.invalid';
const OTHER_MAIL = 'other@example.invalid';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccountError) return err.code;
    throw err;
  }
  return 'OK';
};

async function ready(options: { emailLogin?: boolean } = {}) {
  const ctx = setup({ emailLogin: options.emailLogin ?? true });
  const chair = await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: MEMBER_MAIL }], true);
  return { ctx, chair, member };
}

/** Asks for a code and returns the challenge with the code that went out (if any). */
async function ask(ctx: ReturnType<typeof setup>, email: string) {
  const before = ctx.mail.sent.length;
  const challenge = ctx.service.requestEmailCode({ email });
  await ctx.service.settleEmailCodes();
  const sent = ctx.mail.sent.length > before ? ctx.mail.sent.at(-1)! : null;
  return { ...challenge, sent };
}

describe('addresses', () => {
  it('are normalized and only plain addresses are taken', () => {
    expect(normalizeLoginEmail('  Member@Example.INVALID ')).toBe('member@example.invalid');
    expect(normalizeLoginEmail('ｍｅｍｂｅｒ＠ｅｘａｍｐｌｅ．ｉｎｖａｌｉｄ')).toBe('member@example.invalid');
    for (const bad of ['member', 'member@', '@example.invalid', 'a@b@example.invalid', 'member@localhost', 'member@198.51.100.7', 'me mber@example.invalid', '"x"@example.invalid', 'member@-x.invalid']) {
      expect(normalizeLoginEmail(bad)).toBeNull();
    }
  });

  it('are registered by access administrators from the roster, with a preview first', async () => {
    const ctx = setup({ emailLogin: true });
    await register(ctx, CHAIR, '21110001');
    await register(ctx, MEMBER, '21110002');
    await register(ctx, OTHER, '21110003');
    const entries = [
      { loginId: '21110002', email: 'Member@Example.invalid' },
      { loginId: '21119999', email: 'nobody@example.invalid' },
      { loginId: '21110003', email: 'not an address' },
    ];
    const preview = ctx.service.setLoginEmails(CHAIR, entries, false);
    expect(preview.map((r) => r.outcome)).toEqual(['set', 'unknown_account', 'invalid_email']);
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)!.email).toBeNull();

    const applied = ctx.service.setLoginEmails(CHAIR, entries, true);
    expect(applied.map((r) => r.outcome)).toEqual(['set', 'unknown_account', 'invalid_email']);
    const member = ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)!;
    expect(member).toMatchObject({ email: MEMBER_MAIL, setBy: CHAIR });

    const again = ctx.service.setLoginEmails(
      CHAIR,
      [
        { loginId: '21110002', email: MEMBER_MAIL },
        { loginId: '21110003', email: OTHER_MAIL },
        { loginId: 'iy-00000001', email: OTHER_MAIL },
        { loginId: '21110003', email: 'third@example.invalid' },
      ],
      true,
    );
    expect(again.map((r) => r.outcome)).toEqual(['unchanged', 'set', 'duplicate_in_input', 'duplicate_in_input']);
    expect(ctx.service.setLoginEmails(CHAIR, [{ loginId: 'iy-00000001', email: MEMBER_MAIL }], true)[0]!.outcome).toBe('taken');
    expect(ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: '' }], true)[0]!.outcome).toBe('cleared');
  });

  it("of another access administrator are changed by masters only, so a setter cannot take a master's account", async () => {
    const { ctx } = await ready();
    // OTHER is an access administrator by a configured role (a setter), not a master.
    await register(ctx, OTHER, '21110003', [ROLE_GENERAL_AFFAIRS]);
    const byOther = ctx.service.setLoginEmails(
      OTHER,
      [
        { loginId: '21110001', email: 'setter@example.invalid' },
        { loginId: '21110002', email: 'member-new@example.invalid' },
        { loginId: '21110003', email: OTHER_MAIL },
      ],
      true,
    );
    expect(byOther.map((r) => r.outcome)).toEqual(['protected', 'set', 'set']);
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === CHAIR)).toMatchObject({ email: null, admin: true });
    // The master changes anyone's, the setter's too.
    expect(ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110003', email: '' }], true)[0]!.outcome).toBe('cleared');
    expect(ctx.service.setLoginEmails(OTHER, [{ loginId: '21110001', email: '' }], false)[0]!.outcome).toBe('protected');
  });

  it('cannot be set by a member who is not an access administrator', async () => {
    const { ctx } = await ready();
    expect(() => ctx.service.setLoginEmails(MEMBER, [{ loginId: '21110002', email: OTHER_MAIL }], false)).toThrow(AccessManagerError);
  });
});

describe('a code by e-mail', () => {
  it('signs in once, in the browser that asked, and counts as no password typed', async () => {
    const { ctx } = await ready();
    const asked = await ask(ctx, 'MEMBER@example.invalid');
    expect(asked.sent).toMatchObject({ to: MEMBER_MAIL, minutes: 10 });
    expect(asked.sent!.code).toMatch(/^\d{8}$/);
    expect(await code(ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: 'x'.repeat(43), code: asked.sent!.code }))).toBe('REJECTED');
    const { sessionToken } = await ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code });
    const identity = await ctx.service.authenticate(sessionToken);
    expect(identity).toMatchObject({ studentId: '21110002', via: 'email_code', passwordAt: 0, loginEmail: MEMBER_MAIL });
    expect(await code(ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code }))).toBe('REJECTED');
  });

  it('answers the same for an address nobody has, and sends nothing', async () => {
    const { ctx } = await ready();
    const asked = await ask(ctx, 'nobody@example.invalid');
    expect(asked.sent).toBeNull();
    expect(asked.challengeId).toMatch(/^ec_[a-f0-9]{32}$/);
    expect(asked.expiresInSeconds).toBe(600);
    expect(await code(ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: '12345678' }))).toBe('REJECTED');
  });

  it('takes five tries and works for ten minutes', async () => {
    const { ctx } = await ready();
    const first = await ask(ctx, MEMBER_MAIL);
    const wrong = first.sent!.code === '00000000' ? '00000001' : '00000000';
    for (let i = 0; i < 5; i++) expect(await code(ctx.service.verifyEmailCode({ challengeId: first.challengeId, binding: first.binding, code: wrong }))).toBe('REJECTED');
    expect(await code(ctx.service.verifyEmailCode({ challengeId: first.challengeId, binding: first.binding, code: first.sent!.code }))).toBe('REJECTED');

    ctx.clock.now += EMAIL_SEND_GAP_MS;
    const second = await ask(ctx, MEMBER_MAIL);
    ctx.clock.now += EMAIL_CODE_MS;
    expect(await code(ctx.service.verifyEmailCode({ challengeId: second.challengeId, binding: second.binding, code: second.sent!.code }))).toBe('REJECTED');
  });

  it('goes out at most once a minute and five times an hour per account', async () => {
    const { ctx } = await ready();
    expect((await ask(ctx, MEMBER_MAIL)).sent).not.toBeNull();
    expect((await ask(ctx, MEMBER_MAIL)).sent).toBeNull();
    for (let i = 0; i < 4; i++) {
      ctx.clock.now += EMAIL_SEND_GAP_MS;
      expect((await ask(ctx, MEMBER_MAIL)).sent).not.toBeNull();
    }
    ctx.clock.now += EMAIL_SEND_GAP_MS;
    expect((await ask(ctx, MEMBER_MAIL)).sent).toBeNull();
    ctx.clock.now += 3_600_000;
    expect((await ask(ctx, MEMBER_MAIL)).sent).not.toBeNull();
  });

  it('cannot be used when the mail did not go out', async () => {
    const { ctx } = await ready();
    ctx.mail.down = true;
    const asked = await ask(ctx, MEMBER_MAIL);
    expect(asked.sent).toBeNull();
    expect(await code(ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: '12345678' }))).toBe('REJECTED');
  });

  it('is off without a way to send mail: no codes, and the address is not a login ID', async () => {
    const { ctx } = await ready({ emailLogin: false });
    expect(ctx.service.emailLoginEnabled).toBe(false);
    expect(await code(Promise.resolve().then(() => ctx.service.requestEmailCode({ email: MEMBER_MAIL })))).toBe('REJECTED');
    expect(await code(ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD }))).toBe('REJECTED');
    // The addresses can be registered before it is turned on.
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)!.email).toBe(MEMBER_MAIL);
  });

  it('never writes the address or the code to the sign-in log', async () => {
    const { ctx } = await ready();
    const asked = await ask(ctx, MEMBER_MAIL);
    await ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: '00000000' }).catch(() => undefined);
    await ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code }).catch(() => undefined);
    await ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD });
    await ctx.service.login({ loginId: 'nobody@example.invalid', password: PASSWORD }).catch(() => undefined);
    const log = JSON.stringify(ctx.audit.recent(0, 1000));
    expect(log).not.toContain('example.invalid');
    expect(log).not.toContain(asked.sent!.code);
    expect(ctx.audit.recent(0, 1000).map((e) => e.kind)).toEqual(expect.arrayContaining(['email_code_issued', 'email_code_failed', 'email_login_ok', 'login_email_changed']));
  });
});

describe('the address with the password', () => {
  it('signs in like the student ID, and a wrong password counts the same', async () => {
    const { ctx } = await ready();
    const { sessionToken } = await ctx.service.login({ loginId: ' Member@Example.invalid ', password: PASSWORD });
    expect(await ctx.service.authenticate(sessionToken)).toMatchObject({ via: 'email_password', studentId: '21110002' });
    expect((await ctx.service.authenticate(sessionToken)).passwordAt).toBeGreaterThan(0);
    expect(await code(ctx.service.login({ loginId: MEMBER_MAIL, password: 'wrong-password-0000' }))).toBe('REJECTED');
    expect(ctx.service.accountActivity().find((a) => a.discordUserId === MEMBER)!.failedSinceLogin).toBe(1);
    expect(await code(ctx.service.login({ loginId: OTHER_MAIL, password: PASSWORD }))).toBe('REJECTED');
  });
});

describe('when the Bot host cannot be reached', () => {
  it('lets the address in on the stored account however old, while the student ID needs the Bot host', async () => {
    const { ctx } = await ready();
    ctx.host.down = true;
    ctx.clock.now += 30 * 86_400_000;
    expect(await code(ctx.service.login({ loginId: '21110002', password: PASSWORD }))).toBe('DEPENDENCY_UNAVAILABLE');
    const byPassword = await ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD });
    const asked = await ask(ctx, MEMBER_MAIL);
    const byCode = await ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code });
    expect(await ctx.service.authenticate(byPassword.sessionToken)).toMatchObject({ degraded: true, via: 'email_password' });
    expect(await ctx.service.authenticate(byCode.sessionToken)).toMatchObject({ degraded: true, via: 'email_code' });
    // Days later, still down: the sessions by e-mail keep working, a password re-entry too, and it stays an e-mail session.
    ctx.clock.now += 5 * 86_400_000;
    const again = await ctx.service.reauthenticate({ sessionToken: byCode.sessionToken, password: PASSWORD });
    expect(await ctx.service.authenticate(again.sessionToken)).toMatchObject({ degraded: true, via: 'email_code' });
    expect((await ctx.service.authenticate(again.sessionToken)).passwordAt).toBeGreaterThan(0);
  });

  it('ends nothing new for password sessions: they keep the 48-hour grace', async () => {
    const { ctx, member } = await ready();
    ctx.host.down = true;
    ctx.clock.now += 49 * 3_600_000;
    expect(await code(ctx.service.authenticate(member.sessionToken))).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('still refuses a member the Bot host says has left, and forgets the address', async () => {
    const { ctx } = await ready();
    const { sessionToken } = await ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD });
    ctx.host.members.get(MEMBER)!.active = false;
    const asked = await ask(ctx, MEMBER_MAIL);
    expect(await code(ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code }))).toBe('REJECTED');
    expect(await code(ctx.service.authenticate(sessionToken))).toBe('REJECTED');
    const stored = ctx.store.read((s) => s.accounts[MEMBER]!);
    expect(stored).toMatchObject({ status: 'retired', loginEmail: null });
  });
});

describe('removing or changing the address', () => {
  it('ends the sessions opened by e-mail and nothing else', async () => {
    const { ctx, member } = await ready();
    const byPassword = await ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD });
    const asked = await ask(ctx, MEMBER_MAIL);
    const byCode = await ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code });
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: OTHER_MAIL }], true);
    expect(await code(ctx.service.authenticate(byPassword.sessionToken))).toBe('REJECTED');
    expect(await code(ctx.service.authenticate(byCode.sessionToken))).toBe('REJECTED');
    expect(await code(ctx.service.authenticate(member.sessionToken))).toBe('OK');
    expect(await code(ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD }))).toBe('REJECTED');
    expect(await code(ctx.service.login({ loginId: OTHER_MAIL, password: PASSWORD }))).toBe('OK');
  });

  it('makes a code already sent to the old address useless', async () => {
    const { ctx } = await ready();
    const asked = await ask(ctx, MEMBER_MAIL);
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: '' }], true);
    expect(await code(ctx.service.verifyEmailCode({ challengeId: asked.challengeId, binding: asked.binding, code: asked.sent!.code }))).toBe('REJECTED');
  });
});

describe('the account file', () => {
  it('keeps the new fields optional, one address per account, and e-mail sessions with their reference', async () => {
    const { ctx } = await ready();
    await ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD });
    const state = ctx.store.read((s) => s) as AccountState;
    expect(() => validateAccountState(state)).not.toThrow();
    // A file from before (no such fields) still opens.
    const older = structuredClone(state);
    for (const a of Object.values(older.accounts)) {
      delete a.loginEmail;
      delete a.loginEmailSetAt;
      delete a.loginEmailSetBy;
    }
    for (const se of Object.values(older.sessions)) {
      delete se.via;
      delete se.emailRef;
    }
    expect(() => AccountStore.memory(older)).not.toThrow();

    const twice = structuredClone(state);
    twice.accounts[CHAIR]!.loginEmail = MEMBER_MAIL;
    expect(() => validateAccountState(twice)).toThrow();
    const unnormalized = structuredClone(state);
    unnormalized.accounts[MEMBER]!.loginEmail = 'Member@example.invalid';
    expect(() => validateAccountState(unnormalized)).toThrow();
    const noRef = structuredClone(state);
    for (const se of Object.values(noRef.sessions)) if (se.via) delete se.emailRef;
    expect(() => validateAccountState(noRef)).toThrow();
  });
});
