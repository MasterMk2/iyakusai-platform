import { describe, expect, it } from 'vitest';
import { assignmentDifference, looksLikeDepartment, ORGANIZATION_PRESETS, orderedPositions, orderedUnits, takesMembers } from '../../src/shared/assignments.js';

describe('部署の割り振り: shared rules', () => {
  it('takes over department names only, not descriptions or temporary staff', () => {
    for (const name of ['総務部', '会計局', '企画課', '役員会']) expect(looksLikeDepartment(name)).toBe(true);
    for (const name of ['臨時スタッフ', '委員', '委員会', '営業)', '閲覧者(サポート', '委員（共有受信箱の閲覧のみ）', '']) expect(looksLikeDepartment(name)).toBe(false);
  });

  it('compares with the roles leaving the other names out', () => {
    expect(assignmentDifference(['総務部'], ['総務部', '臨時スタッフ'])).toEqual({ onlyApp: [], onlyDiscord: [] });
    expect(assignmentDifference(['会計局'], ['総務部'])).toEqual({ onlyApp: ['会計局'], onlyDiscord: ['総務部'] });
  });

  it('puts each 課 after its 部, retired ones last; posts in use first', () => {
    const units = [
      { id: 'b', name: '外務部', parentId: null, order: 1, retired: false },
      { id: 'a', name: '内務部', parentId: null, order: 0, retired: false },
      { id: 'a1', name: '会場課', parentId: 'a', order: 0, retired: false },
      { id: 'a2', name: '旧課', parentId: 'a', order: 1, retired: true },
    ];
    expect(orderedUnits(units).map((u) => u.name)).toEqual(['内務部', '会場課', '外務部', '旧課']);
    const positions = [
      { id: 'p2', name: '旧役職', unitId: null, order: 0, retired: true },
      { id: 'p1', name: '副委員長', unitId: null, order: 1, retired: false },
      { id: 'p0', name: '委員長', unitId: null, order: 0, retired: false },
    ];
    expect(orderedPositions(positions).map((p) => p.name)).toEqual(['委員長', '副委員長', '旧役職']);
  });

  it('takes nobody directly into a 部 with 課 in use', () => {
    const units = [
      { id: 'a', name: '内務部', parentId: null, order: 0, retired: false },
      { id: 'a1', name: '出展管理課', parentId: 'a', order: 0, retired: false },
      { id: 'b', name: '外務部', parentId: null, order: 1, retired: false },
      { id: 'c', name: '旧部', parentId: null, order: 2, retired: false },
      { id: 'c1', name: '旧課', parentId: 'c', order: 0, retired: true },
    ];
    expect(units.map((u) => takesMembers(u, units))).toEqual([false, true, true, true, false]);
  });

  it("holds the chair's lists of 2026 and 2027, every post pointing at a department of its year", () => {
    for (const preset of Object.values(ORGANIZATION_PRESETS)) {
      const names = preset.units.flatMap((u) => [u.name, ...u.children]);
      expect(new Set(names).size).toBe(names.length);
      for (const p of preset.positions) if (p.unit) expect(names).toContain(p.unit);
    }
    expect(ORGANIZATION_PRESETS['2026'].positions.map((p) => p.name)).toEqual(['委員長', '副委員長', '内務部長', '外務部長', '総務部長', '企画課長', '会場課長', '渉外課長', '広報課長', '会計課長', 'システム課長', '会計監査']);
    expect(ORGANIZATION_PRESETS['2027'].positions.map((p) => p.name)).toEqual([
      '委員長', '副委員長', '内務部長', '外務部長', '外務部副部長', '制作部長', 'システム局長', '会計局長', '会計監査', '出展管理課長', '会場・設備課長', '広報課長', 'デザイン課長',
    ]);
  });
});
