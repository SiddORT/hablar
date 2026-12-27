import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  completeMyTraining, followMyTrainingLink, getMyTraining, getMyTrainingDocument, openMyTraining,
  reportMyTrainingProgress, type MyTraining, type MyTrainingItem,
} from '@workspace/api-client-react';
import { Check, Download, ExternalLink, X } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';
import { VideoPlayer, type VideoSample } from './video-player';
import { kindLabel, saveFile, STATUS_LABELS } from './format';
import './training.css';

const PdfViewer = lazy(() => import('./pdf-viewer'));
const WRITE = { headers: { 'X-Hablar-Intent': 'agent' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };
const SAVE_EVERY_MS = 10_000;
// Without a touch, key or scroll for this long, an open document is not being used.
const IDLE_AFTER_MS = 90_000;

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const detailOf = (error: unknown) => (error as { data?: { detail?: unknown } } | null)?.data?.detail;

function mergeRanges(ranges: [number, number][]) {
  const result: [number, number][] = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = result[result.length - 1];
    if (last && start <= last[1] + 0.05) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** Collects time and watched video while a material is open, and saves it as the agent goes. */
function useTracker(assignmentId: string, viewId: string | null, measured: boolean,
  onSaved: (item: MyTrainingItem) => void, onGone: (error: unknown) => void) {
  const pending = useRef({ seconds: 0, ranges: [] as [number, number][], position: null as number | null, duration: null as number | null });
  const sending = useRef<Promise<void>>(Promise.resolve());
  const activeAt = useRef(Date.now());
  const last = useRef<{ time: number; at: number; playing: boolean } | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  const callbacks = useRef({ onSaved, onGone });
  callbacks.current = { onSaved, onGone };

  const flush = useCallback((keepalive = false) => {
    sending.current = sending.current.then(async () => {
      if (!viewId) return;
      const batch = pending.current;
      if (!batch.seconds && !batch.ranges.length && batch.position === null) return;
      pending.current = { seconds: 0, ranges: [], position: null, duration: batch.duration };
      try {
        const item = await reportMyTrainingProgress(assignmentId, {
          viewId, seconds: Math.min(batch.seconds, 60), ranges: mergeRanges(batch.ranges).slice(0, 20),
          position: batch.position, duration: batch.duration,
        }, { ...WRITE, keepalive });
        setUnsaved(false);
        callbacks.current.onSaved(item);
      } catch (error) {
        if (statusOf(error) === 401 || statusOf(error) === 404) { callbacks.current.onGone(error); return; }
        // Kept for the next attempt.
        pending.current.seconds += batch.seconds;
        pending.current.ranges.push(...batch.ranges);
        pending.current.position ??= batch.position;
        setUnsaved(true);
      }
    });
    return sending.current;
  }, [assignmentId, viewId]);

  const sample = useCallback(({ playing, time, duration }: VideoSample) => {
    const now = performance.now();
    const previous = last.current;
    last.current = { time, at: now, playing };
    if (duration > 0) pending.current.duration = duration;
    if (!previous?.playing) return;
    const elapsed = (now - previous.at) / 1000;
    const moved = time - previous.time;
    // A jump further than the clock allows is a skip, not watching.
    if (moved > 0 && moved <= elapsed * 1.25 + 0.5) {
      pending.current.ranges.push([previous.time, time]);
      pending.current.ranges = mergeRanges(pending.current.ranges);
      pending.current.seconds += Math.min(moved, elapsed);
      pending.current.position = time;
    }
    if (!playing) void flush();
  }, [flush]);

  const setPage = useCallback((page: number) => { pending.current.position = page; }, []);

  useEffect(() => {
    if (!viewId) return;
    activeAt.current = Date.now();
    const touched = () => { activeAt.current = Date.now(); };
    const events = ['pointerdown', 'pointermove', 'keydown', 'scroll', 'wheel', 'touchstart', 'touchmove'];
    events.forEach((name) => window.addEventListener(name, touched, { capture: true, passive: true }));
    let tick = performance.now();
    // Video time comes from the player; other material counts while it is visible and in use.
    const count = window.setInterval(() => {
      const now = performance.now();
      const elapsed = (now - tick) / 1000;
      tick = now;
      if (!measured && document.visibilityState === 'visible' && Date.now() - activeAt.current < IDLE_AFTER_MS) {
        pending.current.seconds += Math.min(elapsed, 2);
      }
    }, 1000);
    const save = window.setInterval(() => { void flush(); }, SAVE_EVERY_MS);
    const leaving = () => { if (document.visibilityState === 'hidden') void flush(true); else touched(); };
    document.addEventListener('visibilitychange', leaving);
    return () => {
      events.forEach((name) => window.removeEventListener(name, touched, { capture: true }));
      window.clearInterval(count);
      window.clearInterval(save);
      document.removeEventListener('visibilitychange', leaving);
      void flush(true);
    };
  }, [viewId, measured, flush]);

  return { sample, setPage, flush, unsaved };
}

function Viewer({ target, onClose, onChange, onGone }: {
  target: MyTrainingItem; onClose: () => void; onChange: (item: MyTrainingItem) => void; onGone: (error: unknown) => void;
}) {
  const [item, setItem] = useState(target);
  const [viewId, setViewId] = useState<string | null>(null);
  const [file, setFile] = useState<Blob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const measured = !item.selfConfirmed;
  const isPdf = item.kind === 'document' && item.fileType === 'pdf';
  const update = useCallback((next: MyTrainingItem) => { setItem(next); onChange(next); }, [onChange]);
  const { sample, setPage, flush, unsaved } = useTracker(target.assignmentId, viewId, measured, update, onGone);

  const fail = useCallback((err: unknown, fallback: string) => {
    if (statusOf(err) === 401 || statusOf(err) === 404) { onGone(err); return; }
    const detail = detailOf(err);
    setError(typeof detail === 'string' ? detail : fallback);
  }, [onGone]);

  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    (async () => {
      try {
        const view = await openMyTraining(target.assignmentId, WRITE);
        update(view.item);
        setViewId(view.viewId);
        if (view.item.kind === 'document' && view.item.fileType === 'pdf') {
          setFile(await getMyTrainingDocument(target.assignmentId, WRITE));
          update({ ...view.item, contentOpened: true });
        }
      } catch (err) {
        fail(err, 'This material could not be opened. Close it and try again.');
      }
    })();
  }, [target.assignmentId, update, fail]);

  async function download() {
    setBusy(true); setError(null);
    try {
      saveFile(await getMyTrainingDocument(item.assignmentId, WRITE), item.fileName ?? 'document');
      update({ ...item, contentOpened: true });
    } catch (err) {
      fail(err, 'The document could not be downloaded. Please try again.');
    } finally { setBusy(false); }
  }

  async function followed() {
    try { update(await followMyTrainingLink(item.assignmentId, WRITE)); }
    catch (err) { fail(err, 'We could not record that you opened the video. Please try again.'); }
  }

  async function confirm() {
    setBusy(true); setError(null);
    try {
      await flush();
      update(await completeMyTraining(item.assignmentId, WRITE));
    } catch (err) {
      fail(err, 'Your confirmation could not be saved. Please try again.');
    } finally { setBusy(false); }
  }

  async function close() {
    await flush();
    onClose();
  }

  const done = item.status === 'completed';

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) void close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="tr-overlay" />
        <Dialog.Content className="tr-viewer" data-testid="dialog-training-viewer"
          onPointerDownOutside={(event) => event.preventDefault()}>
          <Dialog.Title><Rainbow>{item.title}</Rainbow></Dialog.Title>
          <Dialog.Description className="tr-muted tr-description">{item.description || kindLabel(item)}</Dialog.Description>
          <Dialog.Close className="tr-close" aria-label="Close" data-testid="button-training-close"><X size={20} aria-hidden="true" /></Dialog.Close>

          {measured && item.videoId && viewId && (
            <>
              <VideoPlayer provider={item.provider as 'youtube' | 'vimeo'} videoId={item.videoId} title={item.title}
                startAt={target.status === 'completed' ? 0 : target.positionSeconds} onSample={sample} />
              <p className="tr-muted">This completes when you have watched at least 90% at normal speed. Skipping ahead does not count.</p>
              <div className="tr-bar" role="progressbar" aria-label="Video watched" aria-valuemin={0} aria-valuemax={100}
                aria-valuenow={item.percentWatched ?? 0}><i style={{ width: `${item.percentWatched ?? 0}%` }} /></div>
              <p className="tr-muted" data-testid="text-training-watched">{item.percentWatched ?? 0}% watched</p>
            </>
          )}
          {item.kind === 'video' && !measured && item.url && (
            <>
              <p className="tr-muted">This video opens in a new tab. When you have watched it, come back and confirm.</p>
              <div className="tr-viewer-actions">
                <a className="tr-button" href={item.url} target="_blank" rel="noopener noreferrer"
                  onClick={() => { void followed(); }} data-testid="link-training-video">
                  <ExternalLink size={16} aria-hidden="true" /> Open video in a new tab
                </a>
              </div>
            </>
          )}
          {isPdf && (file
            ? <Suspense fallback={<p className="tr-muted" role="status">Opening the document…</p>}>
                <PdfViewer data={file} title={item.title} startPage={Math.max(1, Math.round(target.positionSeconds))} onPage={setPage} />
              </Suspense>
            : !error && <p className="tr-muted" role="status">Opening the document…</p>)}
          {item.kind === 'document' && !isPdf && (
            <>
              <p className="tr-muted">Download and read this {kindLabel(item)}, then come back and confirm.</p>
              <div className="tr-viewer-actions">
                <button type="button" className="tr-button" onClick={() => { void download(); }} disabled={busy || !viewId} data-testid="button-training-download">
                  <Download size={16} aria-hidden="true" /> Download {item.fileName}
                </button>
              </div>
            </>
          )}

          {error && <p className="form-status form-status--error" role="alert">{error}</p>}
          {unsaved && <p className="form-status form-status--error" role="alert">Your progress is not saved yet. We will keep trying while this is open.</p>}
          {done ? (
            <p className="form-status form-status--success" role="status" data-testid="status-training-completed">
              <Check size={16} aria-hidden="true" /> Completed
            </p>
          ) : item.selfConfirmed && (
            <div className="tr-viewer-actions">
              <button type="button" className="tr-button tr-button--primary" disabled={busy || !item.contentOpened}
                onClick={() => { void confirm(); }} data-testid="button-training-confirm">
                {item.kind === 'document' ? 'I have read this' : 'I have watched this'}
              </button>
              {!item.contentOpened && <span className="tr-muted">Available after you open it.</span>}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function AgentTraining({ onSignedOut }: { onSignedOut: () => void }) {
  const [data, setData] = useState<MyTraining | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<MyTrainingItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const section = useRef<HTMLElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  const load = useCallback(() => {
    getMyTraining(READ)
      .then((next) => { setData(next); setFailed(false); })
      .catch((err) => { if (statusOf(err) === 401) signedOut.current(); else setFailed(true); });
  }, []);

  useEffect(() => {
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);

  // The emailed link leads here after sign-in.
  const loaded = data !== null;
  useEffect(() => {
    if (loaded && window.location.hash === '#training') section.current?.scrollIntoView({ block: 'start' });
  }, [loaded]);

  const change = useCallback((next: MyTrainingItem) => setData((current) => {
    if (!current) return current;
    const items = current.items.map((item) => item.assignmentId === next.assignmentId ? next : item);
    return { items, total: items.length, completed: items.filter((item) => item.status === 'completed').length };
  }), []);

  const gone = useCallback((err: unknown) => {
    if (statusOf(err) === 401) { signedOut.current(); return; }
    setOpen(null);
    setNotice('That material is no longer assigned to you.');
    load();
  }, [load]);

  function closed() {
    setOpen(null);
    load();
    requestAnimationFrame(() => returnTo.current?.focus());
  }

  return (
    <section ref={section} id="training" className="tr-portal" aria-labelledby="tr-heading" data-testid="section-training">
      <h2 id="tr-heading"><Rainbow>My training</Rainbow></h2>
      {notice && <p className="tr-muted" role="status">{notice}</p>}
      {failed && (
        <p className="tr-muted" role="alert">
          We could not load your training. <button type="button" className="tr-button" onClick={load}>Try again</button>
        </p>
      )}
      {!data && !failed && <p className="tr-muted" role="status">Loading your training…</p>}
      {data && data.total === 0 && <p className="tr-muted" data-testid="text-training-empty">No training has been assigned to you yet.</p>}
      {data && data.total > 0 && (
        <>
          <div className="tr-portal-summary">
            <p className="tr-muted" data-testid="text-training-progress">{data.completed} of {data.total} completed</p>
            <div className="tr-bar" role="progressbar" aria-label="Training completed" aria-valuemin={0} aria-valuemax={data.total}
              aria-valuenow={data.completed}><i style={{ width: `${(data.completed / data.total) * 100}%` }} /></div>
          </div>
          <ul className="tr-list">
            {data.items.map((item) => (
              <li className="tr-item" key={item.assignmentId} data-testid={`item-training-${item.assignmentId}`}>
                <div className="tr-item-text">
                  <strong>{item.title}</strong>
                  <span>{kindLabel(item)}{item.percentWatched !== null && item.status === 'in_progress' ? ` · ${item.percentWatched}% watched` : ''}</span>
                </div>
                <span className={`tr-status tr-status--${item.status}`}>{STATUS_LABELS[item.status]}</span>
                <button type="button" className="tr-button" data-testid={`button-training-open-${item.assignmentId}`}
                  aria-label={`${item.status === 'completed' ? 'Review' : item.status === 'in_progress' ? 'Continue' : 'Start'} ${item.title}`}
                  onClick={(event) => { returnTo.current = event.currentTarget; setNotice(null); setOpen(item); }}>
                  {item.status === 'completed' ? 'Review' : item.status === 'in_progress' ? 'Continue' : 'Start'}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {open && <Viewer key={open.assignmentId} target={open} onClose={closed} onChange={change} onGone={gone} />}
    </section>
  );
}
