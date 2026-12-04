import { useId, useState, type ReactNode } from 'react';
import './help.css';

/**
 * Explanations opened on demand (2026-12-04): a small ? button and the text it opens below, closed again by the same
 * button. A tap or a key, never a hover: the screens are used on phones (../docs/ui-guidelines.md §1), where a
 * tooltip (title) never shows. The button and the text are outside any link or label, so neither the name of the link
 * nor that of a tick changes. The text is in the page only while open: closed, it would also be found by a search of
 * the page's text and read in the order of the page. The ids come from useId: the mail and official LINE grants are
 * the same panel, both mounted at once.
 */
export function useHelp(name: string) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const button = (
    <button type="button" className="help-toggle" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)} data-help={name}>
      <span aria-hidden="true">?</span>
      <span className="sr-only">「{name}」の説明</span>
    </button>
  );
  return { open, id, button };
}

/** One explanation: a ? beside a name and its text under it. */
export function HelpText({ id, open, children }: { id: string; open: boolean; children: ReactNode }) {
  if (!open) return null;
  return (
    <div id={id} className="help-text">
      {children}
    </div>
  );
}

/**
 * The meaning of the ticks or choices of a list (編集・送信…, the roles), once above the list rather than on every row:
 * a list of 30 people would carry 120 buttons. One button opens every term at once, to compare them.
 */
export function TermsHelp({ title = '欄の意味', terms, note }: { title?: string; terms: readonly (readonly [string, ReactNode])[]; note?: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="terms-help">
      <button type="button" className="terms-help-toggle" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)}>
        <span className="help-mark" aria-hidden="true">
          ?
        </span>
        {title}
      </button>
      {open && (
        <div id={id} className="help-text terms-help-body">
          <dl>
            {terms.map(([term, text]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
          {note && <p>{note}</p>}
        </div>
      )}
    </div>
  );
}
