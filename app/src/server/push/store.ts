import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PUSH_DEVICES_MAX, PUSH_KINDS, type PushDevice, type PushKind } from '../../shared/push.js';
import type { PushTarget } from './webpush.js';

// Push notifications (2026-12-04): push.sqlite3 next to mail.sqlite3. Which devices receive whose notifications
// (the browser's endpoint and keys) and which kinds each person wants. Nothing here is the committee's record: losing
// the file only means that members turn notifications on again. The endpoint is a capability (whoever knows it can
// make the device show something only with the server's key), so it is never logged or shown.

export const PUSH_FILE = 'push.sqlite3';
const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_success_at TEXT,
  last_failure_at TEXT,
  last_failure TEXT
);
CREATE INDEX IF NOT EXISTS subscriptions_user ON subscriptions(user_id);
CREATE TABLE IF NOT EXISTS prefs(user_id TEXT PRIMARY KEY, kinds_json TEXT NOT NULL, updated_at TEXT NOT NULL);
`;

export interface StoredSubscription extends PushTarget {
  id: string;
  userId: string;
}

interface RawSubscription {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  created_at: string;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_failure: string | null;
}

/** Every kind on: a person who adds a device gets everything they can receive until they turn some off. */
export const DEFAULT_PREFS: Record<PushKind, boolean> = Object.fromEntries(PUSH_KINDS.map((k) => [k, true])) as Record<PushKind, boolean>;

export class PushStore {
  readonly db: DatabaseSync;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, PUSH_FILE));
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      this.db.exec(SCHEMA);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
      if (!version) this.db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(SCHEMA_VERSION);
      else if (version.value !== SCHEMA_VERSION) throw new Error('push schema version');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Adds this device for the person, or moves it to them (a shared PC, a phone handed on): one endpoint belongs to one
   * person. A person keeps their newest devices only.
   */
  subscribe(userId: string, target: PushTarget, label: string, now: string): void {
    this.tx(() => {
      const existing = this.db.prepare('SELECT id FROM subscriptions WHERE endpoint=?').get(target.endpoint) as { id: string } | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE subscriptions SET user_id=?, p256dh=?, auth=?, label=?, created_at=?, last_success_at=NULL, last_failure_at=NULL, last_failure=NULL WHERE id=?')
          .run(userId, target.p256dh, target.auth, label, now, existing.id);
      } else {
        this.db
          .prepare('INSERT INTO subscriptions(id,user_id,endpoint,p256dh,auth,label,created_at) VALUES(?,?,?,?,?,?,?)')
          .run(`ps_${randomBytes(8).toString('hex')}`, userId, target.endpoint, target.p256dh, target.auth, label, now);
      }
      const extra = this.db.prepare('SELECT id FROM subscriptions WHERE user_id=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?').all(userId, PUSH_DEVICES_MAX) as { id: string }[];
      for (const row of extra) this.db.prepare('DELETE FROM subscriptions WHERE id=?').run(row.id);
    });
  }

  /** Who this device's endpoint belongs to, or null. */
  ownerOf(endpoint: string): string | null {
    return (this.db.prepare('SELECT user_id FROM subscriptions WHERE endpoint=?').get(endpoint) as { user_id: string } | undefined)?.user_id ?? null;
  }

  removeEndpoint(endpoint: string): boolean {
    return Number(this.db.prepare('DELETE FROM subscriptions WHERE endpoint=?').run(endpoint).changes) > 0;
  }

  /** Removes one of the person's own devices; false when it is not theirs (or gone). */
  removeOwn(userId: string, id: string): boolean {
    return Number(this.db.prepare('DELETE FROM subscriptions WHERE id=? AND user_id=?').run(id, userId).changes) > 0;
  }

  removeById(id: string): void {
    this.db.prepare('DELETE FROM subscriptions WHERE id=?').run(id);
  }

  devices(userId: string): PushDevice[] {
    const rows = this.db.prepare('SELECT * FROM subscriptions WHERE user_id=? ORDER BY created_at DESC, id DESC').all(userId) as unknown as RawSubscription[];
    return rows.map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, lastSuccessAt: r.last_success_at, lastFailureAt: r.last_failure_at, lastFailure: r.last_failure }));
  }

  /** The devices of these people, for sending. */
  targetsOf(userIds: readonly string[]): StoredSubscription[] {
    if (userIds.length === 0) return [];
    const rows = this.db.prepare(`SELECT * FROM subscriptions WHERE user_id IN (${userIds.map(() => '?').join(',')})`).all(...userIds) as unknown as RawSubscription[];
    return rows.map((r) => ({ id: r.id, userId: r.user_id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth }));
  }

  recordSuccess(id: string, at: string): void {
    this.db.prepare('UPDATE subscriptions SET last_success_at=?, last_failure_at=NULL, last_failure=NULL WHERE id=?').run(at, id);
  }

  recordFailure(id: string, at: string, why: string): void {
    this.db.prepare('UPDATE subscriptions SET last_failure_at=?, last_failure=? WHERE id=?').run(at, why, id);
  }

  prefs(userId: string): Record<PushKind, boolean> {
    const row = this.db.prepare('SELECT kinds_json FROM prefs WHERE user_id=?').get(userId) as { kinds_json: string } | undefined;
    const stored = row ? (JSON.parse(row.kinds_json) as Partial<Record<PushKind, boolean>>) : {};
    // A kind added later starts on, like a new device.
    return Object.fromEntries(PUSH_KINDS.map((k) => [k, typeof stored[k] === 'boolean' ? stored[k] : DEFAULT_PREFS[k]])) as Record<PushKind, boolean>;
  }

  setPrefs(userId: string, prefs: Record<PushKind, boolean>, now: string): void {
    this.db
      .prepare('INSERT INTO prefs(user_id,kinds_json,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET kinds_json=excluded.kinds_json, updated_at=excluded.updated_at')
      .run(userId, JSON.stringify(prefs), now);
  }
}
