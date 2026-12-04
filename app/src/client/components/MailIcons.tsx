import type { ReactNode } from 'react';

// Small line icons for the mail screens (2026-12-03, the Gmail-like look). They only repeat the words next to
// them, so they are hidden from screen readers (docs/ui-guidelines.md §4: never the icon alone).
const PATHS = {
  compose: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16z" />
      <path d="M13.5 6.5l4 4" />
    </>
  ),
  inbox: (
    <>
      <path d="M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
      <path d="M4 13h4.5l1 2h5l1-2H20" />
    </>
  ),
  inboxes: (
    <>
      <path d="M4 14l2-6h12l2 6v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
      <path d="M4 14h4.5l1 2h5l1-2H20" />
      <path d="M7 5h10" />
    </>
  ),
  sent: (
    <>
      <path d="M4 12l16-8-6 16-2.5-6.5z" />
      <path d="M11.5 13.5L20 4" />
    </>
  ),
  approval: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  reply: <path d="M10 8L5 12.5l5 4.5M5.5 12.5H14a5 5 0 0 1 5 5V19" />,
  replyAll: (
    <>
      <path d="M11 8l-5 4.5 5 4.5M6.5 12.5H14a5 5 0 0 1 5 5V19" />
      <path d="M7 8l-5 4.5L7 17" />
    </>
  ),
  bot: (
    <>
      <rect x="5" y="8" width="14" height="10" rx="3" />
      <path d="M12 8V5M9.5 13h.01M14.5 13h.01" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.5-4.5" />
    </>
  ),
  // The compose window's bar (2026-12-04): fold, unfold, larger, smaller, close; and the drafts in the side column.
  minimize: <path d="M6 17h12" />,
  restore: <path d="M6 15l6-6 6 6" />,
  expand: <path d="M14 5h5v5M10 19H5v-5M19 5l-6 6M5 19l6-6" />,
  shrink: <path d="M19 10h-5V5M5 14h5v5M14 10l5-5M10 14l-5 5" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  draft: (
    <>
      <path d="M7 3h7l4 4v14H7z" />
      <path d="M14 3v4h4M10 12h5M10 16h5" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type MailIconName = keyof typeof PATHS;

export function MailIcon({ name, size = 20 }: { name: MailIconName; size?: number }) {
  return (
    <svg className="mail-icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {PATHS[name]}
    </svg>
  );
}

/** The round initial shown beside a sender (like a mail app's avatar). The colour comes from the address. */
export function SenderAvatar({ name, address }: { name: string | null; address: string }) {
  const label = (name ?? address).trim();
  const initial = Array.from(label.replace(/^["'<(\s]+/, ''))[0]?.toUpperCase() ?? '?';
  let hash = 0;
  for (const ch of address.toLowerCase()) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span className={`sender-avatar avatar-${hash % 6}`} aria-hidden="true">
      {initial}
    </span>
  );
}
