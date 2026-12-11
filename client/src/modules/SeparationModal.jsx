import { useEffect, useState } from 'react';
import { X, UserMinus, AlertTriangle } from 'lucide-react';
import api from '../api';

export default function SeparationModal({ candidate, onClose, onDone }) {
  const [opts, setOpts] = useState({ separationTypes: [], rehireOptions: [] });
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [type, setType] = useState('');
  const [notes, setNotes] = useState('');
  const [rehire, setRehire] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/api/onboarding/lifecycle-options')
      .then(r => setOpts(r.data))
      .catch(() => {});
  }, []);

  async function onSubmit() {
    if (!type) { setError('Pick a separation type'); return; }
    if (!rehire) { setError('Pick a rehire-eligible value'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/onboarding/candidates/${candidate.id}/separate`, {
        separationDate: date,
        separationType: type,
        separationNotes: notes,
        rehireEligible: rehire,
      });
      onDone?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not record separation.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal" role="dialog">
        <header>
          <div>
            <span>SEPARATION</span>
            <h2>{candidate.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

        <label>Separation date
          <input type="date" value={date} onChange={e => setDate(e.target.value)} />
        </label>
        <label>Separation type <small>(required)</small>
          <select required value={type} onChange={e => setType(e.target.value)}>
            <option value="">Select type</option>
            {opts.separationTypes.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        <label>Rehire eligible <small>(required)</small>
          <select required value={rehire} onChange={e => setRehire(e.target.value)}>
            <option value="">Select</option>
            {opts.rehireOptions.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
        </label>
        <label>Reason / notes <small>(optional)</small>
          <textarea rows={4} value={notes} onChange={e => setNotes(e.target.value)} placeholder="What happened" />
        </label>

        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="onboarding-add" onClick={onSubmit} disabled={busy}>
            <UserMinus size={14} /> {busy ? 'Recording…' : 'Record separation'}
          </button>
        </footer>
      </div>
    </div>
  );
}
