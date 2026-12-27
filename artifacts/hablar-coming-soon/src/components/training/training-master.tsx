import { useCallback, useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';
import { AssignDialog, type AssignAgent } from './assign-dialog';
import { AddIcons, MaterialsView } from './materials-view';
import { ProgressView } from './progress-view';
import './training.css';

type Props = { onAuthLost: (message: string) => void; when: (value: string | null | undefined) => string };

export function TrainingMaster({ onAuthLost, when }: Props) {
  const [view, setView] = useState<'progress' | 'materials'>('progress');
  const [assigning, setAssigning] = useState<AssignAgent[] | null>(null);
  const [adding, setAdding] = useState<'video' | 'document' | null>(null);
  // Bumped to reload what is on screen.
  const [version, setVersion] = useState(0);
  const added = useCallback(() => setAdding(null), []);
  const reload = useCallback(() => setVersion((value) => value + 1), []);

  return (
    <section className="lm" aria-labelledby="tr-admin-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Listeners</span>
          <h1 id="tr-admin-heading" tabIndex={-1}><Rainbow>Training</Rainbow></h1>
          <p className="aw-muted">Give agents training material and see how far they have got.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn" onClick={reload} data-testid="button-refresh-training">
            <RefreshCw size={16} aria-hidden="true" /> Refresh
          </button>
          {view === 'progress' ? (
            <button type="button" className="aw-btn aw-btn--primary" onClick={() => setAssigning([])} data-testid="button-assign-training">
              <Plus size={16} aria-hidden="true" /> Assign training
            </button>
          ) : (
            <>
              <button type="button" className="aw-btn" onClick={() => setAdding('video')} data-testid="button-add-video">
                <AddIcons.video size={16} aria-hidden="true" /> Add video link
              </button>
              <button type="button" className="aw-btn aw-btn--primary" onClick={() => setAdding('document')} data-testid="button-add-document">
                <AddIcons.document size={16} aria-hidden="true" /> Upload document
              </button>
            </>
          )}
        </div>
      </div>

      <div className="tr-views" role="group" aria-label="Training views">
        {([['progress', 'Agent progress'], ['materials', 'Materials']] as const).map(([value, label]) => (
          <button key={value} type="button" className={`aw-btn lm-seg-btn${view === value ? ' aw-btn--primary' : ''}`} aria-pressed={view === value}
            onClick={() => setView(value)} data-testid={`button-training-view-${value}`}>{label}</button>
        ))}
      </div>

      {view === 'progress'
        ? <ProgressView onAuthLost={onAuthLost} when={when} version={version} onAssign={setAssigning} />
        : <MaterialsView key={version} onAuthLost={onAuthLost} when={when} adding={adding} onAdded={added} />}

      <AssignDialog agents={assigning} onClose={() => setAssigning(null)} onAssigned={reload} onAuthLost={onAuthLost} />
    </section>
  );
}
