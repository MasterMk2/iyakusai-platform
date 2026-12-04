import type { Page, Route } from '@playwright/test';
import type { PushMetaResponse } from '../../src/shared/push.js';
import { expect, test } from './fixtures.js';

// 設定 › 通知 (2026-12-04) with the server's answers stood in (a Discord sign-in; synthetic data). Listed only when the
// server says notifications are on; this device's state and its one main button; the kinds saved as soon as a box
// changes; the devices with why one failed, and removing one. A browser here cannot reach a push service, so turning
// notifications on ends in the message for a device that cannot have them. Headless Chromium always reports the
// permission as 'denied', so the tests stand in for the browser's answer (permission).
test.use({ serviceWorkers: 'allow' });

const META: PushMetaResponse = {
  enabled: true,
  publicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  kinds: ['mail_approval', 'line', 'bulletin'],
  prefs: { mail_approval: true, line: true, bulletin: true },
  devices: [
    { id: 'ps_0000000000000001', label: 'iPhone・ホーム画面のアプリ', createdAt: '2026-12-01T03:00:00.000Z', lastSuccessAt: '2026-12-03T03:00:00.000Z', lastFailureAt: null, lastFailure: null },
    { id: 'ps_0000000000000002', label: 'Windows・Edge', createdAt: '2026-12-02T03:00:00.000Z', lastSuccessAt: null, lastFailureAt: '2026-12-03T03:00:00.000Z', lastFailure: '通知サービスが混み合っていました' },
  ],
};

async function open(page: Page, meta: PushMetaResponse | null, permission: NotificationPermission | null = 'default') {
  if (permission) {
    await page.addInitScript((answer) => {
      Object.defineProperty(Notification, 'permission', { get: () => answer });
      Notification.requestPermission = async () => 'granted';
    }, permission);
  }
  const writes: { method: string; path: string; body: unknown }[] = [];
  let current = meta;
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (request.method() !== 'GET') {
      writes.push({ method: request.method(), path, body: request.postDataJSON() as unknown });
      if (path === '/api/push/prefs' && current) {
        current = { ...current, prefs: (request.postDataJSON() as { prefs: PushMetaResponse['prefs'] }).prefs };
        return respond(current);
      }
      if (path.startsWith('/api/push/subscriptions/ps_') && current) {
        current = { ...current, devices: current.devices.filter((d) => !path.endsWith(d.id)) };
        return respond(current);
      }
      return respond({ error: 'not_found' }, 404);
    }
    switch (path) {
      case '/api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '企画部', canManageAccess: false },
          account: { initialLoginId: 'iy-000002', studentId: '21000002', departments: ['企画部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
        });
      case '/api/push/meta':
        return current ? respond(current) : respond({ error: 'not_found' }, 404);
      case '/api/auth/cards':
        return respond({ cards: [], devices: [], deviceRegistered: false, people: [] });
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto('/#/settings/notifications');
  await expect(page.getByRole('heading', { name: '設定', exact: true, level: 2 })).toBeAttached();
  return writes;
}

const nav = (page: Page) => page.getByRole('navigation', { name: '設定の項目' });

test('a server with notifications lists 通知; this device starts off with one button, and the kinds and devices show', async ({ page }) => {
  await open(page, META);
  await expect(nav(page).getByRole('link', { name: '通知' })).toBeVisible();
  const panel = page.getByTestId('push-settings');
  await expect(panel.getByRole('heading', { name: '通知', level: 3 })).toBeVisible();
  await expect(panel.getByTestId('push-device-state')).toHaveText('この端末にはまだ通知が届きません。');
  await expect(panel.getByRole('button', { name: 'この端末で通知を受け取る' })).toBeVisible();
  for (const label of ['メールの承認依頼・結果', '公式LINE の新着', '掲示板の新しいお知らせ']) await expect(panel.getByRole('checkbox', { name: new RegExp(label) })).toBeChecked();
  const rows = panel.getByTestId('push-device-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('届きませんでした（通知サービスが混み合っていました）');
  await expect(panel.getByTestId('push-home')).toBeVisible();
});

test('a box saves at once for every device, and a device leaves the list', async ({ page }) => {
  const writes = await open(page, META);
  const panel = page.getByTestId('push-settings');
  await panel.getByRole('checkbox', { name: /公式LINE の新着/ }).uncheck();
  await expect(panel.getByTestId('push-kinds-message')).toHaveText('「公式LINE の新着」を届けないようにしました。');
  await expect(panel.getByRole('checkbox', { name: /公式LINE の新着/ })).not.toBeChecked();
  expect(writes).toContainEqual({ method: 'PUT', path: '/api/push/prefs', body: { prefs: { mail_approval: true, line: false, bulletin: true } } });

  await panel.getByRole('button', { name: /Windows・Edge.*を外す/ }).click();
  await expect(panel.getByTestId('push-device-row')).toHaveCount(1);
  expect(writes.map((w) => `${w.method} ${w.path}`)).toContain('DELETE /api/push/subscriptions/ps_0000000000000002');
});

test('turning on in a browser that cannot reach a push service says so and keeps the button', async ({ page }) => {
  await open(page, META);
  const panel = page.getByTestId('push-settings');
  await panel.getByRole('button', { name: 'この端末で通知を受け取る' }).click();
  await expect(panel.getByTestId('push-message')).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByTestId('push-message')).toHaveAttribute('role', 'alert');
  await expect(panel.getByRole('button', { name: 'この端末で通知を受け取る' })).toBeEnabled();
});

test('a browser that blocks the app’s notifications says how to allow them, without the button', async ({ page }) => {
  await open(page, META, null);
  const panel = page.getByTestId('push-settings');
  await expect(panel.getByTestId('push-device-state')).toContainText('「ブロック」になっています');
  await expect(panel.getByRole('button', { name: 'この端末で通知を受け取る' })).toHaveCount(0);
});

test('a server without notifications does not list 通知, and its address opens the account', async ({ page }) => {
  await open(page, { ...META, enabled: false, publicKey: null, kinds: [], devices: [] });
  await expect(nav(page).getByRole('link', { name: 'アカウント' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: '通知' })).toHaveCount(0);
  await expect(page.getByTestId('push-settings')).toHaveCount(0);
});

test('on a phone 375px wide the part fits without a sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await open(page, META);
  await expect(page.getByTestId('push-settings')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const button = page.getByRole('button', { name: 'この端末で通知を受け取る' });
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(40);
});
