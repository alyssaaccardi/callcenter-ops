import { useEffect, useState } from 'react';
import { X, CheckCircle2, XCircle, UserX, AlertTriangle } from 'lucide-react';
import api from '../api';

const OUTCOMES = [
  { key: 'passed',    label: 'Passed',     Icon: CheckCircle2, color: 'ok',   next: 'Interview Passed', description: 'Candidate did well — move to Interview Passed' },
  { key: 'not_a_fit', label: 'Not a fit',  Icon: XCircle,      color: 'crit', next: 'Rejected',         description: 'Candidate rejected — requires a reason' },
  { key: 'no_show',   label: 'No-show',    Icon: UserX,        color: 'warn', next: 'No-Show',          description: 'Candidate missed the interview — move to No-Show' },
];

export default function OutcomeModal({ candidate, interview, onClose, onDone }) {
  const [outcome, setOutcome] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [rejectionReasons, setRejectionReasons] = useState([]);
  const [rejectionNotes, setRejectionNotes] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/api/onboarding/rejection-reasons')
      .then(r => setRejectionReasons(r.data.reasons || []))
      .catch(() => {});
  }, []);

  async function onSubmit() {
    if (!outcome) { setError('Pick an outcome'); return; }
    if (outcome === 'not_a_fit' && !rejectionReason) { setError('Pick a rejection reason'); return; }
    setError('');
    setBusy(true);
    try {
      await api.post(`/api/onboarding/candidates/${candidate.id}/outcome`, {
        outcome,
        rejectionReason: outcome === 'not_a_fit' ? rejectionReason : undefined,
        rejectionNotes: outcome === 'not_a_fit' ? rejectionNotes : undefined,
        notes,
      });
      onDone?.(outcome);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not record outcome.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal om" role="dialog">
        <header>
          <div>
            <span>INTERVIEW OUTCOME</span>
            <h2>{candidate.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

        <div className="om-outcomes">
          {OUTCOMES.map(o => {
            const Icon = o.Icon;
            return (
              <button
                key={o.key}
                type="button"
                className={`om-outcome om-${o.color}${outcome === o.key ? ' is-selected' : ''}`}
                onClick={() => setOutcome(o.key)}
              >
                <Icon size={20} />
                <div>
                  <strong>{o.label}</strong>
                  <div>{o.description}</div>
                </div>
              </button>
            );
          })}
        </div>

        {outcome === 'not_a_fit' && (
          <>
            <label>Rejection reason <small>(required)</small>
              <select required value={rejectionReason} onChange={e => setRejectionReason(e.target.value)}>
                <option value="">Select a reason</option>
                {rejectionReasons.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
            <label>Details <small>(optional)</small>
              <textarea rows={3} value={rejectionNotes} onChange={e => setRejectionNotes(e.target.value)} placeholder="Anything specific worth noting" />
            </label>
          </>
        )}

        <label>Interviewer notes <small>(optional)</small>
          <textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} placeholder="How the interview went" />
        </label>

        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="onboarding-add" onClick={onSubmit} disabled={busy || !outcome}>
            {busy ? 'Recording…' : 'Record outcome'}
          </button>
        </footer>
      </div>
    </div>
  );
}
