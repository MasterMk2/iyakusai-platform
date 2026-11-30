// Login by e-mail (2026-11-30): the address an access administrator registers for an account from the committee
// roster. Shared by the server (lookup, storage) and the browser (the form tells "this is an address" the same way).

/** Longest address accepted (RFC 5321's path limit). */
export const LOGIN_EMAIL_MAX = 254;

// A plain address: dot-atom local part and a host name with at least one dot. No quoted strings, comments,
// IP literals or non-ASCII; enough for the addresses of a student committee, and nothing that needs escaping in a header.
const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** The address as stored and compared: trimmed and in lower case; null when it is not a plain address. */
export function normalizeLoginEmail(input: string): string | null {
  const value = input.normalize('NFKC').trim().toLowerCase();
  if (value.length > LOGIN_EMAIL_MAX) return null;
  const at = value.lastIndexOf('@');
  if (at < 1 || at !== value.indexOf('@')) return null;
  const local = value.slice(0, at);
  const labels = value.slice(at + 1).split('.');
  if (local.length > 64 || !LOCAL.test(local)) return null;
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels.at(-1)!)) return null;
  return value;
}

/** Typed text that is meant as an address (has an @), so the sign-in looks it up as one. */
export const looksLikeEmail = (input: string): boolean => input.includes('@');
