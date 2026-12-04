import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// 部署の割り振り under the Discord login, over HTTP: only the master administrators (マスター管理者) may use it; an access
// administrator who is not a master and a plain member are answered 404. Synthetic Discord IDs, student IDs and names only.

let dir: string;
let ctx: ReturnType<typeof setup>;
let store: AssignmentsStore;
let app: FastifyInstance;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function call(token: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `__Host-iy_session=${token}`, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-assignments-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
  ctx = setup();
  store = new AssignmentsStore(path.join(dir, 'assignments'));
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    assignments: store,
  });
});
afterEach(async () => {
  await app.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('部署の割り振り', () => {
  it('is for the master administrators only', async () => {
    const chair = await register(ctx, CHAIR, '21000001');
    // An access administrator by the configured role (総務部), but not a master.
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);

    expect((await call(chair.sessionToken, 'GET', '/api/assignments')).status).toBe(200);
    for (const token of [setter.sessionToken, member.sessionToken]) {
      expect((await call(token, 'GET', '/api/assignments')).status).toBe(404);
      expect((await call(token, 'POST', '/api/assignments/units', { name: '会計局', parentId: null, expectedVersion: 1 })).status).toBe(404);
      expect((await call(token, 'POST', '/api/assignments/import-discord', { expectedVersion: 1 })).status).toBe(404);
    }
    expect(store.units()).toEqual([]);
  });

  it('takes over the roles, then lets a master edit departments, posts and people, refusing a stale write', async () => {
    const chair = await register(ctx, CHAIR, '21000001');
    await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    const other = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);
    const t = chair.sessionToken;

    const first = await call(t, 'GET', '/api/assignments');
    expect(first.json).toMatchObject({ version: 1, units: [], positions: [] });
    expect(first.json.presets.map((p: { key: string }) => p.key)).toEqual(['2026', '2027']);
    const imported = await call(t, 'POST', '/api/assignments/import-discord', { expectedVersion: 1 });
    expect(imported.status).toBe(200);
    expect(imported.json).toMatchObject({ unitsCreated: 2, peopleAssigned: 2 });
    expect(imported.json.data.units.map((u: { name: string }) => u.name).sort()).toEqual(['企画部', '総務部'].sort());
    let version = imported.json.data.version as number;

    // A 課 under 総務部; its name cannot be used twice.
    const somu = imported.json.data.units.find((u: { name: string }) => u.name === '総務部');
    const created = await call(t, 'POST', '/api/assignments/units', { name: '会計課', parentId: somu.id, expectedVersion: version });
    expect(created.status).toBe(200);
    const kaikei = created.json.units.find((u: { name: string }) => u.name === '会計課');
    expect(kaikei.parentId).toBe(somu.id);
    version = created.json.version;
    expect((await call(t, 'POST', '/api/assignments/units', { name: '会計課', parentId: null, expectedVersion: version })).status).toBe(422);

    // Two posts, one of the whole committee and one of 会計課; 合成 企画 holds both (兼任) and is in 会計課.
    const chairPost = await call(t, 'POST', '/api/assignments/positions', { name: '副委員長', unitId: null, expectedVersion: version });
    const headPost = await call(t, 'POST', '/api/assignments/positions', { name: '会計課長', unitId: kaikei.id, expectedVersion: chairPost.json.version });
    expect(headPost.status).toBe(200);
    const vice = headPost.json.positions.find((p: { name: string }) => p.name === '副委員長');
    const head = headPost.json.positions.find((p: { name: string }) => p.name === '会計課長');
    expect(head.unitId).toBe(kaikei.id);
    version = headPost.json.version;

    const person = headPost.json.people.find((p: { name: string }) => p.name === '合成 企画');
    expect(person.id).toBe(other.initialLoginId);
    const set = await call(t, 'PUT', `/api/assignments/people/${encodeURIComponent(person.id)}`, { unitIds: [kaikei.id], positionIds: [vice.id, head.id], expectedVersion: version });
    expect(set.status).toBe(200);
    expect(set.json.people.find((p: { id: string }) => p.id === person.id)).toMatchObject({ unitIds: [kaikei.id], positionIds: [vice.id, head.id] });
    expect(set.json.history[0].text).toContain('「なし」から「副委員長・会計課長」');

    // The version read before is stale now.
    expect((await call(t, 'PATCH', `/api/assignments/units/${kaikei.id}`, { name: '経理課', expectedVersion: version })).status).toBe(409);
    // Retiring 総務部 retires its 課; nobody new can be put in it, and a retired post cannot be newly given either.
    const retired = await call(t, 'PATCH', `/api/assignments/units/${somu.id}`, { retired: true, expectedVersion: set.json.version });
    expect(retired.json.units.filter((u: { retired: boolean }) => u.retired).length).toBe(2);
    const refused = await call(t, 'PUT', `/api/assignments/people/${encodeURIComponent(chair.initialLoginId)}`, { unitIds: [somu.id], positionIds: [], expectedVersion: retired.json.version });
    expect(refused.status).toBe(422);
    const gone = await call(t, 'PATCH', `/api/assignments/positions/${vice.id}`, { retired: true, expectedVersion: retired.json.version });
    const refusedPost = await call(t, 'PUT', `/api/assignments/people/${encodeURIComponent(chair.initialLoginId)}`, { unitIds: [], positionIds: [vice.id], expectedVersion: gone.json.version });
    expect(refusedPost.status).toBe(422);
  });

  it('does not put anyone in a 部 that has 課 when taking over the roles', async () => {
    const chair = await register(ctx, CHAIR, '21000001');
    await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    const t = chair.sessionToken;
    // 総務部 gets a 課 first; the member whose role is only 総務部 is then left without a department.
    const y26 = await call(t, 'POST', '/api/assignments/presets/2026', { expectedVersion: 1 });
    const imported = await call(t, 'POST', '/api/assignments/import-discord', { expectedVersion: y26.json.data.version });
    expect(imported.json).toMatchObject({ unitsCreated: 0, peopleAssigned: 0 });
  });

  it("switches between the 2026 and 2027 organisations, keeping people's posts and the record", async () => {
    const chair = await register(ctx, CHAIR, '21000001');
    const t = chair.sessionToken;
    const y26 = await call(t, 'POST', '/api/assignments/presets/2026', { expectedVersion: 1 });
    expect(y26.status).toBe(200);
    const live = (d: { units: { name: string; retired: boolean }[] }) => d.units.filter((u) => !u.retired).map((u) => u.name).sort();
    expect(live(y26.json.data)).toEqual(['総務部', '会計課', 'システム課', '内務部', '企画課', '会場課', '外務部', '広報課', '渉外課'].sort());
    expect(y26.json.data.positions).toHaveLength(12);
    const kouhou26 = y26.json.data.units.find((u: { name: string }) => u.name === '広報課');
    const gaimu = y26.json.data.units.find((u: { name: string }) => u.name === '外務部');
    expect(kouhou26.parentId).toBe(gaimu.id);

    // The chair is 委員長 and 会計課長 in 2026.
    const post = (d: { positions: { id: string; name: string }[] }, name: string) => d.positions.find((p) => p.name === name)!.id;
    const set = await call(t, 'PUT', `/api/assignments/people/${encodeURIComponent(chair.initialLoginId)}`, {
      unitIds: [],
      positionIds: [post(y26.json.data, '委員長'), post(y26.json.data, '会計課長')],
      expectedVersion: y26.json.data.version,
    });
    expect(set.status).toBe(200);

    const y27 = await call(t, 'POST', '/api/assignments/presets/2027', { expectedVersion: set.json.version });
    expect(y27.status).toBe(200);
    expect(y27.json.summary).toContain('2027年度');
    const d = y27.json.data;
    expect(live(d)).toEqual(['内務部', '出展管理課', '会場・設備課', '外務部', '制作部', '広報課', 'デザイン課', 'システム局', '会計局'].sort());
    // 広報課 is the same department, now under 制作部; 会計課 and its post are retired, not deleted.
    const kouhou27 = d.units.find((u: { name: string }) => u.name === '広報課');
    expect(kouhou27.id).toBe(kouhou26.id);
    expect(kouhou27.parentId).toBe(d.units.find((u: { name: string }) => u.name === '制作部').id);
    expect(d.units.find((u: { name: string }) => u.name === '会計課').retired).toBe(true);
    expect(d.positions.filter((p: { retired: boolean }) => !p.retired).map((p: { name: string }) => p.name)).toContain('外務部副部長');
    expect(d.positions.find((p: { name: string }) => p.name === '会計課長').retired).toBe(true);
    expect(d.people.find((p: { id: string }) => p.id === chair.initialLoginId).positionIds).toHaveLength(2);
    expect(d.units.filter((u: { retired: boolean; parentId: string | null }) => !u.retired && u.parentId).every((u: { parentId: string }) => !d.units.find((x: { id: string }) => x.id === u.parentId).retired)).toBe(true);

    // 2027: 内務部 and 制作部 have 課, so nobody is put in them directly (the 部長 holds a post); 外務部 has none and can.
    const unit = (name: string) => d.units.find((u: { name: string }) => u.name === name).id;
    const put = (unitIds: string[], v: number) => call(t, 'PUT', `/api/assignments/people/${encodeURIComponent(chair.initialLoginId)}`, { unitIds, positionIds: [], expectedVersion: v });
    for (const name of ['内務部', '制作部']) {
      const refused = await put([unit(name)], d.version);
      expect(refused.status).toBe(422);
      expect(refused.json.message).toContain('課を選んでください');
    }
    const ok = await put([unit('出展管理課'), unit('外務部')], d.version);
    expect(ok.status).toBe(200);
    const d2 = ok.json;


    const back = await call(t, 'POST', '/api/assignments/presets/2026', { expectedVersion: d2.version });
    expect(live(back.json.data)).toEqual(live(y26.json.data));
    expect(back.json.data.units.find((u: { name: string }) => u.name === '広報課').parentId).toBe(gaimu.id);
    expect((await call(t, 'POST', '/api/assignments/presets/2030', { expectedVersion: back.json.data.version })).status).toBe(400);
  });
});
