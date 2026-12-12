import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Calendar, Video, Mail, AlertTriangle, CheckCircle2, ArrowLeft,
  Plus, Trash2, Loader2, GraduationCap, ClipboardCheck,
} from 'lucide-react';
import api from '../api';

// mode = 'day1' | 'day2' | 'qc'
// Each mode drives:
//   - what schedule inputs the user enters
//   - which preview + commit endpoints get called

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
  day1: { title: 'Schedule Training Day 1', nextStage: 'Training Day 1', icon: GraduationCap },
  day2: { title: 'Schedule Training Day 2', nextStage: 'Training Day 2', icon: GraduationCap },
  qc:   { title: 'Record 5 QC shifts',      nextStage: 'Passed Training', icon: ClipboardCheck },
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

export default function TrainingTransitionModal({ candidate, mode, onClose, onComplete }) {
  const config = TITLE_MAP[mode];
  const Icon = config?.icon || GraduationCap;

  // Day 1 / Day 2 schedule inputs
  const [date, setDate]         = useState('');
  const [time, setTime]         = useState('09:00');
  const [duration, setDuration] = useState(180);

  // QC shifts (5 rows)
  const [shifts, setShifts] = useState(() => Array.from({ length: 5 }, () => emptyShift()));

  // Email preview/edit
  const [subject, setSubject] = useState('');
  const [body, setBody]       = useState('');

  const [phase, setPhase] = useState('form'); // form | preview | sending | done | error
  const [error, setError] = useState('');

  const minDate = todayIsoDate();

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
    } else {
      if (!date) return 'Pick a date.';
      if (!time) return 'Pick a time.';
    }
    return '';
  }

  const loadPreview = useCallback(async () => {
    const vErr = validateForm();
    if (vErr) { setError(vErr); return; }
    setError('');
    setPhase('preview');
    try {
      const payload = mode === 'qc'
        ? { shifts }
        : { date, time, durationMinutes: Number(duration) };
      const { data } = await api.post(PREVIEW_ENDPOINT[mode](candidate.id), payload);
      setSubject(data.subject || '');
      setBody(data.body || '');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not render preview.');
      setPhase('form');
    }
  }, [mode, candidate.id, shifts, date, time, duration]);

  async function onConfirm() {
    if (!subject.trim() || !body.trim()) {
      setError('Email subject and body are required.');
      return;
    }
    setError('');
    setPhase('sending');
    try {
      const payload = mode === 'qc'
        ? { shifts, subject, body }
        : { date, time, durationMinutes: Number(duration), subject, body };
      const { data } = await api.post(COMMIT_ENDPOINT[mode](candidate.id), payload);
      onComplete?.({ ...data, stage: config.nextStage });
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not save.');
      setPhase('preview');
    }
  }

  if (!config) return null;

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && phase !== 'sending') onClose?.();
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
            {mode !== 'qc' ? (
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
                <p className="ttm-hint">
                  A unique Google Meet link will be created for this training session and sent to {candidate.email || 'the candidate'}.
                </p>
              </>
            ) : (
              <>
                <p className="ttm-hint">
                  Enter the five QC shifts. Each shift becomes a calendar event and the candidate will be invited.
                </p>
                <div className="ttm-shifts">
                  <div className="ttm-shifts-head">
                    <span>#</span><span>Date</span><span>Start</span><span>End</span>
                  </div>
                  {shifts.map((s, i) => (
                    <div key={i} className="ttm-shift-row">
                      <span className="ttm-shift-num">{i + 1}</span>
                      <input
                        type="date"
                        min={minDate}
                        value={s.date}
                        onChange={e => updateShift(i, { date: e.target.value })}
                      />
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
            {!subject && !body && (
              <div className="ttm-loading"><Loader2 size={18} className="spin" /> Rendering preview…</div>
            )}
            {(subject || body) && (
              <>
                <label>Subject
                  <input value={subject} onChange={e => setSubject(e.target.value)} />
                </label>
                <label>Body
                  <textarea rows={18} value={body} onChange={e => setBody(e.target.value)} />
                </label>
                <p className="ttm-hint">
                  Edits here are sent as-is. Merge fields have already been filled in.
                </p>
              </>
            )}

            {error && <div className="interview-modal-alert" role="alert"><AlertTriangle size={14} /> {error}</div>}

            <footer>
              <button type="button" className="onboarding-cancel" onClick={() => setPhase('form')}>
                <ArrowLeft size={13} /> Back
              </button>
              <button type="button" className="onboarding-add" onClick={onConfirm} disabled={!subject || !body}>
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
