import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The app's one service worker (src/pwa/sw.js, 2026-12-04), run against a small stand-in for the browser's caches and
// network: which requests it answers, what it keeps, and what it falls back to. The browser itself is covered by
// tests/e2e/pwa.spec.ts.
const ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const ORIGIN = 'https://app.example.test';
const WORKER = read('src/pwa/sw.js');
const RENTAL_CACHE = /const CACHE = '([^']+)'/.exec(WORKER)![1]!;
const APP_CACHE = /const APP_CACHE = '([^']+)'/.exec(WORKER)![1]!;

type Req = string | { url: string; method?: string; mode?: string };
const urlOf = (req: Req) => new URL(typeof req === 'string' ? req : req.url, ORIGIN).href;

/** A response as the browser hands it to the worker: same-origin ('basic'). */
function page(body: string, status = 200): Response {
  const response = new Response(body, { status, headers: { 'content-type': 'text/html' } });
  Object.defineProperty(response, 'type', { value: 'basic' });
  return response;
}

class FakeCache {
  readonly entries = new Map<string, Response>();
  async match(req: Req) {
    return this.entries.get(urlOf(req))?.clone();
  }
  async put(req: Req, response: Response) {
    this.entries.set(urlOf(req), response);
  }
  async keys() {
    return [...this.entries.keys()].map((url) => ({ url }));
  }
  async delete(req: Req) {
    return this.entries.delete(urlOf(req));
  }
  async addAll(list: string[]) {
    for (const url of list) {
      const response = await this.network(url);
      if (!response.ok) throw new TypeError('addAll');
      this.entries.set(urlOf(url), response);
    }
  }
  constructor(private readonly network: (req: Req) => Promise<Response>) {}
}

/** The worker in a sandbox with its own caches and a network that answers from `routes` (a missing path fails). */
function worker(routes: Record<string, () => Response>) {
  const fetched: string[] = [];
  let online = true;
  const network = async (req: Req, init?: { method?: string }) => {
    const url = urlOf(req);
    fetched.push(`${init?.method ?? (typeof req === 'string' ? 'GET' : (req.method ?? 'GET'))} ${new URL(url).pathname}`);
    if (!online) throw new TypeError('Failed to fetch');
    const route = routes[new URL(url).pathname];
    return route ? route() : page('not found', 404);
  };
  const stores = new Map<string, FakeCache>();
  const caches = {
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new FakeCache(network));
      return stores.get(name)!;
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name: string) {
      return stores.delete(name);
    },
    async match(req: Req, options?: { cacheName?: string }) {
      const names = options?.cacheName ? [options.cacheName] : [...stores.keys()];
      for (const name of names) {
        const hit = await stores.get(name)?.match(req);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const windows: { url: string; focused: boolean; navigatedTo: string | null; controlled: boolean }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    skipWaiting: async () => {},
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }) },
    clients: {
      claim: async () => {},
      matchAll: async () =>
        windows.map((w) => ({
          url: w.url,
          focus: async () => void (w.focused = true),
          navigate: async (to: string) => {
            if (!w.controlled) throw new TypeError('not controlled');
            w.navigatedTo = to;
          },
        })),
      openWindow: async (url: string) => void opened.push(url),
    },
  };
  runInNewContext(WORKER, { self, caches, fetch: network, URL, Set, Array, Promise, TypeError });

  async function lifecycle(type: 'install' | 'activate') {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  /** Dispatches a fetch: the worker's answer, or null when it leaves the request to the browser. */
  async function request(path: string, { mode = 'navigate', method = 'GET', origin = ORIGIN } = {}) {
    let answer = null as Promise<Response> | null;
    const waits: Promise<unknown>[] = [];
    listeners.get('fetch')!({
      request: { url: new URL(path, origin).href, method, mode },
      respondWith: (p: Promise<Response>) => (answer = p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    const response = answer ? await answer : null;
    await Promise.all(waits);
    return response;
  }
  /** A push message (its data as the browser hands it), or a press on a shown notification. */
  async function event(type: 'push' | 'notificationclick', payload: unknown) {
    const waits: Promise<unknown>[] = [];
    const base = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
    if (type === 'push') listeners.get('push')!({ ...base, data: payload === undefined ? null : { json: () => (typeof payload === 'string' ? JSON.parse(payload) : payload) } });
    else listeners.get('notificationclick')!({ ...base, notification: { data: payload, close: () => {} } });
    await Promise.all(waits);
  }
  return {
    stores,
    fetched,
    lifecycle,
    request,
    event,
    shown,
    windows,
    opened,
    offline: () => (online = false),
    online: () => (online = true),
    kept: (name: string, path: string) => stores.get(name)?.entries.has(new URL(path, ORIGIN).href) ?? false,
  };
}

const appPage = (...assets: string[]) => () => page(`<!doctype html><title>医薬祭</title>${assets.map((a) => `<script type="module" src="${a}"></script>`).join('')}`);
const rentalFiles = Object.fromEntries(['/rental', '/rental/app.js', '/rental/nav.js', '/rental/styles.css', '/rental/manifest.webmanifest', '/rental/icon.svg', '/rental/vendor/jsQR.js'].map((p) => [p, () => page(`rental ${p}`)]));

describe('the app service worker', () => {
  it('keeps the rental screen and the common app page on install, and the app page alone without the rental screen', async () => {
    const both = worker({ ...rentalFiles, '/': appPage('/assets/index-a.js') });
    await both.lifecycle('install');
    expect(both.kept(RENTAL_CACHE, '/rental/app.js')).toBe(true);
    expect(both.kept(APP_CACHE, '/')).toBe(true);

    const appOnly = worker({ '/': appPage('/assets/index-a.js') });
    await appOnly.lifecycle('install');
    expect(appOnly.stores.has(RENTAL_CACHE)).toBe(false);
    expect(appOnly.kept(APP_CACHE, '/')).toBe(true);
  });

  it('fails the install as before when the rental screen exists but cannot be kept, so the worker in place stays', async () => {
    const broken = worker({ ...rentalFiles, '/rental/vendor/jsQR.js': () => page('', 500), '/': appPage() });
    await expect(broken.lifecycle('install')).rejects.toThrow();
  });

  it('on activate lets go of its own older caches only', async () => {
    const sw = worker({});
    for (const name of ['iyakusai-rental-shell-20261130-v31-print-tab', 'iyakusai-app-shell-v0', RENTAL_CACHE, APP_CACHE, 'someone-else']) sw.stores.set(name, new FakeCache(async () => page('')));
    await sw.lifecycle('activate');
    expect([...sw.stores.keys()].sort()).toEqual([APP_CACHE, RENTAL_CACHE, 'someone-else'].sort());
  });

  it('opens the page / from the network, keeps it, and lets go of the built files it no longer names', async () => {
    const routes: Record<string, () => Response> = { '/': appPage('/assets/index-old.js'), '/assets/index-old.js': () => page('old'), '/assets/index-new.js': () => page('new') };
    const sw = worker(routes);
    expect(await (await sw.request('/'))!.text()).toContain('/assets/index-old.js');
    await sw.request('/assets/index-old.js', { mode: 'no-cors' });
    expect(sw.kept(APP_CACHE, '/assets/index-old.js')).toBe(true);

    routes['/'] = appPage('/assets/index-new.js');
    expect(await (await sw.request('/'))!.text()).toContain('/assets/index-new.js');
    expect(sw.kept(APP_CACHE, '/assets/index-old.js')).toBe(false);
    const kept = await sw.stores.get(APP_CACHE)!.match('/');
    expect(await kept!.text()).toContain('/assets/index-new.js');
  });

  it('opens the kept page when the network fails or the proxy answers while the app restarts', async () => {
    const routes: Record<string, () => Response> = { '/': appPage('/assets/index-a.js') };
    const sw = worker(routes);
    await sw.request('/');
    routes['/'] = () => page('Bad Gateway', 502);
    const during = (await sw.request('/'))!;
    expect(during.status).toBe(200);
    expect(await during.text()).toContain('/assets/index-a.js');
    sw.offline();
    expect(await (await sw.request('/'))!.text()).toContain('/assets/index-a.js');
  });

  it('without a kept page, shows the browser what the network said', async () => {
    const sw = worker({ '/': () => page('Bad Gateway', 502) });
    expect((await sw.request('/'))!.status).toBe(502);
    sw.offline();
    await expect(sw.request('/')).rejects.toThrow('Failed to fetch');
  });

  it('serves a built file from what it kept, without asking the network again', async () => {
    const sw = worker({ '/assets/index-a.js': () => page('a') });
    expect(await (await sw.request('/assets/index-a.js', { mode: 'no-cors' }))!.text()).toBe('a');
    sw.offline();
    expect(await (await sw.request('/assets/index-a.js', { mode: 'no-cors' }))!.text()).toBe('a');
    expect(sw.fetched.filter((f) => f === 'GET /assets/index-a.js')).toHaveLength(1);
  });

  it('never keeps a failed built file', async () => {
    const sw = worker({});
    expect((await sw.request('/assets/missing.js', { mode: 'no-cors' }))!.status).toBe(404);
    expect(sw.kept(APP_CACHE, '/assets/missing.js')).toBe(false);
  });

  it('leaves the API, the other pages, writes and other sites to the browser', async () => {
    const sw = worker({ '/': appPage() });
    for (const path of ['/login', '/register', '/card', '/bank/callback', '/gatchan/', '/envelope/', '/site-editor/', '/api/me']) expect(await sw.request(path), path).toBeNull();
    expect(await sw.request('/api/me', { mode: 'cors' })).toBeNull();
    expect(await sw.request('/', { method: 'POST' })).toBeNull();
    expect(await sw.request('/assets/index-a.js', { mode: 'no-cors', origin: 'https://elsewhere.example.test' })).toBeNull();
  });

  it('opens the rental screen without a connection, as before', async () => {
    const sw = worker({ ...rentalFiles, '/': appPage() });
    await sw.lifecycle('install');
    sw.offline();
    expect(await (await sw.request('/i/IY-000123'))!.text()).toBe('rental /rental');
    expect(await (await sw.request('/rental/app.js', { mode: 'no-cors' }))!.text()).toBe('rental /rental/app.js');
  });
});

describe('push notifications in the worker', () => {
  it('shows what the server sent, with the app icon and the tag that replaces an earlier one', async () => {
    const sw = worker({});
    await sw.event('push', { title: '公式LINE の新着', body: '合成 太郎さん（2 件）', url: '/#/line/oa?conv=lc_0123456789abcdef', tag: 'line-lc_0123456789abcdef' });
    expect(sw.shown).toEqual([
      {
        title: '公式LINE の新着',
        options: { body: '合成 太郎さん（2 件）', lang: 'ja', icon: '/icons/app-192.png', badge: '/icons/badge-96.png', data: { url: '/#/line/oa?conv=lc_0123456789abcdef' }, tag: 'line-lc_0123456789abcdef', renotify: true },
      },
    ]);
  });

  it('always shows something, and only ever a path of this app', async () => {
    const sw = worker({});
    await sw.event('push', undefined);
    await sw.event('push', '{not json');
    await sw.event('push', { title: '合成', body: '合成', url: 'https://elsewhere.example.test/', tag: '' });
    await sw.event('push', { title: '合成', body: '合成', url: '//elsewhere.example.test/x' });
    expect(sw.shown.map((s) => s.title)).toEqual(['医薬祭 委員会アプリ', '医薬祭 委員会アプリ', '合成', '合成']);
    expect(sw.shown.map((s) => (s.options.data as { url: string }).url)).toEqual(['/', '/', '/', '/']);
    expect(sw.shown[2]!.options).not.toHaveProperty('tag');
  });

  it('a press brings the open app forward on that page, or opens it', async () => {
    const sw = worker({});
    sw.windows.push({ url: `${ORIGIN}/rental`, focused: false, navigatedTo: null, controlled: true }, { url: `${ORIGIN}/#/home`, focused: false, navigatedTo: null, controlled: true });
    await sw.event('notificationclick', { url: '/#/board?p=bb_0123456789abcdef' });
    expect(sw.windows[1]).toMatchObject({ focused: true, navigatedTo: `${ORIGIN}/#/board?p=bb_0123456789abcdef` });
    expect(sw.windows[0]!.focused).toBe(false);
    expect(sw.opened).toEqual([]);

    const fresh = worker({});
    await fresh.event('notificationclick', { url: 'https://elsewhere.example.test/' });
    expect(fresh.opened).toEqual([`${ORIGIN}/`]);
    // A window the worker does not control yet cannot be navigated: a new one opens.
    const uncontrolled = worker({});
    uncontrolled.windows.push({ url: `${ORIGIN}/`, focused: false, navigatedTo: null, controlled: false });
    await uncontrolled.event('notificationclick', { url: '/#/all?approval=ar_0000000000000001' });
    expect(uncontrolled.opened).toEqual([`${ORIGIN}/#/all?approval=ar_0000000000000001`]);
  });
});

describe('the installable web app', () => {
  const pngSize = (path: string) => {
    const png = readFileSync(resolve(ROOT, path));
    expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  };

  it('names its icons, which exist at the sizes it states, and is a separate app from the rental screen', () => {
    const manifest = JSON.parse(read('src/pwa/manifest.webmanifest')) as { id: string; start_url: string; scope: string; display: string; icons: { src: string; sizes: string; purpose: string }[] };
    const rental = JSON.parse(read('src/rental-web/manifest.webmanifest')) as { id: string };
    expect(manifest).toMatchObject({ id: '/', start_url: '/', scope: '/', display: 'standalone' });
    expect(rental.id).toBe('/rental');
    expect(manifest.icons.map((i) => i.purpose).sort()).toEqual(['any', 'any', 'maskable']);
    for (const icon of manifest.icons) {
      const [width, height] = pngSize(`src/pwa${icon.src}`);
      expect(`${width}x${height}`).toBe(icon.sizes);
    }
    expect(pngSize('src/pwa/icons/apple-touch-icon.png')).toEqual([180, 180]);
    expect(pngSize('src/pwa/icons/badge-96.png')).toEqual([96, 96]);
  });

  it('is linked from the page, and the page registers the same worker as the rental screen', () => {
    const html = read('src/client/index.html');
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toContain('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />');
    expect(read('src/client/pwa.ts')).toContain("navigator.serviceWorker.register('/sw.js', { scope: '/' })");
    expect(read('src/rental-web/app.js')).toContain("navigator.serviceWorker.register('/sw.js', { scope: '/' })");
  });
});
