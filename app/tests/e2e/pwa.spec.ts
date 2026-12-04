import { expect, test } from './fixtures.js';

// The installable web app (2026-12-04): the manifest and its icons are served, the page registers the app's one
// service worker, and once it is in place the page still opens without a connection. The other browser tests block
// service workers (playwright.config.ts); this file allows them.
test.use({ serviceWorkers: 'allow' });

test('the manifest and its icons are served from the root', async ({ request }) => {
  const manifest = await request.get('/manifest.webmanifest');
  expect(manifest.status()).toBe(200);
  const body = (await manifest.json()) as { id: string; icons: { src: string }[] };
  expect(body.id).toBe('/');
  for (const icon of [...body.icons.map((i) => i.src), '/icons/apple-touch-icon.png']) {
    const response = await request.get(icon);
    expect(response.status(), icon).toBe(200);
    expect(response.headers()['content-type'], icon).toContain('image/png');
  }
  const worker = await request.get('/sw.js');
  expect(worker.headers()['service-worker-allowed']).toBe('/');
  expect(worker.headers()['cache-control']).toBe('no-cache');
});

test('the page registers the app worker and opens without a connection once it is in place', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  const scriptURL = await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL ?? '');
  expect(new URL(scriptURL).pathname).toBe('/sw.js');
  // The first load was not controlled; the next one is, and keeps the page and its built files.
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? '')).toContain('/sw.js');
  await expect(page.locator('#root')).not.toBeEmpty();

  await context.setOffline(true);
  await page.reload();
  await expect(page).toHaveTitle('医薬祭 委員会アプリ');
  await expect(page.locator('#root')).not.toBeEmpty();
  await context.setOffline(false);
});
