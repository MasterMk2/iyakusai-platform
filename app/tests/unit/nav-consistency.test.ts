import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { DomUtils, parseDocument } from 'htmlparser2';
import type { Element, Node } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { buildNav, isNavGroup, NAV_LAST_KEY, NAV_LAYOUT, type NavKey, type NavLayoutItem } from '../../src/client/navLayout.js';

// The modules are written twice: the React header (src/client/navLayout.ts, drawn by AppShell.tsx) and the plain
// HTML of the rental screens (src/rental-web/index.html and supplies.html). Same names, same order, same groups, or
// they drift apart (../docs/ui-guidelines.md §2). The rental screens have no route in this composition, so this is
// static. Since 2026-11-29 a group is a link among the tabs and the list of its modules.
const ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const RENTAL_PAGES = ['src/rental-web/index.html', 'src/rental-web/supplies.html'];

// Where each tab goes from the rental screens (the app uses the same addresses without the leading slash).
const RENTAL_HREF: Record<NavKey, string> = {
  home: '/#/home',
  tasks: '/#/tasks',
  inbox: '/#/all',
  line: '/#/line',
  contacts: '/#/contacts',
  board: '/#/board',
  books: '/#/books',
  rental: '/rental',
  vault: '/#/vault',
  print: '/#/print',
  bot: '/#/bot',
  site: '/#/site',
  settings: '/#/settings',
};

interface LinkShape {
  label: string;
  href: string;
  markup: string;
}
type Shape = LinkShape | { group: string; label: string; items: LinkShape[] };

const elements = (nodes: Node[]) => nodes.filter((n): n is Element => n.type === 'tag');
const child = (el: Element, name: string) => elements(el.children).find((c) => c.name === name);
// A label's own text: the <span>'s text nodes and <wbr>, without the hidden "表示中" note or the chevron.
const ownLabel = (span: Element) =>
  span.children.map((n) => (n.type === 'text' ? DomUtils.textContent(n) : n.type === 'tag' && (n as Element).name === 'wbr' ? '<wbr>' : '')).join('');
const link = (li: Element): LinkShape => {
  const a = child(li, 'a')!;
  const markup = ownLabel(child(a, 'span')!);
  return { label: markup.replace(/<wbr>/g, ''), href: a.attribs.href!, markup };
};

function rentalShape(path: string): Shape[] {
  const doc = parseDocument(read(path));
  // has-sub: this screen's group (運営) keeps its modules in the row under the tabs.
  const nav = DomUtils.findOne((el) => el.name === 'nav' && el.attribs.class === 'global-nav has-sub', doc.children);
  expect(nav, path).toBeTruthy();
  return elements(child(nav!, 'ul')!.children).map((li): Shape => {
    const classes = li.attribs.class?.split(' ') ?? [];
    if (!classes.includes('nav-group')) return link(li);
    const group = li.attribs['data-group']!;
    const tab = child(li, 'a')!;
    const menu = child(li, 'ul')!;
    const items = elements(menu.children).map(link);
    const label = ownLabel(child(tab, 'span')!);
    // The row of tabs: a link. This screen's own group points at this screen (nav.js only brings the row into view);
    // another group points at its first module until nav.js knows the one opened last, and asks before leaving.
    expect(tab.attribs.class).toBe('nav-group-link');
    const note = DomUtils.textContent(child(child(tab, 'span')!, 'span')!);
    if (classes.includes('is-current')) {
      expect(tab.attribs.href).toBe('/rental');
      expect(tab.attribs).not.toHaveProperty('data-leave');
      expect(note).toBe('（表示中：物品貸出）');
    } else {
      expect(tab.attribs.href).toBe(items[0]!.href);
      expect(tab.attribs).toHaveProperty('data-leave');
      expect(note).toBe(`（${items[0]!.label}を開く）`);
    }
    // The list of the group's modules, named after the group. It does not carry the hidden attribute: styles.css
    // shows this screen's group under the tabs and keeps the other out, and a list hidden by the attribute but
    // shown by CSS drops out of what a screen reader is told (tried on 2026-11-29 as a guard for phones holding
    // the previous styles.css).
    expect(elements(li.children).map((el) => el.name)).toEqual(['a', 'ul']);
    expect(menu.attribs.class).toBe('nav-menu');
    expect(menu.attribs.id).toBe(`nav-menu-${group}`);
    expect(menu.attribs['aria-label']).toBe(label);
    expect(menu.attribs).not.toHaveProperty('hidden');
    return { group, label, items };
  });
}

const markupOf = (item: NavLayoutItem) => (item.labelBreaks ? item.labelBreaks.join('<wbr>') : item.label);
const layoutShape = (): Shape[] =>
  NAV_LAYOUT.map((entry) =>
    isNavGroup(entry)
      ? { group: entry.group, label: entry.label, items: entry.items.map((item) => ({ label: item.label, href: RENTAL_HREF[item.key], markup: markupOf(item) })) }
      : { label: entry.label, href: RENTAL_HREF[entry.key], markup: markupOf(entry) },
  );

describe('module tabs on every screen', () => {
  it('the tabs used every day are tabs, the rest sit in the 連絡 and 運営 groups (2026-11-23)', () => {
    const names = NAV_LAYOUT.map((entry) => (isNavGroup(entry) ? `${entry.label}: ${entry.items.map((i) => i.label).join('・')}` : entry.label));
    expect(names).toEqual(['ホーム', 'タスク', 'メール', '連絡: 公式LINE・連絡先・掲示板・Webサイト', '運営: 会計・物品貸出・パスワード帳・印刷', 'Bot', '設定']);
    // Every module appears once.
    const keys = NAV_LAYOUT.flatMap((entry) => (isNavGroup(entry) ? entry.items.map((i) => i.key) : [entry.key]));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(Object.keys(RENTAL_HREF).length);
  });

  it('the app and both rental screens show the same tabs and groups in the same order, with the same addresses and breaks', () => {
    for (const page of RENTAL_PAGES) expect(rentalShape(page), page).toEqual(layoutShape());
    // The rental screens show their own page as current, inside the 運営 group, which is marked too.
    for (const page of RENTAL_PAGES) {
      const html = read(page);
      expect(html).toContain('<li class="nav-group is-current" data-group="ops">');
      expect(html).toContain('<span class="sr-only">（表示中：物品貸出）</span>');
      expect(html).toContain('<a href="/rental" aria-current="page" data-leave>');
      expect(html).toContain('<script src="/rental/nav.js" defer></script>');
      // The menus that opened and closed (2026-11-23) are gone.
      expect(html).not.toMatch(/nav-group-toggle|aria-expanded|nav-chevron/);
    }
  });

  it('the modules are a row of tabs on every width: no column on the left, and the wide layouts start at 1200px again', () => {
    // A column on the left from 1100px was merged on 2026-11-29 (it moved the wide layouts to 1400px) and taken out
    // the next day. Nothing of it is left in the app's style sheets, the rental screens' or the layout.
    const sheets = readdirSync(resolve(ROOT, 'src/client'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
      .map((entry) => relative(ROOT, resolve(entry.parentPath, entry.name)).split(sep).join('/'));
    expect(sheets).toContain('src/client/styles.css');
    expect(sheets.length).toBeGreaterThan(5);
    for (const sheet of [...sheets, 'src/rental-web/styles.css']) expect(read(sheet), sheet).not.toMatch(/is-side|nav-group-label|overflow-anchor|1399px|min-width: ?1100px/);
    for (const page of RENTAL_PAGES) expect(read(page), page).not.toMatch(/nav-group-label|aria-labelledby="nav-group/);
    expect(read('src/client/navLayout.ts')).not.toMatch(/SIDE_NAV/);
    const app = read('src/client/styles.css');
    expect(app).toContain('@media (min-width: 901px) and (max-width: 1199px) {');
    // What sticks under the row of tabs takes its place from --tabs-h, and a screen under the second row leaves that
    // row out of its least height (--sub-h): no style sheet writes the row's 53px on its own.
    expect(app).toContain(':root { --tabs-h: 53px; }');
    expect(app).toContain('.global-subnav ~ * { --sub-h: 45px; }');
    for (const sheet of sheets) expect(read(sheet), sheet).not.toMatch(/top: ?53px|100dvh - 53px|100dvh - 113px/);
  });

  it('a group’s tab goes to the module opened last in it, kept under one key by the app and the rental screens', () => {
    expect(NAV_LAST_KEY).toBe('iy-nav-last');
    expect(read('src/rental-web/nav.js')).toContain(`const KEY = '${NAV_LAST_KEY}';`);
    expect(read('src/client/components/AppShell.tsx')).toContain('NAV_LAST_KEY');
  });

  it('a group left with one link shows it as a tab, and an empty group goes', () => {
    const all = Object.fromEntries(Object.keys(RENTAL_HREF).map((k) => [k, k])) as Record<NavKey, string>;
    const shown = (targets: Record<NavKey, string | null>) => buildNav(targets).map((e) => ('group' in e ? `${e.label}▾` : e.label));
    expect(shown(all)).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', '運営▾', 'Bot', '設定']);
    // Rental stopped: the group stays (会計 and パスワード帳).
    expect(shown({ ...all, rental: null })).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', '運営▾', 'Bot', '設定']);
    // Rental stopped and no password book: 会計 and 印刷 (印刷 is for everyone, 2026-11-30).
    expect(shown({ ...all, rental: null, vault: null })).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', '運営▾', 'Bot', '設定']);
    // One link left: 印刷 alone, as a tab in the group's place.
    expect(shown({ ...all, books: null, rental: null, vault: null })).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', '印刷', 'Bot', '設定']);
    expect(shown({ ...all, books: null, rental: null, vault: null, print: null })).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', 'Bot', '設定']);
  });

  it('the パスワード帳 link is hidden on the rental screens until the server says the person can open it', () => {
    for (const page of RENTAL_PAGES) expect(read(page)).toContain('<li hidden data-vault-tab><a href="/#/vault" data-leave>');
    for (const script of ['src/rental-web/app.js', 'src/rental-web/supplies.js']) expect(read(script)).toMatch(/meta\.enabled === true && meta\.canOpen === true/);
  });

  it('the Webサイト link is hidden on the rental screens until the server says the person may write', () => {
    for (const page of RENTAL_PAGES) expect(read(page)).toContain('<li hidden data-site-tab><a href="/#/site" data-leave>');
    for (const script of ['src/rental-web/app.js', 'src/rental-web/supplies.js']) expect(read(script)).toMatch(/meta\.enabled === true && \(meta\.canEdit === true \|\| meta\.canAdminister === true\)/);
  });

  it('a temporary staff member keeps the rental tab alone, out of its group, with no row under it', () => {
    // The module's own link (inside the group's list), not the group's tab, which has the same address.
    expect(read('src/rental-web/app.js')).toContain(
      "only.append(tabs.querySelector('.nav-menu a[href=\"/rental\"]')); tabs.replaceChildren(only); tabs.parentElement.classList.remove('has-sub');",
    );
  });

  it('labels wrap only at their set break, and both style sheets keep Japanese words whole at 14px', () => {
    for (const css of ['src/client/styles.css', 'src/rental-web/styles.css']) {
      expect(read(css)).toMatch(/word-break: ?keep-all/);
      // Seven tabs fit a 320px phone at 14px: the 12–13px fallbacks of ten or eleven tabs are gone.
      expect(read(css)).not.toMatch(/\.global-nav a ?\{[^}]*font-size: ?1[23]px/);
    }
  });

  it('the rental screen bumps its service worker cache to a name no earlier release or parallel branch used, and keeps nav.js offline', () => {
    // The app's one worker since 2026-12-04 (it was src/rental-web/sw.js).
    const worker = read('src/pwa/sw.js');
    const cache = /const CACHE = '([^']+)'/.exec(worker)![1];
    expect(worker).toContain("'/rental/nav.js'");
    // The prefix is how sw.js deletes old shells on activate; a reused name would keep phones on the old tabs.
    expect(cache).toMatch(/^iyakusai-rental-shell-/);
    expect([
      'iyakusai-rental-shell-20261013-v5',
      'iyakusai-rental-shell-20261014-v6',
      'iyakusai-rental-shell-20261014-v7-reader',
      'iyakusai-rental-shell-20261014-v8-drive',
      'iyakusai-rental-shell-20261014-v8-botnav',
      'iyakusai-rental-shell-20261015-v18-reread-scan-layout',
      // Shipped as overlays on the running image (10/18–10/20), not in this source.
      'iyakusai-rental-shell-20261018-info-select-v1',
      'iyakusai-rental-shell-20261018-info-select-v2',
      'iyakusai-rental-shell-20261025-v19-mailbox-tab',
      'iyakusai-rental-shell-20261026-v20-mail-tab',
      'iyakusai-rental-shell-20261026-v21-contacts-tab',
      'iyakusai-rental-shell-20261104-v22-supplies',
      'iyakusai-rental-shell-20261105-v23-books-tab',
      'iyakusai-rental-shell-20261109-v24-paused',
      'iyakusai-rental-shell-20261111-v25-board-tab',
      'iyakusai-rental-shell-20261123-v26-vault-tab',
      'iyakusai-rental-shell-20261123-v27-site-tab',
      // The first push of the grouped tabs (PR branch only).
      'iyakusai-rental-shell-20261123-v27-nav-menus',
      'iyakusai-rental-shell-20261124-v28-nav-menus',
      // The column on the left (on main for a day, 2026-11-29 to 30; not released).
      'iyakusai-rental-shell-20261129-v29-nav-side',
      'iyakusai-rental-shell-20261130-v30-nav-row',
      'iyakusai-rental-shell-20261130-v31-print-tab',
    ]).not.toContain(cache);
  });
});
