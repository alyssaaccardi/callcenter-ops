import { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Calendar, Video, Mail, AlertTriangle, CheckCircle2, ArrowLeft } from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { useEscToClose } from '../utils/modal';

const TIME_OPTIONS = (() => {
  const options = [];
  for (let hour = 0; hour < 24; hour++) {
    for (let minute = 0; minute < 60; minute += 15) {
      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');
      options.push(`${hh}:${mm}`);
    }
  }
  return options;
})();

function todayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function etWallClockToUtcIso(dateStr, timeStr) {
  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  let utcMs = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(utcMs));
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    const etUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      map.hour === '24' ? 0 : Number(map.hour),
      Number(map.minute),
    );
    const target = Date.UTC(year, month - 1, day, hour, minute);
    const diff = target - etUtc;
    if (diff === 0) break;
    utcMs += diff;
  }
  return new Date(utcMs).toISOString();
}

function sqlDateToEtParts(sqlDate) {
  if (!sqlDate) return { date: '', time: '' };
  const d = new Date(`${String(sqlDate).replace(' ', 'T')}Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${hour}:${map.minute}`,
  };
}

function minDateForPicker() {
  return todayIsoDate();
}

export default function InterviewModal({ candidate, interview, onClose, onComplete }) {
  const { user } = useAuth();
  const isReschedule = Boolean(interview);
  const existingParts = useMemo(
    () => (interview ? sqlDateToEtParts(interview.start_at) : { date: '', time: '' }),
    [interview],
  );
  const existingDuration = useMemo(() => {
    if (!interview) return 30;
    const start = new Date(`${String(interview.start_at).replace(' ', 'T')}Z`);
    const end = new Date(`${String(interview.end_at).replace(' ', 'T')}Z`);
    return Math.max(5, Math.round((end.getTime() - start.getTime()) / 60000));
  }, [interview]);

  const [step, setStep] = useState('schedule');
  const [interviewers, setInterviewers] = useState([]);
  const [loadingInterviewers, setLoadingInterviewers] = useState(true);
  const [form, setForm] = useState({
    date: existingParts.date || '',
    time: existingParts.time || '',
    durationMin: existingDuration,
    interviewerEmail: interview?.interviewer_email || user?.email || '',
    inviteCandidate: interview ? Boolean(interview.candidate_invited) : false,
    notes: interview?.notes || '',
  });
  const [preview, setPreview] = useState(null);
  const [recipientEmail, setRecipientEmail] = useState(
    interview?.email_to || candidate.email || '',
  );
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [previewHtml, setPreviewHtml] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  useEffect(() => {
    let cancelled = false;
    api.get('/api/onboarding/interviewers')
      .then(({ data }) => {
        if (cancelled) return;
        setInterviewers(data.interviewers || []);
        setForm(current => {
          if (current.interviewerEmail) return current;
          const self = (data.interviewers || []).find(i => i.email === user?.email);
          return self ? { ...current, interviewerEmail: self.email } : current;
        });
      })
      .catch(() => setError('Could not load interviewer list.'))
      .finally(() => { if (!cancelled) setLoadingInterviewers(false); });
    return () => { cancelled = true; };
  }, [user?.email]);

  function updateForm(field, value) {
    setForm(current => ({ ...current, [field]: value }));
  }

  const scheduleValidationError = (() => {
    if (!form.date) return 'Pick a date';
    if (form.date < todayIsoDate()) return 'Date cannot be in the past';
    if (!form.time) return 'Pick a time';
    if (!(Number(form.durationMin) >= 5 && Number(form.durationMin) <= 600)) {
      return 'Duration must be 5–600 minutes';
    }
    if (!form.interviewerEmail) return 'Pick an interviewer';
    return '';
  })();

  async function onNext() {
    if (scheduleValidationError) {
      setError(scheduleValidationError);
      return;
    }
    setError('');
    setBusy(true);
    try {
      const startAt = etWallClockToUtcIso(form.date, form.time);
      const { data } = await api.post(
        `/api/onboarding/candidates/${candidate.id}/interview/preview`,
        {
          startAt,
          durationMin: Number(form.durationMin),
          interviewerEmail: form.interviewerEmail,
          inviteCandidate: form.inviteCandidate,
          notes: form.notes,
          mode: isReschedule ? 'reschedule' : 'invite',
        },
      );
      setRecipientEmail(data.to || candidate.email || '');
      setSubject(data.subject || '');
      setBody(data.text || data.body || '');
      setPreviewHtml(data.html || '');
      setStep('preview');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not generate preview.');
    } finally {
      setBusy(false);
    }
  }

  async function onConfirm() {
    if (!recipientEmail.trim()) {
      setError('Recipient email is required');
      return;
    }
    // subject/body are composer-generated; no client validation needed.
    setError('');
    setBusy(true);
    try {
      const startAt = etWallClockToUtcIso(form.date, form.time);
      const payload = {
        startAt,
        durationMin: Number(form.durationMin),
        interviewerEmail: form.interviewerEmail,
        inviteCandidate: form.inviteCandidate,
        notes: form.notes,
        recipientEmail: recipientEmail.trim(),
        subject: subject.trim(),
        body,
      };
      const response = isReschedule
        ? await api.patch(`/api/onboarding/interviews/${interview.id}`, payload)
        : await api.post(`/api/onboarding/candidates/${candidate.id}/interview`, payload);
      setResult(response.data);
      setStep('result');
      if (response.data.emailSent !== false || isReschedule) {
        // Full success — notify parent so board refreshes
        onComplete?.();
      } else if (!response.data.emailError) {
        onComplete?.();
      } else {
        // Event created but email failed — keep modal open for retry, but refresh board
        onComplete?.();
      }
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not schedule the interview.');
    } finally {
      setBusy(false);
    }
  }

  async function onRetrySend() {
    if (!result?.interviewId) return;
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`/api/onboarding/interviews/${result.interviewId}/retry-send`);
      setResult({ ...result, emailSent: true, emailError: null, messageId: data.messageId });
      onComplete?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Email send failed. Try again.');
    } finally {
      setBusy(false);
    }
  }

  // Dirty = user has typed anything that would be lost on an accidental close.
  const dirty = Boolean(form.notes || form.date || subject || body);
  const onBackdropMouseDown = useCallback((event) => {
    if (event.target !== event.currentTarget || busy) return;
    if (dirty && !window.confirm('Discard this interview? Any typed details will be lost.')) return;
    onClose?.();
  }, [busy, dirty, onClose]);
  useEscToClose(() => {
    if (busy) return;
    if (dirty && !window.confirm('Discard this interview? Any typed details will be lost.')) return;
    onClose?.();
  }, { enabled: true });

  const title = isReschedule ? 'Reschedule interview' : 'Schedule interview';
  const eyebrow = isReschedule ? 'RESCHEDULE' : 'INTERVIEW SET';

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={onBackdropMouseDown}>
      <div className="onboarding-modal interview-modal" role="dialog" aria-labelledby="iv-title">
        <header>
          <div>
            <span>{eyebrow}</span>
            <h2 id="iv-title">{title} — {candidate.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}>
            <X size={19} />
          </button>
        </header>

        {error && (
          <div className="interview-modal-alert" role="alert">
            <AlertTriangle size={14} /> {error}
          </div>
        )}

        {step === 'schedule' && (
          <>
            <div className="interview-modal-step">Step 1 of 2 · Details</div>

            <div className="onboarding-form-row">
              <label>Date
                <input
                  type="date"
                  required
                  min={minDateForPicker()}
                  value={form.date}
                  onChange={e => updateForm('date', e.target.value)}
                />
              </label>
              <label>Start time <small>(America/New_York)</small>
                <select
                  required
                  value={form.time}
                  onChange={e => updateForm('time', e.target.value)}
                >
                  <option value="">Select</option>
                  {TIME_OPTIONS.map(opt => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="onboarding-form-row">
              <label>Duration (minutes)
                <input
                  type="number"
                  min="5"
                  max="600"
                  step="5"
                  value={form.durationMin}
                  onChange={e => updateForm('durationMin', e.target.value)}
                />
              </label>
              <label>Interviewer
                <select
                  required
                  value={form.interviewerEmail}
                  onChange={e => updateForm('interviewerEmail', e.target.value)}
                  disabled={loadingInterviewers}
                >
                  <option value="">
                    {loadingInterviewers ? 'Loading…' : 'Select interviewer'}
                  </option>
                  {interviewers.map(iv => (
                    <option key={iv.email} value={iv.email}>{iv.name}</option>
                  ))}
                </select>
              </label>
            </div>

            <label className="interview-modal-check">
              <input
                type="checkbox"
                checked={form.inviteCandidate}
                onChange={e => updateForm('inviteCandidate', e.target.checked)}
                disabled={!candidate.email}
              />
              <span>Invite candidate to the calendar event {candidate.email ? '' : '(no email on file)'}</span>
            </label>

            <label>Notes for candidate <small>(optional, inserted into email)</small>
              <textarea
                rows={3}
                value={form.notes}
                onChange={e => updateForm('notes', e.target.value)}
                placeholder="Anything to add to the email body"
              />
            </label>

            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button type="button" className="onboarding-add" onClick={onNext} disabled={busy}>
                {busy ? 'Loading…' : 'Next'}
              </button>
            </footer>
          </>
        )}

        {step === 'preview' && (
          <>
            <div className="interview-modal-step">Step 2 of 2 · Email preview</div>
            <div className="ttm-preview-meta">
              <div><strong>Subject:</strong> {subject}</div>
              <div><strong>To:</strong> {recipientEmail}</div>
            </div>
            {previewHtml ? (
              <div className="ttm-preview-frame">
                <iframe
                  title="Interview email preview"
                  srcDoc={previewHtml}
                  sandbox=""
                  style={{ width: '100%', height: 480, border: 0, background: '#F4F5F7', borderRadius: 8 }}
                />
              </div>
            ) : (
              <textarea readOnly rows={10} value={body} style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }} />
            )}
            <p className="interview-modal-hint">
              <Video size={12} /> {isReschedule ? 'The existing Google Meet link is preserved.' : 'The Google Meet link is generated when you confirm.'}
            </p>
            <footer>
              <button type="button" className="onboarding-cancel" onClick={() => setStep('schedule')} disabled={busy}>
                <ArrowLeft size={14} /> Back
              </button>
              <button type="button" className="onboarding-add" onClick={onConfirm} disabled={busy}>
                {busy ? 'Scheduling…' : 'Confirm & Send'}
              </button>
            </footer>
          </>
        )}

        {step === 'result' && result && (
          <>
            <div className="interview-modal-result">
              {result.emailSent ? (
                <>
                  <CheckCircle2 size={28} className="interview-modal-ok" />
                  <h3>Interview scheduled</h3>
                  <p>Email sent to {recipientEmail}.</p>
                </>
              ) : (
                <>
                  <AlertTriangle size={28} className="interview-modal-warn" />
                  <h3>Event created — email failed</h3>
                  <p>{result.emailError || 'The email did not send. The calendar event is in place.'}</p>
                </>
              )}
              {result.meetLink && (
                <p className="interview-modal-meet">
                  <Video size={14} /> <a href={result.meetLink} target="_blank" rel="noreferrer">{result.meetLink}</a>
                </p>
              )}
              {result.stub && (
                <p className="interview-modal-stub">
                  Stub mode: no real calendar event was created and no email was sent.
                </p>
              )}
            </div>
            <footer>
              {!result.emailSent && (
                <button type="button" className="onboarding-add" onClick={onRetrySend} disabled={busy}>
                  <Mail size={14} /> {busy ? 'Sending…' : 'Retry send'}
                </button>
              )}
              <button type="button" className="onboarding-cancel" onClick={onClose}>
                Done
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
