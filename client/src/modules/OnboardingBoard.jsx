import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Users, Activity, GripVertical, X } from 'lucide-react';
import api from '../api';
import './OnboardingBoard.css';

const EMPTY_FORM = { name: '', email: '', phone: '', trackId: '', positionId: '' };

function displayActivity(item) {
  const name = item.payload?.name || 'Candidate';
  if (item.action === 'candidate_created') return `${item.user} added ${name}`;
  if (item.action === 'stage_changed') return `${item.user} moved ${name} to ${item.payload.to}`;
  return `${item.user} updated ${item.target_type}`;
}

export default function OnboardingBoard() {
  const [board, setBoard] = useState({ candidates: [], tracks: [], positions: [], stages: [], activity: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [draggedId, setDraggedId] = useState(null);

  const loadBoard = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding');
      setBoard(data);
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load the onboarding board.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => { void loadBoard(); }, 0);
    const stream = new EventSource('/api/onboarding/stream', { withCredentials: true });
    stream.onmessage = () => loadBoard();
    stream.onerror = () => setError('Live updates disconnected. The board will refresh when reconnected.');
    return () => {
      window.clearTimeout(initialLoad);
      stream.close();
    };
  }, [loadBoard]);

  const positions = useMemo(
    () => board.positions.filter(position => String(position.track_id) === String(form.trackId)),
    [board.positions, form.trackId]
  );
  const countByStage = useMemo(() => {
    const counts = Object.fromEntries(board.stages.map(stage => [stage, 0]));
    for (const candidate of board.candidates) counts[candidate.stage] = (counts[candidate.stage] || 0) + 1;
    return counts;
  }, [board.candidates, board.stages]);

  function updateForm(field, value) {
    setForm(current => ({
      ...current,
      [field]: value,
      ...(field === 'trackId' ? { positionId: '' } : {}),
    }));
  }

  async function addCandidate(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      await api.post('/api/onboarding/candidates', {
        ...form,
        trackId: Number(form.trackId),
        positionId: Number(form.positionId),
      });
      setForm(EMPTY_FORM);
      setShowAdd(false);
      await loadBoard();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not add candidate.');
    } finally {
      setSaving(false);
    }
  }

  async function moveCandidate(candidateId, stage) {
    setError('');
    try {
      await api.patch(`/api/onboarding/candidates/${candidateId}/stage`, { stage });
      await loadBoard();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not move candidate.');
    }
  }

  function onDrop(event, stage) {
    event.preventDefault();
    const candidateId = Number(event.dataTransfer.getData('text/plain'));
    if (candidateId) moveCandidate(candidateId, stage);
    setDraggedId(null);
  }

  return (
    <section className="onboarding">
      <header className="onboarding-header">
        <div>
          <div className="onboarding-eyebrow">Recruiting workspace</div>
          <h1>Onboarding</h1>
          <p>Shared candidate pipeline · {board.candidates.length} candidates</p>
        </div>
        <button className="onboarding-add" type="button" onClick={() => setShowAdd(true)}>
          <Plus size={17} /> Add candidate
        </button>
      </header>

      {error && <div className="onboarding-error" role="alert">{error}</div>}

      {loading ? (
        <div className="onboarding-loading">Loading candidates…</div>
      ) : (
        <div className="onboarding-layout">
          <div className="onboarding-board" aria-label="Candidate pipeline">
            {board.stages.map(stage => (
              <section
                className={`onboarding-column${draggedId ? ' is-drop-target' : ''}`}
                key={stage}
                onDragOver={event => event.preventDefault()}
                onDrop={event => onDrop(event, stage)}
              >
                <header className="onboarding-column-head">
                  <h2>{stage}</h2><span>{countByStage[stage] || 0}</span>
                </header>
                <div className="onboarding-cards">
                  {board.candidates.filter(candidate => candidate.stage === stage).map(candidate => (
                    <article
                      className={`onboarding-candidate${draggedId === candidate.id ? ' is-dragged' : ''}`}
                      key={candidate.id}
                      draggable
                      onDragStart={event => {
                        event.dataTransfer.setData('text/plain', String(candidate.id));
                        setDraggedId(candidate.id);
                      }}
                      onDragEnd={() => setDraggedId(null)}
                    >
                      <div className="onboarding-candidate-name">
                        <GripVertical size={15} aria-hidden="true" />
                        <strong>{candidate.name}</strong>
                      </div>
                      {candidate.email && <a href={`mailto:${candidate.email}`}>{candidate.email}</a>}
                      {candidate.phone && <span>{candidate.phone}</span>}
                      <div className="onboarding-tags">
                        <span>{candidate.track}</span>
                        <span>{candidate.position}</span>
                      </div>
                      <label className="onboarding-move">
                        <span>Move to</span>
                        <select
                          value={candidate.stage}
                          aria-label={`Move ${candidate.name} to stage`}
                          onChange={event => moveCandidate(candidate.id, event.target.value)}
                        >
                          {board.stages.map(option => <option key={option} value={option}>{option}</option>)}
                        </select>
                      </label>
                    </article>
                  ))}
                  {countByStage[stage] === 0 && <div className="onboarding-empty">Drop candidate here</div>}
                </div>
              </section>
            ))}
          </div>

          <aside className="onboarding-activity">
            <h2><Activity size={17} /> Team activity</h2>
            {!board.activity.length && <p className="onboarding-muted">Activity will appear here.</p>}
            {board.activity.map(item => (
              <div className="onboarding-activity-item" key={item.id}>
                <span className="onboarding-activity-icon"><Users size={14} /></span>
                <div><p>{displayActivity(item)}</p><time>{new Date(`${item.created_at.replace(' ', 'T')}Z`).toLocaleString()}</time></div>
              </div>
            ))}
          </aside>
        </div>
      )}

      {showAdd && (
        <div className="onboarding-modal-backdrop" onMouseDown={event => {
          if (event.target === event.currentTarget) setShowAdd(false);
        }}>
          <form className="onboarding-modal" onSubmit={addCandidate} aria-labelledby="onboarding-add-title">
            <header><div><span>NEW RECORD</span><h2 id="onboarding-add-title">Add candidate</h2></div>
              <button type="button" aria-label="Close" onClick={() => setShowAdd(false)}><X size={19} /></button>
            </header>
            <label>Full name<input required autoFocus value={form.name} onChange={event => updateForm('name', event.target.value)} /></label>
            <label>Email<input type="email" value={form.email} onChange={event => updateForm('email', event.target.value)} /></label>
            <label>Phone<input type="tel" value={form.phone} onChange={event => updateForm('phone', event.target.value)} /></label>
            <div className="onboarding-form-row">
              <label>Track<select required value={form.trackId} onChange={event => updateForm('trackId', event.target.value)}>
                <option value="">Select track</option>
                {board.tracks.map(track => <option key={track.id} value={track.id}>{track.name}</option>)}
              </select></label>
              <label>Position<select required value={form.positionId} onChange={event => updateForm('positionId', event.target.value)} disabled={!form.trackId}>
                <option value="">Select position</option>
                {positions.map(position => <option key={position.id} value={position.id}>{position.name}</option>)}
              </select></label>
            </div>
            <footer><button type="button" className="onboarding-cancel" onClick={() => setShowAdd(false)}>Cancel</button>
              <button type="submit" className="onboarding-add" disabled={saving}>{saving ? 'Saving…' : 'Add to board'}</button>
            </footer>
          </form>
        </div>
      )}
    </section>
  );
}
