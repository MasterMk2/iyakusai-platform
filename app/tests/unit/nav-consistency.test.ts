import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { DomUtils, parseDocument } from 'htmlparser2';
import type { Element, Node } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { buildNav, NAV_LAYOUT, type NavKey, type NavLayoutItem } from '../../src/client/navLayout.js';

// The modules are written twice: the React header (src/client/navLayout.ts, drawn by AppShell.tsx) and the plain
// HTML of the rental screens (src/rental-web/index.html and supplies.html). Same names, same order, or they drift
// apart (../docs/ui-guidelines.md §2). The rental screens have no route in this composition, so this is static.
// Since 2026-12-05 every module is a tab of its own again (the groups 連絡・運営 of 2026-11-23 are gone).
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

const elements = (nodes: Node[]) => nodes.filter((n): n is Element => n.type === 'tag');
const child = (el: Element, name: string) => elements(el.children).find((c) => c.name === name);
// A label's own text: the <span>'s text nodes and <wbr>.
const ownLabel = (span: Element) =>
  span.children.map((n) => (n.type === 'text' ? DomUtils.textContent(n) : n.type === 'tag' && (n as Element).name === 'wbr' ? '<wbr>' : '')).join('');

function rentalShape(path: string): LinkShape[] {
  const doc = parseDocument(read(path));
  const nav = DomUtils.findOne((el) => el.name === 'nav' && el.attribs.class === 'global-nav', doc.children);
  expect(nav, path).toBeTruthy();
  return elements(child(nav!, 'ul')!.children).map((li): LinkShape => {
    // Every entry is one link: no list inside it, nothing that opens.
    expect(elements(li.children).map((el) => el.name), path).toEqual(['a']);
    const a = child(li, 'a')!;
    const markup = ownLabel(child(a, 'span')!);
    return { label: markup.replace(/<wbr>/g, ''), href: a.attribs.href!, markup };
  });
}

const markupOf = (item: NavLayoutItem) => (item.labelBreaks ? item.labelBreaks.join('<wbr>') : item.label);
const layoutShape = (): LinkShape[] => NAV_LAYOUT.map((item) => ({ label: item.label, href: RENTAL_HREF[item.key], markup: markupOf(item) }));

const ALL = ['ホーム', 'タスク', 'メール', '公式LINE', '連絡先', '掲示板', 'Webサイト', '会計', '物品貸出', 'パスワード帳', '印刷', 'Bot', '設定'];

describe('module tabs on every screen', () => {
  it('every module is a tab of its own, the ways to reach people and the running of the committee each side by side (2026-12-05)', () => {
    expect(NAV_LAYOUT.map((item) => item.label)).toEqual(ALL);
    // Every module appears once.
    const keys = NAV_LAYOUT.map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(Object.keys(RENTAL_HREF).length);
  });

  it('the app and both rental screens show the same tabs in the same order, with the same addresses and breaks', () => {
    for (const page of RENTAL_PAGES) expect(rentalShape(page), page).toEqual(layoutShape());
    for (const page of RENTAL_PAGES) {
      const html = read(page);
      // The rental screens show their own page as current.
      expect(html).toContain('<li><a href="/rental" aria-current="page" data-leave>');
      expect(html.match(/aria-current=/g)).toHaveLength(1);
      expect(html).toContain('<script src="/rental/nav.js" defer></script>');
      // Neither the menus that opened and closed (2026-11-23) nor the groups' second row (2026-11-29) are left.
      expect(html).not.toMatch(/nav-group|nav-menu|has-sub|nav-group-toggle|aria-expanded|nav-chevron/);
    }
  });

  it('the modules are one row of tabs on every width: no column on the left, no second row, and the wide layouts start at 1200px', () => {
    // A column on the left from 1100px was merged on 2026-11-29 and taken out the next day; the groups' second row
    // went on 2026-12-05. Nothing of either is left in the app's style sheets, the rental screens' or the layout.
    const sheets = readdirSync(resolve(ROOT, 'src/client'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
      .map((entry) => relative(ROOT, resolve(entry.parentPath, entry.name)).split(sep).join('/'));
    expect(sheets).toContain('src/client/styles.css');
    expect(sheets.length).toBeGreaterThan(5);
    for (const sheet of [...sheets, 'src/rental-web/styles.css']) {
      expect(read(sheet), sheet).not.toMatch(/is-side|(?<![\w-])nav-group|nav-menu|global-subnav|has-sub|--sub-h|overflow-anchor|1399px|min-width: ?1100px/);
    }
    expect(read('src/client/navLayout.ts')).not.toMatch(/SIDE_NAV|NAV_LAST_KEY|NavLayoutGroup|isNavGroup/);
    expect(read('src/client/components/AppShell.tsx')).not.toMatch(/NavGroup|nav-sub|iy-nav-last/);
    expect(read('src/rental-web/nav.js')).not.toMatch(/iy-nav-last|nav-group/);
    const app = read('src/client/styles.css');
    expect(app).toContain('@media (min-width: 901px) and (max-width: 1199px) {');
    // The row never wraps (a second line would slide under what sticks at --tabs-h); it scrolls sideways instead.
    for (const css of [app, read('src/rental-web/styles.css')]) expect(css).toMatch(/\.global-nav ?> ?ul ?\{[^}]*flex-wrap: ?nowrap;[^}]*overflow-x: ?auto/);
    // What sticks under the row of tabs takes its place from --tabs-h: 53px, and 61px where the labels sit under
    // their icons. No style sheet writes the row's height on its own.
    expect(app).toContain(':root { --tabs-h: 53px; }');
    expect(app).toMatch(/@media \(max-width: 900px\) \{\n {2}:root \{ --tabs-h: 61px; \}/);
    for (const sheet of sheets) expect(read(sheet), sheet).not.toMatch(/top: ?53px|100dvh - 53px|100dvh - 113px/);
  });

  it('a module the person cannot open is left out, and nothing moves into another’s place', () => {
    const all = Object.fromEntries(Object.keys(RENTAL_HREF).map((k) => [k, k])) as Record<NavKey, string>;
    const shown = (targets: Record<NavKey, string | null>) => buildNav(targets).map((item) => item.label);
    expect(shown(all)).toEqual(ALL);
    expect(shown({ ...all, rental: null, vault: null, site: null })).toEqual(ALL.filter((label) => !['物品貸出', 'パスワード帳', 'Webサイト'].includes(label)));
    expect(buildNav(all).map((item) => item.target)).toEqual(NAV_LAYOUT.map((item) => item.key));
  });

  it('the パスワード帳 link is hidden on the rental screens until the server says the person can open it', () => {
    for (const page of RENTAL_PAGES) expect(read(page)).toContain('<li hidden data-vault-tab><a href="/#/vault" data-leave>');
    for (const script of ['src/rental-web/app.js', 'src/rental-web/supplies.js']) expect(read(script)).toMatch(/meta\.enabled === true && meta\.canOpen === true/);
  });

  it('the Webサイト link is hidden on the rental screens until the server says the person may write', () => {
    for (const page of RENTAL_PAGES) expect(read(page)).toContain('<li hidden data-site-tab><a href="/#/site" data-leave>');
    for (const script of ['src/rental-web/app.js', 'src/rental-web/supplies.js']) expect(read(script)).toMatch(/meta\.enabled === true && \(meta\.canEdit === true \|\| meta\.canAdminister === true\)/);
  });

  it('a temporary staff member keeps the rental tab alone', () => {
    expect(read('src/rental-web/app.js')).toContain("only.append(tabs.querySelector('a[href=\"/rental\"]')); tabs.replaceChildren(only);");
  });

  it('labels wrap only at their set break, and both style sheets keep Japanese words whole at 14px', () => {
    for (const css of ['src/client/styles.css', 'src/rental-web/styles.css']) {
      expect(read(css)).toMatch(/word-break: ?keep-all/);
      // On a phone the row scrolls sideways at 14px: the 12–13px fallbacks that squeezed ten or eleven tabs are gone.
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
      'iyakusai-rental-shell-20261204-v32-one-worker',
    ]).not.toContain(cache);
  });
});
