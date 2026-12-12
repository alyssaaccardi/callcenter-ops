import { useCallback, useEffect, useState } from 'react';
import {
  Plus, Trash2, Save, Loader2, AlertTriangle, CheckCircle2, ChevronUp, ChevronDown,
  Settings as SettingsIcon, Eye, EyeOff,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';

const ENTRY_MODALS = [
  { key: 'none',          label: 'None' },
  { key: 'interview',     label: 'Interview scheduler' },
  { key: 'training_day',  label: 'Training day (pick/create session)' },
  { key: 'qc_shifts',     label: 'QC shifts (5 rows)' },
  { key: 'outcome',       label: 'Interview outcome' },
  { key: 'rejection',     label: 'Rejection reason' },
];

const SEND_MODES = [
  { key: 'off',     label: 'Off' },
  { key: 'confirm', label: 'Confirm before send' },
  { key: 'auto',    label: 'Auto-send' },
];

export default function PipelineStagesPanel() {
  const { user } = useAuth();
  const canEdit = ['super_admin', 'onboarding_manager'].includes(user?.role)
    || (user?.additionalRoles || []).some(r => ['super_admin', 'onboarding_manager'].includes(r));

  const [stages, setStages] = useState([]);
  const [showInactive, setShowInactive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [newForm, setNewForm] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/api/onboarding/pipeline-stages', {
        params: showInactive ? { active: 'all' } : {},
      });
      setStages(data.stages || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load stages.');
    } finally {
      setLoading(false);
    }
  }, [showInactive]);

  useEffect(() => { void load(); }, [load]);

  function flash(msg) { setToast(msg); setTimeout(() => setToast(''), 3500); }

  async function patchStage(id, patch) {
    setError('');
    setSaving(id);
    try {
      const { data } = await api.patch(`/api/onboarding/pipeline-stages/${id}`, patch);
      setStages(prev => prev.map(s => (s.id === id ? data.stage : s)));
      flash(`Saved "${data.stage.label}".`);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not save.');
    } finally {
      setSaving(null);
    }
  }

  async function deactivate(id) {
    if (!window.confirm('Deactivate this stage? Candidates must be off the stage first.')) return;
    setSaving(id);
    try {
      await api.post(`/api/onboarding/pipeline-stages/${id}/deactivate`);
      await load();
      flash('Stage deactivated.');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not deactivate.');
    } finally {
      setSaving(null);
    }
  }

  async function reorderToIndex(fromIdx, toIdx) {
    if (fromIdx === toIdx) return;
    const next = stages.slice();
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    setStages(next);
    try {
      await api.post('/api/onboarding/pipeline-stages/reorder', {
        orderedIds: next.map(s => s.id),
      });
      flash('Reordered.');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not reorder.');
      await load();
    }
  }

  async function createStage() {
    if (!newForm?.key || !newForm?.label) { setError('Key and label required'); return; }
    setSaving('new');
    try {
      const { data } = await api.post('/api/onboarding/pipeline-stages', {
        key: newForm.key.trim(),
        label: newForm.label.trim(),
        color: newForm.color || '#6b7280',
        entry_modal: newForm.entry_modal || 'none',
        entry_template_key: newForm.entry_template_key || null,
        send_mode: newForm.send_mode || 'off',
        is_terminal: Boolean(newForm.is_terminal),
        order: (stages.length + 1) * 10,
      });
      setStages(prev => [...prev, data.stage]);
      setNewForm(null);
      flash(`Created "${data.stage.label}".`);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not create.');
    } finally {
      setSaving(null);
    }
  }

  if (loading) {
    return <div className="psp-loading"><Loader2 size={16} className="spin" /> Loading pipeline…</div>;
  }

  return (
    <div className="psp">
      <header className="psp-head">
        <div>
          <h3>Pipeline configuration</h3>
          <p className="psp-sub">
            Edit stage labels, colors, which modal opens when a candidate enters a stage, and which template fires.
            Stage keys are stable — they never change once candidates reference them.
          </p>
        </div>
        <div className="psp-head-actions">
          <label className="psp-toggle">
            <input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} />
            Show inactive
          </label>
          {canEdit && (
            <button type="button" className="onboarding-add" onClick={() => setNewForm({})}>
              <Plus size={13} /> Add stage
            </button>
          )}
        </div>
      </header>

      {error && <div className="onboarding-error" role="alert"><AlertTriangle size={13} /> {error}</div>}
      {toast && <div className="otpl-toast is-ok"><CheckCircle2 size={14} /> {toast}</div>}

      <div className="psp-table">
        <div className="psp-table-head">
          <span>Order</span><span>Key</span><span>Label</span><span>Color</span>
          <span>Entry modal</span><span>Template</span><span>Send mode</span><span>Active</span><span></span>
        </div>
        {stages.map((s, i) => (
          <div key={s.id} className={`psp-row ${s.active ? '' : 'is-inactive'}`}>
            <div className="psp-order">
              <span className="psp-order-num">{i + 1}</span>
              <button type="button" disabled={!canEdit || i === 0} onClick={() => reorderToIndex(i, i - 1)} title="Move up" aria-label={`Move stage "${s.label}" up`}><ChevronUp size={12} /></button>
              <button type="button" disabled={!canEdit || i === stages.length - 1} onClick={() => reorderToIndex(i, i + 1)} title="Move down" aria-label={`Move stage "${s.label}" down`}><ChevronDown size={12} /></button>
            </div>
            <code className="psp-key">{s.key}</code>
            <input
              className="psp-input"
              defaultValue={s.label}
              disabled={!canEdit}
              onBlur={e => e.target.value !== s.label && patchStage(s.id, { label: e.target.value })}
            />
            <div className="psp-color-cell">
              <input
                type="color"
                defaultValue={s.color}
                disabled={!canEdit}
                onBlur={e => e.target.value !== s.color && patchStage(s.id, { color: e.target.value })}
              />
              <code>{s.color}</code>
            </div>
            <select
              className="psp-input"
              defaultValue={s.entry_modal}
              disabled={!canEdit}
              onChange={e => patchStage(s.id, { entry_modal: e.target.value })}
            >
              {ENTRY_MODALS.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
            <input
              className="psp-input"
              defaultValue={s.entry_template_key || ''}
              disabled={!canEdit}
              placeholder="(none)"
              onBlur={e => {
                const v = e.target.value.trim() || null;
                if (v !== (s.entry_template_key || null)) patchStage(s.id, { entry_template_key: v });
              }}
            />
            <select
              className="psp-input"
              defaultValue={s.send_mode}
              disabled={!canEdit}
              onChange={e => patchStage(s.id, { send_mode: e.target.value })}
            >
              {SEND_MODES.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
            <div className="psp-cell-center">
              {s.active ? <Eye size={14} color="#059669" /> : <EyeOff size={14} color="#9ca3af" />}
            </div>
            <div className="psp-actions">
              {saving === s.id && <Loader2 size={13} className="spin" />}
              {canEdit && s.active && (
                <button type="button" className="psp-icon-btn" title="Deactivate" onClick={() => deactivate(s.id)}>
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {newForm && (
        <div className="psp-new">
          <h4><Plus size={14} /> New stage</h4>
          <div className="psp-new-grid">
            <label>Key <small>(stable, no spaces)</small>
              <input value={newForm.key || ''} onChange={e => setNewForm({ ...newForm, key: e.target.value })} placeholder="e.g. Second Interview" />
            </label>
            <label>Label
              <input value={newForm.label || ''} onChange={e => setNewForm({ ...newForm, label: e.target.value })} placeholder="e.g. Second Interview" />
            </label>
            <label>Color
              <input type="color" value={newForm.color || '#6b7280'} onChange={e => setNewForm({ ...newForm, color: e.target.value })} />
            </label>
            <label>Entry modal
              <select value={newForm.entry_modal || 'none'} onChange={e => setNewForm({ ...newForm, entry_modal: e.target.value })}>
                {ENTRY_MODALS.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
              </select>
            </label>
            <label>Template key
              <input value={newForm.entry_template_key || ''} onChange={e => setNewForm({ ...newForm, entry_template_key: e.target.value })} placeholder="(optional)" />
            </label>
            <label>Send mode
              <select value={newForm.send_mode || 'off'} onChange={e => setNewForm({ ...newForm, send_mode: e.target.value })}>
                {SEND_MODES.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
              </select>
            </label>
            <label className="psp-checkbox">
              <input type="checkbox" checked={Boolean(newForm.is_terminal)} onChange={e => setNewForm({ ...newForm, is_terminal: e.target.checked })} />
              Terminal (end of pipeline)
            </label>
          </div>
          <div className="psp-new-actions">
            <button type="button" className="onboarding-cancel" onClick={() => setNewForm(null)}>Cancel</button>
            <button type="button" className="onboarding-add" onClick={createStage} disabled={saving === 'new'}>
              {saving === 'new' ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Create
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
