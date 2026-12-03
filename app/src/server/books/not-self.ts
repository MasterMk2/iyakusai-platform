import { DomainError } from '../domain/types.js';

// Someone other than the person checks (本人以外の確認, 2026-12-03, the chair's decision; the draft by-laws ask that a
// payment to a person is checked by someone other than that person). First for the claims (#110): a member does not
// approve, pay back or take back the payment of their own claim. The same rule for every part of the books: a
// purchase request is not approved by its requester, a cash entry's second check is not its own entrant's, a
// payment to a person is not confirmed by that person. Each part keeps its own wording of the refusal.

/** Whether this person is the one the thing belongs to (its claimant, requester, entrant or payee). */
export function isSelf(actorId: string, ownerId: string | null | undefined): boolean {
  return typeof ownerId === 'string' && ownerId !== '' && ownerId === actorId;
}

/** Refuses (403) when the person acting is the one the thing belongs to. A thing not found is left to the caller. */
export function requireNotSelf(actorId: string, ownerId: string | null | undefined, message: string): void {
  if (isSelf(actorId, ownerId)) throw new DomainError('forbidden', message);
}

/** The things among these that belong to the person acting (to name them in one refusal for a batch). */
export function ownedBySelf<T>(actorId: string, items: readonly T[], ownerOf: (item: T) => string | null | undefined): T[] {
  return items.filter((item) => isSelf(actorId, ownerOf(item)));
}
