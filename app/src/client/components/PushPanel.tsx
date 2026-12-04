import { useCallback, useEffect, useState } from 'react';
import { PUSH_KIND_TEXT, type PushCheckResponse, type PushKind, type PushMetaResponse, type PushTestResponse } from '../../shared/push';
import { api, fmtDate, toFailure } from '../api';
import { currentSubscription, deviceSupport, isStandalone, PushRefused, subscribeThisDevice, unsubscribeThisDevice } from '../push';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './push.css';

// 設定 › 通知 (2026-12-04): a member turns notifications on for the device they are on (the browser asks once), chooses
// the kinds for all their devices, sends themselves a test and removes devices. The notification shows the kind and the
// subject only. A server without push.json (or a person who may not have notifications) answers enabled: false: the
// part leaves the list.

const META = '/api/push/meta';

type Message = { text: string; error: boolean } | null;

export function PushPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      return await api<PushMetaResponse>('GET', META, undefined, signal);
    } catch (error) {
      if (toFailure(error).status === 404) return null;
      throw error;
    }
  }, []);
  const loader = useLoader(load);
  const [latest, setLatest] = useState<PushMetaResponse | null>(null);
  const data = latest ?? loader.data;
  const absent = !loader.loading && !loader.error && (!data || !data.enabled);
  useEffect(() => {
    if (!loader.loading) onAvailable?.(!absent);
  }, [loader.loading, absent, onAvailable]);
  if (absent) return null;

  return (
    <section className="admin push-settings" aria-labelledby="push-title" data-testid="push-settings">
      <h3 id="push-title">通知</h3>
      <p className="hint">メールの承認依頼・公式LINE の新着・掲示板のお知らせを、この端末に通知で知らせます。通知に出るのは種類と件名（公式LINE は会話の名前）だけで、本文は出ません。押すとアプリのその画面が開きます。</p>
      <LoadStatus loader={loader} what="通知の設定" compact />
      {data && data.enabled && (
        <>
          <ThisDevice meta={data} onChanged={setLatest} />
          <Kinds meta={data} onChanged={setLatest} />
          <Devices meta={data} onChanged={setLatest} />
          <HomeScreen />
        </>
      )}
    </section>
  );
}

/** This device: on or off, and why it cannot be turned on. The main control of the part. */
function ThisDevice({ meta, onChanged }: { meta: PushMetaResponse; onChanged: (next: PushMetaResponse) => void }) {
  const support = deviceSupport();
  // Whether this browser has a subscription that is on the person's list (null: not known yet).
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  // Asked again when the list changes (a device removed below may be this one).
  const deviceIds = meta.devices.map((d) => d.id).join(',');
  useEffect(() => {
    let live = true;
    void (async () => {
      const subscription = support === 'ok' ? await currentSubscription() : null;
      if (!subscription) return false;
      const answer = await api<PushCheckResponse>('POST', '/api/push/subscriptions/check', { endpoint: subscription.endpoint });
      if (!answer.mine) await subscription.unsubscribe().catch(() => false);
      return answer.mine;
    })()
      .then((mine) => live && setOn(mine))
      .catch(() => live && setOn(false));
    return () => {
      live = false;
    };
  }, [deviceIds, support]);
  const denied = support === 'ok' && Notification.permission === 'denied';

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await run();
    } catch (error) {
      setMessage({
        text:
          error instanceof PushRefused
            ? 'ブラウザが通知を許可しませんでした。許可するには、ブラウザのサイトの設定でこのアプリの通知を「許可」にしてから、もう一度押してください。'
            : error instanceof DOMException
              ? 'この端末では通知を受け取れませんでした。ブラウザを最新にしてからもう一度お試しください。'
              : toFailure(error).message,
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }
  const turnOn = () =>
    act(async () => {
      onChanged(await subscribeThisDevice(meta.publicKey ?? ''));
      setOn(true);
      setMessage({ text: 'この端末で通知を受け取ります。「テスト通知を送る」で届くか確かめられます。', error: false });
    });
  const turnOff = () =>
    act(async () => {
      const next = await unsubscribeThisDevice();
      if (next) onChanged(next);
      setOn(false);
      setMessage({ text: 'この端末の通知を止めました。', error: false });
    });
  const test = () =>
    act(async () => {
      const result = await api<PushTestResponse>('POST', '/api/push/test', {});
      setMessage(
        result.sent > 0
          ? { text: `テスト通知を ${result.sent} 台に送りました${result.failed > 0 ? `（${result.failed} 台には届きませんでした。下の一覧で理由を確かめてください）` : ''}。届かないときは、端末の通知の設定を確かめてください。`, error: false }
          : { text: 'テスト通知を届けられませんでした。下の一覧で理由を確かめてください。', error: true },
      );
      onChanged(await api<PushMetaResponse>('GET', META));
    });

  return (
    <div className="push-device" data-testid="push-device">
      <h4>この端末</h4>
      {support === 'ios-browser' ? (
        <p className="status info" data-testid="push-device-state">
          iPhone・iPad では、ホーム画面に追加したアプリで通知を受け取れます。下の「ホーム画面に追加」のとおりに追加し、追加したアイコンから開いて、ここでもう一度設定してください。
        </p>
      ) : support === 'unsupported' ? (
        <p className="status info" data-testid="push-device-state">
          このブラウザは通知に対応していません。Chrome・Edge・Safari・Firefox の新しい版でお試しください。
        </p>
      ) : denied ? (
        <p className="status warning" data-testid="push-device-state">
          このブラウザでは、このアプリの通知が「ブロック」になっています。ブラウザのサイトの設定で「許可」に変えてから、この画面を開き直してください。
        </p>
      ) : on === null ? (
        <p className="hint">確かめています…</p>
      ) : (
        <>
          <p className={`status ${on ? 'ok' : 'info'}`} data-testid="push-device-state">
            {on ? 'この端末に通知が届きます。' : 'この端末にはまだ通知が届きません。'}
          </p>
          <div className="push-actions">
            {on ? (
              <>
                <button type="button" disabled={busy} onClick={() => void test()} data-testid="push-test">
                  {busy ? '送っています…' : 'テスト通知を送る'}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void turnOff()} data-testid="push-off">
                  この端末の通知を止める
                </button>
              </>
            ) : (
              <button type="button" disabled={busy} onClick={() => void turnOn()} data-testid="push-on">
                {busy ? '設定しています…' : 'この端末で通知を受け取る'}
              </button>
            )}
          </div>
          {!on && <p className="hint">押すとブラウザが通知の許可を聞きます。「許可」を選んでください。</p>}
        </>
      )}
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'} data-testid="push-message">
          {message.text}
        </p>
      )}
    </div>
  );
}

/** The kinds, for all of the person's devices. Saved as soon as a box changes. */
function Kinds({ meta, onChanged }: { meta: PushMetaResponse; onChanged: (next: PushMetaResponse) => void }) {
  // The box shows the new choice while it is saved, and goes back if the save fails.
  const [saving, setSaving] = useState<{ kind: PushKind; value: boolean } | null>(null);
  const [message, setMessage] = useState<Message>(null);
  if (meta.kinds.length === 0) return null;

  async function change(kind: PushKind, value: boolean) {
    setSaving({ kind, value });
    setMessage(null);
    try {
      onChanged(await api<PushMetaResponse>('PUT', '/api/push/prefs', { prefs: { ...meta.prefs, [kind]: value } }));
      setMessage({ text: `「${PUSH_KIND_TEXT[kind].label}」を${value ? '届ける' : '届けない'}ようにしました。`, error: false });
    } catch (error) {
      setMessage({ text: `保存できませんでした。${toFailure(error).message}`, error: true });
    } finally {
      setSaving(null);
    }
  }

  return (
    <fieldset className="push-kinds" data-testid="push-kinds">
      <legend>届けるもの（自分のすべての端末で共通）</legend>
      {meta.kinds.map((kind) => (
        <label key={kind} className="push-kind">
          <input
            type="checkbox"
            checked={saving?.kind === kind ? saving.value : meta.prefs[kind]}
            disabled={saving !== null}
            onChange={(event) => void change(kind, event.target.checked)}
            data-testid={`push-kind-${kind}`}
          />
          <span>
            <strong>{PUSH_KIND_TEXT[kind].label}</strong>
            <small>{PUSH_KIND_TEXT[kind].hint}</small>
          </span>
        </label>
      ))}
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'} data-testid="push-kinds-message">
          {message.text}
        </p>
      )}
    </fieldset>
  );
}

/** The person's devices: where the notifications go, the last one that reached it or why it did not. */
function Devices({ meta, onChanged }: { meta: PushMetaResponse; onChanged: (next: PushMetaResponse) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(id: string) {
    setBusy(id);
    setError(null);
    try {
      onChanged(await api<PushMetaResponse>('DELETE', `/api/push/subscriptions/${encodeURIComponent(id)}`));
    } catch (failure) {
      setError(toFailure(failure).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="push-devices" data-testid="push-devices">
      <h4>通知を受け取る端末（{meta.devices.length} 台）</h4>
      {meta.devices.length === 0 ? (
        <p className="hint">まだありません。通知を受け取りたい端末でこの画面を開き、「この端末で通知を受け取る」を押してください。</p>
      ) : (
        <ul>
          {meta.devices.map((device) => (
            <li key={device.id} data-testid="push-device-row">
              <span className="push-device-name">
                <strong>{device.label}</strong>
                <small>
                  {fmtDate(device.createdAt)} に追加
                  {device.lastFailure ? (
                    <span className="push-device-failure">・届きませんでした（{device.lastFailure}）</span>
                  ) : device.lastSuccessAt ? (
                    `・最後に届けた日時 ${fmtDate(device.lastSuccessAt)}`
                  ) : (
                    ''
                  )}
                </small>
              </span>
              <button type="button" className="secondary" disabled={busy !== null} onClick={() => void remove(device.id)} aria-label={`${device.label}（${fmtDate(device.createdAt)} に追加）を外す`}>
                {busy === device.id ? '外しています…' : '外す'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** How to put the app on the home screen: needed for notifications on iPhone, and handy everywhere. */
function HomeScreen() {
  if (isStandalone()) return null;
  return (
    <details className="push-home" data-testid="push-home">
      <summary>ホーム画面に追加</summary>
      <ul>
        <li>
          <strong>iPhone・iPad</strong>：Safari でこのアプリを開き、共有ボタン（四角から上向きの矢印）→「ホーム画面に追加」→「追加」。
        </li>
        <li>
          <strong>Android</strong>：Chrome でこのアプリを開き、右上の「︙」→「ホーム画面に追加」または「アプリをインストール」。
        </li>
        <li>
          <strong>PC</strong>：Chrome・Edge のアドレス欄の右にある「インストール」のアイコン、またはメニューの「アプリをインストール」。
        </li>
      </ul>
      <p className="hint">追加したアイコンから開くと、アドレス欄の無い画面で開きます。ログインはブラウザとは別になることがあります。</p>
    </details>
  );
}
