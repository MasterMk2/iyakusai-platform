import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { buildPlan, PlanError, type Duplex, type Order, type PrintJob, type PrintPlan } from './plan';
import { describeJob, jobFileName, openPdf, sectionKey, SplitError, type OpenedPdf } from './split';
import { forgetProgress, loadProgress, progressKey, saveProgress } from './progress';
import './print.css';

/**
 * The 印刷 tab (2026-11-30): the committee's printing tools, all in the browser.
 * - 小分け印刷: a long PDF cut into small jobs, printed one after another (the Windows app Komagire, in the browser).
 *   A browser cannot send to the printer by itself or wait for the printer's queue: each job opens the browser's
 *   print dialog, and the person presses 印刷 there. The PDF stays on this device.
 * - ポスター分割: GATCHAN, which runs in the browser too, served by this app at /gatchan/ to signed-in members
 *   (src/server/gatchan/routes.ts, 2026-11-30).
 * - 封筒の宛名: the committee's envelope tool (iyakusai-envelope), served by this app at /envelope/ to signed-in
 *   members (src/server/envelope/routes.ts, 2026-11-30). The addresses stay on this device.
 */

export const GATCHAN_URL = '/gatchan/';
export const ENVELOPE_URL = '/envelope/';
export const KOMAGIRE_URL = 'https://freedomflight.jp/komagire/';

/** More jobs than this are not something to print by hand, one dialog each. */
export const MAX_SCREEN_JOBS = 1000;
/** The browser holds the whole PDF in memory. */
const MAX_FILE_BYTES = 300 * 1024 * 1024;
/** How long the browser's PDF viewer may take to open a job before the screen says it did not. */
const LOAD_TIMEOUT_MS = 15_000;

interface Loaded {
  name: string;
  size: number;
  pdf: OpenedPdf;
}

interface Settings {
  copies: string;
  chunk: string;
  duplex: Duplex;
  order: Order;
  first: string;
  last: string;
}

const DEFAULT_SETTINGS: Settings = { copies: '1', chunk: '10', duplex: 'simplex', order: 'copy', first: '1', last: '' };

const DUPLEX_LABEL: Record<Duplex, string> = { simplex: '片面', long: '両面・長辺とじ', short: '両面・短辺とじ' };

const toInt = (value: string) => (/^\s*\d+\s*$/.test(value) ? Number(value) : NaN);
const formatCount = (n: number) => n.toLocaleString('ja-JP');

export function PrintView() {
  return (
    <main className="main print-main" aria-label="印刷">
      <div className="pane-title">
        <h2>印刷</h2>
      </div>
      <section className="print-tool print-poster" aria-labelledby="print-poster-title">
        <div className="print-poster-text">
          <h3 id="print-poster-title">大判ポスターを分けて印刷</h3>
          <p className="hint">A0・A1 などのポスターを A4・A3 に分け、のりしろとカット線の付いた印刷用 PDF を作ります（GATCHAN。新しいタブで開きます）。PDF はこの端末の中だけで扱います。</p>
        </div>
        <a className="button secondary print-external" href={GATCHAN_URL} target="_blank" rel="noopener" data-testid="print-gatchan">
          GATCHAN を開く<span aria-hidden="true"> ↗</span>
          <span className="sr-only">（新しいタブ）</span>
        </a>
      </section>
      <section className="print-tool print-poster" aria-labelledby="print-envelope-title">
        <div className="print-poster-text">
          <h3 id="print-envelope-title">封筒に宛名を印刷</h3>
          <p className="hint">長3窓付・角2 の封筒に宛名を直接印刷する、実寸の PDF を作ります。CSV・Excel・スプレッドシートの一覧からまとめて作れます（封筒印刷ツール。新しいタブで開きます）。宛名はこの端末の中だけで扱います。</p>
        </div>
        <a className="button secondary print-external" href={ENVELOPE_URL} target="_blank" rel="noopener" data-testid="print-envelope">
          封筒印刷ツールを開く<span aria-hidden="true"> ↗</span>
          <span className="sr-only">（新しいタブ）</span>
        </a>
      </section>
      <SplitPrint />
    </main>
  );
}

function SplitPrint() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [opening, setOpening] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  // The job the button offers next (1-based) and the jobs whose print dialog was shown.
  const [progress, setProgress] = useState<{ next: number; shown: ReadonlySet<number> }>({ next: 1, shown: new Set() });
  const { next, shown } = progress;
  const [resumed, setResumed] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [printError, setPrintError] = useState<string | null>(null);
  const sections = useRef(new Map<string, Uint8Array>());
  const frame = useRef<HTMLIFrameElement | null>(null);
  const frameUrl = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (frameUrl.current) URL.revokeObjectURL(frameUrl.current);
    },
    [],
  );

  const planned = useMemo((): { plan: PrintPlan | null; error: string | null } => {
    if (!loaded) return { plan: null, error: null };
    try {
      const plan = buildPlan({
        pageCount: loaded.pdf.pageCount,
        copies: toInt(settings.copies),
        chunkSize: toInt(settings.chunk),
        duplex: settings.duplex,
        order: settings.order,
        firstPage: toInt(settings.first),
        lastPage: toInt(settings.last),
      });
      if (plan.jobs.length > MAX_SCREEN_JOBS) {
        return { plan: null, error: `ジョブが ${formatCount(plan.jobs.length)} になります。この画面では ${formatCount(MAX_SCREEN_JOBS)} までです。1 ジョブのページ数を増やすか、部数を分けて印刷してください。` };
      }
      return { plan, error: null };
    } catch (error) {
      return { plan: null, error: error instanceof PlanError ? error.message : '設定を読めませんでした。' };
    }
  }, [loaded, settings]);
  const plan = planned.plan;

  // The progress belongs to this file and these settings: other settings number the jobs differently.
  const key = loaded && plan ? progressKey(loaded, settings) : null;
  const keyRef = useRef<string | null>(null);
  useEffect(() => {
    if (keyRef.current === key) return;
    keyRef.current = key;
    const kept = key ? loadProgress(key) : null;
    setProgress({ next: kept?.next ?? 1, shown: new Set(kept?.shown ?? []) });
    setResumed(!!kept && kept.next > 1);
    setPrintError(null);
  }, [key]);

  // Called from the frame's load, a moment after the press; a change of file or settings meanwhile drops it.
  const record = useCallback((job: PrintJob, forKey: string | null) => {
    if (forKey !== keyRef.current) return;
    setProgress((p) => {
      const nextShown = new Set(p.shown).add(job.number);
      const nextNumber = Math.max(p.next, job.number + 1);
      if (forKey) saveProgress(forKey, { next: nextNumber, shown: [...nextShown] });
      return { next: nextNumber, shown: nextShown };
    });
  }, []);

  const chooseFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileError(null);
    setPrintError(null);
    if (file.size > MAX_FILE_BYTES) {
      setFileError(`ファイルが大きすぎます（${Math.round(file.size / 1024 / 1024)} MB）。300 MB までのPDFにしてください。`);
      return;
    }
    setOpening(true);
    try {
      const pdf = await openPdf(await file.arrayBuffer());
      sections.current = new Map();
      const kept = loadSettingsFor(file, pdf.pageCount);
      setSettings(kept ?? { ...DEFAULT_SETTINGS, first: '1', last: String(pdf.pageCount) });
      setLoaded({ name: file.name, size: file.size, pdf });
    } catch (error) {
      setFileError(error instanceof SplitError ? error.message : 'PDFを開けませんでした。');
    } finally {
      setOpening(false);
    }
  };

  const sectionOf = async (job: PrintJob) => {
    const k = sectionKey(job);
    let bytes = sections.current.get(k);
    if (!bytes) {
      bytes = await loaded!.pdf.section(job.firstPage, job.lastPage, job.blankBack);
      sections.current.set(k, bytes);
    }
    return bytes;
  };

  const printJob = async (job: PrintJob) => {
    if (!loaded || busy !== null) return;
    // The button pressed keeps the focus, so that Enter prints the next job (the frame is out of sight). The buttons
    // are not disabled while a job is made (a disabled button drops the focus); a press meanwhile does nothing.
    const pressed = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy(job.number);
    setPrintError(null);
    try {
      const bytes = await sectionOf(job);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
      const el = frame.current!;
      const previous = frameUrl.current;
      frameUrl.current = url;
      const forKey = keyRef.current;
      // A browser that saves PDFs instead of showing them never loads the frame: say so instead of waiting.
      const timer = window.setTimeout(() => {
        el.onload = null;
        setBusy(null);
        setPrintError('印刷画面が出ませんでした。ブラウザが PDF を表示せずに保存する設定になっていないかを確かめるか、「保存」したPDFを開いて印刷してください。');
      }, LOAD_TIMEOUT_MS);
      el.onload = () => {
        window.clearTimeout(timer);
        el.onload = null;
        if (previous) URL.revokeObjectURL(previous);
        try {
          el.contentWindow!.print();
          record(job, forKey);
          pressed?.focus();
        } catch {
          setPrintError('このブラウザでは印刷画面を出せませんでした。「保存」したPDFを開いて印刷するか、Chrome か Edge で開いてください。');
        }
        setBusy(null);
      };
      el.src = url;
    } catch (error) {
      setPrintError(error instanceof SplitError ? error.message : `ジョブ ${job.number} のPDFを作れませんでした。`);
      setBusy(null);
    }
  };

  const saveJob = async (job: PrintJob) => {
    if (!loaded || !plan) return;
    try {
      const bytes = await sectionOf(job);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = jobFileName(loaded.name, job, plan.jobs.length);
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      setPrintError(error instanceof SplitError ? error.message : `ジョブ ${job.number} のPDFを作れませんでした。`);
    }
  };

  const startOver = () => {
    setProgress({ next: 1, shown: new Set() });
    setResumed(false);
    if (key) forgetProgress(key);
  };

  const remember = (s: Settings) => {
    setSettings(s);
    if (loaded) saveSettingsFor(loaded, s);
  };
  const change = <K extends keyof Settings>(k: K, value: Settings[K]) => remember({ ...settings, [k]: value });

  const nextJob = plan?.jobs.find((job) => job.number === next) ?? null;
  const duplex = settings.duplex !== 'simplex';

  return (
    <section className="print-tool print-split" aria-labelledby="print-split-title">
      <h3 id="print-split-title">長いPDFを小分けに印刷</h3>
      <p className="hint">
        長いPDFを 10 ページほどのジョブに分けて、1 つずつ印刷します。大きなジョブで止まったり紙が詰まったりするプリンター向けです。PDF はこの端末の中だけで扱い、サーバーには送りません。PC の Chrome か Edge で使ってください。
      </p>
      <p className="hint">
        プリンターへ自動で順に送りたいときは、Windows 版の
        <a href={KOMAGIRE_URL} target="_blank" rel="noopener noreferrer" data-testid="print-komagire-windows">
          こま切れ印刷<span aria-hidden="true"> ↗</span>
          <span className="sr-only">（別のサイト・新しいタブ）</span>
        </a>
        を使えます。
      </p>

      <div className="field print-file">
        <label htmlFor="print-file-input">PDF</label>
        <input id="print-file-input" type="file" accept="application/pdf,.pdf" onChange={(e) => void chooseFile(e)} disabled={opening} data-testid="print-file" />
        {opening && <p className="status loading" role="status">PDFを読んでいます…</p>}
        {fileError && (
          <p className="field-error" role="alert">
            {fileError}
          </p>
        )}
        {loaded && !opening && (
          <p className="print-file-name" data-testid="print-file-summary">
            <strong>{loaded.name}</strong>・{formatCount(loaded.pdf.pageCount)} ページ
          </p>
        )}
      </div>

      {loaded && (
        <>
          <fieldset className="print-settings">
            <legend>分け方</legend>
            <div className="field-row">
              <label>
                部数
                <input type="number" inputMode="numeric" min={1} value={settings.copies} onChange={(e) => change('copies', e.target.value)} data-testid="print-copies" />
              </label>
              <label>
                1 ジョブのページ数
                <input type="number" inputMode="numeric" min={1} value={settings.chunk} onChange={(e) => change('chunk', e.target.value)} data-testid="print-chunk" />
              </label>
              <label>
                最初のページ
                <input type="number" inputMode="numeric" min={1} max={loaded.pdf.pageCount} value={settings.first} onChange={(e) => change('first', e.target.value)} data-testid="print-first" />
              </label>
              <label>
                最後のページ
                <input type="number" inputMode="numeric" min={1} max={loaded.pdf.pageCount} value={settings.last} onChange={(e) => change('last', e.target.value)} data-testid="print-last" />
              </label>
            </div>
            <fieldset className="field">
              <legend>印刷する面</legend>
              <div className="chip-row">
                {(['simplex', 'long', 'short'] as const).map((d) => (
                  <label className="chip-check" key={d}>
                    <input type="radio" name="print-duplex" checked={settings.duplex === d} onChange={() => change('duplex', d)} data-testid={`print-duplex-${d}`} /> {DUPLEX_LABEL[d]}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="field">
              <legend>順番</legend>
              <div className="chip-row">
                <label className="chip-check">
                  <input type="radio" name="print-order" checked={settings.order === 'copy'} onChange={() => change('order', 'copy')} data-testid="print-order-copy" /> 1 部ずつ（1 部目を全部 → 2 部目）
                </label>
                <label className="chip-check">
                  <input type="radio" name="print-order" checked={settings.order === 'chunk'} onChange={() => change('order', 'chunk')} data-testid="print-order-chunk" /> 区間ごと（最初の区間を全部数 → 次の区間）
                </label>
              </div>
            </fieldset>
            {planned.error && (
              <p className="field-error" role="alert" data-testid="print-plan-error">
                {planned.error}
              </p>
            )}
          </fieldset>

          {plan && (
            <>
              <p className="print-summary" data-testid="print-summary">
                <strong>{formatCount(plan.jobs.length)} ジョブ</strong>・本文 {formatCount(plan.contentPages)} ページ
                {plan.blankPages > 0 && `＋空白 ${formatCount(plan.blankPages)} ページ`}・用紙 {formatCount(plan.sheets)} 枚
                {plan.effectiveChunk !== toInt(settings.chunk) && `（両面なので ${plan.effectiveChunk} ページずつにしました）`}
              </p>
              <div className="status info print-dialog-note" data-testid="print-dialog-note">
                <span>
                  印刷画面では <strong>部数 1</strong>・<strong>{duplex ? `両面印刷（${settings.duplex === 'long' ? '長辺とじ' : '短辺とじ'}）` : '片面（両面印刷を外す）'}</strong>
                  ・<strong>用紙に合わせる</strong> を選んでください。部数を増やすと、そのジョブが重ねて出ます。
                  {duplex && ' 両面を選ばないと、空白の裏面が白紙で 1 枚出ます。'}
                </span>
              </div>

              <div className="print-next">
                {nextJob ? (
                  <>
                    <button type="button" onClick={() => void printJob(nextJob)} aria-disabled={busy !== null} data-testid="print-next">
                      {busy === nextJob.number ? '用意しています…' : `ジョブ ${nextJob.number} を印刷`}
                    </button>
                    <span className="print-next-what">
                      {formatCount(plan.jobs.length)} 件中・{describeJob(nextJob)}
                    </span>
                  </>
                ) : (
                  <p className="status ok" role="status" data-testid="print-all-shown">
                    {formatCount(plan.jobs.length)} 件すべての印刷画面を出しました。出た紙を確かめてください。
                  </p>
                )}
                {(shown.size > 0 || next > 1) && (
                  <button type="button" className="quiet" onClick={startOver} data-testid="print-start-over">
                    最初からにする
                  </button>
                )}
              </div>
              {resumed && nextJob && (
                <p className="hint" role="status" data-testid="print-resumed">
                  前回の続きです（ジョブ {nextJob.number} から）。同じPDF・同じ設定のときだけ続きから始めます。
                </p>
              )}
              <p className="hint">
                アプリには、印刷画面で「印刷」を押したかどうかが分かりません。止まったり失敗したりしたら、出た紙を確かめてから、下の一覧でそのジョブの「印刷」を押してやり直してください。
              </p>
              {printError && (
                <p className="status error" role="alert" data-testid="print-error">
                  {printError}
                </p>
              )}

              <ol className="print-jobs" aria-label="ジョブの一覧" data-testid="print-jobs">
                {plan.jobs.map((job) => {
                  const done = shown.has(job.number);
                  return (
                    <li key={job.number} className={`print-job${job.number === next ? ' is-next' : ''}`} data-testid="print-job">
                      <span className="print-job-no num">{job.number}</span>
                      <span className="print-job-what">{describeJob(job)}</span>
                      <span className={`print-job-state${done ? ' is-done' : ''}`}>{done ? '印刷画面を出した' : job.number === next ? '次' : ''}</span>
                      <span className="print-job-actions">
                        <button type="button" className="secondary small" onClick={() => void printJob(job)} aria-disabled={busy !== null} aria-label={`ジョブ ${job.number} を印刷`}>
                          印刷
                        </button>
                        <button type="button" className="secondary small" onClick={() => void saveJob(job)} aria-label={`ジョブ ${job.number} をPDFで保存`}>
                          保存
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </>
      )}
      {/* The browser's PDF viewer prints from here; it is out of sight, not hidden (a hidden frame does not load the viewer). */}
      <iframe ref={frame} className="print-frame" title="印刷するジョブ" tabIndex={-1} aria-hidden="true" />
    </section>
  );
}

// The settings last used for a file (by its name, size and pages), so that choosing it again resumes.
const SETTINGS_KEY = 'iy-print-settings';

function loadSettingsFor(file: { name: string; size: number }, pageCount: number): Settings | null {
  try {
    const all = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') as Record<string, Settings>;
    const kept = all[`${file.name}|${file.size}|${pageCount}`];
    return kept && typeof kept === 'object' && typeof kept.copies === 'string' ? { ...DEFAULT_SETTINGS, ...kept } : null;
  } catch {
    return null;
  }
}

function saveSettingsFor(loaded: Loaded, settings: Settings) {
  try {
    const all = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') as Record<string, Settings>;
    const k = `${loaded.name}|${loaded.size}|${loaded.pdf.pageCount}`;
    delete all[k];
    const entries = [...Object.entries(all), [k, settings] as const].slice(-5);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Private browsing or a full store: the settings start over next time.
  }
}
