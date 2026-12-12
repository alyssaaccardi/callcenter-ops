import { useCallback, useEffect, useState } from 'react';
import { UserPlus, UserMinus, Search, AlertTriangle, CheckCircle2 } from 'lucide-react';
import api from '../api';

export default function OnboardingRoleGrants() {
  const [users, setUsers] = useState([]);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);

  const load = useCallback(async () => {
    try {
      const { data } = await api.get('/api/users');
      setUsers(data.users || []);
      setError('');
    } catch (e) { setError(e.response?.data?.error || 'Could not load users.'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function toggleOnboardingRole(email, hasIt) {
    setBusy(email);
    setError('');
    try {
      await api.post(`/api/onboarding/users/${encodeURIComponent(email)}/role/onboarding`, {
        action: hasIt ? 'revoke' : 'grant',
      });
      setToast({ kind: 'ok', msg: `${hasIt ? 'Revoked' : 'Granted'} onboarding role for ${email}` });
      setTimeout(() => setToast(null), 2500);
      await load();
    } catch (e) { setError(e.response?.data?.error || 'Update failed.'); }
    finally { setBusy(null); }
  }

  const filtered = users.filter(u => {
    if (!search) return true;
    const q = search.toLowerCase();
    return u.email?.toLowerCase().includes(q) || u.name?.toLowerCase().includes(q);
  });

  return (
    <div className="otpl" style={{ padding: 2 }}>
      <div style={{ marginBottom: 12 }}>
        <strong style={{ fontSize: 15 }}>Onboarding role grants</strong>
        <div className="otpl-muted" style={{ marginTop: 4, fontSize: 12 }}>
          Users with the Onboarding role can view the Onboarding workspace, schedule interviews, log calls, and send candidate emails. Super admins have it implicitly.
        </div>
      </div>

      {error && <div className="onboarding-error"><AlertTriangle size={13} /> {error}</div>}
      {toast && <div className={`otpl-toast is-${toast.kind}`}><CheckCircle2 size={14} /> {toast.msg}</div>}

      <div className="people-search" style={{ marginBottom: 12 }}>
        <Search size={13} />
        <input placeholder="Search by name or email" value={search} onChange={e => setSearch(e.target.value)} />
      </div>

      <div className="people-table-wrap">
        <table className="people-table">
          <thead>
            <tr><th>User</th><th>Primary role</th><th>Onboarding access</th><th></th></tr>
          </thead>
          <tbody>
            {filtered.map(u => {
              const additional = u.additionalRoles || [];
              const hasOnboarding = u.role === 'super_admin' || u.role === 'onboarding' || additional.includes('onboarding');
              const canToggle = u.role !== 'super_admin' && u.role !== 'onboarding';
              return (
                <tr key={u.email}>
                  <td>
                    <strong>{u.name || '—'}</strong>
                    <div className="people-sub">{u.email}</div>
                  </td>
                  <td><span className="people-chip">{u.role}</span></td>
                  <td>
                    {hasOnboarding ? (
                      <span className="onboarding-badge is-ok">Access ✓</span>
                    ) : (
                      <span className="onboarding-badge is-info" style={{ background: 'var(--surface-sunken)', color: 'var(--text-muted)' }}>No access</span>
                    )}
                  </td>
                  <td>
                    {canToggle ? (
                      <button
                        type="button"
                        onClick={() => toggleOnboardingRole(u.email, additional.includes('onboarding'))}
                        disabled={busy === u.email}
                        style={{ padding: '5px 10px', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', background: 'var(--surface)', cursor: 'pointer', fontSize: 11, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      >
                        {additional.includes('onboarding') ? (<><UserMinus size={11} /> Revoke</>) : (<><UserPlus size={11} /> Grant</>)}
                      </button>
                    ) : (
                      <span className="people-sub">implicit</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
