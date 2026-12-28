import { useEffect, useRef, useState } from 'react';
import {
  getTrainingMaterialHistory, getTrainingMaterials, setTrainingMaterialStatus,
  type TrainingMaterial, type TrainingMaterialHistory,
} from '@workspace/api-client-react';
import { BookOpen, Eye, History, Pencil, Power, Search, Upload, Video } from 'lucide-react';
import { AuditCell } from '@/components/audit-cell';
import { StatusDialog } from '@/components/admin-dialogs';
import { ChangeHistoryDrawer } from '@/components/change-history-drawer';
import { RowActions } from '@/components/row-actions';
import { TablePager } from '@/components/table-pager';
import { notify } from '@/hooks/use-toast';
import { explain, READ, WRITE } from './admin-errors';
import { kindLabel } from './format';
import { MaterialDialogs, type Editing } from './material-dialogs';
import { useLoad } from './use-load';

type Filter = 'All' | 'Active' | 'Inactive';
type Props = { onAuthLost: (message: string) => void; when: (value: string | null | undefined) => string };

const NO_HISTORY: TrainingMaterialHistory = { items: [], total: 0, page: 1, pageSize: 10, totalPages: 1 };

function History_({ material, onClose, onAuthLost, when }: Props & { material: TrainingMaterial; onClose: () => void }) {
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const history = useLoad((signal) => getTrainingMaterialHistory({ materialId: material.id, ...request }, { ...READ, signal }), [material.id, request], onAuthLost);
  const data = history.data ?? NO_HISTORY;
  const value = (field: string, text: string | null) => text === null || text === '' ? '—' : `${field}: ${text}`;
  return (
    <ChangeHistoryDrawer id="material" setting={material.title} label="Material history" open onOpenChange={(open) => { if (!open) onClose(); }}
      data={{ ...data, items: data.items.map((item) => ({ id: item.id, changedBy: item.changedBy, changedAt: item.changedAt, previousValue: value(item.field, item.previousValue), newValue: value(item.field, item.newValue) })) }}
      loading={history.loading} loadError={history.failed} request={request} onRequest={setRequest} formatValue={(text: string) => text} when={when} />
  );
}

export function MaterialsView({ onAuthLost, when, adding, onAdded }: Props & { adding: 'video' | 'document' | null; onAdded: () => void }) {
  const [filter, setFilter] = useState<Filter>('All');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [editing, setEditing] = useState<Editing>(null);
  const [previewing, setPreviewing] = useState<TrainingMaterial | null>(null);
  const [historyFor, setHistoryFor] = useState<TrainingMaterial | null>(null);
  const [confirming, setConfirming] = useState<TrainingMaterial | null>(null);
  const [saving, setSaving] = useState(false);
  const returnTo = useRef<HTMLElement | null>(null);
  const list = useLoad((signal) => getTrainingMaterials({
    page, pageSize, ...(filter !== 'All' ? { status: filter } : {}), ...(search ? { search } : {}),
  }, { ...READ, signal }), [page, pageSize, filter, search], onAuthLost);

  useEffect(() => {
    const timer = window.setTimeout(() => { if (draft.trim() !== search) { setSearch(draft.trim()); setPage(1); } }, 300);
    return () => window.clearTimeout(timer);
  }, [draft, search]);

  useEffect(() => { if (adding) { setEditing({ kind: adding }); onAdded(); } }, [adding, onAdded]);

  const back = () => requestAnimationFrame(() => returnTo.current?.focus());
  const data = list.data;
  const items = data?.items ?? [];

  const startRow = ((data?.page ?? page) - 1) * (data?.pageSize ?? pageSize);

  async function changeStatus() {
    if (!confirming || saving) return;
    const next = confirming.status === 'Active' ? 'Inactive' : 'Active';
    setSaving(true);
    try {
      await setTrainingMaterialStatus(confirming.id, { status: next }, WRITE);
      notify('success', `${confirming.title} is now ${next}.`);
    } catch (err) {
      const message = await explain(err, 'The status could not be changed.', onAuthLost);
      if (message) notify('error', message);
    }
    setSaving(false);
    setConfirming(null);
    list.refresh();
  }

  return (
    <>
      <div className="lm-toolbar">
        <div className="lm-seg" role="group" aria-label="Filter by status">
          {(['All', 'Active', 'Inactive'] as Filter[]).map((value) => (
            <button key={value} type="button" className={`lm-seg-btn${filter === value ? ' is-on' : ''}`} aria-pressed={filter === value}
              onClick={() => { setFilter(value); setPage(1); }} data-testid={`filter-materials-${value.toLowerCase()}`}>{value}</button>
          ))}
        </div>
        {data && <span className="aw-muted" data-testid="text-material-total">{data.total} material{data.total === 1 ? '' : 's'}</span>}
        <div className="im-search" role="search">
          <label htmlFor="tr-material-search" className="visually-hidden">Search materials</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="tr-material-search" type="search" className="lm-input" placeholder="Search title, description or file"
              value={draft} maxLength={200} onChange={(event) => setDraft(event.target.value)} data-testid="input-search-materials" />
          </span>
        </div>
      </div>

      <div aria-busy={list.loading}>
        {list.loading && <span className="visually-hidden" role="status">Loading materials</span>}
        {list.failed && (
          <div className="aw-state" role="alert"><p>We could not load the training materials.</p>
            <button type="button" className="aw-btn" onClick={list.refresh}>Try again</button></div>
        )}
        {!list.loading && data && items.length === 0 && (
          <div className="aw-state" data-testid="text-materials-empty">
            <BookOpen size={28} aria-hidden="true" />
            <p>{search || filter !== 'All' ? 'No materials match these filters.' : 'No materials yet. Add a video link or upload a document.'}</p>
          </div>
        )}
        {items.length > 0 && (
          <div className={`aw-table-wrap${list.loading ? ' lm-stale' : ''}`} role="region" aria-label="Materials table" tabIndex={0}>
            <table className="aw-table lm-table mt-table tr-materials">
              <colgroup><col className="mt-sr" /><col className="tr-col-title" /><col className="tr-col-type" /><col className="mt-audit" /><col className="mt-audit" /><col className="mt-status" /><col className="mt-action" /></colgroup>
              <thead><tr>
                <th scope="col" className="lm-sr">Sr. No.</th><th scope="col">Material</th><th scope="col">Type</th>
                <th scope="col" className="aw-audit-h">Created details</th><th scope="col" className="aw-audit-h">Updated details</th>
                <th scope="col">Status</th><th scope="col" className="lm-act-h">Action</th>
              </tr></thead>
              <tbody>
                {items.map((material, i) => (
                  <tr key={material.id} data-testid={`row-material-${material.id}`}>
                    <td className="lm-sr">{startRow + i + 1}</td>
                    <td className="lm-name">{material.title}<span className="aw-sub">{material.fileName ?? material.url}</span></td>
                    <td>{kindLabel(material)}{material.selfConfirmed && <span className="aw-sub">Self-confirmed, not measured</span>}</td>
                    <AuditCell by={material.createdBy} at={material.createdAt} when={when} />
                    <AuditCell by={material.updatedBy} at={material.updatedAt} when={when} />
                    <td><span className={`aw-pill ${material.status === 'Active' ? 'aw-pill--live' : ''}`}>{material.status}</span></td>
                    <td>
                      <RowActions disabled={list.loading} menuLabel={`Actions for ${material.title}`} menuTestId={`button-actions-material-${material.id}`}
                        actions={[
                          { id: 'preview', tone: 'events', icon: Eye, label: 'Preview', ariaLabel: `Preview ${material.title}`, testId: `button-preview-material-${material.id}`, onSelect: (origin) => { returnTo.current = origin; setPreviewing(material); } },
                          { id: 'edit', tone: 'edit', icon: Pencil, label: 'Edit', ariaLabel: `Edit ${material.title}`, testId: `button-edit-material-${material.id}`, onSelect: (origin) => { returnTo.current = origin; setEditing({ kind: material.kind, material }); } },
                          { id: 'history', tone: 'events', icon: History, label: 'Change history', ariaLabel: `Change history of ${material.title}`, testId: `button-history-material-${material.id}`, onSelect: (origin) => { returnTo.current = origin; setHistoryFor(material); } },
                          { id: 'toggle', tone: material.status === 'Active' ? 'off' : 'on', icon: Power, label: material.status === 'Active' ? 'Deactivate' : 'Activate', ariaLabel: `${material.status === 'Active' ? 'Deactivate' : 'Activate'} ${material.title}`, testId: `button-toggle-material-${material.id}`, onSelect: (origin) => { returnTo.current = origin; setConfirming(material); } },
                        ]} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="materials" label="Material pages" page={data?.page ?? page} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage((data?.page ?? page) - 1)} onNext={() => setPage((data?.page ?? page) + 1)}
        previousDisabled={list.loading || (data?.page ?? 1) <= 1} nextDisabled={list.loading || (data?.page ?? 1) >= (data?.totalPages ?? 1)} />

      <MaterialDialogs editing={editing} previewing={previewing} onAuthLost={onAuthLost} onSaved={list.refresh}
        onClose={() => { setEditing(null); setPreviewing(null); back(); }} />
      {historyFor && <History_ material={historyFor} onAuthLost={onAuthLost} when={when} onClose={() => { setHistoryFor(null); back(); }} />}
      <StatusDialog record={confirming && { name: confirming.title, status: confirming.status }} noun="material" saving={saving}
        note={confirming?.status === 'Active' ? 'It can no longer be assigned. Agents who already have it keep it until you remove the assignment.' : undefined}
        onCancel={() => setConfirming(null)} onConfirm={() => { void changeStatus(); }} onCloseFocus={back} />
    </>
  );
}

export const AddIcons = { video: Video, document: Upload };
