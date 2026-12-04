import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定の説明 (2026-12-04): a ? beside each item of the list opens what the part is for, and a 「欄の意味」 above a list
// of grants opens the meaning of its ticks. Opened by a tap or a key, never a hover; the link keeps its name and the
// screen does not move to the part. All data is synthetic.

const people = [
  { id: 'iy-000001', displayName: '合成 委員長', roleLabel: '総務部' },
  { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '企画部' },
];

function grants(box: { id: string; name: string; address: string }) {
  return {
    people,
    mailboxes: [box],
    grants: [],
    sendGrants: [],
    reviewGrants: [],
    approvalRequired: [],
    sendable: [box.id],
    departments: ['企画部', '総務部'],
    departmentGrants: [],
    ingest: { messages: 1, latestStoredAt: '2026-11-06T00:00:00Z', sources: {} },
  };
}

async function open(page: Page, hash: string) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (route.request().method() !== 'GET') return respond({ error: 'not_found' }, 404);
    switch (path) {
      case '/api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000001', displayName: '合成 委員長', roleLabel: '総務部', canManageAccess: true },
          account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
        });
      case '/api/mail/status':
        return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 0 });
      case '/api/line/accounts':
        return respond([{ id: 'oa', name: '合成 公式LINE', kind: 'official_account', access: 'edit', canReply: true, sending: 'line', conversationCount: 0, unhandledCount: 0 }]);
      case '/api/auth/cards':
        return respond({ cards: [], devices: [], deviceRegistered: false, people: [] });
      case '/api/mail/admin/access':
        return respond(grants({ id: 'contact', name: '問い合わせ', address: 'contact@committee.example' }));
      case '/api/line/admin/access':
        return respond({ ...grants({ id: 'oa', name: '合成 公式LINE', address: '@synthetic' }), reviewGrants: undefined, approvalRequired: undefined });
      case '/api/rental/admin/access':
        return respond({ revision: 0, allMembersAdmin: false, people: people.map((p) => ({ ...p, storedPermissions: [], effectivePermissions: [], effectiveAdmin: false })), history: [] });
      case '/api/rental/admin/switch':
        return respond({ enabled: true, loaned: 0, review: 0, history: [] });
      case '/api/auth/admin/managers':
        return respond({
          canEdit: true,
          version: 1,
          people: people.map((p, i) => ({ account: p.id, name: p.displayName, studentId: null, departments: [p.roleLabel], status: 'active', role: i === 0 ? 'master' : 'none', byConfig: false, self: i === 0 })),
          history: [],
        });
      case '/api/payments/admin/access':
        return respond({ revision: 1, people: people.map((p) => ({ ...p, stored: [], effective: [] })), departments: ['総務部'], departmentGrants: [], history: [] });
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto(hash);
  await expect(page.getByRole('heading', { name: '設定', exact: true, level: 2 })).toBeAttached();
}

const nav = (page: Page) => page.getByRole('navigation', { name: '設定の項目' });
const part = (page: Page, key: string) => page.locator(`.settings-part[data-section="${key}"]`);

test('PC: the ? beside an item opens what it is for, without opening the part', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '/#/settings');
  const help = nav(page).getByRole('button', { name: '「画面の色」の説明' });
  await expect(help).toHaveAttribute('aria-expanded', 'false');
  const text = nav(page).getByText('アプリの色（若葉・ライト・ダーク）を選びます');
  await expect(text).toHaveCount(0);

  await help.click();
  await expect(help).toHaveAttribute('aria-expanded', 'true');
  await expect(text).toBeVisible();
  // The part shown stays the first one, and the link keeps its own name.
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(part(page, 'account')).toBeVisible();
  await expect(nav(page).getByRole('link', { name: '画面の色', exact: true })).toBeVisible();

  // The same button closes it; Enter on the focused button opens it again.
  await help.click();
  await expect(text).toHaveCount(0);
  await help.focus();
  await page.keyboard.press('Enter');
  await expect(text).toBeVisible();
});

test('phone: the ? is a separate target in the row, and the list stays on the screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await open(page, '/#/settings');
  const help = nav(page).getByRole('button', { name: '「メールの権限」の説明' });
  const box = await help.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await help.click();
  await expect(nav(page).getByText('委員会の受信箱ごとに、内部メモを書ける「編集」')).toBeVisible();
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(nav(page)).toBeVisible();
  // No sideways scroll with the text open.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  // The link still opens the part.
  await page.getByTestId('settings-section-mail').click();
  await expect(page).toHaveURL(/#\/settings\/mail$/);
});

test('mail grants: 欄の意味 explains each tick shown, and the 部局 mark', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '/#/settings/mail');
  const mail = part(page, 'mail');
  const terms = mail.getByRole('button', { name: '欄の意味' });
  await expect(terms).toHaveAttribute('aria-expanded', 'false');
  await terms.click();
  await expect(terms).toHaveAttribute('aria-expanded', 'true');
  const list = mail.locator('.terms-help-body dl');
  await expect(list.locator('dt')).toHaveText(['編集', '送信', '校閲', '承認必須']);
  await expect(mail.getByText('「部局」の印は、部局に付けた権限で持っていることを表します')).toBeVisible();

  // The official LINE grants: the same panel, mounted too, with their own ids and no approval.
  await nav(page).getByRole('link', { name: '公式LINE の権限', exact: true }).click();
  const line = part(page, 'line');
  await line.getByRole('button', { name: '欄の意味' }).click();
  await expect(line.locator('.terms-help-body dl dt')).toHaveText(['編集', '送信']);
  const ids = await page.locator('.terms-help-body').evaluateAll((els) => els.map((e) => e.id));
  expect(new Set(ids).size).toBe(ids.length);
});

test('rental, accounting and access managers: the choices of each list are explained', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '/#/settings/rental');
  const rental = part(page, 'rental');
  await rental.getByRole('button', { name: '個別設定の意味' }).click();
  await expect(rental.locator('.terms-help-body dl dt')).toHaveText(['利用なし', '貸出・返却', '発行・台帳変更', '貸出・返却・発行', '物品管理者']);
  await expect(rental.getByText('どちらか一方があれば')).toBeVisible();

  await nav(page).getByRole('link', { name: '会計の権限', exact: true }).click();
  const accounting = part(page, 'accounting');
  await accounting.getByRole('button', { name: '欄の意味' }).click();
  await expect(accounting.locator('.terms-help-body dl dt')).toHaveText(['会計を見る', '請求と入金の確定', '証憑を入れる']);

  await nav(page).getByRole('link', { name: '権限設定者', exact: true }).click();
  const managers = part(page, 'managers');
  await managers.getByRole('button', { name: '役割の意味' }).click();
  await expect(managers.locator('.terms-help-body dl dt')).toHaveText(['なし', '権限設定者', 'マスター管理者']);
});
