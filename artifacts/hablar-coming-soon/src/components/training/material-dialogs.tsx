import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  createTrainingVideo, previewTrainingDocument, replaceTrainingDocument, updateTrainingMaterial, uploadTrainingDocument,
  type TrainingMaterial,
} from '@workspace/api-client-react';
import { Download, Eye, Pencil, Plus, X } from 'lucide-react';
import { DialogHeading } from '@/components/admin-dialogs';
import { notify } from '@/hooks/use-toast';
import { explain, WRITE } from './admin-errors';
import { kindLabel, saveFile } from './format';
import { VideoPlayer } from './video-player';
import './training.css';

const PdfViewer = lazy(() => import('./pdf-viewer'));
const MAX_BYTES = 10 * 1024 * 1024;
const ACCEPT = '.pdf,.doc,.docx,.ppt,.pptx';

/** The player a link would use, so the admin sees it and its length is recorded. */
export function embeddedVideo(url: string): { provider: 'youtube' | 'vimeo'; videoId: string } | null {
  let link: URL;
  try { link = new URL(url.trim()); } catch { return null; }
  if (link.protocol !== 'https:') return null;
  const host = link.hostname.replace(/^(www|m)\./, '');
  const path = link.pathname.split('/').filter(Boolean);
  if (['youtube.com', 'youtu.be', 'youtube-nocookie.com'].includes(host)) {
    const id = host === 'youtu.be' ? path[0] : path[0] === 'watch' ? link.searchParams.get('v')
      : ['embed', 'shorts', 'live'].includes(path[0]) ? path[1] : null;
    if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) return { provider: 'youtube', videoId: id };
  }
  if (['vimeo.com', 'player.vimeo.com'].includes(host)) {
    const rest = path[0] === 'video' ? path.slice(1) : path;
    if (rest[0] && /^\d{1,20}$/.test(rest[0])) {
      const hash = rest[1] ?? link.searchParams.get('h');
      return { provider: 'vimeo', videoId: hash && /^[A-Za-z0-9]{4,40}$/.test(hash) ? `${rest[0]}:${hash}` : rest[0] };
    }
  }
  return null;
}

function base64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export type Editing = { kind: 'video' | 'document'; material?: TrainingMaterial } | null;

type FormProps = { editing: NonNullable<Editing>; onSaved: () => void; onClose: () => void; onAuthLost: (message: string) => void };

function MaterialForm({ editing, onSaved, onClose, onAuthLost }: FormProps) {
  const { kind, material } = editing;
  const [title, setTitle] = useState(material?.title ?? '');
  const [description, setDescription] = useState(material?.description ?? '');
  const [order, setOrder] = useState(String(material?.displayOrder ?? 0));
  const [url, setUrl] = useState(material?.url ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [length, setLength] = useState<{ url: string; seconds: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const locked = !!material?.assigned;
  const video = kind === 'video' ? embeddedVideo(url) : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    const displayOrder = Number(order);
    if (!title.trim()) { setError('Enter a title.'); return; }
    if (!Number.isInteger(displayOrder) || displayOrder < 0 || displayOrder > 1_000_000) { setError('Enter a display order from 0 to 1,000,000.'); return; }
    if (kind === 'video' && !/^https:\/\/\S+$/.test(url.trim())) { setError('Enter a video link that starts with https://'); return; }
    if (kind === 'document' && !material && !file) { setError('Choose a document to upload.'); return; }
    if (file && !/\.(pdf|docx?|pptx?)$/i.test(file.name)) { setError('Upload a PDF, Word or PowerPoint file.'); return; }
    if (file && file.size > MAX_BYTES) { setError('The document is larger than 10 MB.'); return; }
    busy.current = true; setSaving(true); setError(null);
    const details = { title: title.trim(), description: description.trim(), displayOrder };
    const durationSeconds = length && length.url === url ? length.seconds : null;
    try {
      if (kind === 'video') {
        if (material) await updateTrainingMaterial(material.id, { ...details, url: url.trim(), durationSeconds }, WRITE);
        else await createTrainingVideo({ ...details, url: url.trim(), durationSeconds }, WRITE);
      } else if (file) {
        const upload = { ...details, fileName: file.name, fileData: await base64(file) };
        if (material) await replaceTrainingDocument(material.id, upload, WRITE);
        else await uploadTrainingDocument(upload, WRITE);
      } else if (material) await updateTrainingMaterial(material.id, details, WRITE);
      notify('success', material ? `Saved ${details.title}.` : `Added ${details.title} as Active.`);
      onSaved();
      onClose();
    } catch (err) {
      const message = await explain(err, 'The material could not be saved.', onAuthLost);
      if (message) setError(message);
    } finally {
      busy.current = false; setSaving(false);
    }
  }

  return (
    <>
      <DialogHeading icon={material ? Pencil : Plus} tone={material ? 'edit' : 'add'}
        title={material ? 'Edit material' : kind === 'video' ? 'Add video link' : 'Upload document'}>
        {locked
          ? `This material has been assigned, so its ${kind === 'video' ? 'link' : 'file'} cannot be replaced. Deactivate it and add a new one instead.`
          : kind === 'video' ? 'YouTube and Vimeo are measured. Other links are self-confirmed by the agent.' : 'PDF, Word or PowerPoint, up to 10 MB.'}
      </DialogHeading>
      <form className="lm-form" onSubmit={submit} noValidate>
        <label className="lm-label" htmlFor="tr-title">Title</label>
        <input id="tr-title" className="lm-input" value={title} maxLength={150} autoComplete="off"
          onChange={(event) => setTitle(event.target.value)} data-testid="input-material-title" />
        <label className="lm-label" htmlFor="tr-description">Description (optional)</label>
        <textarea id="tr-description" className="lm-input" value={description} maxLength={1000} rows={3}
          onChange={(event) => setDescription(event.target.value)} data-testid="input-material-description" />
        <label className="lm-label" htmlFor="tr-order">Display order</label>
        <input id="tr-order" className="lm-input" type="number" inputMode="numeric" min={0} max={1000000} value={order}
          onChange={(event) => setOrder(event.target.value)} data-testid="input-material-order" />
        {kind === 'video' ? (
          <>
            <label className="lm-label" htmlFor="tr-url">Video link</label>
            <input id="tr-url" className="lm-input" type="url" value={url} maxLength={500} disabled={locked} placeholder="https://"
              onChange={(event) => setUrl(event.target.value)} data-testid="input-material-url" />
            {video ? (
              <>
                <VideoPlayer key={video.videoId} {...video} title="Video preview"
                  onSample={({ duration }) => { if (duration > 0) setLength((current) => current?.url === url && current.seconds === duration ? current : { url, seconds: duration }); }} />
                <p className="aw-muted">Wait for the preview to load so the video’s length is recorded.</p>
              </>
            ) : url.trim() && <p className="aw-muted">This link opens in a new tab. Watching is self-confirmed, not measured.</p>}
          </>
        ) : !locked && (
          <>
            <label className="lm-label" htmlFor="tr-file">{material ? 'Replace file (optional)' : 'Document'}</label>
            <input id="tr-file" className="lm-input" type="file" accept={ACCEPT}
              onChange={(event) => setFile(event.target.files?.[0] ?? null)} data-testid="input-material-file" />
            {material && <p className="aw-muted">Current file: {material.fileName}</p>}
          </>
        )}
        {error && <p className="form-status form-status--error" role="alert" data-testid="text-material-error">{error}</p>}
        <div className="lm-dialog-actions">
          <DialogPrimitive.Close asChild><button type="button" className="aw-btn" disabled={saving}>Cancel</button></DialogPrimitive.Close>
          <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-material">
            {saving ? 'Saving…' : material ? 'Save changes' : kind === 'video' ? 'Add video' : 'Upload'}
          </button>
        </div>
      </form>
    </>
  );
}

function Preview({ material, onAuthLost }: { material: TrainingMaterial; onAuthLost: (message: string) => void }) {
  const [file, setFile] = useState<Blob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requested = useRef(false);
  const isPdf = material.fileType === 'pdf';

  async function fetchFile(save: boolean) {
    setError(null);
    try {
      const blob = await previewTrainingDocument(material.id, WRITE);
      if (save) saveFile(blob, material.fileName ?? 'document');
      else setFile(blob);
    } catch (err) {
      const message = await explain(err, 'The document could not be opened.', onAuthLost);
      if (message) setError(message);
    }
  }

  useEffect(() => {
    if (!isPdf || requested.current) return;
    requested.current = true;
    void fetchFile(false);
  }, [isPdf]);

  return (
    <>
      <DialogHeading icon={Eye} tone="edit" title={material.title}>{kindLabel(material)}{material.selfConfirmed ? ' · self-confirmed, not measured' : ''}</DialogHeading>
      <div className="lm-form">
        {material.description && <p className="tr-muted tr-description">{material.description}</p>}
        {material.videoId && <VideoPlayer provider={material.provider as 'youtube' | 'vimeo'} videoId={material.videoId} title={material.title} onSample={() => {}} />}
        {material.kind === 'video' && !material.videoId && (
          <a className="aw-btn" href={material.url ?? ''} target="_blank" rel="noopener noreferrer">Open video in a new tab</a>
        )}
        {isPdf && (file
          ? <Suspense fallback={<p className="aw-muted" role="status">Opening the document…</p>}><PdfViewer data={file} title={material.title} /></Suspense>
          : !error && <p className="aw-muted" role="status">Opening the document…</p>)}
        {material.kind === 'document' && !isPdf && (
          <button type="button" className="aw-btn" onClick={() => { void fetchFile(true); }}>
            <Download size={16} aria-hidden="true" /> Download {material.fileName}
          </button>
        )}
        {error && <p className="form-status form-status--error" role="alert">{error}</p>}
      </div>
    </>
  );
}

type Props = {
  editing: Editing;
  previewing: TrainingMaterial | null;
  onClose: () => void;
  onSaved: () => void;
  onAuthLost: (message: string) => void;
};

export function MaterialDialogs({ editing, previewing, onClose, onSaved, onAuthLost }: Props) {
  return (
    <DialogPrimitive.Root open={!!editing || !!previewing} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="lm-overlay" />
        <DialogPrimitive.Content className="lm-dialog tr-material-dialog" data-testid="dialog-material"
          onPointerDownOutside={(event) => { if (editing) event.preventDefault(); }}>
          {editing ? <MaterialForm editing={editing} onSaved={onSaved} onClose={onClose} onAuthLost={onAuthLost} />
            : previewing && <Preview material={previewing} onAuthLost={onAuthLost} />}
          <DialogPrimitive.Close className="lm-close" aria-label="Close"><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
