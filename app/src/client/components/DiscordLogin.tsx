import { useEffect, useState, type FormEvent } from 'react';
import type { DiscordSessionResponse, EmailCodeResponse } from '../../shared/api';
import { looksLikeEmail, normalizeLoginEmail } from '../../shared/login-email';

/** The server sends an account at most one code mail a minute: asking again sooner would only replace the code. */
const RESEND_GAP_MS = 60_000;
import { api, toFailure } from '../api';
import { CardReaderLogin } from './CardLogin';

/**
 * Sign-in with the student ID and password, and first registration with the code that the Bot sends by
 * Discord DM after `/register`. The registration form opens at /register (the link in that DM).
 * Login by e-mail (2026-11-30, when the server has it on): the login ID field takes the registered address too, and
 * a code sent to that address signs in when Discord or the Bot cannot be used.
 */
export function DiscordLogin({ session, onLoggedIn }: { session: DiscordSessionResponse; onLoggedIn: () => void }) {
  const emailLogin = session.emailLogin === true;
  const [mode, setMode] = useState<'login' | 'register' | 'email'>(window.location.pathname === '/register' ? 'register' : 'login');
  const [discordDown, setDiscordDown] = useState(false);
  const [loginId, setLoginId] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [initialLoginId, setInitialLoginId] = useState('');
  const [code, setCode] = useState('');
  const [studentId, setStudentId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { minLength, maxLength } = session.passwordPolicy;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setDiscordDown(false);
    try {
      await action();
    } catch (err) {
      const failure = toFailure(err);
      setError(failure.message);
      // The Bot host did not answer: the student ID cannot sign in now, the registered address can.
      if (failure.status === 503) setDiscordDown(true);
    } finally {
      setBusy(false);
    }
  }

  const switchTo = (next: 'login' | 'register' | 'email') => {
    setError(null);
    setDiscordDown(false);
    setMode(next);
  };

  const done = () => {
    setPassword('');
    setConfirmation('');
    if (window.location.pathname === '/register' || window.location.pathname === '/login') window.history.replaceState(null, '', '/');
    onLoggedIn();
  };

  const submitLogin = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/login', { loginId: loginId.trim(), password });
      done();
    });
  };

  const length = [...password].length;
  const passwordProblem = length > 0 && length < minLength ? `パスワードは ${minLength} 文字以上にしてください。` : length > maxLength ? `パスワードは ${maxLength} 文字以内にしてください。` : null;
  const mismatch = confirmation.length > 0 && confirmation !== password;
  const submitRegister = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/register', { initialLoginId: initialLoginId.trim().toLowerCase(), code: code.trim(), studentId: studentId.trim(), password });
      done();
    });
  };

  if (mode === 'email') return <EmailCodeLogin initialEmail={looksLikeEmail(loginId) ? loginId.trim() : ''} onBack={() => switchTo('login')} onLoggedIn={done} />;

  return (
    <main className="login account-login" data-testid="discord-login">
      {mode === 'login' && <CardReaderLogin onLoggedIn={onLoggedIn} />}
      {mode === 'login' ? (
        <form className="account-form" onSubmit={submitLogin}>
          <h2>ログイン</h2>
          <p className="hint">
            医薬祭アカウントの{emailLogin ? '学籍番号（またはログイン用のメールアドレス）' : '学籍番号'}とパスワードを入力してください。この端末では {session.sessionDays} 日間ログインしたままになります。
          </p>
          <label>
            {emailLogin ? '学籍番号またはメールアドレス' : '学籍番号'}
            <input
              value={loginId}
              onChange={(e) => setLoginId(e.target.value)}
              autoComplete="username"
              inputMode={emailLogin ? 'email' : 'text'}
              autoCapitalize={emailLogin ? 'none' : 'characters'}
              required
              maxLength={emailLogin ? 254 : 64}
            />
          </label>
          <label>
            パスワード
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required maxLength={1024} />
          </label>
          <button type="submit" disabled={busy}>
            ログイン
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
              {discordDown && emailLogin && ' Discord とつながらないあいだは、学籍番号の代わりにメールアドレスで入るか、下の「メールでログイン」を使ってください。'}
            </p>
          )}
          {emailLogin && (
            <>
              <button type="button" className="secondary" onClick={() => switchTo('email')} data-testid="email-login-open">
                メールでログイン
              </button>
              <p className="hint">Discord や Bot が止まっていて入れないときは、ログイン用に登録したメールアドレスに届くコードで入れます（アドレスは、ログインしてから 設定 › アカウント で登録できます。委員会の権限管理者が名簿から登録することもあります）。</p>
            </>
          )}
          <p className="hint">
            はじめて使うとき・パスワードを忘れたときは、医薬祭の Discord サーバーで <code>/register</code> を実行してください。Bot から届く DM のログインID（iy- で始まる番号）と登録コードで、下の初回登録（再設定）をします。
          </p>
          <button type="button" className="secondary" onClick={() => switchTo('register')}>
            初回登録へ
          </button>
        </form>
      ) : (
        <form className="account-form" onSubmit={submitRegister}>
          <h2>初回登録</h2>
          <p className="hint">
            Bot から届いた DM のログインIDと登録コードを入力し、学籍番号とパスワードを決めます。<code>/register</code> で届くコードは 5 分、委員会が一斉に送ったコードは DM に書かれた期限まで使えます。
          </p>
          <label>
            ログインID（DM に書かれた iy- で始まる番号）
            <input value={initialLoginId} onChange={(e) => setInitialLoginId(e.target.value)} placeholder="iy-00000000" autoComplete="off" required maxLength={16} />
          </label>
          <label>
            登録コード（8 桁）
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required maxLength={16} />
          </label>
          <label>
            学籍番号（次回からのログインID）
            <input value={studentId} onChange={(e) => setStudentId(e.target.value)} autoComplete="username" autoCapitalize="characters" maxLength={32} placeholder="登録済みの人・委員会の名簿にある人は空欄でも可" />
          </label>
          <label>
            パスワード（{minLength}〜{maxLength} 文字）
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required maxLength={1024} />
          </label>
          <label>
            パスワード（確認）
            <input type="password" value={confirmation} onChange={(e) => setConfirmation(e.target.value)} autoComplete="new-password" required maxLength={1024} />
          </label>
          {(passwordProblem || mismatch) && <p className="status error">{passwordProblem ?? 'パスワードが一致しません。'}</p>}
          <button type="submit" disabled={busy || !!passwordProblem || mismatch || confirmation.length === 0}>
            登録してログイン
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="secondary" onClick={() => switchTo('login')}>
            ログインへ戻る
          </button>
        </form>
      )}
    </main>
  );
}

/**
 * Sign-in by a code sent to the login e-mail: the address, then the code from the mail, in this browser. The server
 * answers the same whether or not the address is registered, so the screen says where the code goes only if it is.
 */
function EmailCodeLogin({ initialEmail, onBack, onLoggedIn }: { initialEmail: string; onBack: () => void; onLoggedIn: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [challenge, setChallenge] = useState<{ id: string; email: string; until: number } | null>(null);
  // The last code asked for. Within a minute the server sends no new mail, and a new request would end the code already
  // on its way (the browser keeps one request): the screen goes back to that code instead.
  const [last, setLast] = useState<{ id: string; email: string; at: number; until: number } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const wait = last ? Math.max(0, Math.ceil((last.at + RESEND_GAP_MS - now) / 1000)) : 0;
  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1000);
    return () => window.clearTimeout(timer);
  }, [wait, now]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  const send = (e?: FormEvent) => {
    e?.preventDefault();
    const sentTo = email.trim();
    const same = last && normalizeLoginEmail(sentTo) !== null && normalizeLoginEmail(sentTo) === normalizeLoginEmail(last.email);
    if (same && Date.now() - last.at < RESEND_GAP_MS && last.until > Date.now()) {
      setError(null);
      setChallenge({ id: last.id, email: last.email, until: last.until });
      return;
    }
    void run(async () => {
      const answer = await api<EmailCodeResponse>('POST', '/api/auth/email/code', { email: sentTo });
      const at = Date.now();
      const until = at + answer.expiresInSeconds * 1000;
      setLast({ id: answer.challengeId, email: sentTo, at, until });
      setNow(at);
      setChallenge({ id: answer.challengeId, email: sentTo, until });
      setCode('');
    });
  };

  const verify = (e: FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    void run(async () => {
      await api('POST', '/api/auth/email/login', { challengeId: challenge.id, code: code.trim() });
      onLoggedIn();
    });
  };

  const until = challenge ? new Date(challenge.until).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';

  return (
    <main className="login account-login" data-testid="discord-login">
      {!challenge ? (
        <form className="account-form" onSubmit={send} data-testid="email-login">
          <h2>メールでログイン</h2>
          <p className="hint">ログイン用に登録したメールアドレスを入れると、そのアドレスにログインコード（8 桁）を送ります。Discord が使えないときも入れます。</p>
          <label>
            メールアドレス
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" inputMode="email" autoCapitalize="none" required maxLength={254} />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? '送っています…' : 'コードを送る'}
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <p className="hint">アドレスが登録されていないときは、何も届きません。登録は、ログインしてから 設定 › アカウント で行うか、委員会の権限管理者に頼んでください。</p>
          <button type="button" className="secondary" onClick={onBack}>
            ログインへ戻る
          </button>
        </form>
      ) : (
        <form className="account-form" onSubmit={verify} data-testid="email-login-code">
          <h2>コードの入力</h2>
          <p className="status" role="status">
            {challenge.email} が登録済みのアドレスなら、ログインコードを送りました。メールに書かれた 8 桁を、{until} までにこの画面で入れてください。
          </p>
          <label>
            ログインコード（8 桁）
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required maxLength={16} />
          </label>
          <button type="submit" disabled={busy}>
            ログイン
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <p className="hint">届かないときは、迷惑メールのフォルダも見てください。送り直せるのは 1 分ごと、1 時間に 5 回までです。送り直すと、前のコードは使えなくなります。</p>
          <button type="button" className="secondary" disabled={busy || wait > 0} onClick={() => send()}>
            {wait > 0 ? `コードを送り直す（あと ${wait} 秒）` : 'コードを送り直す'}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setChallenge(null);
              setError(null);
            }}
          >
            アドレスを入れ直す
          </button>
        </form>
      )}
    </main>
  );
}
