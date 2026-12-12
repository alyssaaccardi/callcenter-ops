import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Mail, AlertTriangle, CheckCircle2, ArrowLeft, Loader2,
  Headset, ClipboardCheck, Users, Plus, Calendar,
} from 'lucide-react';
import api from '../api';
import { useEscToClose } from '../utils/modal';

// mode = 'day1' | 'day2' | 'qc'
// day1/day2 support two sub-flows:
//   - 'pick'   → enroll the candidate in an existing session
//   - 'create' → create a new session + enroll the candidate
// qc mode stays single-flow (5 shift rows).

const TIME_OPTIONS = (() => {
  const out = [];
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 15) {
      out.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    }
  }
  return out;
})();

const TITLE_MAP = {
  day1: { title: 'Schedule Training Day 1', nextStage: 'Training Day 1', icon: Headset,         day: 1 },
  day2: { title: 'Schedule Training Day 2', nextStage: 'Training Day 2', icon: Headset,         day: 2 },
  qc:   { title: 'Record 5 QC shifts',      nextStage: 'Passed Training', icon: ClipboardCheck, day: null },
};

const PREVIEW_ENDPOINT = {
  day1: id => `/api/onboarding/candidates/${id}/training-day1/preview`,
  day2: id => `/api/onboarding/candidates/${id}/training-day2/preview`,
  qc:   id => `/api/onboarding/candidates/${id}/passed-training/preview`,
};

const COMMIT_ENDPOINT = {
  day1: id => `/api/onboarding/candidates/${id}/training-day1`,
  day2: id => `/api/onboarding/candidates/${id}/training-day2`,
  qc:   id => `/api/onboarding/candidates/${id}/passed-training`,
};

function todayIsoDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function emptyShift() { return { date: '', start_time: '09:00', end_time: '13:00' }; }

function formatSessionLabel(s) {
  const d = new Date(`${String(s.start_at).replace(' ', 'T')}Z`);
  const dateLabel = new Intl.DateTimeFormat('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
    timeZone: 'America/New_York',
  }).format(d);
  const timeLabel = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
  }).format(d);
  const trainer = s.trainer_name ? ` · ${s.trainer_name}` : '';
  const cap = s.capacity ? ` · ${s.enrolled_count}/${s.capacity}` : ` · ${s.enrolled_count} enrolled`;
  return `${dateLabel}, ${timeLabel} ET${trainer}${cap}`;
}

export default function TrainingTransitionModal({ candidate, mode, onClose, onComplete }) {
  const config = TITLE_MAP[mode];
  const Icon = config?.icon || Headset;
  const isDay = mode === 'day1' || mode === 'day2';

  const [subMode, setSubMode] = useState('pick'); // 'pick' | 'create'
  const [sessions, setSessions] = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionId, setSessionId] = useState('');

  // Create-new inputs
  const [date, setDate]           = useState('');
  const [time, setTime]           = useState('09:00');
  const [duration, setDuration]   = useState(240);
  const [trainerName, setTrainer] = useState('');
  const [trainerEmail, setTrainerEmail] = useState('');
  const [capacity, setCapacity]   = useState(10);

  // QC shifts
  const [shifts, setShifts] = useState(() => Array.from({ length: 5 }, () => emptyShift()));

  // Preview result (html + subject)
  const [previewSubject, setPreviewSubject] = useState('');
  const [previewHtml,    setPreviewHtml]    = useState('');
  const [resolvedSession, setResolvedSession] = useState(null);

  const [phase, setPhase] = useState('form'); // form | preview | sending
  const [error, setError] = useState('');
  const minDate = todayIsoDate();

  const loadSessions = useCallback(async () => {
    if (!isDay) return;
    setSessionsLoading(true);
    try {
      const { data } = await api.get('/api/onboarding/training/sessions', {
        params: { track: candidate.track || 'US', day: config.day },
      });
      setSessions(data.sessions || []);
      if ((data.sessions || []).length === 0) setSubMode('create');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load sessions.');
    } finally {
      setSessionsLoading(false);
    }
  }, [candidate.track, config.day, isDay]);

  useEffect(() => { void loadSessions(); }, [loadSessions]);

  function updateShift(i, patch) {
    setShifts(prev => prev.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
  }

  function validateForm() {
    if (mode === 'qc') {
      if (shifts.length !== 5) return 'Exactly 5 QC shifts are required.';
      for (let i = 0; i < 5; i++) {
        const s = shifts[i];
        if (!s.date || !s.start_time || !s.end_time) return `Shift ${i + 1} is incomplete.`;
        if (s.end_time <= s.start_time) return `Shift ${i + 1}: end must be after start.`;
      }
    } else if (subMode === 'pick') {
      if (!sessionId) return 'Pick a session.';
    } else {
      if (!date) return 'Pick a date.';
      if (!time) return 'Pick a time.';
    }
    return '';
  }

  function buildPayload() {
    if (mode === 'qc') return { shifts };
    if (subMode === 'pick') return { sessionId: Number(sessionId) };
    return {
      date, time, durationMinutes: Number(duration),
      trainerName, trainerEmail,
      capacity: capacity ? Number(capacity) : null,
    };
  }

  const loadPreview = useCallback(async () => {
    const vErr = validateForm();
    if (vErr) { setError(vErr); return; }
    setError('');
    setPhase('preview');
    try {
      const { data } = await api.post(PREVIEW_ENDPOINT[mode](candidate.id), buildPayload());
      setPreviewSubject(data.subject || '');
      setPreviewHtml(data.html || `<pre style="font-family:system-ui;padding:16px;">${(data.body || data.text || '').replace(/</g, '&lt;')}</pre>`);
      setResolvedSession(data.session || null);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not render preview.');
      setPhase('form');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, candidate.id, sessionId, date, time, duration, trainerName, trainerEmail, capacity, shifts, subMode]);

  async function onConfirm() {
    setError('');
    setPhase('sending');
    try {
      const { data } = await api.post(COMMIT_ENDPOINT[mode](candidate.id), buildPayload());
      onComplete?.({ ...data, stage: config.nextStage });
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not save.');
      setPhase('preview');
    }
  }

  if (!config) return null;

  // Dirty = user entered schedule or shift data they'd lose on close.
  const dirty = Boolean(date || sessionId || shifts.some(s => s.date));
  function tryClose() {
    if (phase === 'sending') return;
    if (dirty && !window.confirm('Discard this training schedule?')) return;
    onClose?.();
  }
  useEscToClose(tryClose, { enabled: true });

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget) tryClose();
    }}>
      <div className="onboarding-modal ttm" role="dialog" aria-labelledby="ttm-title">
        <header>
          <div>
            <span>{candidate.name}</span>
            <h2 id="ttm-title"><Icon size={18} /> {config.title}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={phase === 'sending'}>
            <X size={19} />
          </button>
        </header>

        {phase === 'form' && (
          <div className="ttm-body">
            {isDay && (
              <div className="ttm-submode">
                <button
                  type="button"
                  className={subMode === 'pick' ? 'is-active' : ''}
                  onClick={() => setSubMode('pick')}
                  disabled={sessions.length === 0}
                >
                  <Users size={13} /> Pick existing session
                </button>
                <button
                  type="button"
                  className={subMode === 'create' ? 'is-active' : ''}
                  onClick={() => setSubMode('create')}
                >
                  <Plus size={13} /> Create new session
                </button>
              </div>
            )}

            {isDay && subMode === 'pick' && (
              <>
                {sessionsLoading && <div className="ttm-loading"><Loader2 size={16} className="spin" /> Loading sessions…</div>}
                {!sessionsLoading && sessions.length === 0 && (
                  <p className="ttm-hint">No upcoming Day {config.day} sessions. Switch to "Create new session" to add one.</p>
                )}
                {!sessionsLoading && sessions.length > 0 && (
                  <div className="ttm-session-list">
                    {sessions.map(s => {
                      const atCap = s.capacity && Number(s.enrolled_count) >= Number(s.capacity);
                      return (
                        <label key={s.id} className={`ttm-session-row ${sessionId === String(s.id) ? 'is-selected' : ''} ${atCap ? 'is-full' : ''}`}>
                          <input
                            type="radio"
                            name="session"
                            value={s.id}
                            checked={sessionId === String(s.id)}
                            onChange={e => setSessionId(e.target.value)}
                            disabled={atCap}
                          />
                          <div className="ttm-session-main">
                            <div className="ttm-session-title"><Calendar size={12} /> {formatSessionLabel(s)}</div>
                            {atCap && <div className="ttm-session-full">At capacity</div>}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {isDay && subMode === 'create' && (
              <>
                <div className="onboarding-form-row">
                  <label>Date
                    <input type="date" min={minDate} value={date} onChange={e => setDate(e.target.value)} />
                  </label>
                  <label>Time (ET)
                    <select value={time} onChange={e => setTime(e.target.value)}>
                      {TIME_OPTIONS.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </label>
                  <label>Duration (min)
                    <input type="number" min={30} step={15} value={duration} onChange={e => setDuration(e.target.value)} />
                  </label>
                </div>
                <div className="onboarding-form-row">
                  <label>Trainer
                    <input value={trainerName} onChange={e => setTrainer(e.target.value)} placeholder="e.g. Pat Trainer" />
                  </label>
                  <label>Trainer email
                    <input type="email" value={trainerEmail} onChange={e => setTrainerEmail(e.target.value)} placeholder="trainer@answeringlegal.com" />
                  </label>
                  <label>Capacity
                    <input type="number" min={1} value={capacity} onChange={e => setCapacity(e.target.value)} />
                  </label>
                </div>
                <p className="ttm-hint">
                  A new calendar event with a unique Google Meet link will be created. {candidate.name} will be enrolled and added as an attendee.
                </p>
              </>
            )}

            {mode === 'qc' && (
              <>
                <p className="ttm-hint">
                  Enter the five QC shifts. Each shift becomes a calendar event (no Meet link — QC connects through the helpline).
                </p>
                <div className="ttm-shifts">
                  <div className="ttm-shifts-head">
                    <span>#</span><span>Date</span><span>Start</span><span>End</span>
                  </div>
                  {shifts.map((s, i) => (
                    <div key={i} className="ttm-shift-row">
                      <span className="ttm-shift-num">{i + 1}</span>
                      <input type="date" min={minDate} value={s.date} onChange={e => updateShift(i, { date: e.target.value })} />
                      <select value={s.start_time} onChange={e => updateShift(i, { start_time: e.target.value })}>
                        {TIME_OPTIONS.map(t => <option key={t} value={t}>{t}</option>)}
                      </select>
                      <select value={s.end_time} onChange={e => updateShift(i, { end_time: e.target.value })}>
                        {TIME_OPTIONS.map(t => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
              </>
            )}

            {error && <div className="interview-modal-alert" role="alert"><AlertTriangle size={14} /> {error}</div>}

            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose}>Cancel</button>
              <button type="button" className="onboarding-add" onClick={loadPreview}>
                <Mail size={13} /> Preview email
              </button>
            </footer>
          </div>
        )}

        {phase === 'preview' && (
          <div className="ttm-body">
            {!previewHtml && !previewSubject && (
              <div className="ttm-loading"><Loader2 size={18} className="spin" /> Rendering preview…</div>
            )}
            {(previewHtml || previewSubject) && (
              <>
                <div className="ttm-preview-meta">
                  <div><strong>Subject:</strong> {previewSubject}</div>
                  <div><strong>To:</strong> {candidate.email || '(no email on file)'}</div>
                  {resolvedSession && (
                    <div><strong>Session:</strong> {formatSessionLabel(resolvedSession)}</div>
                  )}
                </div>
                <div className="ttm-preview-frame">
                  <iframe
                    title="Email preview"
                    srcDoc={previewHtml}
                    sandbox=""
                    style={{ width: '100%', height: 520, border: 0, background: '#F4F5F7', borderRadius: 8 }}
                  />
                </div>
                <p className="ttm-hint">
                  This is exactly what {candidate.name} will receive. To change the copy, edit the template in Settings.
                </p>
              </>
            )}

            {error && <div className="interview-modal-alert" role="alert"><AlertTriangle size={14} /> {error}</div>}

            <footer>
              <button type="button" className="onboarding-cancel" onClick={() => setPhase('form')}>
                <ArrowLeft size={13} /> Back
              </button>
              <button type="button" className="onboarding-add" onClick={onConfirm} disabled={!previewSubject}>
                <CheckCircle2 size={13} /> Confirm + move to {config.nextStage}
              </button>
            </footer>
          </div>
        )}

        {phase === 'sending' && (
          <div className="ttm-body ttm-loading">
            <Loader2 size={22} className="spin" />
            <p>Creating calendar event{mode === 'qc' ? 's' : ''} and sending email…</p>
          </div>
        )}
      </div>
    </div>
  );
}
