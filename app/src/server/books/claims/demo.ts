import type { BooksDemoContext } from '../demo.js';
import type { BooksStore } from '../store.js';
import { claimsStore } from './store.js';

// The demo's claim (SMM_AUTH_MODE=demo): one claim of 閲覧担当B waiting for a check. Moved here from demo.ts unchanged
// (2026-12-03, P0a). Made-up names only.

export function seedClaimsDemo(store: BooksStore, demo: BooksDemoContext): void {
  const claimant = demo.users.find((u) => u.id === 'u-viewer-b') ?? demo.users[0];
  if (!claimant) return;
  claimsStore(store).createClaim(
    { spentOn: demo.day('08-20'), amountYen: 1_980, payee: '合成文具店', purpose: '受付用のペンとクリップ', department: '', accountId: demo.id('事務用品費'), preapproval: '' },
    demo.year,
    { id: claimant.id, name: claimant.displayName },
    'demo-claim-0000000001',
    demo.now,
  );
}
