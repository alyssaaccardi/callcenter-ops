import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, CheckCircle2, XCircle, Loader2 } from 'lucide-react';
import api from '../api';

export default function OnboardingPreflight() {
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const run = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/api/onboarding/system/preflight');
      setResult(data);
    } catch (e) { setError(e.response?.data?.error || 'Preflight failed.'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void run(); }, [run]);

  return (
    <div className="otpl" style={{ padding: 2 }}>
      <div className="training-list-head" style={{ marginBottom: 12 }}>
        <div>
          <strong style={{ fontSize: 15 }}>Pre-flight check</strong>
          {result && (
            <span style={{ marginLeft: 12, fontSize: 13, color: result.ok ? 'var(--ok-800, #0a5d2a)' : 'var(--crit-700)' }}>
              {result.summary}
            </span>
          )}
        </div>
        <button type="button" onClick={run} disabled={loading} style={{ padding: '6px 11px', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', background: 'var(--surface)', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
          <RefreshCw size={12} className={loading ? 'spin' : ''} /> {loading ? ' Checking…' : ' Refresh'}
        </button>
      </div>

      {error && <div className="onboarding-error">{error}</div>}

      {!result && loading && (
        <div className="otpl-empty"><Loader2 size={24} className="spin" /><p>Running checks…</p></div>
      )}

      {result?.checks && (
        <div className="preflight-list">
          {result.checks.map((c, i) => (
            <div key={i} className={`preflight-item is-${c.ok ? 'ok' : 'err'}`}>
              {c.ok ? <CheckCircle2 size={18} /> : <XCircle size={18} />}
              <div>
                <div className="preflight-name">{c.name}</div>
                <div className="preflight-detail">{c.detail}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {result?.checkedAt && (
        <div className="otpl-muted" style={{ marginTop: 10, textAlign: 'right' }}>
          Checked {new Date(result.checkedAt).toLocaleString()}
        </div>
      )}
    </div>
  );
}
