import { useEffect, useState } from 'react';
import { X, Merge, AlertTriangle, Search } from 'lucide-react';
import api from '../api';

export default function MergeCandidateModal({ source, onClose, onDone }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [target, setTarget] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const t = setTimeout(() => {
      api.get('/api/onboarding/candidates-list', { params: { q: query, exclude: source.id } })
        .then(r => setResults(r.data.candidates || []))
        .catch(() => setResults([]));
    }, 180);
    return () => clearTimeout(t);
  }, [query, source.id]);

  async function onConfirm() {
    if (!target) return;
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/onboarding/candidates/${source.id}/merge-into`, { targetId: target.id });
      onDone?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Merge failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal mcm" role="dialog">
        <header>
          <div>
            <span>MERGE CANDIDATE</span>
            <h2>{source.name}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

        {!confirming && (
          <>
            <p className="mcm-explain">
              Pick the <strong>primary</strong> candidate that <strong>{source.name}</strong> should be merged into.
              All email threads, interviews, and the resume (if the primary doesn't already have one) move to the primary.
              <strong> {source.name}</strong> will be archived (moved to Withdrawn and hidden from the board).
            </p>

            <label>
              Search candidates
              <div className="mcm-search">
                <Search size={14} />
                <input autoFocus placeholder="name, email, or phone" value={query} onChange={e => setQuery(e.target.value)} />
              </div>
            </label>

            <div className="mcm-results">
              {results.length === 0 && <p className="ccm-muted">No candidates match. Try a different search.</p>}
              {results.map(c => (
                <button
                  key={c.id}
                  type="button"
                  className={`mcm-result${target?.id === c.id ? ' is-selected' : ''}`}
                  onClick={() => setTarget(c)}
                >
                  <div>
                    <strong>{c.name}</strong>
                    <span className="mcm-stage">{c.stage}</span>
                  </div>
                  <div className="mcm-muted">{c.email || '—'} · {c.phone || '—'}</div>
                </button>
              ))}
            </div>

            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Cancel</button>
              <button type="button" className="onboarding-add" onClick={() => setConfirming(true)} disabled={!target}>
                Continue
              </button>
            </footer>
          </>
        )}

        {confirming && target && (
          <>
            <div className="mcm-confirm">
              <Merge size={32} />
              <h3>Merge {source.name} into {target.name}?</h3>
              <ul>
                <li>Email threads: moved to {target.name}</li>
                <li>Interviews: moved to {target.name}</li>
                <li>Stage history: appended to {target.name}'s timeline</li>
                <li>Resume: {target.resume_s3_key ? 'kept on primary' : 'promoted from ' + source.name}</li>
                <li>{source.name}: archived (stage set to Withdrawn, hidden from board)</li>
              </ul>
            </div>
            <footer>
              <button type="button" className="onboarding-cancel" onClick={() => setConfirming(false)} disabled={busy}>Back</button>
              <button type="button" className="onboarding-add" onClick={onConfirm} disabled={busy}>
                <Merge size={14} /> {busy ? 'Merging…' : 'Merge candidates'}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
