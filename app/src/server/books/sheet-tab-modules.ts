import type { BookMode } from './ledger/mode.js';
import type { LedgerStore } from './ledger/store.js';
import type { SheetTab } from './sheets.js';
import type { BooksStore } from './store.js';
import type { Books } from './views.js';

// The master spreadsheet's tabs each part of the books adds (2026-12-03, P0b-3), so a part does not touch sheet-tabs.ts.
// sheetTabs() writes its own tabs first, then the parts' tabs below in `order`, and a line per tab in the 案内 tab.
// - A part with a switch (BOOKS_FEATURES) gives no tab while it is off.
// - Each title starts with the prefix (`ctx.tab(名前)`) and differs from every other tab: two tabs of the same name stop
//   the whole sheet's write (the tests catch it first).
// - No account number, password or other secret goes in a tab (要件 §3-5): the sheet is read by more people than the app.
// - Import the types from this file only (`import type`), so the list below does not make an import cycle.

export interface SheetTabContext {
  books: BooksStore;
  /** The single-entry book (read it through ledger/read.ts). */
  ledger: LedgerStore;
  /** The accounts by id and the names. */
  b: Books;
  fiscalYear: number;
  writtenAt: string;
  /** Which book the books tab works on (版 '1' → 'journals', '2' → 'ledger'). */
  mode: BookMode;
  /** A tab's title with the sheet's prefix. */
  tab: (name: string) => string;
}

export interface SheetTabPart {
  tab: SheetTab;
  /** One line for the 案内 tab: what the tab holds. */
  about: string;
}

export interface SheetTabModule {
  key: string;
  /** Where among the parts' tabs (small first). */
  order: number;
  /** The part's switch (BOOKS_FEATURES); no tab while it is off. */
  feature?: string;
  build: (ctx: SheetTabContext) => SheetTabPart[];
}

/** Every part's tabs. One line each. */
export const BOOKS_SHEET_TAB_MODULES: readonly SheetTabModule[] = [];
