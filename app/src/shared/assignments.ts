/**
 * 部署の割り振り (2026-12-04): which 部・局・課 each committee member belongs to (所属: its 委員, the members who hold no post of it) and which
 * posts (役職: 委員長, 内務部長, 会計監査…) they hold, kept by the app itself. Both lists are edited on the screen (a 部 or
 * 局 at the top, its 課 under it; a post may point at the department it heads), so a new year's organisation needs no
 * code change; the 2026 and 2027 organisations can be set up with one button (ORGANIZATION_PRESETS). One person can be
 * in several departments and hold several posts (兼任). Only the app keeps it: nothing here changes the Discord roles,
 * and the permissions of the app still follow the roles. The screen shows where the two differ.
 * Rules and reasons: ../../docs/assignments.md.
 */

export const ASSIGNMENT_LIMITS = {
  unitName: 30,
  units: 60,
  positionName: 30,
  positions: 80,
  /** Departments one person can be in at a time. */
  perPerson: 6,
  /** Posts one person can hold at a time (兼任). */
  positionsPerPerson: 6,
  history: 50,
} as const;

export interface AssignmentUnit {
  id: string;
  name: string;
  /** The 部・局 this 課 is under; null for a 部・局 (or a unit on its own, such as 役員会). */
  parentId: string | null;
  /** Its place among its siblings (0 first). */
  order: number;
  /** A unit no longer used: kept for the record, no new members, shown apart. */
  retired: boolean;
}

/** A post (役職). Several people may hold the same post; one person may hold several. */
export interface AssignmentPosition {
  id: string;
  name: string;
  /** The department it heads or belongs to (内務部長 → 内務部); null for a post of the whole committee (委員長, 会計監査). */
  unitId: string | null;
  /** Its place in the list (0 first). */
  order: number;
  /** A post no longer used: kept for the record, nobody new can be given it. */
  retired: boolean;
}

export interface AssignmentPerson {
  /** The app's account id. */
  id: string;
  name: string;
  /** The departments read from the person's Discord roles (as everywhere else in the app). */
  discordDepartments: string[];
  /** The departments the person is in (所属), in the order they were given. */
  unitIds: string[];
  /** The posts the person holds (役職), in the order they were given. */
  positionIds: string[];
}

export interface AssignmentHistoryEntry {
  at: string;
  actorName: string;
  text: string;
}

/** GET /api/assignments (マスター管理者 only; 404 for everyone else and when off). */
export interface AssignmentsResponse {
  /** Every change moves it; a write sends the one it read (409 when it moved). */
  version: number;
  units: AssignmentUnit[];
  positions: AssignmentPosition[];
  people: AssignmentPerson[];
  history: AssignmentHistoryEntry[];
  /** The organisations that can be set up with one button. */
  presets: { key: OrganizationPresetKey; label: string }[];
}

export interface AssignmentsImportResult {
  data: AssignmentsResponse;
  unitsCreated: number;
  peopleAssigned: number;
}

export interface AssignmentsPresetResult {
  data: AssignmentsResponse;
  /** What the switch did, in plain words, for the message on the screen. */
  summary: string;
}

// ---- the organisations of a year (the chair's lists, 2026-12-04)

export interface OrganizationPreset {
  label: string;
  /** Top units with their 課 (a top unit with no 課 has an empty list). */
  units: { name: string; children: string[] }[];
  /** Posts in the order of the list, with the department they head (null: the whole committee). */
  positions: { name: string; unit: string | null }[];
}

export const ORGANIZATION_PRESETS = {
  '2026': {
    label: '2026年度',
    units: [
      { name: '総務部', children: ['会計課', 'システム課'] },
      { name: '内務部', children: ['企画課', '会場課'] },
      { name: '外務部', children: ['広報課', '渉外課'] },
    ],
    positions: [
      { name: '委員長', unit: null },
      { name: '副委員長', unit: null },
      { name: '内務部長', unit: '内務部' },
      { name: '外務部長', unit: '外務部' },
      { name: '総務部長', unit: '総務部' },
      { name: '企画課長', unit: '企画課' },
      { name: '会場課長', unit: '会場課' },
      { name: '渉外課長', unit: '渉外課' },
      { name: '広報課長', unit: '広報課' },
      { name: '会計課長', unit: '会計課' },
      { name: 'システム課長', unit: 'システム課' },
      { name: '会計監査', unit: null },
    ],
  },
  '2027': {
    label: '2027年度',
    units: [
      { name: '内務部', children: ['出展管理課', '会場・設備課'] },
      { name: '外務部', children: [] },
      { name: '制作部', children: ['広報課', 'デザイン課'] },
      { name: 'システム局', children: [] },
      { name: '会計局', children: [] },
    ],
    positions: [
      { name: '委員長', unit: null },
      { name: '副委員長', unit: null },
      { name: '内務部長', unit: '内務部' },
      { name: '外務部長', unit: '外務部' },
      { name: '外務部副部長', unit: '外務部' },
      { name: '制作部長', unit: '制作部' },
      { name: 'システム局長', unit: 'システム局' },
      { name: '会計局長', unit: '会計局' },
      { name: '会計監査', unit: null },
      { name: '出展管理課長', unit: '出展管理課' },
      { name: '会場・設備課長', unit: '会場・設備課' },
      { name: '広報課長', unit: '広報課' },
      { name: 'デザイン課長', unit: 'デザイン課' },
    ],
  },
} as const satisfies Record<string, OrganizationPreset>;

export type OrganizationPresetKey = keyof typeof ORGANIZATION_PRESETS;
export const ORGANIZATION_PRESET_KEYS = Object.keys(ORGANIZATION_PRESETS) as OrganizationPresetKey[];

// ---- order and comparison

/**
 * The units in the order of the screen: each top unit, its 課 after it. Retired ones last (in the same shape).
 * A unit whose parent is missing is treated as a top unit.
 */
export function orderedUnits(units: readonly AssignmentUnit[]): AssignmentUnit[] {
  const ids = new Set(units.map((u) => u.id));
  const byOrder = (a: AssignmentUnit, b: AssignmentUnit) => a.order - b.order || a.name.localeCompare(b.name, 'ja');
  const tops = units.filter((u) => u.parentId === null || !ids.has(u.parentId)).sort(byOrder);
  const out: AssignmentUnit[] = [];
  for (const retired of [false, true]) {
    for (const top of tops) {
      if (top.retired === retired) out.push(top);
      out.push(...units.filter((u) => u.parentId === top.id && (u.retired || top.retired) === retired).sort(byOrder));
    }
  }
  return out;
}

/**
 * Whether people can be put in this unit directly (所属). A 部 or 局 with 課 in use under it cannot: its members are in
 * its 課, and its head holds a post (the chair, 2026-12-04: 内務部 and 制作部 have nobody of their own but the 部長).
 * A unit with no 課 (2027's 外務部, システム局, 会計局) and every 課 can. Retired units cannot take anyone new.
 */
export function takesMembers(unit: AssignmentUnit, units: readonly AssignmentUnit[]): boolean {
  return !unit.retired && !units.some((u) => u.parentId === unit.id && !u.retired);
}

/** The posts in the order of the screen: in use first, each group by its place in the list. */
export function orderedPositions(positions: readonly AssignmentPosition[]): AssignmentPosition[] {
  return [...positions].sort((a, b) => Number(a.retired) - Number(b.retired) || a.order - b.order || a.name.localeCompare(b.name, 'ja'));
}

/** The names of the units a person is in (a 課 does not bring its 部). Compared with the roles to show what differs. */
export function assignedNames(unitIds: readonly string[], units: readonly AssignmentUnit[]): string[] {
  const byId = new Map(units.map((u) => [u.id, u]));
  return [...new Set(unitIds.map((id) => byId.get(id)?.name).filter((n): n is string => !!n))];
}

/**
 * Whether a name read from a person's roles is a department ("総務部", "会計局", "企画課", "役員会"): it ends in 部・局・課・会
 * and has no brackets. Anything else (a description such as the demo's "閲覧者（サポート・請求）") is neither taken over
 * nor compared.
 */
export function looksLikeDepartment(name: string): boolean {
  const n = name.normalize('NFKC').trim();
  return n.length > 0 && n.length <= ASSIGNMENT_LIMITS.unitName && /[部局課会]$/.test(n) && !/[()（）[\]【】]/.test(n) && n !== '委員会';
}

/** The names in one list and not the other, both ways. */
export function assignmentDifference(app: readonly string[], discord: readonly string[]): { onlyApp: string[]; onlyDiscord: string[] } {
  const roles = discord.filter(looksLikeDepartment);
  return { onlyApp: app.filter((n) => !roles.includes(n)), onlyDiscord: roles.filter((n) => !app.includes(n)) };
}
