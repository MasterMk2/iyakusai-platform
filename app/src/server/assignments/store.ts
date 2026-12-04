import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ASSIGNMENT_LIMITS,
  looksLikeDepartment,
  ORGANIZATION_PRESETS,
  takesMembers,
  type AssignmentPosition,
  type AssignmentUnit,
  type OrganizationPresetKey,
} from '../../shared/assignments.js';
import { DEPARTMENT_ORDER } from '../../shared/departments.js';
import { DomainError } from '../domain/types.js';

// 部署の割り振り (2026-12-04): one SQLite file (assignments.sqlite3) beside bulletin.sqlite3, so the backups of the mail
// folder carry it. Departments (units) and posts (positions) are never deleted, only retired, so the record of who was
// where stays readable. A person's departments (members) and posts (holders) are kept apart: a post such as 内務部長
// is not a kind of membership, and one person may hold several (兼任). One version number for the whole file: every
// write sends the one it read and is refused when it moved (the screen reloads). Every change leaves one line of
// history in plain words.

export const ASSIGNMENTS_FILE = 'assignments.sqlite3';
const SCHEMA_VERSION = '2';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS units(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT,
  sort_order INTEGER NOT NULL,
  retired INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS units_name ON units(name);
CREATE TABLE IF NOT EXISTS members(
  user_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  assigned_at TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  PRIMARY KEY(user_id, unit_id)
);
CREATE INDEX IF NOT EXISTS members_unit ON members(unit_id);
CREATE TABLE IF NOT EXISTS positions(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unit_id TEXT,
  sort_order INTEGER NOT NULL,
  retired INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS positions_name ON positions(name);
CREATE TABLE IF NOT EXISTS holders(
  user_id TEXT NOT NULL,
  position_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  assigned_at TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  PRIMARY KEY(user_id, position_id)
);
CREATE INDEX IF NOT EXISTS holders_position ON holders(position_id);
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor_id TEXT NOT NULL, text TEXT NOT NULL);
`;

const newUnitId = () => `du_${randomBytes(6).toString('hex')}`;
const newPositionId = () => `dp_${randomBytes(6).toString('hex')}`;
const invalid = (message: string, field: string): never => {
  throw new DomainError('validation', message, { field });
};
const STALE = 'ほかの人が先に変更しました。最新の内容を読み込み直してから、もう一度操作してください。';

interface RawUnit {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  retired: number;
}

interface RawPosition {
  id: string;
  name: string;
  unit_id: string | null;
  sort_order: number;
  retired: number;
}

export interface UnitChange {
  name?: string;
  /** undefined: unchanged; null: make it a top unit. */
  parentId?: string | null;
  /** Move among its siblings: -1 up, 1 down. */
  move?: -1 | 1;
  retired?: boolean;
}

export interface PositionChange {
  name?: string;
  /** undefined: unchanged; null: a post of the whole committee. */
  unitId?: string | null;
  /** Move in the list: -1 up, 1 down. */
  move?: -1 | 1;
  retired?: boolean;
}

export interface PersonChoice {
  unitIds: string[];
  positionIds: string[];
}

export class AssignmentsStore {
  readonly db: DatabaseSync;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, ASSIGNMENTS_FILE));
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      this.db.exec(SCHEMA);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
      if (!version) {
        this.db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(SCHEMA_VERSION);
        this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('version','1')").run();
      } else if (version.value !== SCHEMA_VERSION) throw new Error('assignments schema version');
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

  version(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key='version'").get() as { value: string } | undefined;
    return Number(row?.value ?? 1);
  }

  /** In a transaction: refuses a stale write, then moves the version on. */
  private begin(expectedVersion: number): void {
    if (expectedVersion !== this.version()) throw new DomainError('conflict', STALE);
    this.db.prepare("UPDATE meta SET value=? WHERE key='version'").run(String(this.version() + 1));
  }

  private log(actorId: string, now: string, text: string): void {
    this.db.prepare('INSERT INTO history(at, actor_id, text) VALUES(?,?,?)').run(now, actorId, text);
  }

  // ---- reading

  units(): AssignmentUnit[] {
    const rows = this.db.prepare('SELECT id, name, parent_id, sort_order, retired FROM units').all() as unknown as RawUnit[];
    return rows.map((r) => ({ id: r.id, name: r.name, parentId: r.parent_id, order: Number(r.sort_order), retired: Number(r.retired) === 1 }));
  }

  positions(): AssignmentPosition[] {
    const rows = this.db.prepare('SELECT id, name, unit_id, sort_order, retired FROM positions').all() as unknown as RawPosition[];
    return rows.map((r) => ({ id: r.id, name: r.name, unitId: r.unit_id, order: Number(r.sort_order), retired: Number(r.retired) === 1 }));
  }

  /** Every person's departments and posts, each in the order they were given. */
  people(): Map<string, PersonChoice> {
    const out = new Map<string, PersonChoice>();
    const entry = (id: string) => {
      let e = out.get(id);
      if (!e) out.set(id, (e = { unitIds: [], positionIds: [] }));
      return e;
    };
    for (const r of this.db.prepare('SELECT user_id, unit_id FROM members ORDER BY user_id, position').all() as unknown as { user_id: string; unit_id: string }[]) entry(r.user_id).unitIds.push(r.unit_id);
    for (const r of this.db.prepare('SELECT user_id, position_id FROM holders ORDER BY user_id, position').all() as unknown as { user_id: string; position_id: string }[]) entry(r.user_id).positionIds.push(r.position_id);
    return out;
  }

  history(limit: number = ASSIGNMENT_LIMITS.history): { at: string; actorId: string; text: string }[] {
    const rows = this.db.prepare('SELECT at, actor_id, text FROM history ORDER BY id DESC LIMIT ?').all(limit) as unknown as { at: string; actor_id: string; text: string }[];
    return rows.map((r) => ({ at: r.at, actorId: r.actor_id, text: r.text }));
  }

  private unit(id: string): AssignmentUnit | undefined {
    return this.units().find((u) => u.id === id);
  }

  private position(id: string): AssignmentPosition | undefined {
    return this.positions().find((p) => p.id === id);
  }

  // ---- departments

  private cleanUnitName(raw: string, exceptId: string | null): string {
    const name = raw.normalize('NFKC').trim();
    if (!name) invalid('部署の名前を入力してください。', 'name');
    if (name.length > ASSIGNMENT_LIMITS.unitName) invalid(`部署の名前は ${ASSIGNMENT_LIMITS.unitName} 文字までです。`, 'name');
    if (this.units().some((u) => u.id !== exceptId && u.name === name)) invalid(`「${name}」はもうあります。別の名前にしてください。`, 'name');
    return name;
  }

  /** A parent must exist, be a top unit, not be retired, and not be the unit itself. A unit with 課 under it stays a top unit. */
  private checkParent(parentId: string | null, selfId: string | null): void {
    if (parentId === null) return;
    const parent = this.unit(parentId);
    if (!parent) invalid('上の部署が見つかりません。読み込み直してください。', 'parentId');
    if (parent!.id === selfId) invalid('自分自身の下には置けません。', 'parentId');
    if (parent!.parentId !== null) invalid('課の下には置けません。部・局の下に置いてください。', 'parentId');
    if (parent!.retired) invalid('使わなくなった部署の下には置けません。', 'parentId');
    if (selfId && this.units().some((u) => u.parentId === selfId && !u.retired)) invalid('この部署の下に課があるため、ほかの部署の下へは動かせません。', 'parentId');
  }

  private nextUnitOrder(parentId: string | null): number {
    const siblings = this.units().filter((u) => u.parentId === parentId);
    return siblings.length ? Math.max(...siblings.map((u) => u.order)) + 1 : 0;
  }

  private insertUnit(name: string, parentId: string | null, actorId: string, now: string): AssignmentUnit {
    if (this.units().length >= ASSIGNMENT_LIMITS.units) invalid(`部署は ${ASSIGNMENT_LIMITS.units} 個までです。使わない部署を減らしてください。`, 'name');
    const unit: AssignmentUnit = { id: newUnitId(), name, parentId, order: this.nextUnitOrder(parentId), retired: false };
    this.db.prepare('INSERT INTO units(id, name, parent_id, sort_order, retired, created_at, created_by) VALUES(?,?,?,?,0,?,?)').run(unit.id, name, parentId, unit.order, now, actorId);
    return unit;
  }

  createUnit(input: { name: string; parentId: string | null }, actorId: string, now: string, expectedVersion: number): AssignmentUnit {
    return this.tx(() => {
      this.begin(expectedVersion);
      const name = this.cleanUnitName(input.name, null);
      this.checkParent(input.parentId, null);
      const unit = this.insertUnit(name, input.parentId, actorId, now);
      const parent = input.parentId ? this.unit(input.parentId)?.name : null;
      this.log(actorId, now, parent ? `部署「${name}」を「${parent}」の下に作りました。` : `部署「${name}」を作りました。`);
      return unit;
    });
  }

  updateUnit(id: string, change: UnitChange, actorId: string, now: string, expectedVersion: number): AssignmentUnit {
    return this.tx(() => {
      this.begin(expectedVersion);
      const before = this.unit(id);
      if (!before) throw new DomainError('not_found', '部署が見つかりません。読み込み直してください。');
      const lines: string[] = [];
      if (change.name !== undefined) {
        const name = this.cleanUnitName(change.name, id);
        if (name !== before.name) {
          this.db.prepare('UPDATE units SET name=? WHERE id=?').run(name, id);
          lines.push(`部署「${before.name}」の名前を「${name}」に変えました。`);
        }
      }
      if (change.parentId !== undefined && change.parentId !== before.parentId) {
        this.checkParent(change.parentId, id);
        this.db.prepare('UPDATE units SET parent_id=?, sort_order=? WHERE id=?').run(change.parentId, this.nextUnitOrder(change.parentId), id);
        const parent = change.parentId ? this.unit(change.parentId)?.name : null;
        lines.push(parent ? `部署「${before.name}」を「${parent}」の下へ動かしました。` : `部署「${before.name}」を一番上の階層へ動かしました。`);
      }
      if (change.move) {
        const current = this.unit(id)!;
        const siblings = this.units()
          .filter((u) => u.parentId === current.parentId)
          .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
        if (this.swap('units', siblings, id, change.move)) lines.push(`部署「${current.name}」の並びを変えました。`);
      }
      if (change.retired !== undefined && change.retired !== before.retired) {
        if (!change.retired && before.parentId && this.unit(before.parentId)?.retired) invalid('上の部署が使わない設定のため、先に上の部署を戻してください。', 'retired');
        this.db.prepare('UPDATE units SET retired=? WHERE id=?').run(change.retired ? 1 : 0, id);
        // Its 課 go with it: no new members can be put in a department under one no longer used.
        if (change.retired) this.db.prepare('UPDATE units SET retired=1 WHERE parent_id=?').run(id);
        lines.push(change.retired ? `部署「${before.name}」を使わない設定にしました（所属していた人の記録は残ります）。` : `部署「${before.name}」をまた使う設定にしました。`);
      }
      for (const line of lines) this.log(actorId, now, line);
      return this.unit(id)!;
    });
  }

  /** Swaps a row with its neighbour and renumbers the group, so equal orders (possible by hand) cannot stall a move. */
  private swap(table: 'units' | 'positions', group: { id: string }[], id: string, by: -1 | 1): boolean {
    const at = group.findIndex((u) => u.id === id);
    if (at === -1 || !group[at + by]) return false;
    const next = [...group];
    [next[at], next[at + by]] = [next[at + by]!, next[at]!];
    next.forEach((u, i) => this.db.prepare(`UPDATE ${table} SET sort_order=? WHERE id=?`).run(i, u.id));
    return true;
  }

  // ---- posts

  private cleanPositionName(raw: string, exceptId: string | null): string {
    const name = raw.normalize('NFKC').trim();
    if (!name) invalid('役職の名前を入力してください。', 'name');
    if (name.length > ASSIGNMENT_LIMITS.positionName) invalid(`役職の名前は ${ASSIGNMENT_LIMITS.positionName} 文字までです。`, 'name');
    if (this.positions().some((p) => p.id !== exceptId && p.name === name)) invalid(`役職「${name}」はもうあります。別の名前にしてください。`, 'name');
    return name;
  }

  private checkPositionUnit(unitId: string | null): void {
    if (unitId === null) return;
    const unit = this.unit(unitId);
    if (!unit) invalid('部署が見つかりません。読み込み直してください。', 'unitId');
    if (unit!.retired) invalid('使わない設定の部署には結びつけられません。', 'unitId');
  }

  private insertPosition(name: string, unitId: string | null, actorId: string, now: string): AssignmentPosition {
    const all = this.positions();
    if (all.length >= ASSIGNMENT_LIMITS.positions) invalid(`役職は ${ASSIGNMENT_LIMITS.positions} 個までです。使わない役職を減らしてください。`, 'name');
    const position: AssignmentPosition = { id: newPositionId(), name, unitId, order: all.length ? Math.max(...all.map((p) => p.order)) + 1 : 0, retired: false };
    this.db.prepare('INSERT INTO positions(id, name, unit_id, sort_order, retired, created_at, created_by) VALUES(?,?,?,?,0,?,?)').run(position.id, name, unitId, position.order, now, actorId);
    return position;
  }

  createPosition(input: { name: string; unitId: string | null }, actorId: string, now: string, expectedVersion: number): AssignmentPosition {
    return this.tx(() => {
      this.begin(expectedVersion);
      const name = this.cleanPositionName(input.name, null);
      this.checkPositionUnit(input.unitId);
      const position = this.insertPosition(name, input.unitId, actorId, now);
      const unit = input.unitId ? this.unit(input.unitId)?.name : null;
      this.log(actorId, now, unit ? `役職「${name}」（${unit}）を作りました。` : `役職「${name}」を作りました。`);
      return position;
    });
  }

  updatePosition(id: string, change: PositionChange, actorId: string, now: string, expectedVersion: number): AssignmentPosition {
    return this.tx(() => {
      this.begin(expectedVersion);
      const before = this.position(id);
      if (!before) throw new DomainError('not_found', '役職が見つかりません。読み込み直してください。');
      const lines: string[] = [];
      if (change.name !== undefined) {
        const name = this.cleanPositionName(change.name, id);
        if (name !== before.name) {
          this.db.prepare('UPDATE positions SET name=? WHERE id=?').run(name, id);
          lines.push(`役職「${before.name}」の名前を「${name}」に変えました。`);
        }
      }
      if (change.unitId !== undefined && change.unitId !== before.unitId) {
        this.checkPositionUnit(change.unitId);
        this.db.prepare('UPDATE positions SET unit_id=? WHERE id=?').run(change.unitId, id);
        const unit = change.unitId ? this.unit(change.unitId)?.name : null;
        lines.push(unit ? `役職「${before.name}」を「${unit}」の役職にしました。` : `役職「${before.name}」を委員会全体の役職にしました。`);
      }
      if (change.move) {
        const group = this.positions()
          .filter((p) => p.retired === before.retired)
          .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
        if (this.swap('positions', group, id, change.move)) lines.push(`役職「${before.name}」の並びを変えました。`);
      }
      if (change.retired !== undefined && change.retired !== before.retired) {
        this.db.prepare('UPDATE positions SET retired=? WHERE id=?').run(change.retired ? 1 : 0, id);
        lines.push(change.retired ? `役職「${before.name}」を使わない設定にしました（就いていた人の記録は残ります）。` : `役職「${before.name}」をまた使う設定にしました。`);
      }
      for (const line of lines) this.log(actorId, now, line);
      return this.position(id)!;
    });
  }

  // ---- people

  /** Replaces one person's departments and posts. A retired department or post can be kept but not newly given. */
  setPerson(userId: string, personName: string, next: PersonChoice, actorId: string, now: string, expectedVersion: number): void {
    this.tx(() => {
      this.begin(expectedVersion);
      const units = new Map(this.units().map((u) => [u.id, u]));
      const positions = new Map(this.positions().map((p) => [p.id, p]));
      const before = this.people().get(userId) ?? { unitIds: [], positionIds: [] };
      if (next.unitIds.length > ASSIGNMENT_LIMITS.perPerson) invalid(`ひとりの所属は ${ASSIGNMENT_LIMITS.perPerson} つまでです。`, 'unitIds');
      if (next.positionIds.length > ASSIGNMENT_LIMITS.positionsPerPerson) invalid(`ひとりの役職は ${ASSIGNMENT_LIMITS.positionsPerPerson} つまでです。`, 'positionIds');
      const check = <T extends { name: string; retired: boolean }>(ids: string[], known: Map<string, T>, had: string[], what: string, field: string) => {
        const seen = new Set<string>();
        for (const id of ids) {
          const item = known.get(id);
          if (!item) invalid(`${what}が見つかりません。読み込み直してください。`, field);
          if (seen.has(id)) invalid(`「${item!.name}」が二度入っています。`, field);
          seen.add(id);
          if (item!.retired && !had.includes(id)) invalid(`「${item!.name}」は使わない設定のため、新しく入れられません。`, field);
        }
      };
      check(next.unitIds, units, before.unitIds, '部署', 'unitIds');
      // A 部 with 課 takes nobody directly (its head holds a post); someone already in it stays until moved to a 課.
      const all = [...units.values()];
      for (const id of next.unitIds) {
        const unit = units.get(id)!;
        if (!unit.retired && !before.unitIds.includes(id) && !takesMembers(unit, all)) invalid(`「${unit.name}」には課があるため、直接は所属できません。課を選んでください（部長などは役職で付けます）。`, 'unitIds');
      }
      check(next.positionIds, positions, before.positionIds, '役職', 'positionIds');
      const names = (ids: string[], known: Map<string, { name: string }>) => (ids.length ? ids.map((id) => known.get(id)?.name ?? '（不明）').join('・') : 'なし');
      const lines: string[] = [];
      if (names(before.unitIds, units) !== names(next.unitIds, units)) {
        this.db.prepare('DELETE FROM members WHERE user_id=?').run(userId);
        next.unitIds.forEach((id, i) => this.db.prepare('INSERT INTO members(user_id, unit_id, position, assigned_at, assigned_by) VALUES(?,?,?,?,?)').run(userId, id, i, now, actorId));
        lines.push(`${personName} さんの所属を「${names(before.unitIds, units)}」から「${names(next.unitIds, units)}」に変えました。`);
      }
      if (names(before.positionIds, positions) !== names(next.positionIds, positions)) {
        this.db.prepare('DELETE FROM holders WHERE user_id=?').run(userId);
        next.positionIds.forEach((id, i) => this.db.prepare('INSERT INTO holders(user_id, position_id, position, assigned_at, assigned_by) VALUES(?,?,?,?,?)').run(userId, id, i, now, actorId));
        lines.push(`${personName} さんの役職を「${names(before.positionIds, positions)}」から「${names(next.positionIds, positions)}」に変えました。`);
      }
      for (const line of lines) this.log(actorId, now, line);
    });
  }

  /**
   * Takes over what the Discord roles say (names that look like a department only, see looksLikeDepartment): creates
   * the departments not here yet (a 課 under the 部 before it in the committee's order) and puts the people who are in
   * no department yet in the departments of their roles (not in a 部 that has 課: see takesMembers). People already in
   * one are left as they are; posts are not guessed from the roles.
   */
  importFromDiscord(people: { id: string; name: string; departments: string[] }[], actorId: string, now: string, expectedVersion: number): { unitsCreated: number; peopleAssigned: number } {
    return this.tx(() => {
      this.begin(expectedVersion);
      const wanted = [...new Set(people.flatMap((p) => p.departments).map((d) => d.normalize('NFKC').trim()).filter(looksLikeDepartment))];
      const known = DEPARTMENT_ORDER.filter((d) => wanted.includes(d));
      const ordered = [...known, ...wanted.filter((d) => !known.includes(d)).sort((a, b) => a.localeCompare(b, 'ja'))];
      let unitsCreated = 0;
      for (const name of ordered) {
        if (this.units().some((u) => u.name === name)) continue;
        let parentId: string | null = null;
        const at = DEPARTMENT_ORDER.indexOf(name);
        if (at > 0 && name.endsWith('課')) {
          for (let i = at - 1; i >= 0; i--) {
            const candidate = DEPARTMENT_ORDER[i]!;
            if (candidate.endsWith('課')) continue;
            parentId = this.units().find((u) => u.name === candidate && u.parentId === null && !u.retired)?.id ?? null;
            break;
          }
        }
        this.insertUnit(name, parentId, actorId, now);
        unitsCreated++;
      }
      const live = this.units();
      // A 部 with 課 takes nobody directly: someone whose role is only that 部 is left for a 課 to be chosen by hand.
      const byName = new Map(live.filter((u) => takesMembers(u, live)).map((u) => [u.name, u]));
      const current = this.people();
      let peopleAssigned = 0;
      for (const p of people) {
        if (current.get(p.id)?.unitIds.length) continue;
        const units = [...new Set(p.departments.map((d) => byName.get(d.normalize('NFKC').trim())).filter((u): u is AssignmentUnit => !!u))].slice(0, ASSIGNMENT_LIMITS.perPerson);
        if (!units.length) continue;
        units.forEach((u, i) => this.db.prepare('INSERT INTO members(user_id, unit_id, position, assigned_at, assigned_by) VALUES(?,?,?,?,?)').run(p.id, u.id, i, now, actorId));
        peopleAssigned++;
      }
      this.log(actorId, now, `Discord のロールから取り込みました（部署 ${unitsCreated} 個を作成・${peopleAssigned} 人に所属を設定）。`);
      return { unitsCreated, peopleAssigned };
    });
  }

  /**
   * Switches to a year's organisation (ORGANIZATION_PRESETS): its departments and posts are created when missing,
   * put back in use, placed and ordered as in its list; the departments and posts not in its list are retired (kept
   * for the record, and can be put back). Nobody's departments or posts are changed.
   */
  applyPreset(key: OrganizationPresetKey, actorId: string, now: string, expectedVersion: number): string {
    return this.tx(() => {
      this.begin(expectedVersion);
      const preset = ORGANIZATION_PRESETS[key];
      const count = { unitsCreated: 0, unitsRestored: 0, unitsRetired: 0, positionsCreated: 0, positionsRestored: 0, positionsRetired: 0 };
      const keepUnits = new Set<string>();
      // Tops first, then each 課 under its 部. A unit left out that hung under a kept one becomes a top unit below (and is
      // retired), so the two levels hold.
      const place = (name: string, parentId: string | null, order: number): string => {
        let unit = this.units().find((u) => u.name === name);
        if (!unit) {
          unit = this.insertUnit(name, parentId, actorId, now);
          count.unitsCreated++;
        } else if (unit.retired) count.unitsRestored++;
        this.db.prepare('UPDATE units SET parent_id=?, sort_order=?, retired=0 WHERE id=?').run(parentId, order, unit.id);
        keepUnits.add(unit.id);
        return unit.id;
      };
      preset.units.forEach((top, i) => place(top.name, null, i));
      preset.units.forEach((top) => {
        const parentId = this.units().find((u) => u.name === top.name)!.id;
        top.children.forEach((child, j) => place(child, parentId, j));
      });
      for (const unit of this.units()) {
        if (keepUnits.has(unit.id)) continue;
        // A unit left out whose parent is kept, or the other way round, is set on its own, so no kept 課 hangs under a retired 部.
        if (unit.parentId && keepUnits.has(unit.parentId)) this.db.prepare('UPDATE units SET parent_id=NULL WHERE id=?').run(unit.id);
        if (!unit.retired) {
          this.db.prepare('UPDATE units SET retired=1 WHERE id=?').run(unit.id);
          count.unitsRetired++;
        }
      }
      const unitByName = new Map(this.units().map((u) => [u.name, u.id]));
      const keepPositions = new Set<string>();
      preset.positions.forEach((p, i) => {
        const unitId = p.unit ? unitByName.get(p.unit) ?? null : null;
        let position = this.positions().find((x) => x.name === p.name);
        if (!position) {
          position = this.insertPosition(p.name, unitId, actorId, now);
          count.positionsCreated++;
        } else if (position.retired) count.positionsRestored++;
        this.db.prepare('UPDATE positions SET unit_id=?, sort_order=?, retired=0 WHERE id=?').run(unitId, i, position.id);
        keepPositions.add(position.id);
      });
      for (const position of this.positions()) {
        if (keepPositions.has(position.id) || position.retired) continue;
        this.db.prepare('UPDATE positions SET retired=1 WHERE id=?').run(position.id);
        count.positionsRetired++;
      }
      const summary =
        `${preset.label}の組織にしました。部署：新しく ${count.unitsCreated}・戻した ${count.unitsRestored}・使わない設定 ${count.unitsRetired}。` +
        `役職：新しく ${count.positionsCreated}・戻した ${count.positionsRestored}・使わない設定 ${count.positionsRetired}。委員の所属と役職は変えていません。`;
      this.log(actorId, now, summary);
      return summary;
    });
  }
}
