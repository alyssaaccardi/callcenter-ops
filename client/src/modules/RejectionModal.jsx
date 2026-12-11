import { useEffect, useState } from 'react';
import { X, AlertTriangle, XCircle } from 'lucide-react';
import api from '../api';

export default function RejectionModal({ candidate, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [reasons, setReasons] = useState([]);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/api/onboarding/rejection-reasons')
      .then(r => setReasons(r.data.reasons || []))
      .catch(() => {});
  }, []);

  async function onSubmit() {
    if (!reason) { setError('Pick a reason'); return; }
    setBusy(true);
    setError('');
    try {
      await api.patch(`/api/onboarding/candidates/${candidate.id}/stage`, {
        stage: 'Rejected',
        rejectionReason: reason,
        rejectionNotes: notes,
      });
      onDone?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not reject.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal" role="dialog">
        <header>
          <div>
            <span>REJECT CANDIDATE</span>
            <h2>{candidate.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

        <label>Rejection reason <small>(required)</small>
          <select required value={reason} onChange={e => setReason(e.target.value)}>
            <option value="">Select a reason</option>
            {reasons.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
        <label>Details <small>(optional)</small>
          <textarea rows={3} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Anything specific worth noting" />
        </label>

        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="onboarding-add" onClick={onSubmit} disabled={busy || !reason}>
            <XCircle size={14} /> {busy ? 'Rejecting…' : 'Reject candidate'}
          </button>
        </footer>
      </div>
    </div>
  );
}
