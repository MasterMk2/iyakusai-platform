import { describe, expect, it } from 'vitest';
import { AccountError, EMAIL_CODE_TRIES, EMAIL_SEND_GAP_MS, OwnEmailError } from '../../src/server/discord-auth/service.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, setup } from './helpers.js';

// A member sets or changes their own login e-mail (2026-12-01): the password, then a code sent to the new address.
// Synthetic addresses only.

const OLD = 'member@example.invalid';
const NEW = 'member-new@example.invalid';

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccountError || err instanceof OwnEmailError) return err.code;
    throw err;
  }
  return 'OK';
};

async function ready(options: { emailLogin?: boolean } = {}) {
  const ctx = setup({ emailLogin: options.emailLogin ?? true });
  await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  return { ctx, member };
}

/** Asks for the code to `email` from `sessionToken` and returns the challenge with the code that went out. */
async function ask(ctx: ReturnType<typeof setup>, sessionToken: string, email: string) {
  const before = ctx.mail.sent.length;
  const challenge = await ctx.service.requestOwnEmailCode({ sessionToken, password: PASSWORD, email });
  expect(ctx.mail.sent.length).toBe(before + 1);
  return { ...challenge, sent: ctx.mail.sent.at(-1)! };
}

describe("a member's own login e-mail", () => {
  it('is set with the password and the code sent to the new address, and then signs in', async () => {
    const { ctx, member } = await ready();
    const asked = await ask(ctx, member.sessionToken, 'Member@Example.invalid');
    expect(asked.sent).toMatchObject({ to: OLD, purpose: 'confirm', minutes: 10 });
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)!.email).toBeNull();
    expect(await ctx.service.confirmOwnEmail({ sessionToken: member.sessionToken, challengeId: asked.challengeId, code: asked.sent.code })).toEqual({ loginEmail: OLD });
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)).toMatchObject({ email: OLD, setBy: MEMBER });
    expect(await outcome(ctx.service.login({ loginId: OLD, password: PASSWORD }))).toBe('OK');
    expect(ctx.audit.recent(0, 100).some((e) => e.kind === 'login_email_changed' && e.reason === 'self_set')).toBe(true);
  });

  it('needs the password: a wrong one sends nothing and counts as a wrong password', async () => {
    const { ctx, member } = await ready();
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: 'wrong-password-0000', email: NEW }))).toBe('REJECTED');
    expect(ctx.mail.sent).toHaveLength(0);
    expect(ctx.service.accountActivity().find((a) => a.discordUserId === MEMBER)!.failures24h).toBe(1);
  });

  it('takes the code only in the session that asked, five tries at most', async () => {
    const { ctx, member } = await ready();
    const other = await ctx.service.login({ loginId: '21110002', password: PASSWORD });
    const asked = await ask(ctx, member.sessionToken, NEW);
    expect(await outcome(ctx.service.confirmOwnEmail({ sessionToken: other.sessionToken, challengeId: asked.challengeId, code: asked.sent.code }))).toBe('wrong_code');
    const wrong = asked.sent.code === '00000000' ? '00000001' : '00000000';
    for (let i = 0; i < EMAIL_CODE_TRIES; i++) {
      expect(await outcome(ctx.service.confirmOwnEmail({ sessionToken: member.sessionToken, challengeId: asked.challengeId, code: wrong }))).toBe('wrong_code');
    }
    expect(await outcome(ctx.service.confirmOwnEmail({ sessionToken: member.sessionToken, challengeId: asked.challengeId, code: asked.sent.code }))).toBe('wrong_code');
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)!.email).toBeNull();
  });

  it("refuses the same address again and another member's address", async () => {
    const { ctx, member } = await ready();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: OLD }, { loginId: '21110001', email: 'chair@example.invalid' }], true);
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: PASSWORD, email: OLD }))).toBe('unchanged');
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: PASSWORD, email: 'chair@example.invalid' }))).toBe('taken');
    expect(ctx.mail.sent).toHaveLength(0);
  });

  it('keeps this device signed in with the new address and ends the others opened with the old one', async () => {
    const { ctx, member } = await ready();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: OLD }], true);
    const here = await ctx.service.login({ loginId: OLD, password: PASSWORD });
    const elsewhere = await ctx.service.login({ loginId: OLD, password: PASSWORD });
    const asked = await ask(ctx, here.sessionToken, NEW);
    await ctx.service.confirmOwnEmail({ sessionToken: here.sessionToken, challengeId: asked.challengeId, code: asked.sent.code });
    expect(await ctx.service.authenticate(here.sessionToken)).toMatchObject({ via: 'email_password', loginEmail: NEW });
    expect(await outcome(ctx.service.authenticate(elsewhere.sessionToken))).toBe('REJECTED');
    expect(await outcome(ctx.service.authenticate(member.sessionToken))).toBe('OK');
    expect(await outcome(ctx.service.login({ loginId: OLD, password: PASSWORD }))).toBe('REJECTED');
  });

  it("is each access administrator's own too (the master-only rule is about other people's addresses)", async () => {
    const { ctx } = await ready();
    const setter = await register(ctx, OTHER, '21110003', [ROLE_GENERAL_AFFAIRS]);
    const asked = await ask(ctx, setter.sessionToken, 'setter@example.invalid');
    await ctx.service.confirmOwnEmail({ sessionToken: setter.sessionToken, challengeId: asked.challengeId, code: asked.sent.code });
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === OTHER)).toMatchObject({ email: 'setter@example.invalid', admin: true });
  });

  it('shares the mail limits with the login codes', async () => {
    const { ctx, member } = await ready();
    await ask(ctx, member.sessionToken, NEW);
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: PASSWORD, email: NEW }))).toBe('RATE_LIMITED');
    ctx.clock.now += EMAIL_SEND_GAP_MS;
    // A new request replaces the one before: only the newest code counts.
    const first = ctx.mail.sent[0]!;
    const second = await ask(ctx, member.sessionToken, NEW);
    expect(await outcome(ctx.service.confirmOwnEmail({ sessionToken: member.sessionToken, challengeId: second.challengeId, code: first.code === second.sent.code ? '00000000' : first.code }))).toBe('wrong_code');
  });

  it('says so when the mail did not go out, and is not there while login by e-mail is off', async () => {
    const { ctx, member } = await ready();
    ctx.mail.down = true;
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: PASSWORD, email: NEW }))).toBe('send_failed');
    const off = await ready({ emailLogin: false });
    expect(await outcome(off.ctx.service.requestOwnEmailCode({ sessionToken: off.member.sessionToken, password: PASSWORD, email: NEW }))).toBe('REJECTED');
  });
});
