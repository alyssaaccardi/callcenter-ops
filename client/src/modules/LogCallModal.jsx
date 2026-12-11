import { useEffect, useState } from 'react';
import { X, Phone, AlertTriangle } from 'lucide-react';
import api from '../api';

export default function LogCallModal({ candidate, onClose, onDone }) {
  const [outcomes, setOutcomes] = useState([]);
  const [outcome, setOutcome] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/api/onboarding/call-outcomes')
      .then(r => setOutcomes(r.data.outcomes || []))
      .catch(() => {});
  }, []);

  async function onSubmit() {
    if (!outcome) { setError('Pick an outcome'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/onboarding/candidates/${candidate.id}/call-attempts`, { outcome, notes });
      onDone?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not log call.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal" role="dialog">
        <header>
          <div><span>LOG CALL</span><h2>{candidate.name}</h2></div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>
        {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}
        <label>Outcome <small>(required)</small>
          <select required value={outcome} onChange={e => setOutcome(e.target.value)}>
            <option value="">Select an outcome</option>
            {outcomes.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
        </label>
        <label>Notes <small>(optional)</small>
          <textarea rows={3} value={notes} onChange={e => setNotes(e.target.value)} placeholder="What was discussed, next step, etc." />
        </label>
        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="onboarding-add" onClick={onSubmit} disabled={busy || !outcome}>
            <Phone size={14} /> {busy ? 'Saving…' : 'Log call'}
          </button>
        </footer>
      </div>
    </div>
  );
}
