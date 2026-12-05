import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › ログインの記録 (access administrators): the last access is shown right of the last sign-in (2026-12-05). The
// server is answered by the test (synthetic data only); the server's own rules are in tests/discord-auth/*.test.ts.

const session = {
  demoAuthentication: false,
  authMode: 'discord',
  user: { id: 'iy-00000001', displayName: '合成 花子', roleLabel: '総務部', canManageAccess: true },
  account: { initialLoginId: 'iy-00000001', studentId: '20000001', temporaryStaff: false, departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: null },
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: false,
};

const account = (n: number, o: { name: string; lastLoginAt: string | null; lastAccessAt: string | null }) => ({
  initialLoginId: `iy-0000000${n}`,
  name: o.name,
  studentId: `2000000${n}`,
  status: 'active',
  lastLoginAt: o.lastLoginAt,
  lastAccessAt: o.lastAccessAt,
  failedSinceLogin: 0,
  failures24h: 0,
  limited: false,
  pendingCode: null,
  sessions: 1,
});

async function serve(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/auth/admin/activity') {
      return route.fulfill({
        json: {
          accounts: [
            account(1, { name: '合成 花子', lastLoginAt: '2026-11-20T01:00:00.000Z', lastAccessAt: '2026-12-05T09:30:00.000Z' }),
            account(2, { name: '合成 太郎', lastLoginAt: null, lastAccessAt: null }),
          ],
          events: [],
          days: 14,
          limits: { accountTriesPer10Min: 5, accountFailuresPerDay: 15, clientFailures: 10, clientWindowMinutes: 15 },
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
}

test('the last access is shown next to the last sign-in', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page);
  await page.goto('/#/settings/login');
  const table = page.getByTestId('login-activity-accounts');
  await expect(table).toBeVisible();
  const headers = await table.locator('thead th').allTextContents();
  expect(headers.indexOf('最後のアクセス')).toBe(headers.indexOf('最後のログイン') + 1);
  const column = headers.indexOf('最後のアクセス');
  const cell = (n: number) => table.locator(`tbody tr[data-account="iy-0000000${n}"] td`).nth(column);
  // Japan time: 2026-12-05 18:30 for the last access, 2026-11-20 10:00 for the sign-in left of it.
  await expect(cell(1)).toHaveText('2026/12/05 18:30');
  await expect(table.locator('tbody tr[data-account="iy-00000001"] td').nth(column - 1)).toHaveText('2026/11/20 10:00');
  await expect(cell(2)).toHaveText('—');
  await expect(page.getByTestId('login-activity')).toContainText('最後のアクセスは');
});
