import { useState, type FormEvent } from 'react';
import type { DiscordSessionResponse, OwnEmailCodeResponse } from '../../shared/api';
import { api, toFailure } from '../api';
import { forgetThisDevice, stopOtherDevices } from '../push';

/** Settings for the Discord account: student ID (the login ID), login e-mail, password, and signing out everywhere. */
export function DiscordAccountPanel({ session, onChanged }: { session: DiscordSessionResponse; onChanged: () => void }) {
  const [studentId, setStudentId] = useState(session.account?.studentId ?? '');
  const [studentPassword, setStudentPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const { minLength, maxLength } = session.passwordPolicy;

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ text: success, error: false });
      onChanged();
    } catch (err) {
      setMessage({ text: toFailure(err).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  const saveStudentId = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/student-id', { studentId: studentId.trim(), password: studentPassword });
      setStudentPassword('');
    }, '学籍番号を保存しました。次回からこの番号でログインします。');
  };

  const changePassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/password', { currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      // The other devices' sign-ins ended: their notifications stop too (2026-12-04); this device keeps its own.
      await stopOtherDevices();
    }, 'パスワードを変更しました。ほかの端末のログインはすべて終了しました。');
  };

  const logoutEverywhere = () =>
    void run(async () => {
      // Every device of this person stops receiving notifications too (2026-12-04): a lost phone among them. A server
      // without notifications answers 404.
      await forgetThisDevice();
      await stopOtherDevices();
      await api('POST', '/api/auth/logout', { everywhere: true });
    }, 'すべての端末からログアウトしました。');

  return (
    <div className="discord-account" data-testid="discord-account">
      {/* The login ID and the departments are in the facts above this panel (設定 › アカウント, 2026-11-06). */}
      <form onSubmit={saveStudentId} className="account-form">
        <h4>学籍番号（ログインID）</h4>
        <label>
          学籍番号
          <input value={studentId} onChange={(e) => setStudentId(e.target.value)} autoCapitalize="characters" maxLength={32} required />
        </label>
        <label>
          パスワード（確認のため）
          <input type="password" value={studentPassword} onChange={(e) => setStudentPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
        </label>
        <button type="submit" disabled={busy}>
          保存
        </button>
      </form>
      {session.emailLogin && !session.account?.temporaryStaff && <OwnLoginEmail current={session.account?.loginEmail ?? null} onChanged={onChanged} />}
      <form onSubmit={changePassword} className="account-form">
        <h4>パスワードの変更</h4>
        <label>
          今のパスワード
          <input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
        </label>
        <label>
          新しいパスワード（{minLength}〜{maxLength} 文字）
          <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" maxLength={1024} required />
        </label>
        <button type="submit" disabled={busy}>
          変更する
        </button>
      </form>
      <h4>端末をなくしたとき</h4>
      <p className="hint">すべての端末のログインを終了します。この端末も再ログインが必要になります。</p>
      <button type="button" className="secondary" disabled={busy} onClick={logoutEverywhere}>
        すべての端末からログアウト
      </button>
      {message && (
        <p className={message.error ? 'status error' : 'status'} role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
    </div>
  );
}

/**
 * The member's own login e-mail (2026-12-01): the new address and the password, then the code sent to that address.
 * Its own messages stay beside it, so a mistake here is not mixed up with the other forms of the panel.
 */
function OwnLoginEmail({ current, onChanged }: { current: string | null; onChanged: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState<{ id: string; email: string; until: number } | null>(null);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      setMessage({ text: toFailure(err).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const to = email.trim();
      const answer = await api<OwnEmailCodeResponse>('POST', '/api/auth/login-email/code', { email: to, password });
      setPassword('');
      setCode('');
      setPending({ id: answer.challengeId, email: to, until: Date.now() + answer.expiresInSeconds * 1000 });
    });
  };

  const confirm = (e: FormEvent) => {
    e.preventDefault();
    if (!pending) return;
    void run(async () => {
      const answer = await api<{ loginEmail: string }>('POST', '/api/auth/login-email/confirm', { challengeId: pending.id, code: code.trim() });
      setPending(null);
      setEmail('');
      setCode('');
      setMessage({ text: `ログイン用のメールアドレスを ${answer.loginEmail} にしました。前のアドレスで入っていたほかの端末はログアウトします。`, error: false });
      onChanged();
    });
  };

  const until = pending ? new Date(pending.until).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';

  return (
    <div className="own-login-email" data-testid="own-login-email">
      {!pending ? (
        <form onSubmit={send} className="account-form">
          <h4>ログイン用メール</h4>
          <p className="hint">
            {current ? `いまのアドレス：${current}。` : 'まだ登録していません。'}
            このアドレスに届くコード、またはこのアドレスとパスワードでもログインできます（Discord が止まっているときの予備）。変えると、新しいアドレスに確認コードを送ります。
          </p>
          <label>
            {current ? '新しいメールアドレス' : 'メールアドレス'}
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" inputMode="email" autoCapitalize="none" maxLength={254} required />
          </label>
          <label>
            パスワード（確認のため）
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? '送っています…' : '確認コードを送る'}
          </button>
        </form>
      ) : (
        <form onSubmit={confirm} className="account-form">
          <h4>ログイン用メール</h4>
          <p className="status" role="status">
            {pending.email} に確認コードを送りました。メールに書かれた 8 桁を {until} までに入れると、このアドレスに変わります。
          </p>
          <label>
            確認コード（8 桁）
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={16} required />
          </label>
          <button type="submit" disabled={busy}>
            変更する
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setPending(null);
              setMessage(null);
            }}
          >
            やめる
          </button>
        </form>
      )}
      {message && (
        <p className={message.error ? 'status error' : 'status ok'} role={message.error ? 'alert' : 'status'} data-testid="own-login-email-message">
          {message.text}
        </p>
      )}
    </div>
  );
}
