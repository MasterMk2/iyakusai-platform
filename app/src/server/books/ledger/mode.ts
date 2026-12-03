import { validateReason } from '../../../shared/books-ledger.js';
import type { BooksStore } from '../store.js';
import { LedgerRefused } from './refusals.js';
import { bookVersion, LedgerStore, type BookVersion } from './store.js';

// Which book the books tab shows (版 '1'／'2', 2026-12-03). '1': the double-entry journals, until the switch; '2': the
// single-entry book. The new code opens both; an older image opens '1' only, so after the switch it answers 503 for
// the books alone (the other features work) and cannot write the old journals by mistake (要件 §3-3).
// The switch itself (the conversion, then version '2') and its same-day way back are P1's procedure.

export { bookVersion, type BookVersion };

export type BookMode = 'journals' | 'ledger';

export function bookMode(books: BooksStore): BookMode {
  return bookVersion(books) === '2' ? 'ledger' : 'journals';
}

/**
 * Sets the books file's version (P1's switch procedure only). Back to '1' is refused once anything was written to the
 * single-entry book after the switch: the old journals do not have it, so it would look lost (§9 の 15). `force` is
 * for the chair's approved way back only.
 */
export function setBookVersion(books: BooksStore, to: BookVersion, reason: string, opts: { actor: string; now: string; force?: boolean }): void {
  const why = validateReason(reason);
  const ledger = LedgerStore.of(books, { beforeSwitch: true });
  ledger.run(() => {
    const from = bookVersion(books);
    if (from === to) return;
    if (to === '1' && !opts.force) {
      const since = books.meta('ledger.switchedAt');
      if (since && ledger.revisionsAfter(since) > 0) throw new LedgerRefused('ledger_has_new');
    }
    books.setMeta('schema', to);
    if (to === '2') books.setMeta('ledger.switchedAt', opts.now);
    ledger.addRevision('mode', 'books', opts.actor, opts.now, `version_${to}`, why, { version: from }, { version: to });
    books.bumpRevision();
  });
}
