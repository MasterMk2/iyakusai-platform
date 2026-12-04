import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FileboxIngestConfig } from './filebox/ingest-config.js';
import type { AccountView, BooksHistoryView } from '../../shared/books.js';
import type { AccountingPermission } from '../../shared/payments.js';
import type { ContactRouteDeps } from '../contacts/routes.js';
import type { User } from '../domain/types.js';
import type { OrganizationsStore } from '../organizations/store.js';
import type { PaymentsStore } from '../payments/store.js';
import type { SheetsSync } from './sheets.js';
import type { BooksStore, HistoryRow } from './store.js';
import type { Books } from './views.js';

// What each part of 会計 gets to add its own API (2026-12-03, P0a). registerBooksRoutes (routes.ts) checks who is
// asking and opens the book once, then calls every part's register<Part>Routes with this context: a part writes its
// routes in its own folder (claims/, cash/, statements/…) and adds one line to the list in routes.ts.

export interface BooksRouteDeps extends ContactRouteDeps {
  payments: PaymentsStore | null;
  organizations: OrganizationsStore | null;
  now: () => number;
  /** The spreadsheet's writer, when books-sheets.json is set up. */
  sheets: SheetsSync | null;
  /** The spreadsheet's address, for the link on the settings screen (only shown to the accounting section). */
  sheetsUrl?: string | null;
  /** The accounting permissions of a person (the payments' grants); none when the payments are off. */
  permissionsOf: (user: User) => AccountingPermission[];
  /** The key of the members' refund accounts (books-refund.json, 立替精算 A); absent or null: they cannot be saved or read. */
  refundKey?: Buffer | null;
  /** The keys of the 証憑 intake (books-filebox-ingest.json, 2026-12-04); absent or null: its routes do not exist. */
  fileboxIngest?: FileboxIngestConfig | null;
  /** The request came through the trusted reverse proxy (from the internet): the internal routes answer 404. */
  fromTrustedProxy?: (request: FastifyRequest) => boolean;
}

export interface BooksRouteContext {
  readonly store: BooksStore;
  readonly deps: BooksRouteDeps;
  /** A committee member (not temporary staff): every member may use the parts meant for members. */
  member(request: FastifyRequest): User;
  /** A member with 会計を見る (403 otherwise). */
  viewer(request: FastifyRequest): User;
  /** A member with 会計の確定 (403 otherwise). */
  editor(request: FastifyRequest): User;
  can(user: User, permission: AccountingPermission): boolean;
  /** Runs a write and turns input errors and refused writes (BooksValidationError, BooksRefused…) into 422 / 409. */
  checked<T>(fn: () => T): T;
  /** A person's name as the screens show it. */
  nameOf(userId: string): string;
  /** A person's departments (部局), without 臨時スタッフ. */
  departmentsOf(user: User): string[];
  /** Today in Japan, YYYY-MM-DD. */
  today(): string;
  thisYear(): number;
  /** The fiscal year of a day (the settings' first month). */
  yearOf(day: string): number;
  /** The accounts and the names, read once for a list. */
  books(): Books;
  /** After every write: the spreadsheet is written again (after its pause). */
  changed(): void;
  accountViews(): AccountView[];
  historyView(h: HistoryRow): BooksHistoryView;
  /** Whether a part is switched on (BOOKS_FEATURES; off by default). */
  featureOn(key: string): boolean;
  /** 404 while a part is switched off, so its API is not there for anyone. */
  requireFeature(key: string): void;
  /** The words for this part's history entries; null for an action that is not its own. */
  addHistoryText(text: (h: HistoryRow) => string | null): void;
  /** A count on this section's switch (BooksSummary.sectionCounts[key]), for the members who see the summary. */
  addSummaryCount(key: string, count: (fiscalYear: number) => number): void;
}

/** A part's routes: register<Part>Routes(app, ctx). */
export type BooksRouteModule = (app: FastifyInstance, ctx: BooksRouteContext) => void;

/** The numbers and texts of a history entry's detail, for its words. */
export function historyDetail(h: HistoryRow) {
  const d = h.detail ?? {};
  const n = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : 0);
  const s = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  const withNote = (text: string) => (s('note') ? `${text}（${s('note')}）` : text);
  return { d, n, s, withNote };
}
