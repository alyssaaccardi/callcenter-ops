import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Calendar, Video, Users, AlertTriangle, CheckCircle2, Loader2,
  ChevronLeft, UserCheck, UserX, UserMinus, ArrowRight, Pencil, Trash2,
  Clock, Mail, Phone, Save,
} from 'lucide-react';
import api from '../api';
import { fmtDayTime, fmtTime } from '../utils/dates';

const ATTENDANCE_OPTIONS = [
  { key: 'present', label: 'Present', color: '#059669' },
  { key: 'late',    label: 'Late',    color: '#D97706' },
  { key: 'absent',  label: 'Absent',  color: '#DC2626' },
];

function formatSessionHeader(s) {
  if (!s) return '';
  const start = new Date(`${s.start_at.replace(' ', 'T')}Z`);
  const end   = new Date(`${s.end_at.replace(' ', 'T')}Z`);
  const dateLabel = new Intl.DateTimeFormat('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    timeZone: 'America/New_York',
  }).format(start);
  const timeStart = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }).format(start);
  const timeEnd   = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }).format(end);
  return `${dateLabel} · ${timeStart} – ${timeEnd} ET`;
}

export default function TrainingSessionPage({ sessionId, onClose, onOpenCandidate }) {
  const [session, setSession] = useState(null);
  const [roster, setRoster] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [working, setWorking] = useState(null); // candidate_id of in-flight action
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [day2Sessions, setDay2Sessions] = useState([]);
  const [advanceModal, setAdvanceModal] = useState(null); // { candidate }

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get(`/api/onboarding/training/sessions/${sessionId}`);
      setSession(data.session);
      setRoster(data.roster || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load session.');
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => { void load(); }, [load]);

  const loadDay2Sessions = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/training/sessions', {
        params: { track: session?.track || 'US', day: 2 },
      });
      setDay2Sessions(data.sessions || []);
    } catch (_) {}
  }, [session?.track]);

  function flash(msg) { setToast(msg); setTimeout(() => setToast(''), 3500); }

  async function setAttendance(candidateId, value) {
    setWorking(candidateId);
    try {
      await api.post(`/api/onboarding/training/sessions/${sessionId}/attendance`, {
        candidateId, attendance: value,
      });
      setRoster(prev => prev.map(r => r.candidate_id === candidateId ? { ...r, attendance: value } : r));
      flash('Attendance updated.');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not update attendance.');
    } finally {
      setWorking(null);
    }
  }

  async function triggerOutcome(candidateId, action, nextSessionId) {
    setWorking(candidateId);
    setError('');
    try {
      await api.post(`/api/onboarding/training/sessions/${sessionId}/trainee-outcome`, {
        candidateId, action, nextSessionId,
      });
      await load();
      flash(action === 'advance' ? 'Trainee advanced.'
          : action === 'fail' ? 'Trainee marked failed.'
          : 'Trainee marked no-show.');
    } catch (requestError) {
      const data = requestError.response?.data;
      if (data?.code === 'needs_qc_shifts_modal') {
        flash('Open the candidate and drop to Passed Training to record QC shifts.');
        if (onOpenCandidate) onOpenCandidate(candidateId);
      } else {
        setError(data?.error || 'Could not record outcome.');
      }
    } finally {
      setWorking(null);
    }
  }

  async function onReschedule(patch) {
    setWorking('session');
    try {
      await api.patch(`/api/onboarding/training/sessions/${sessionId}`, patch);
      setRescheduleOpen(false);
      await load();
      flash('Session rescheduled.');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not reschedule.');
    } finally {
      setWorking(null);
    }
  }

  async function onCancelSession() {
    const confirmed = window.confirm(
      `Cancel this session? The calendar event will be deleted and ${roster.filter(r => r.enrollment_status === 'enrolled').length} enrolled candidate(s) will roll back to their previous stage.`,
    );
    if (!confirmed) return;
    setWorking('session');
    try {
      await api.post(`/api/onboarding/training/sessions/${sessionId}/cancel`);
      flash('Session cancelled.');
      await load();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not cancel.');
    } finally {
      setWorking(null);
    }
  }

  if (loading) {
    return (
      <div className="tsp-page">
        <div className="tsp-page-loading"><Loader2 size={20} className="spin" /> Loading session…</div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="tsp-page">
        <button type="button" className="tsp-back" onClick={onClose}><ChevronLeft size={14} /> Back</button>
        <div className="tsp-page-loading">Session not found.</div>
      </div>
    );
  }

  const activeRoster = roster.filter(r => r.enrollment_status !== 'moved');
  const capacityLabel = session.capacity ? `${activeRoster.length} / ${session.capacity}` : `${activeRoster.length} enrolled`;

  return (
    <div className="tsp-page">
      <header className="tsp-page-head">
        <button type="button" className="tsp-back" onClick={onClose}><ChevronLeft size={14} /> Back</button>
        <div className="tsp-page-title">
          <h2>
            Training Day {session.day}
            {session.status === 'cancelled' && <span className="tsp-cancelled-pill">Cancelled</span>}
          </h2>
          <div className="tsp-page-sub">{formatSessionHeader(session)}</div>
        </div>
        <div className="tsp-page-head-actions">
          {session.status === 'scheduled' && (
            <>
              <button type="button" onClick={() => setRescheduleOpen(true)}><Pencil size={13} /> Reschedule</button>
              <button type="button" className="tsp-danger" onClick={onCancelSession}><Trash2 size={13} /> Cancel session</button>
            </>
          )}
        </div>
      </header>

      {error && <div className="onboarding-error" role="alert"><AlertTriangle size={13} /> {error}</div>}
      {toast && <div className="otpl-toast is-ok"><CheckCircle2 size={14} /> {toast}</div>}

      <section className="tsp-session-meta">
        <div>
          <div className="tsp-meta-label">Trainer</div>
          <div className="tsp-meta-value">{session.trainer_name || '—'}{session.trainer_email ? ` · ${session.trainer_email}` : ''}</div>
        </div>
        <div>
          <div className="tsp-meta-label">Capacity</div>
          <div className="tsp-meta-value">{capacityLabel}</div>
        </div>
        <div>
          <div className="tsp-meta-label">Meet link</div>
          <div className="tsp-meta-value">
            {session.meet_link ? (
              <a href={session.meet_link} target="_blank" rel="noreferrer" className="tsp-meet-link">
                <Video size={13} /> Open Meet
              </a>
            ) : '—'}
          </div>
        </div>
      </section>

      <section className="tsp-roster">
        <header className="tsp-roster-head">
          <h3><Users size={14} /> Roster</h3>
          <span className="tsp-roster-count">{activeRoster.length} trainee{activeRoster.length === 1 ? '' : 's'}</span>
        </header>

        {activeRoster.length === 0 && (
          <div className="tsp-roster-empty">No trainees enrolled yet.</div>
        )}

        {activeRoster.map(r => {
          const canAct = session.status === 'scheduled';
          return (
            <div key={r.candidate_id} className={`tsp-trainee-row ${r.enrollment_status === 'enrolled' ? '' : 'is-outcome'}`}>
              <div className="tsp-trainee-main">
                <button type="button" className="tsp-trainee-name" onClick={() => onOpenCandidate?.(r.candidate_id)}>
                  {r.name}
                </button>
                <div className="tsp-trainee-meta">
                  {r.email && <span><Mail size={10} /> {r.email}</span>}
                  {r.phone && <span><Phone size={10} /> {r.phone}</span>}
                  <span className="tsp-position">{r.position_name || r.stage}</span>
                </div>
              </div>

              <div className="tsp-attendance-group" role="group" aria-label="Attendance">
                {ATTENDANCE_OPTIONS.map(opt => {
                  const busyThisRow = working === r.candidate_id;
                  const isActive = r.attendance === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      className={`tsp-attendance-btn ${isActive ? 'is-active' : ''}`}
                      style={isActive ? { background: opt.color, color: '#fff', borderColor: opt.color } : {}}
                      onClick={() => setAttendance(r.candidate_id, isActive ? null : opt.key)}
                      disabled={!canAct || busyThisRow}
                      title={opt.label}
                    >
                      {busyThisRow && isActive
                        ? <Loader2 size={11} className="spin" />
                        : opt.label}
                    </button>
                  );
                })}
              </div>

              <div className="tsp-trainee-actions">
                {r.enrollment_status === 'enrolled' && canAct ? (
                  <>
                    <button
                      type="button"
                      className="tsp-action-btn is-ok"
                      onClick={() => {
                        if (session.day === 1) {
                          setAdvanceModal({ candidate: r });
                          void loadDay2Sessions();
                        } else {
                          void triggerOutcome(r.candidate_id, 'advance');
                        }
                      }}
                      disabled={working === r.candidate_id}
                      title={session.day === 1 ? 'Advance to Day 2 session' : 'Advance to Passed Training'}
                    >
                      {working === r.candidate_id ? <Loader2 size={11} className="spin" /> : <UserCheck size={11} />}
                      Advance
                    </button>
                    <button
                      type="button"
                      className="tsp-action-btn is-warn"
                      onClick={() => triggerOutcome(r.candidate_id, 'no_show')}
                      disabled={working === r.candidate_id}
                      title="Mark no-show"
                    >
                      <UserMinus size={11} /> No-show
                    </button>
                    <button
                      type="button"
                      className="tsp-action-btn is-crit"
                      onClick={() => {
                        if (window.confirm(`Mark ${r.name} as failed? They'll move to Rejected with reason "Failed training".`)) {
                          void triggerOutcome(r.candidate_id, 'fail');
                        }
                      }}
                      disabled={working === r.candidate_id}
                    >
                      <UserX size={11} /> Fail
                    </button>
                  </>
                ) : (
                  <span className={`tsp-outcome-pill is-${r.enrollment_status}`}>
                    {r.enrollment_status === 'completed' ? 'Advanced'
                      : r.enrollment_status === 'failed'    ? 'Failed'
                      : r.enrollment_status === 'no_show'   ? 'No-show'
                      : r.enrollment_status === 'moved'     ? 'Moved'
                      : r.enrollment_status}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </section>

      {rescheduleOpen && (
        <RescheduleModal session={session} working={working === 'session'} onSave={onReschedule} onClose={() => setRescheduleOpen(false)} />
      )}

      {advanceModal && (
        <AdvanceToDay2Modal
          candidate={advanceModal.candidate}
          sessions={day2Sessions}
          working={working === advanceModal.candidate.candidate_id}
          onClose={() => setAdvanceModal(null)}
          onConfirm={async (nextSessionId) => {
            await triggerOutcome(advanceModal.candidate.candidate_id, 'advance', nextSessionId);
            setAdvanceModal(null);
          }}
        />
      )}
    </div>
  );
}

// ─── Reschedule modal ──────────────────────────────────────────────────────

function RescheduleModal({ session, working, onSave, onClose }) {
  const originalStart = new Date(`${session.start_at.replace(' ', 'T')}Z`);
  const originalEnd   = new Date(`${session.end_at.replace(' ', 'T')}Z`);
  const [date, setDate] = useState(() => {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(originalStart);
  });
  const [time, setTime] = useState(() => {
    const t = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).format(originalStart);
    return t.replace(/\./g, ':');
  });
  const [duration, setDuration] = useState(Math.max(30, Math.round((originalEnd - originalStart) / 60000)));
  const [trainerName,  setTrainerName]  = useState(session.trainer_name  || '');
  const [trainerEmail, setTrainerEmail] = useState(session.trainer_email || '');
  const [capacity,     setCapacity]     = useState(session.capacity ?? '');

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !working) onClose(); }}>
      <div className="onboarding-modal" role="dialog">
        <header>
          <div><span>Session</span><h2><Pencil size={18} /> Reschedule session</h2></div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={working}><X size={19} /></button>
        </header>
        <div className="onboarding-form-row">
          <label>Date<input type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
          <label>Time (ET)<input type="time" value={time} onChange={e => setTime(e.target.value)} /></label>
          <label>Duration (min)<input type="number" min={30} step={15} value={duration} onChange={e => setDuration(e.target.value)} /></label>
        </div>
        <div className="onboarding-form-row">
          <label>Trainer<input value={trainerName} onChange={e => setTrainerName(e.target.value)} /></label>
          <label>Trainer email<input type="email" value={trainerEmail} onChange={e => setTrainerEmail(e.target.value)} /></label>
          <label>Capacity<input type="number" min={1} value={capacity} onChange={e => setCapacity(e.target.value)} /></label>
        </div>
        <p className="ttm-hint">
          Attendees will get the Google Calendar update automatically. The Meet link stays the same.
        </p>
        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={working}>Cancel</button>
          <button
            type="button"
            className="onboarding-add"
            onClick={() => onSave({
              date, time, durationMinutes: Number(duration),
              trainerName, trainerEmail,
              capacity: capacity ? Number(capacity) : null,
            })}
            disabled={working}
          >
            {working ? <><Loader2 size={13} className="spin" /> Saving…</> : <><Save size={13} /> Save changes</>}
          </button>
        </footer>
      </div>
    </div>
  );
}

// ─── Advance-to-Day2 picker ────────────────────────────────────────────────

function AdvanceToDay2Modal({ candidate, sessions, working, onClose, onConfirm }) {
  const [sel, setSel] = useState('');
  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !working) onClose(); }}>
      <div className="onboarding-modal" role="dialog">
        <header>
          <div><span>{candidate.name}</span><h2><ArrowRight size={18} /> Advance to Day 2</h2></div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={working}><X size={19} /></button>
        </header>
        <p className="ttm-hint">Pick the Day 2 session to enroll {candidate.name} into.</p>
        <div className="ttm-session-list">
          {sessions.length === 0 && <p className="ltm-muted">No Day 2 sessions scheduled yet. Create one from the board or Settings.</p>}
          {sessions.map(s => {
            const atCap = s.capacity && Number(s.enrolled_count) >= Number(s.capacity);
            return (
              <label key={s.id} className={`ttm-session-row ${sel === String(s.id) ? 'is-selected' : ''} ${atCap ? 'is-full' : ''}`}>
                <input type="radio" name="s2" value={s.id} checked={sel === String(s.id)} onChange={e => setSel(e.target.value)} disabled={atCap} />
                <div className="ttm-session-main">
                  <div className="ttm-session-title">
                    <Calendar size={12} /> {new Date(`${s.start_at.replace(' ', 'T')}Z`).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {s.trainer_name || 'Trainer TBD'} · {s.enrolled_count}{s.capacity ? `/${s.capacity}` : ''} enrolled
                  </div>
                </div>
              </label>
            );
          })}
        </div>
        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={working}>Cancel</button>
          <button
            type="button"
            className="onboarding-add"
            onClick={() => sel && onConfirm(Number(sel))}
            disabled={!sel || working}
          >
            {working ? <><Loader2 size={13} className="spin" /> Advancing…</> : <><UserCheck size={13} /> Advance</>}
          </button>
        </footer>
      </div>
    </div>
  );
}
