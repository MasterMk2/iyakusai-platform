/**
 * The modules' order (2026-12-05): every module is a tab of its own, in one row, as before 2026-11-23. App.tsx
 * builds the tabs from this list, and tests/unit/nav-consistency.test.ts holds the rental screens' HTML
 * (src/rental-web/index.html, supplies.html) to it. Rules: ../../docs/ui-guidelines.md §2.
 *
 * Neighbours stay together: the ways to reach people (公式LINE・連絡先・掲示板・Webサイト), then the committee's
 * running (会計・物品貸出・パスワード帳・印刷). From 2026-11-23 to 12-05 those two runs were the groups 連絡 and 運営,
 * first as menus, then as a second row under the tabs; the chair found a module tucked into a group one press too far.
 */

export type NavKey = 'home' | 'board' | 'tasks' | 'rental' | 'inbox' | 'line' | 'contacts' | 'books' | 'bot' | 'site' | 'vault' | 'print' | 'settings';

export interface NavLayoutItem {
  key: NavKey;
  label: string;
  /**
   * Where a narrow screen may wrap the label. The parts join to `label`; the tabs never break inside a part. The
   * rental screens write the same break as <wbr>.
   */
  labelBreaks?: readonly string[];
}

export const NAV_LAYOUT: readonly NavLayoutItem[] = [
  { key: 'home', label: 'ホーム' },
  { key: 'tasks', label: 'タスク' },
  // The tab is "メール", not "メールボックス": mail is sent from here too. The mailboxes inside it are each a "受信箱".
  { key: 'inbox', label: 'メール' },
  // The official LINE has its own place (2026-11-03): its people, counts and sending differ from mail's.
  { key: 'line', label: '公式LINE', labelBreaks: ['公式', 'LINE'] },
  { key: 'contacts', label: '連絡先' },
  // 掲示板 (2026-11-11): the committee's notices (what is new on it also shows on home).
  { key: 'board', label: '掲示板' },
  // Webサイト (2026-11-23): the committee's site and blog, for the people who may write and the access administrators.
  { key: 'site', label: 'Webサイト', labelBreaks: ['Web', 'サイト'] },
  // 会計 (2026-11-05): every member's reimbursement claims, and the books for the accounting section.
  { key: 'books', label: '会計' },
  // Absent while rental is stopped (設定 › 使う機能).
  { key: 'rental', label: '物品貸出', labelBreaks: ['物品', '貸出'] },
  // パスワード帳 (2026-11-23): only for the people who can open it.
  { key: 'vault', label: 'パスワード帳', labelBreaks: ['パス', 'ワード帳'] },
  // 印刷 (2026-11-30): a long PDF in small jobs, and the poster tool. For everyone; the PDF stays in the browser.
  { key: 'print', label: '印刷' },
  { key: 'bot', label: 'Bot' },
  { key: 'settings', label: '設定' },
];

/** Fills the layout with what each tab opens; a key mapped to null is left out (rental stopped, no password book). */
export type NavBuiltItem<T> = NavLayoutItem & { target: T };

export function buildNav<T>(targets: Record<NavKey, T | null>): Array<NavBuiltItem<T>> {
  return NAV_LAYOUT.flatMap((item) => {
    const target = targets[item.key];
    return target === null ? [] : [{ ...item, target }];
  });
}
