import { useCallback, useEffect, useState } from 'react';
import { X, GraduationCap, Plus, Users as UsersIcon, AlertTriangle, Loader2 } from 'lucide-react';
import api from '../api';

function todayPlus(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

export default function TrainingSessionModal({ candidate, onClose, onEnrolled }) {
  const [mode, setMode] = useState('pick'); // pick | create
  const [sessions, setSessions] = useState([]);
  const [interviewers, setInterviewers] = useState([]);
  const [sessionId, setSessionId] = useState(null);
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [newSession, setNewSession] = useState({
    title: '',
    start_date: todayPlus(7),
    num_days: 5,
    daily_start_time: '09:00',
    daily_end_time: '12:00',
    trainerEmail: '',
    capacity: 10,
    notes: '',
  });

  const load = useCallback(async () => {
    try {
      const [s, i] = await Promise.all([
        api.get('/api/onboarding/trainings', { params: { filter: 'upcoming' } }),
        api.get('/api/onboarding/interviewers'),
      ]);
      setSessions(s.data.trainings || []);
      setInterviewers(i.data.interviewers || []);
    } catch (e) { setError(e.response?.data?.error || 'Could not load sessions.'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function enroll(id) {
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`/api/onboarding/trainings/${id}/enroll`, {
        candidateId: candidate.id,
        override,
      });
      onEnrolled?.({ sessionId: data.sessionId, candidate });
    } catch (requestError) {
      const d = requestError.response?.data;
      if (d?.code === 'full') {
        setError(`Session is at capacity (${d.enrolled}/${d.capacity}). Check "Override" to enroll anyway.`);
      } else {
        setError(d?.error || 'Enrollment failed.');
      }
    } finally { setBusy(false); }
  }

  async function createThenEnroll() {
    if (!newSession.title || !newSession.trainerEmail) {
      setError('Session title and trainer required.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { data: created } = await api.post('/api/onboarding/trainings', newSession);
      await enroll(created.sessionId);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Session create failed.');
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal" role="dialog" style={{ width: 'min(100%, 640px)' }}>
        <header>
          <div>
            <span>TRAINING SCHEDULED</span>
            <h2>{candidate.name}</h2>
          </div>
          <button type="button" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        <div className="otpl-subtabs" style={{ marginBottom: 14 }}>
          <button type="button" className={mode === 'pick' ? 'is-active' : ''} onClick={() => setMode('pick')}>
            <UsersIcon size={13} /> Pick existing ({sessions.length})
          </button>
          <button type="button" className={mode === 'create' ? 'is-active' : ''} onClick={() => setMode('create')}>
            <Plus size={13} /> Create new
          </button>
        </div>

        {error && (
          <div className="interview-modal-alert">
            <AlertTriangle size={14} /> {error}
          </div>
        )}

        {mode === 'pick' && (
          <>
            {sessions.length === 0 && (
              <p className="ccm-muted">No upcoming sessions. Create a new one.</p>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7, maxHeight: 320, overflowY: 'auto' }}>
              {sessions.map(s => {
                const full = s.capacity && s.enrolled_count >= s.capacity;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`mcm-result${sessionId === s.id ? ' is-selected' : ''}`}
                    onClick={() => setSessionId(s.id)}
                    disabled={full && !override}
                  >
                    <div>
                      <strong>{s.title}</strong>
                      <span className="mcm-stage">
                        {s.start_at?.slice(0, 10)} · {s.num_days} day{s.num_days === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="mcm-muted">
                      Trainer: {s.trainer_name || '—'} · Capacity: {s.enrolled_count}/{s.capacity || '∞'}
                      {full && <span style={{ color: 'var(--crit-700)', marginLeft: 8 }}>FULL</span>}
                    </div>
                  </button>
                );
              })}
            </div>
            <label className="interview-modal-check" style={{ marginTop: 10 }}>
              <input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} />
              <span>Override capacity warning</span>
            </label>
            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
              <button
                type="button"
                className="onboarding-add"
                onClick={() => sessionId && enroll(sessionId)}
                disabled={busy || !sessionId}
              >
                <GraduationCap size={14} /> {busy ? 'Enrolling…' : 'Enroll'}
              </button>
            </footer>
          </>
        )}

        {mode === 'create' && (
          <>
            <label>Session name
              <input
                value={newSession.title}
                onChange={e => setNewSession(s => ({ ...s, title: e.target.value }))}
                placeholder="e.g. US Telephone Operator — Jan Week 1"
                autoFocus
              />
            </label>
            <div className="onboarding-form-row">
              <label>Start date
                <input type="date" value={newSession.start_date} onChange={e => setNewSession(s => ({ ...s, start_date: e.target.value }))} />
              </label>
              <label>Number of days
                <input type="number" min="1" max="30" value={newSession.num_days} onChange={e => setNewSession(s => ({ ...s, num_days: Number(e.target.value) || 1 }))} />
              </label>
            </div>
            <div className="onboarding-form-row">
              <label>Daily start <small>(ET)</small>
                <input type="time" step="900" value={newSession.daily_start_time} onChange={e => setNewSession(s => ({ ...s, daily_start_time: e.target.value }))} />
              </label>
              <label>Daily end <small>(ET)</small>
                <input type="time" step="900" value={newSession.daily_end_time} onChange={e => setNewSession(s => ({ ...s, daily_end_time: e.target.value }))} />
              </label>
            </div>
            <div className="onboarding-form-row">
              <label>Trainer
                <select value={newSession.trainerEmail} onChange={e => setNewSession(s => ({ ...s, trainerEmail: e.target.value }))}>
                  <option value="">Select trainer</option>
                  {interviewers.map(u => <option key={u.email} value={u.email}>{u.name}</option>)}
                </select>
              </label>
              <label>Capacity
                <input type="number" min="1" value={newSession.capacity} onChange={e => setNewSession(s => ({ ...s, capacity: Number(e.target.value) || 1 }))} />
              </label>
            </div>
            <label>Notes <small>(optional)</small>
              <textarea rows={2} value={newSession.notes} onChange={e => setNewSession(s => ({ ...s, notes: e.target.value }))} placeholder="What to prepare, prerequisites, etc." />
            </label>
            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
              <button type="button" className="onboarding-add" onClick={createThenEnroll} disabled={busy}>
                {busy ? (<><Loader2 size={13} className="spin" /> Creating…</>) : (<><GraduationCap size={14} /> Create + enroll</>)}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
