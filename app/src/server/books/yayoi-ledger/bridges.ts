import { BRIDGE_DEFAULT_NAMES, BRIDGE_ROLES, type BridgeRole } from '../../../shared/books-yayoi.js';
import type { AccountRow, BooksStore } from '../store.js';

// The bridge accounts (つなぎの科目, P1y): the account between the two journals when a 収入・支出 goes to 弥生 with its
// 発生 and 決済 apart. Kept in the books' settings under yayoi.bridgeAccounts (the settings can be written in 版 '2').
// Each kind is found in this order: the account chosen in the settings; for an advance, 立替金 of the claims' settings
// (claimAccountId, the old books' 立替金); the account of the default name without 補助科目 (立替金・未払金・未収入金・
// 前払金・前受金). Only a 資産 or 負債 that is not a money account can bridge. None found: the export is refused for
// the transactions that need it (422), and the screen asks for it.

export const BRIDGE_SETTING = 'yayoi.bridgeAccounts';

export interface StoredBridges {
  version: number;
  accounts: Partial<Record<BridgeRole, string | null>>;
  updatedAt: string | null;
  updatedBy: string | null;
}

export function storedBridges(books: BooksStore): StoredBridges {
  return books.setting<StoredBridges>(BRIDGE_SETTING, { version: 0, accounts: {}, updatedAt: null, updatedBy: null });
}

/** An account can bridge: a 資産 or 負債 that is not a money account (立替金・未払金…). */
export const canBridge = (a: AccountRow | null | undefined): a is AccountRow => !!a && a.money !== 1 && (a.kind === 'asset' || a.kind === 'liability');

export interface ResolvedBridge {
  /** The account chosen in the settings (null: not chosen). */
  chosenId: string | null;
  /** The account used (null: none found). */
  account: AccountRow | null;
}

export function resolveBridges(books: BooksStore, accounts: AccountRow[] = books.accounts()): Record<BridgeRole, ResolvedBridge> {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const chosen = storedBridges(books).accounts;
  const claimAccountId = books.setting<string | null>('claimAccountId', null);
  const out = {} as Record<BridgeRole, ResolvedBridge>;
  for (const role of BRIDGE_ROLES) {
    const chosenId = chosen[role] ?? null;
    const picked = chosenId ? byId.get(chosenId) : undefined;
    const claims = role === 'advance' && claimAccountId ? byId.get(claimAccountId) : undefined;
    const named = accounts.find((a) => a.name === BRIDGE_DEFAULT_NAMES[role] && a.sub === '' && canBridge(a));
    const account = canBridge(picked) ? picked : canBridge(claims) ? claims : (named ?? null);
    out[role] = { chosenId, account };
  }
  return out;
}
