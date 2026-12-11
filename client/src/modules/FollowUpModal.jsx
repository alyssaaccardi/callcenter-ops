import { useCallback, useEffect, useState } from 'react';
import { X, Send, AlertTriangle, PhoneMissed, Loader2 } from 'lucide-react';
import api from '../api';

export default function FollowUpModal({ candidate, onClose, onDone }) {
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(null);
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const { data } = await api.get(`/api/onboarding/candidates/${candidate.id}/followup-preview`);
      setPreview(data);
      setTo(data.to || candidate.email || '');
      setSubject(data.subject || '');
      setBody(data.body || '');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load preview.');
    } finally {
      setLoading(false);
    }
  }, [candidate.id, candidate.email]);

  useEffect(() => { void load(); }, [load]);

  async function onSend() {
    if (!to.trim()) { setError('Recipient required'); return; }
    if (!subject.trim() || !body.trim()) { setError('Subject and body required'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/onboarding/candidates/${candidate.id}/send-followup`, {
        subject: subject.trim(),
        body: body.trim(),
      });
      onDone?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Send failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal" role="dialog" style={{ width: 'min(100%, 560px)' }}>
        <header>
          <div>
            <span>FOLLOW-UP EMAIL</span>
            <h2>{candidate.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        {loading && (
          <div className="ccm-parsing"><Loader2 size={20} className="spin" /><p>Loading template…</p></div>
        )}

        {!loading && preview && (
          <>
            <div className="followup-stats">
              <PhoneMissed size={14} />
              <span>
                <strong>{preview.failedAttemptCount}</strong> failed call attempt{preview.failedAttemptCount === 1 ? '' : 's'}
                {preview.threshold ? ` (threshold ${preview.threshold})` : ''}
                {preview.alreadySentAt && (
                  <> · follow-up already sent {new Date(`${String(preview.alreadySentAt).replace(' ', 'T')}Z`).toLocaleDateString()}</>
                )}
              </span>
            </div>

            {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

            <label>To
              <input type="email" value={to} onChange={e => setTo(e.target.value)} />
            </label>
            <label>Subject
              <input value={subject} onChange={e => setSubject(e.target.value)} />
            </label>
            <label>Body
              <textarea
                rows={10}
                value={body}
                onChange={e => setBody(e.target.value)}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
              />
            </label>

            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
              <button type="button" className="onboarding-add" onClick={onSend} disabled={busy}>
                <Send size={13} /> {busy ? 'Sending…' : 'Send follow-up'}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
