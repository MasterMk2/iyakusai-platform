// The parts of 会計 that are switched on one by one (機能の切り替え, 2026-12-03, P0a). A part merged into main before it
// is finished stays off, so whoever next deploys main does not show it: off is the default, and only 会計の確定 turns
// a part on (会計の設定). The switch hides the part's section and its API (404 while off); the data stays.
// The parts that exist today (立替精算・帳簿・残高と予算・入金確認・弥生・設定) are not switches: they always show.

export interface BooksFeature {
  /** The key in the settings, the API and BooksMe.features: a-z, digits and '-'. */
  key: string;
  /** Its name on the settings screen. */
  label: string;
  /** The part (担当) that makes it: A, B, C… */
  owner: string;
}

/**
 * The switches, in the order the settings show them. Each part adds its own line, e.g.
 * `{ key: 'cash', label: '現金出納帳・金庫', owner: 'B' },`
 */
export const BOOKS_FEATURES: readonly BooksFeature[] = [
  { key: 'claims-refund', label: '立替精算：返金先と総合振込のファイル', owner: 'A' },
  { key: 'ledger-switch', label: '単式の帳簿への切り替えの下見', owner: 'P1' },
  { key: 'filebox', label: '証憑：領収書・請求書を先に入れて、あとで帳簿に添付する', owner: 'UI' },
  { key: 'cash', label: '現金出納帳・金庫（現金の出し入れ・2 人目の確認・実査。単式の帳簿に切り替えたあとに出る）', owner: 'B' },
];

export const BOOKS_FEATURE_KEY = /^[a-z][a-z0-9-]{0,39}$/;

/** GET /api/books/features, and the answer of PUT. */
export interface BooksFeaturesResponse {
  features: (BooksFeature & { enabled: boolean })[];
  /** The switches' version (409 for an older screen). */
  version: number;
}
