import { useCallback, useEffect, useState } from 'react';
import { X, Send, Loader2, AlertTriangle, SkipForward, Mail } from 'lucide-react';
import api from '../api';

export default function StageTriggerEmailModal({ candidate, triggerKey, headline, onClose, onSent }) {
  const [loading, setLoading] = useState(true);
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [missing, setMissing] = useState([]);
  const [templateName, setTemplateName] = useState('');
  const [sendMode, setSendMode] = useState('confirm');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const { data } = await api.get(
        `/api/onboarding/candidates/${candidate.id}/trigger-preview`,
        { params: { trigger: triggerKey } },
      );
      setTo(data.to || candidate.email || '');
      setSubject(data.subject || '');
      setBody(data.body || '');
      setMissing(data.missing || []);
      setTemplateName(data.template?.name || data.template?.key || '');
      setSendMode(data.trigger?.send_mode || 'confirm');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load template preview.');
    } finally {
      setLoading(false);
    }
  }, [candidate.id, candidate.email, triggerKey]);

  useEffect(() => { void load(); }, [load]);

  async function onSend() {
    if (!to.trim()) { setError('Recipient required'); return; }
    if (missing.length) { setError(`Fill in the missing fields: ${missing.join(', ')}`); return; }
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/onboarding/candidates/${candidate.id}/send-trigger`, {
        triggerKey,
        to: to.trim(),
        subject: subject.trim(),
        body,
      });
      onSent?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Send failed.');
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal" role="dialog" style={{ width: 'min(100%, 580px)' }}>
        <header>
          <div>
            <span>{headline || 'TRIGGERED EMAIL'}</span>
            <h2>{candidate.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        {loading && (
          <div className="ccm-parsing"><Loader2 size={20} className="spin" /><p>Loading template…</p></div>
        )}

        {!loading && sendMode === 'off' && (
          <>
            <div className="followup-stats"><Mail size={14} /> This trigger is set to <strong>Off</strong> — nothing will be sent.</div>
            <footer>
              <button type="button" className="onboarding-add" onClick={onClose}>Close</button>
            </footer>
          </>
        )}

        {!loading && sendMode !== 'off' && (
          <>
            {templateName && (
              <div className="ccm-source">
                <Mail size={13} /> Template: <strong>{templateName}</strong> · mode <em>{sendMode}</em>
              </div>
            )}

            {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

            {missing.length > 0 && (
              <div className="otpl-missing" style={{ marginBottom: 14 }}>
                <AlertTriangle size={12} /> Missing merge fields: {missing.join(', ')}
                <div className="otpl-muted" style={{ fontSize: 11, marginTop: 4 }}>
                  Edit the subject/body to remove these placeholders before sending, or fill the data on the candidate first.
                </div>
              </div>
            )}

            <label>To
              <input type="email" value={to} onChange={e => setTo(e.target.value)} />
            </label>
            <label>Subject
              <input value={subject} onChange={e => setSubject(e.target.value)} />
            </label>
            <label>Body
              <textarea
                rows={12}
                value={body}
                onChange={e => setBody(e.target.value)}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
              />
            </label>

            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>
                <SkipForward size={13} /> Don't send
              </button>
              <button type="button" className="onboarding-add" onClick={onSend} disabled={busy || missing.length > 0}>
                <Send size={13} /> {busy ? 'Sending…' : 'Send'}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
