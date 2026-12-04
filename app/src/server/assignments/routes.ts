import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ASSIGNMENT_LIMITS,
  ORGANIZATION_PRESET_KEYS,
  ORGANIZATION_PRESETS,
  type AssignmentsImportResult,
  type AssignmentsPresetResult,
  type AssignmentsResponse,
} from '../../shared/assignments.js';
import { DomainError, type User } from '../domain/types.js';
import type { AssignmentsStore } from './store.js';

// Routes of 部署の割り振り (2026-12-04). マスター管理者 only (the chair's decision, 2026-12-04): everyone else, the other
// access administrators and temporary staff too, is answered 404, so the settings part leaves the list. Every write
// sends the version it read. Nothing here touches the Discord roles; the people listed are the committee members the
// rest of the app lists.

export interface AssignmentsRouteDeps {
  requireUser: (request: FastifyRequest) => User;
  /** May use this screen: a master administrator (マスター管理者) who is not temporary staff. */
  isManager: (user: User, request: FastifyRequest) => boolean;
  /** The committee members (no temporary staff, no disabled accounts) with the departments of their roles. */
  members: () => { id: string; name: string; departments: string[] }[];
  /** The roster name of an account, or a placeholder (never an ID). */
  nameOf: (userId: string) => string;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const UNIT_ID = /^du_[0-9a-f]{12}$/;
const POSITION_ID = /^dp_[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const name = (max: number) =>
  z
    .string()
    .max(max * 2)
    .refine((s) => !CONTROL.test(s), { message: '使えない文字が入っています。' });
const version = z.number().int().min(1);
const move = z.union([z.literal(-1), z.literal(1)]);
const unitId = z.string().regex(UNIT_ID);
const positionId = z.string().regex(POSITION_ID);

const createUnitBody = z.strictObject({ name: name(ASSIGNMENT_LIMITS.unitName), parentId: unitId.nullable(), expectedVersion: version });
const updateUnitBody = z.strictObject({ name: name(ASSIGNMENT_LIMITS.unitName).optional(), parentId: unitId.nullable().optional(), move: move.optional(), retired: z.boolean().optional(), expectedVersion: version });
const createPositionBody = z.strictObject({ name: name(ASSIGNMENT_LIMITS.positionName), unitId: unitId.nullable(), expectedVersion: version });
const updatePositionBody = z.strictObject({ name: name(ASSIGNMENT_LIMITS.positionName).optional(), unitId: unitId.nullable().optional(), move: move.optional(), retired: z.boolean().optional(), expectedVersion: version });
const unitParams = z.strictObject({ unitId });
const positionParams = z.strictObject({ positionId });
const personParams = z.strictObject({ userId: z.string().min(1).max(200) });
const personBody = z.strictObject({
  unitIds: z.array(unitId).max(ASSIGNMENT_LIMITS.perPerson * 2),
  positionIds: z.array(positionId).max(ASSIGNMENT_LIMITS.positionsPerPerson * 2),
  expectedVersion: version,
});
const versionBody = z.strictObject({ expectedVersion: version });
const presetParams = z.strictObject({ preset: z.enum(ORGANIZATION_PRESET_KEYS as [string, ...string[]]) });

/** The routes. A null store: none of them exist (404), and the settings part is not listed. */
export function registerAssignmentsRoutes(app: FastifyInstance, store: AssignmentsStore | null, deps: AssignmentsRouteDeps): void {
  if (!store) return;

  const manager = (request: FastifyRequest): User => {
    const user = deps.requireUser(request);
    if (!deps.isManager(user, request)) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return user;
  };

  const snapshot = (): AssignmentsResponse => {
    const chosen = store.people();
    const people = deps
      .members()
      .map((m) => ({ id: m.id, name: m.name, discordDepartments: m.departments, unitIds: chosen.get(m.id)?.unitIds ?? [], positionIds: chosen.get(m.id)?.positionIds ?? [] }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    return {
      version: store.version(),
      units: store.units(),
      positions: store.positions(),
      people,
      history: store.history().map((h) => ({ at: h.at, actorName: deps.nameOf(h.actorId), text: h.text })),
      presets: ORGANIZATION_PRESET_KEYS.map((key) => ({ key, label: ORGANIZATION_PRESETS[key].label })),
    };
  };

  app.get('/api/assignments', async (request): Promise<AssignmentsResponse> => {
    manager(request);
    return snapshot();
  });

  app.post('/api/assignments/units', async (request): Promise<AssignmentsResponse> => {
    const user = manager(request);
    const body = deps.parse(createUnitBody, request.body);
    store.createUnit({ name: body.name, parentId: body.parentId }, user.id, deps.clock(), body.expectedVersion);
    return snapshot();
  });

  app.patch('/api/assignments/units/:unitId', async (request): Promise<AssignmentsResponse> => {
    const user = manager(request);
    const params = deps.parse(unitParams, request.params);
    const { expectedVersion, ...change } = deps.parse(updateUnitBody, request.body);
    store.updateUnit(params.unitId, change, user.id, deps.clock(), expectedVersion);
    return snapshot();
  });

  app.post('/api/assignments/positions', async (request): Promise<AssignmentsResponse> => {
    const user = manager(request);
    const body = deps.parse(createPositionBody, request.body);
    store.createPosition({ name: body.name, unitId: body.unitId }, user.id, deps.clock(), body.expectedVersion);
    return snapshot();
  });

  app.patch('/api/assignments/positions/:positionId', async (request): Promise<AssignmentsResponse> => {
    const user = manager(request);
    const params = deps.parse(positionParams, request.params);
    const { expectedVersion, ...change } = deps.parse(updatePositionBody, request.body);
    store.updatePosition(params.positionId, change, user.id, deps.clock(), expectedVersion);
    return snapshot();
  });

  app.put('/api/assignments/people/:userId', async (request): Promise<AssignmentsResponse> => {
    const user = manager(request);
    const { userId } = deps.parse(personParams, request.params);
    const body = deps.parse(personBody, request.body);
    const person = deps.members().find((m) => m.id === userId);
    if (!person) throw new DomainError('not_found', '委員が見つかりません。読み込み直してください。');
    store.setPerson(userId, person.name, { unitIds: body.unitIds, positionIds: body.positionIds }, user.id, deps.clock(), body.expectedVersion);
    return snapshot();
  });

  app.post('/api/assignments/import-discord', async (request): Promise<AssignmentsImportResult> => {
    const user = manager(request);
    const body = deps.parse(versionBody, request.body);
    const result = store.importFromDiscord(deps.members(), user.id, deps.clock(), body.expectedVersion);
    return { data: snapshot(), ...result };
  });

  app.post('/api/assignments/presets/:preset', async (request): Promise<AssignmentsPresetResult> => {
    const user = manager(request);
    const { preset } = deps.parse(presetParams, request.params);
    const body = deps.parse(versionBody, request.body);
    const summary = store.applyPreset(preset as keyof typeof ORGANIZATION_PRESETS, user.id, deps.clock(), body.expectedVersion);
    return { data: snapshot(), summary };
  });
}
