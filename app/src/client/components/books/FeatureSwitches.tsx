import { useCallback, useState } from 'react';
import type { BooksMe } from '../../../shared/books';
import { BOOKS_FEATURES, type BooksFeaturesResponse } from '../../../shared/books-features';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { failureOf } from './common';

// 機能の切り替え (2026-12-03, P0a), under 科目と設定: each part of 会計 that is made one by one is off until 会計の確定
// turns it on here. 会計を見る reads the switches. With no part in BOOKS_FEATURES this shows nothing and asks nothing.

export function FeatureSwitches({ me, onChanged }: { me: BooksMe; onChanged: () => void }) {
  if (BOOKS_FEATURES.length === 0 || !me.canView) return null;
  return <FeatureSwitchList me={me} onChanged={onChanged} />;
}

function FeatureSwitchList({ me, onChanged }: { me: BooksMe; onChanged: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BooksFeaturesResponse>('GET', '/api/books/features', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = loader.data;

  const flip = async (key: string, label: string, enabled: boolean) => {
    if (!data || busy) return;
    setBusy(key);
    setNotice(null);
    setError(null);
    try {
      await api<BooksFeaturesResponse>('PUT', '/api/books/features', { expectedVersion: data.version, key, enabled });
      setNotice(`「${label}」を${enabled ? '使う' : '使わない'}にしました。`);
      onChanged();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(null);
      setRefresh((n) => n + 1);
    }
  };

  return (
    <section className="books-report" aria-labelledby="features-head" data-testid="books-features">
      <div className="books-report-head">
        <h3 id="features-head">機能の切り替え</h3>
      </div>
      <p className="hint">作っている途中の機能は「使わない」から始まります。使い始めるときに「使う」にしてください（記録は消えません）。</p>
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <LoadStatus loader={loader} what="機能の切り替え" />
      {data && (
        <dl className="pay-facts">
          {data.features.map((f) => (
            <div key={f.key} className="books-fact-pair">
              <dt>{f.label}</dt>
              <dd>
                {f.enabled ? '使う' : '使わない'}
                {me.canEdit && (
                  <>
                    {' '}
                    <button type="button" className="secondary" disabled={busy !== null} onClick={() => void flip(f.key, f.label, !f.enabled)} data-testid={`books-feature-${f.key}`}>
                      {f.enabled ? '使わないにする' : '使うにする'}
                    </button>
                  </>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
