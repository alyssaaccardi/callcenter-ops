import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  GraduationCap, ChevronLeft, Users as UsersIcon, Video, Calendar as CalIcon,
  CheckCircle2, XCircle, UserX, ArrowRight, AlertTriangle, RefreshCw,
} from 'lucide-react';
import api from '../api';

const ATTENDANCE_OPTIONS = [
  { value: 'present', label: 'P', title: 'Present' },
  { value: 'late',    label: 'L', title: 'Late' },
  { value: 'absent',  label: 'A', title: 'Absent' },
];

function fmtDate(sqlLike) {
  if (!sqlLike) return '—';
  return new Date(`${String(sqlLike).replace(' ', 'T')}Z`).toLocaleString('en-US', {
    timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }) + ' ET';
}

function dayLabel(start_at, num_days, dayIdx) {
  if (!start_at) return `D${dayIdx + 1}`;
  const d = new Date(`${String(start_at).replace(' ', 'T')}Z`);
  d.setUTCDate(d.getUTCDate() + dayIdx);
  return d.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'numeric', day: 'numeric' });
}

export default function OnboardingTraining({ onOpenCandidate }) {
  const [filter, setFilter] = useState('upcoming');
  const [sessions, setSessions] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [moveTarget, setMoveTarget] = useState(null); // { candidateId, candidateName }
  const [moveToSessionId, setMoveToSessionId] = useState('');

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get('/api/onboarding/trainings', { params: { filter } });
      setSessions(data.trainings || []);
      setError('');
    } catch (e) { setError(e.response?.data?.error || 'Could not load sessions.'); }
    finally { setLoading(false); }
  }, [filter]);

  const loadDetail = useCallback(async (id) => {
    if (!id) return;
    try {
      const { data } = await api.get(`/api/onboarding/trainings/${id}`);
      setDetail(data.session);
    } catch (e) { setError(e.response?.data?.error || 'Could not load session.'); }
  }, []);

  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => { if (selectedId) void loadDetail(selectedId); }, [selectedId, loadDetail]);

  async function onAttendanceChange(candidateId, dayIdx, value) {
    const row = detail.roster.find(r => r.candidate_id === candidateId);
    if (!row) return;
    const attendance = Array.from({ length: detail.num_days }, (_, i) => row.attendance[i] || null);
    attendance[dayIdx] = value;
    try {
      await api.post(`/api/onboarding/trainings/${detail.id}/enrollments/${candidateId}/attendance`, { attendance });
      await loadDetail(detail.id);
    } catch (e) { setError(e.response?.data?.error || 'Save failed.'); }
  }

  async function onOutcome(candidateId, outcome) {
    const row = detail.roster.find(r => r.candidate_id === candidateId);
    const verb = outcome === 'completed' ? 'Mark completed' : outcome === 'failed' ? 'Fail' : 'Mark no-show';
    if (!window.confirm(`${verb} for ${row?.name}? This moves them to the appropriate stage.`)) return;
    setBusy(true);
    try {
      await api.post(`/api/onboarding/trainings/${detail.id}/enrollments/${candidateId}/outcome`, { outcome });
      await loadDetail(detail.id);
      await loadList();
    } catch (e) { setError(e.response?.data?.error || 'Save failed.'); }
    finally { setBusy(false); }
  }

  async function onMove() {
    if (!moveToSessionId || !moveTarget) return;
    setBusy(true);
    try {
      await api.post(`/api/onboarding/trainings/${detail.id}/enrollments/${moveTarget.candidateId}/move`, {
        toSessionId: Number(moveToSessionId),
      });
      setMoveTarget(null); setMoveToSessionId('');
      await loadDetail(detail.id);
      await loadList();
    } catch (e) { setError(e.response?.data?.error || 'Move failed.'); }
    finally { setBusy(false); }
  }

  async function onCancelSession() {
    if (!window.confirm(`Cancel "${detail.title}"? The calendar event is cancelled and attendees notified.`)) return;
    setBusy(true);
    try {
      await api.delete(`/api/onboarding/trainings/${detail.id}`);
      setSelectedId(null); setDetail(null);
      await loadList();
    } catch (e) { setError(e.response?.data?.error || 'Cancel failed.'); }
    finally { setBusy(false); }
  }

  const otherSessions = useMemo(
    () => sessions.filter(s => s.id !== detail?.id && s.status === 'scheduled'),
    [sessions, detail],
  );

  if (selectedId && detail) {
    return (
      <div className="training">
        {error && <div className="onboarding-error">{error}</div>}
        <div className="training-detail-head">
          <button type="button" className="onboarding-cancel" onClick={() => { setSelectedId(null); setDetail(null); }}>
            <ChevronLeft size={13} /> Back
          </button>
          <div>
            <h2>{detail.title}</h2>
            <div className="training-detail-meta">
              <span><CalIcon size={12} /> {fmtDate(detail.start_at)} · {detail.num_days} day{detail.num_days === 1 ? '' : 's'}</span>
              <span><UsersIcon size={12} /> {detail.roster.filter(r => r.status !== 'moved').length} / {detail.capacity || '∞'}</span>
              <span>Trainer: <strong>{detail.trainer_name}</strong></span>
              {detail.meet_link && <a href={detail.meet_link} target="_blank" rel="noreferrer"><Video size={12} /> Meet</a>}
            </div>
          </div>
          <button type="button" className="onboarding-cancel" style={{ color: 'var(--crit-700)' }} onClick={onCancelSession} disabled={busy}>
            Cancel session
          </button>
        </div>

        <div className="training-roster">
          <table>
            <thead>
              <tr>
                <th>Trainee</th>
                <th>Enrolled</th>
                {Array.from({ length: detail.num_days }).map((_, i) => (
                  <th key={i}>{dayLabel(detail.start_at, detail.num_days, i)}</th>
                ))}
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {detail.roster.length === 0 && (
                <tr><td colSpan={5 + detail.num_days} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 24 }}>No trainees enrolled yet.</td></tr>
              )}
              {detail.roster.map(r => (
                <tr key={r.candidate_id} className={r.status !== 'enrolled' ? 'is-done' : ''}>
                  <td>
                    <strong style={{ cursor: 'pointer', color: 'var(--royal-700)' }} onClick={() => onOpenCandidate?.(r.candidate_id)}>
                      {r.name}
                    </strong>
                    <div className="people-sub">{r.email}</div>
                  </td>
                  <td className="people-sub">{r.enrolled_at?.slice(0, 10)}</td>
                  {Array.from({ length: detail.num_days }).map((_, i) => (
                    <td key={i} className="training-att-cell">
                      <select
                        value={r.attendance[i] || ''}
                        disabled={r.status !== 'enrolled'}
                        onChange={e => onAttendanceChange(r.candidate_id, i, e.target.value)}
                      >
                        <option value="">—</option>
                        {ATTENDANCE_OPTIONS.map(o => <option key={o.value} value={o.value} title={o.title}>{o.label}</option>)}
                      </select>
                    </td>
                  ))}
                  <td>
                    <span className={`training-status is-${r.status}`}>{r.status}</span>
                    {r.stage && <div className="people-sub">{r.stage}</div>}
                  </td>
                  <td>
                    {r.status === 'enrolled' && (
                      <div className="training-row-actions">
                        <button type="button" title="Mark completed" onClick={() => onOutcome(r.candidate_id, 'completed')}><CheckCircle2 size={12} /></button>
                        <button type="button" title="Failed" onClick={() => onOutcome(r.candidate_id, 'failed')}><XCircle size={12} /></button>
                        <button type="button" title="No-show" onClick={() => onOutcome(r.candidate_id, 'no_show')}><UserX size={12} /></button>
                        <button type="button" title="Move to another session" onClick={() => setMoveTarget({ candidateId: r.candidate_id, candidateName: r.name })}>
                          <ArrowRight size={12} />
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {moveTarget && (
          <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setMoveTarget(null); }}>
            <div className="onboarding-modal" role="dialog" style={{ width: 'min(100%, 460px)' }}>
              <header><div><span>MOVE TRAINEE</span><h2>{moveTarget.candidateName}</h2></div></header>
              <label>Move to session
                <select value={moveToSessionId} onChange={e => setMoveToSessionId(e.target.value)}>
                  <option value="">Pick a session</option>
                  {otherSessions.map(s => (
                    <option key={s.id} value={s.id}>{s.title} ({s.start_at?.slice(0, 10)})</option>
                  ))}
                </select>
              </label>
              <footer>
                <button type="button" className="onboarding-cancel" onClick={() => setMoveTarget(null)}>Cancel</button>
                <button type="button" className="onboarding-add" onClick={onMove} disabled={busy || !moveToSessionId}>Move</button>
              </footer>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="training">
      <div className="training-list-head">
        <div className="onboarding-filter-row">
          <button type="button" className={`onboarding-filter-chip${filter === 'upcoming' ? ' is-active' : ''}`} onClick={() => setFilter('upcoming')}>Upcoming</button>
          <button type="button" className={`onboarding-filter-chip${filter === 'past' ? ' is-active' : ''}`} onClick={() => setFilter('past')}>Past</button>
          <button type="button" className={`onboarding-filter-chip${filter === 'all' ? ' is-active' : ''}`} onClick={() => setFilter('all')}>All</button>
          <button type="button" onClick={loadList} style={{ marginLeft: 'auto', padding: '5px 8px', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', background: 'var(--surface)', cursor: 'pointer' }}>
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {error && <div className="onboarding-error">{error}</div>}

      {!loading && sessions.length === 0 && (
        <div className="otpl-empty"><GraduationCap size={32} /><p>No sessions in this view.</p></div>
      )}

      <div className="training-grid">
        {sessions.map(s => (
          <button key={s.id} type="button" className="training-card" onClick={() => setSelectedId(s.id)}>
            <div className="training-card-title">{s.title}</div>
            <div className="training-card-meta">
              <CalIcon size={11} /> {fmtDate(s.start_at)} · {s.num_days}d
            </div>
            <div className="training-card-meta">
              <UsersIcon size={11} /> {s.enrolled_count || 0} / {s.capacity || '∞'}
              {s.capacity && s.enrolled_count >= s.capacity && <span className="training-full">FULL</span>}
            </div>
            <div className="people-sub">Trainer: {s.trainer_name || '—'}</div>
          </button>
        ))}
      </div>
    </div>
  );
}
