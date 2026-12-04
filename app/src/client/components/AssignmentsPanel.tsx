import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ASSIGNMENT_LIMITS,
  assignedNames,
  assignmentDifference,
  looksLikeDepartment,
  orderedPositions,
  orderedUnits,
  takesMembers,
  type AssignmentPerson,
  type AssignmentPosition,
  type AssignmentUnit,
  type AssignmentsImportResult,
  type AssignmentsPresetResult,
  type AssignmentsResponse,
  type OrganizationPresetKey,
} from '../../shared/assignments';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';

type Filter = 'all' | 'none' | 'differs';
const FILTERS: [Filter, string][] = [
  ['all', 'すべて'],
  ['none', '所属が未定'],
  ['differs', 'Discord のロールと違う'],
];

type Write = (key: string, send: (expectedVersion: number) => Promise<AssignmentsResponse>, done: string | (() => string)) => Promise<boolean>;

/**
 * 部署の割り振り (2026-12-04, ../../docs/assignments.md): the 部・局・課 and the posts (役職), and which of them each member
 * is in and holds, for the master administrators (マスター管理者) only: the server answers 404 to the others and the part
 * leaves the list. Saved the same way as the access managers: the server's answer replaces the whole screen, one write
 * at a time, and a conflict reloads. Nothing here changes the Discord roles.
 */
export function AssignmentsPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      try {
        return await api<AssignmentsResponse>('GET', '/api/assignments', undefined, signal);
      } catch (error) {
        if (toFailure(error).status === 404) return null;
        throw error;
      }
    },
    [refresh],
  );
  const loaded = useLoader(load);
  const [saved, setSaved] = useState<AssignmentsResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const version = useRef(0);
  const data = saved ?? loaded.data;
  useEffect(() => {
    if (data) version.current = data.version;
  }, [data]);

  const absent = !loaded.loading && !loaded.error && !data;
  useEffect(() => {
    if (!loaded.loading) onAvailable?.(!absent);
  }, [loaded.loading, absent, onAvailable]);
  if (absent) return null;

  /** Sends one write; the answer replaces the screen. Returns whether it was saved. */
  const write: Write = async (key, send, done) => {
    setBusy(key);
    setMessage(null);
    try {
      const next = await send(version.current);
      version.current = next.version;
      setSaved(next);
      setMessage({ text: typeof done === 'string' ? done : done(), error: false });
      return true;
    } catch (error) {
      const failure = toFailure(error);
      setMessage({ text: failure.message, error: true });
      if (failure.status === 409) {
        setSaved(null);
        setRefresh((n) => n + 1);
      }
      return false;
    } finally {
      setBusy(null);
    }
  };

  const units = data ? orderedUnits(data.units) : [];
  const positions = data ? orderedPositions(data.positions) : [];
  const unassigned = (data?.people ?? []).filter((p) => p.unitIds.length === 0);
  const importable = unassigned.some((p) => p.discordDepartments.some(looksLikeDepartment));
  const locked = busy !== null || (!saved && (loaded.loading || loaded.error !== null));

  return (
    <section className="admin rental-access assignments" aria-labelledby="assignments-title" data-testid="assignments">
      <h3 id="assignments-title">部署の割り振り</h3>
      <p className="hint">
        部・局・課と役職の一覧、委員の所属と役職をこのアプリで決めます。ひとりが複数の部署・役職を兼ねられます。変えられるのはマスター管理者だけです。Discord のロールは変わりません（アプリの権限はこれまでどおりロールで決まります）。
      </p>
      <LoadStatus loader={loaded} what="部署の割り振り" compact />
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'} data-testid="assignments-message">
          {message.text}
        </p>
      )}
      {data && (
        <>
          <PresetBox data={data} locked={locked} busy={busy} write={write} />
          {importable && (
            <div className="status warning assignments-import">
              <p>
                まだ所属が決まっていない委員が {unassigned.length} 人います。Discord のロールから部署を作り、所属の決まっていない人にロールどおりの所属を入れられます（所属が決まっている人と、役職は変えません）。
              </p>
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  let result: AssignmentsImportResult | null = null;
                  void write(
                    'import',
                    async (expectedVersion) => {
                      result = await api<AssignmentsImportResult>('POST', '/api/assignments/import-discord', { expectedVersion });
                      return result.data;
                    },
                    () => `取り込みました：部署を ${result?.unitsCreated ?? 0} 個作り、${result?.peopleAssigned ?? 0} 人の所属を入れました。`,
                  );
                }}
              >
                {busy === 'import' ? '取り込み中…' : 'Discord のロールから取り込む'}
              </button>
            </div>
          )}
          <UnitsSection data={data} units={units} locked={locked} busy={busy} write={write} />
          <PositionsSection data={data} units={units} positions={positions} locked={locked} busy={busy} write={write} />
          <PeopleSection data={data} units={units} positions={positions} locked={locked} busy={busy} write={write} />
          <RosterSection data={data} units={units} positions={positions} />
          <details className="rental-access-history">
            <summary>最近の変更（{data.history.length} 件）</summary>
            {data.history.length ? (
              <ol>
                {data.history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    <strong>{h.text}</strong>
                    <span className="hint">
                      {fmtDate(h.at)}・{h.actorName}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="hint">まだ変更はありません。</p>
            )}
          </details>
        </>
      )}
    </section>
  );
}

/** One button per year's organisation, asked once more before it retires what is not in its list. */
function PresetBox({ data, locked, busy, write }: { data: AssignmentsResponse; locked: boolean; busy: string | null; write: Write }) {
  const [asking, setAsking] = useState<OrganizationPresetKey | null>(null);
  const label = (key: OrganizationPresetKey) => data.presets.find((p) => p.key === key)?.label ?? key;
  const empty = data.units.length === 0 && data.positions.length === 0;
  const apply = (key: OrganizationPresetKey) => {
    let result: AssignmentsPresetResult | null = null;
    void write(
      `preset-${key}`,
      async (expectedVersion) => {
        result = await api<AssignmentsPresetResult>('POST', `/api/assignments/presets/${key}`, { expectedVersion });
        return result.data;
      },
      () => result?.summary ?? `${label(key)}の組織にしました。`,
    ).then(() => setAsking(null));
  };
  return (
    <div className="assignments-presets">
      <div className="rental-access-heading">
        <h4>年度の組織</h4>
      </div>
      <p className="hint">その年度の部署と役職をまとめて作ります。一覧にない部署・役職は「使わない」にします（消さないので、記録は残り、あとで戻せます）。委員の所属と役職は変えません。</p>
      <div className="assignments-actions">
        {data.presets.map((p) => (
          <button key={p.key} type="button" className="secondary" disabled={locked} onClick={() => (empty ? apply(p.key) : setAsking(p.key))}>
            {busy === `preset-${p.key}` ? '切り替え中…' : `${p.label}の組織にする`}
          </button>
        ))}
      </div>
      {asking && (
        <div className="status warning assignments-confirm" role="alert">
          <p>{label(asking)}の一覧にない部署と役職は「使わない」になります。よろしいですか？</p>
          <button type="button" disabled={locked} onClick={() => apply(asking)}>
            {label(asking)}の組織にする
          </button>{' '}
          <button type="button" className="secondary" onClick={() => setAsking(null)}>
            やめる
          </button>
        </div>
      )}
    </div>
  );
}

const countIn = (people: AssignmentPerson[], unitId: string) => people.filter((p) => p.unitIds.includes(unitId)).length;
const holdersOf = (people: AssignmentPerson[], positionId: string) => people.filter((p) => p.positionIds.includes(positionId));

function UnitsSection({ data, units, locked, busy, write }: { data: AssignmentsResponse; units: AssignmentUnit[]; locked: boolean; busy: string | null; write: Write }) {
  const [name, setName] = useState('');
  const [parentId, setParentId] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const tops = units.filter((u) => u.parentId === null && !u.retired);
  const patch = (unit: AssignmentUnit, body: Record<string, unknown>, done: string) =>
    write(`unit-${unit.id}`, (expectedVersion) => api<AssignmentsResponse>('PATCH', `/api/assignments/units/${unit.id}`, { ...body, expectedVersion }), done);

  return (
    <div className="assignments-units">
      <div className="rental-access-heading">
        <h4>部署の一覧</h4>
        <p className="hint">
          {units.filter((u) => !u.retired).length} 部署（使わない設定 {units.filter((u) => u.retired).length}）
        </p>
      </div>
      {units.length ? (
        <ul className="rows rental-access-people" data-testid="assignments-units">
          {units.map((unit) => {
            const sub = unit.parentId !== null;
            const editing = renaming?.id === unit.id;
            return (
              <li key={unit.id} className={`rental-access-person assignments-unit${sub ? ' sub' : ''}${unit.retired ? ' retired' : ''}`}>
                <div className="rental-access-person-name">
                  {editing ? (
                    <input aria-label={`${unit.name} の新しい名前`} value={renaming.name} maxLength={ASSIGNMENT_LIMITS.unitName} onChange={(e) => setRenaming({ id: unit.id, name: e.target.value })} />
                  ) : (
                    <strong>
                      {sub ? '└ ' : ''}
                      {unit.name}
                    </strong>
                  )}
                  <span className="hint">
                    {unit.retired ? `${countIn(data.people, unit.id)} 人・使わない設定` : takesMembers(unit, units) ? `${countIn(data.people, unit.id)} 人` : '委員は課ごとに所属（部長などは役職で付けます）'}
                  </span>
                </div>
                <div className="assignments-actions">
                  {editing ? (
                    <>
                      <button type="button" disabled={locked} onClick={() => void patch(unit, { name: renaming.name }, '名前を変えました。').then((ok) => ok && setRenaming(null))}>
                        {busy === `unit-${unit.id}` ? '保存中…' : '保存'}
                      </button>
                      <button type="button" className="secondary" onClick={() => setRenaming(null)}>
                        やめる
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="secondary" disabled={locked} aria-label={`${unit.name} を上へ`} onClick={() => void patch(unit, { move: -1 }, '並びを変えました。')}>
                        ↑
                      </button>
                      <button type="button" className="secondary" disabled={locked} aria-label={`${unit.name} を下へ`} onClick={() => void patch(unit, { move: 1 }, '並びを変えました。')}>
                        ↓
                      </button>
                      <button type="button" className="secondary" disabled={locked} onClick={() => setRenaming({ id: unit.id, name: unit.name })}>
                        名前を変える
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={locked}
                        onClick={() => void patch(unit, { retired: !unit.retired }, unit.retired ? `「${unit.name}」をまた使う設定にしました。` : `「${unit.name}」を使わない設定にしました。`)}
                      >
                        {unit.retired ? '戻す' : '使わない'}
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="empty">部署がまだありません。年度の組織を選ぶか、下で作ってください。</p>
      )}
      <form
        className="assignments-add"
        onSubmit={(e) => {
          e.preventDefault();
          void write('add-unit', (expectedVersion) => api<AssignmentsResponse>('POST', '/api/assignments/units', { name, parentId: parentId || null, expectedVersion }), `部署「${name.trim()}」を作りました。`).then(
            (ok) => ok && setName(''),
          );
        }}
      >
        <label>
          新しい部署の名前
          <input value={name} maxLength={ASSIGNMENT_LIMITS.unitName} placeholder="例：会計局・デザイン課" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          置く場所
          <select value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">一番上（部・局）</option>
            {tops.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name} の下（課）
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={locked || !name.trim()}>
          {busy === 'add-unit' ? '作成中…' : '作る'}
        </button>
      </form>
    </div>
  );
}

function UnitChoices({ units, allowNone }: { units: AssignmentUnit[]; allowNone: string }) {
  return (
    <>
      <option value="">{allowNone}</option>
      {units
        .filter((u) => !u.retired)
        .map((u) => (
          <option key={u.id} value={u.id}>
            {u.parentId ? `└ ${u.name}` : u.name}
          </option>
        ))}
    </>
  );
}

function PositionsSection({
  data,
  units,
  positions,
  locked,
  busy,
  write,
}: {
  data: AssignmentsResponse;
  units: AssignmentUnit[];
  positions: AssignmentPosition[];
  locked: boolean;
  busy: string | null;
  write: Write;
}) {
  const [name, setName] = useState('');
  const [unitId, setUnitId] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const unitName = new Map(units.map((u) => [u.id, u.name]));
  const patch = (p: AssignmentPosition, body: Record<string, unknown>, done: string) =>
    write(`position-${p.id}`, (expectedVersion) => api<AssignmentsResponse>('PATCH', `/api/assignments/positions/${p.id}`, { ...body, expectedVersion }), done);

  return (
    <div className="assignments-positions">
      <div className="rental-access-heading">
        <h4>役職の一覧</h4>
        <p className="hint">
          {positions.filter((p) => !p.retired).length} 役職（使わない設定 {positions.filter((p) => p.retired).length}）
        </p>
      </div>
      {positions.length ? (
        <ul className="rows rental-access-people" data-testid="assignments-positions">
          {positions.map((p) => {
            const editing = renaming?.id === p.id;
            const holders = holdersOf(data.people, p.id);
            return (
              <li key={p.id} className={`rental-access-person assignments-unit${p.retired ? ' retired' : ''}`}>
                <div className="rental-access-person-name">
                  {editing ? (
                    <input aria-label={`${p.name} の新しい名前`} value={renaming.name} maxLength={ASSIGNMENT_LIMITS.positionName} onChange={(e) => setRenaming({ id: p.id, name: e.target.value })} />
                  ) : (
                    <strong>{p.name}</strong>
                  )}
                  <span className="hint">
                    {p.unitId ? unitName.get(p.unitId) ?? '（不明な部署）' : '委員会全体'}・{holders.length ? holders.map((h) => h.name).join('、') : 'まだいません'}
                    {p.retired ? '・使わない設定' : ''}
                  </span>
                </div>
                <div className="assignments-actions">
                  {editing ? (
                    <>
                      <button type="button" disabled={locked} onClick={() => void patch(p, { name: renaming.name }, '名前を変えました。').then((ok) => ok && setRenaming(null))}>
                        {busy === `position-${p.id}` ? '保存中…' : '保存'}
                      </button>
                      <button type="button" className="secondary" onClick={() => setRenaming(null)}>
                        やめる
                      </button>
                    </>
                  ) : (
                    <>
                      <select
                        aria-label={`${p.name} の部署`}
                        value={p.unitId ?? ''}
                        disabled={locked || p.retired}
                        onChange={(e) => void patch(p, { unitId: e.target.value || null }, `役職「${p.name}」の部署を変えました。`)}
                      >
                        <UnitChoices units={units} allowNone="委員会全体" />
                      </select>
                      <button type="button" className="secondary" disabled={locked} aria-label={`${p.name} を上へ`} onClick={() => void patch(p, { move: -1 }, '並びを変えました。')}>
                        ↑
                      </button>
                      <button type="button" className="secondary" disabled={locked} aria-label={`${p.name} を下へ`} onClick={() => void patch(p, { move: 1 }, '並びを変えました。')}>
                        ↓
                      </button>
                      <button type="button" className="secondary" disabled={locked} onClick={() => setRenaming({ id: p.id, name: p.name })}>
                        名前を変える
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={locked}
                        onClick={() => void patch(p, { retired: !p.retired }, p.retired ? `役職「${p.name}」をまた使う設定にしました。` : `役職「${p.name}」を使わない設定にしました。`)}
                      >
                        {p.retired ? '戻す' : '使わない'}
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="empty">役職がまだありません。年度の組織を選ぶか、下で作ってください。</p>
      )}
      <form
        className="assignments-add"
        onSubmit={(e) => {
          e.preventDefault();
          void write(
            'add-position',
            (expectedVersion) => api<AssignmentsResponse>('POST', '/api/assignments/positions', { name, unitId: unitId || null, expectedVersion }),
            `役職「${name.trim()}」を作りました。`,
          ).then((ok) => ok && setName(''));
        }}
      >
        <label>
          新しい役職の名前
          <input value={name} maxLength={ASSIGNMENT_LIMITS.positionName} placeholder="例：外務部副部長・会計監査" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          部署
          <select value={unitId} onChange={(e) => setUnitId(e.target.value)}>
            <UnitChoices units={units} allowNone="委員会全体（委員長など）" />
          </select>
        </label>
        <button type="submit" disabled={locked || !name.trim()}>
          {busy === 'add-position' ? '作成中…' : '作る'}
        </button>
      </form>
    </div>
  );
}

function PeopleSection({
  data,
  units,
  positions,
  locked,
  busy,
  write,
}: {
  data: AssignmentsResponse;
  units: AssignmentUnit[];
  positions: AssignmentPosition[];
  locked: boolean;
  busy: string | null;
  write: Write;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [needle, setNeedle] = useState('');
  const words = needle.normalize('NFKC').trim().toLowerCase();
  const positionName = new Map(positions.map((p) => [p.id, p.name]));
  const shown = data.people.filter((p) => {
    const names = assignedNames(p.unitIds, data.units);
    if (filter === 'none' && p.unitIds.length) return false;
    if (filter === 'differs') {
      const d = assignmentDifference(names, p.discordDepartments);
      if (!d.onlyApp.length && !d.onlyDiscord.length) return false;
    }
    const posts = p.positionIds.map((id) => positionName.get(id) ?? '');
    return !words || `${p.name} ${names.join(' ')} ${posts.join(' ')} ${p.discordDepartments.join(' ')}`.normalize('NFKC').toLowerCase().includes(words);
  });
  return (
    <div className="assignments-people">
      <div className="rental-access-heading">
        <h4>委員ごとの所属と役職</h4>
        <p className="hint">
          {data.people.length} 人・所属が未定 {data.people.filter((p) => !p.unitIds.length).length} 人
        </p>
      </div>
      <div className="assignments-filters">
        <label className="rental-access-search">
          名前・部署・役職で絞り込み
          <input type="search" value={needle} onChange={(e) => setNeedle(e.target.value)} />
        </label>
        <label>
          表示
          <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
            {FILTERS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {shown.length ? (
        <ul className="rows rental-access-people" data-testid="assignments-people">
          {shown.map((person) => (
            <PersonRow key={person.id} person={person} units={units} positions={positions} locked={locked} saving={busy === `person-${person.id}`} write={write} />
          ))}
        </ul>
      ) : (
        <p className="empty">{data.people.length ? '該当する委員がいません。絞り込みを変えてください。' : '登録済みの委員がいません。'}</p>
      )}
    </div>
  );
}

/** A list of chosen items as chips, each with 外す, and a select to add one more. */
function ChipList<T extends { id: string; name: string; retired: boolean }>({
  label,
  person,
  chosen,
  items,
  limit,
  locked,
  emptyText,
  choiceText,
  selectable,
  onChange,
}: {
  label: string;
  person: string;
  chosen: string[];
  items: T[];
  limit: number;
  locked: boolean;
  emptyText: string;
  choiceText: (item: T) => string;
  /** Which items may be added (all not retired when absent). */
  selectable?: (item: T) => boolean;
  onChange: (next: string[]) => void;
}) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const choices = items.filter((i) => !i.retired && !chosen.includes(i.id) && (!selectable || selectable(i)));
  return (
    <div className="assignments-chip-group">
      <span className="assignments-chip-label">{label}</span>
      <ul className="assignments-chips">
        {chosen.length ? (
          chosen.map((id) => {
            const item = byId.get(id);
            const name = item?.name ?? '（不明）';
            return (
              <li key={id}>
                <span>
                  {name}
                  {item?.retired ? '（使わない設定）' : ''}
                </span>
                <button type="button" className="secondary" aria-label={`${person} さんの${label}から ${name} を外す`} disabled={locked} onClick={() => onChange(chosen.filter((x) => x !== id))}>
                  外す
                </button>
              </li>
            );
          })
        ) : (
          <li className="hint assignments-chip-empty">{emptyText}</li>
        )}
      </ul>
      {choices.length > 0 && chosen.length < limit && (
        <select
          aria-label={`${person} さんに${label}を足す`}
          value=""
          disabled={locked}
          onChange={(e) => {
            if (e.target.value) onChange([...chosen, e.target.value]);
          }}
        >
          <option value="">{label}を足す…</option>
          {choices.map((i) => (
            <option key={i.id} value={i.id}>
              {choiceText(i)}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function PersonRow({ person, units, positions, locked, saving, write }: { person: AssignmentPerson; units: AssignmentUnit[]; positions: AssignmentPosition[]; locked: boolean; saving: boolean; write: Write }) {
  const [draft, setDraft] = useState<{ unitIds: string[]; positionIds: string[] } | null>(null);
  const current = draft ?? { unitIds: person.unitIds, positionIds: person.positionIds };
  const same = (a: { unitIds: string[]; positionIds: string[] }) => JSON.stringify(a.unitIds) === JSON.stringify(person.unitIds) && JSON.stringify(a.positionIds) === JSON.stringify(person.positionIds);
  const set = (next: { unitIds: string[]; positionIds: string[] }) => setDraft(same(next) ? null : next);
  const changed = draft !== null;
  const names = assignedNames(person.unitIds, units);
  const diff = assignmentDifference(names, person.discordDepartments);

  return (
    <li className="rental-access-person assignments-person">
      <div className="rental-access-person-name">
        <strong>{person.name}</strong>
        <span className="hint">Discord のロール：{person.discordDepartments.join('・') || 'なし'}</span>
        {(diff.onlyApp.length > 0 || diff.onlyDiscord.length > 0) && person.unitIds.length > 0 && (
          <span className="rental-access-effective" data-testid="assignments-differs">
            ロールと違う
            {diff.onlyApp.length ? `（ロールに無い：${diff.onlyApp.join('・')}）` : ''}
            {diff.onlyDiscord.length ? `（アプリに無い：${diff.onlyDiscord.join('・')}）` : ''}
          </span>
        )}
      </div>
      <ChipList
        label="所属"
        person={person.name}
        chosen={current.unitIds}
        items={units}
        limit={ASSIGNMENT_LIMITS.perPerson}
        locked={locked}
        emptyText="未定"
        choiceText={(u) => {
          const parent = u.parentId ? units.find((x) => x.id === u.parentId) : undefined;
          return parent ? `${parent.name} › ${u.name}` : u.name;
        }}
        // A 部 with 課 is not offered: its members are in its 課 (takesMembers).
        selectable={(u) => takesMembers(u, units)}
        onChange={(unitIds) => set({ ...current, unitIds })}
      />
      <ChipList
        label="役職"
        person={person.name}
        chosen={current.positionIds}
        items={positions}
        limit={ASSIGNMENT_LIMITS.positionsPerPerson}
        locked={locked}
        emptyText="なし"
        choiceText={(p) => p.name}
        onChange={(positionIds) => set({ ...current, positionIds })}
      />
      <div className="assignments-actions">
        <button
          type="button"
          aria-label={`${person.name} さんの所属と役職を保存`}
          disabled={locked || !changed}
          onClick={() =>
            void write(
              `person-${person.id}`,
              (expectedVersion) => api<AssignmentsResponse>('PUT', `/api/assignments/people/${encodeURIComponent(person.id)}`, { ...current, expectedVersion }),
              `${person.name} さんの所属と役職を保存しました。`,
            ).then((ok) => ok && setDraft(null))
          }
        >
          {saving ? '保存中…' : '保存'}
        </button>
        {changed && (
          <button type="button" className="secondary" onClick={() => setDraft(null)}>
            元に戻す
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * The organisation as a list to read or copy: the posts of the whole committee first, then each department with its
 * posts (and who holds them) and then its 委員 (members who hold none of its posts; the chair asked for 委員, not ひら, 2026-12-04).
 */
function RosterSection({ data, units, positions }: { data: AssignmentsResponse; units: AssignmentUnit[]; positions: AssignmentPosition[] }) {
  const active = units.filter((u) => !u.retired);
  const live = positions.filter((p) => !p.retired);
  if (!active.length && !live.length) return null;
  const line = (p: AssignmentPosition) => {
    const holders = holdersOf(data.people, p.id);
    return `${p.name}：${holders.length ? holders.map((h) => h.name).join('、') : '（未定）'}`;
  };
  const committee = live.filter((p) => p.unitId === null || !active.some((u) => u.id === p.unitId));
  return (
    <details className="assignments-roster">
      <summary>名簿（役職と各部署の委員）</summary>
      {committee.length > 0 && (
        <section>
          <h5>委員会全体</h5>
          {committee.map((p) => (
            <p key={p.id}>{line(p)}</p>
          ))}
        </section>
      )}
      {active.map((unit) => {
        const posts = live.filter((p) => p.unitId === unit.id);
        const heads = new Set(posts.flatMap((p) => holdersOf(data.people, p.id).map((h) => h.id)));
        const plain = data.people.filter((p) => p.unitIds.includes(unit.id) && !heads.has(p.id));
        // A 部 with 課 has its posts only; anyone still put in it directly (from before its 課) is pointed out.
        const direct = takesMembers(unit, units);
        return (
          <section key={unit.id} className={unit.parentId ? 'sub' : ''}>
            <h5>{direct ? `${unit.name}（所属 ${countIn(data.people, unit.id)} 人）` : unit.name}</h5>
            {posts.map((p) => (
              <p key={p.id}>{line(p)}</p>
            ))}
            {direct ? (
              <p>委員：{plain.length ? plain.map((p) => p.name).join('、') : '（まだいません）'}</p>
            ) : (
              plain.length > 0 && (
                <p className="rental-access-effective" data-testid="assignments-direct">
                  直接所属している人がいます（{plain.map((p) => p.name).join('、')}）。課を選んでください。
                </p>
              )
            )}
          </section>
        );
      })}
    </details>
  );
}
