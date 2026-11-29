import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { DomUtils, parseDocument } from 'htmlparser2';
import type { Element, Node } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { buildNav, isNavGroup, NAV_LAST_KEY, NAV_LAYOUT, SIDE_NAV_MIN_WIDTH, type NavKey, type NavLayoutItem } from '../../src/client/navLayout.js';

// The modules are written twice: the React header (src/client/navLayout.ts, drawn by AppShell.tsx) and the plain
// HTML of the rental screens (src/rental-web/index.html and supplies.html). Same names, same order, same groups, or
// they drift apart (../docs/ui-guidelines.md §2). The rental screens have no route in this composition, so this is
// static. Since 2026-11-29 a group is a link (the row of tabs), a heading (the column on a PC) and its list.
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
    const heading = child(li, 'span')!;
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
    // The column on a PC: a heading that names the list. Neither carries the hidden attribute: styles.css decides
    // by the width what shows, and a list hidden by the attribute but shown by CSS drops out of what a screen
    // reader is told (tried on 2026-11-29 as a guard for phones holding the previous styles.css).
    expect(heading.attribs.class).toBe('nav-group-label');
    expect(heading.attribs.id).toBe(`nav-group-${group}-label`);
    expect(heading.attribs).not.toHaveProperty('hidden');
    expect(DomUtils.textContent(heading)).toBe(label);
    expect(menu.attribs.id).toBe(`nav-menu-${group}`);
    expect(menu.attribs['aria-labelledby']).toBe(heading.attribs.id);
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
    expect(names).toEqual(['ホーム', 'タスク', 'メール', '連絡: 公式LINE・連絡先・掲示板・Webサイト', '運営: 会計・物品貸出・パスワード帳', 'Bot', '設定']);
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

  it('from the same width the modules are a column on the left on every screen, and the wide layouts move with it', () => {
    expect(SIDE_NAV_MIN_WIDTH).toBe(1100);
    const app = read('src/client/styles.css');
    const rental = read('src/rental-web/styles.css');
    expect(app).toContain(`@media (min-width: ${SIDE_NAV_MIN_WIDTH}px) {`);
    expect(app).toContain(`@media (min-width: ${SIDE_NAV_MIN_WIDTH}px) { :root { --tabs-h: 0px; } }`);
    expect(rental).toContain(`@media screen and (min-width:${SIDE_NAV_MIN_WIDTH}px){`);
    // The column is 200px on both, so a pane drawn for 1200px of content now needs a 1400px window.
    expect(app).toContain('grid-template-columns: 200px minmax(0, 1fr)');
    expect(rental).toContain('grid-template-columns:200px minmax(0,1fr)');
    expect(app).toContain('@media (min-width: 901px) and (max-width: 1399px) {');
    expect(app).not.toMatch(/max-width: 1199px/);
    // Nothing below the tabs is placed by the row's 53px any more (the column leaves no row at the top), and no
    // screen keeps the old 1200px breakpoint: in the main style sheet and in every screen's own.
    const sheets = readdirSync(resolve(ROOT, 'src/client'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
      .map((entry) => relative(ROOT, resolve(entry.parentPath, entry.name)).split(sep).join('/'));
    expect(sheets).toContain('src/client/styles.css');
    expect(sheets.length).toBeGreaterThan(5);
    for (const sheet of sheets) expect(read(sheet), sheet).not.toMatch(/top: ?53px|100dvh - 53px|100dvh - 113px|max-width: ?1199px|min-width: ?1200px/);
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
    // Rental stopped and no password book: 会計 alone, as a tab in the group's place.
    expect(shown({ ...all, rental: null, vault: null })).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', '会計', 'Bot', '設定']);
    expect(shown({ ...all, books: null, rental: null, vault: null })).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', 'Bot', '設定']);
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
    const worker = read('src/rental-web/sw.js');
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
    ]).not.toContain(cache);
  });
});
