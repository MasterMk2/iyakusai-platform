// Push notifications on this device (2026-12-04): whether the browser can have them, turning them on and off, and
// keeping a device someone else turned on from receiving that person's notices. The server side is src/server/push/.
import type { PushCheckResponse, PushMetaResponse } from '../shared/push';
import { api } from './api';

export type DeviceSupport = 'ok' | 'ios-browser' | 'unsupported';

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** iPhone and iPad have notifications only in the app added to the home screen (iOS 16.4 and later). */
export function deviceSupport(): DeviceSupport {
  if (isIos() && !isStandalone()) return 'ios-browser';
  return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window ? 'ok' : 'unsupported';
}

/** What the list of devices calls this one (例：iPhone・ホーム画面のアプリ, Windows・Edge). Never an ID. */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua) ? 'iPhone' : isIos() ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : 'この端末';
  if (isStandalone()) return `${device}・ホーム画面のアプリ`;
  const browser = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'ブラウザ';
  return `${device}・${browser}`;
}

/** The browser said no (or the person closed the question). */
export class PushRefused extends Error {}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function sameKey(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options.applicationServerKey;
  if (!key) return false;
  const mine = new Uint8Array(key);
  const theirs = keyBytes(publicKey);
  return mine.length === theirs.length && mine.every((b, i) => b === theirs[i]);
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  return registration ? registration.pushManager.getSubscription() : null;
}

/** Asks the browser (it shows its question only after a press) and adds this device for the signed-in person. */
export async function subscribeThisDevice(publicKey: string): Promise<PushMetaResponse> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new PushRefused(permission);
  await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  // The worker normally becomes ready in a moment; one that never installs would leave the button waiting.
  const registration = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => setTimeout(() => reject(new DOMException('service worker not ready', 'TimeoutError')), 15_000)),
  ]);
  let subscription = await registration.pushManager.getSubscription();
  // One made with another server key cannot be used.
  if (subscription && !sameKey(subscription, publicKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  const keys = subscription.toJSON().keys ?? {};
  return api<PushMetaResponse>('POST', '/api/push/subscriptions', { endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh ?? '', auth: keys.auth ?? '' }, label: deviceLabel() });
}

/** 「この端末の通知を止める」: off the server's list first, then out of the browser. */
export async function unsubscribeThisDevice(): Promise<PushMetaResponse | null> {
  const subscription = await currentSubscription();
  if (!subscription) return null;
  const meta = await api<PushMetaResponse>('POST', '/api/push/subscriptions/remove', { endpoint: subscription.endpoint });
  await subscription.unsubscribe().catch(() => false);
  return meta;
}

/** Signing out: this device stops receiving the person's notices. Never holds up the sign-out. */
export async function forgetThisDevice(): Promise<void> {
  try {
    await Promise.race([unsubscribeThisDevice(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    // Signed out all the same; the next person's sign-in checks the device (checkThisDevice).
  }
}

/**
 * The person's other devices stop receiving their notifications (a new password, 「すべての端末からログアウト」): this
 * device keeps its own while it stays signed in. A server without notifications answers 404; nothing to stop then.
 */
export async function stopOtherDevices(): Promise<void> {
  try {
    const subscription = await currentSubscription();
    await api('POST', '/api/push/subscriptions/remove-all', subscription ? { keep: subscription.endpoint } : {});
  } catch {
    // Signed in or out all the same.
  }
}

/** A member signed in: a subscription on this device that is not theirs (or that the server lost) stops here. */
export async function checkThisDevice(): Promise<void> {
  try {
    const subscription = await currentSubscription();
    if (!subscription) return;
    const answer = await api<PushCheckResponse>('POST', '/api/push/subscriptions/check', { endpoint: subscription.endpoint });
    if (!answer.mine) await subscription.unsubscribe();
  } catch {
    // A server without notifications (404) or no connection: leave the device as it is.
  }
}
