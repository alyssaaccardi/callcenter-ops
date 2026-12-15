import { useCallback, useEffect, useMemo, useState } from 'react';
import { Users, Search, Download, Filter, RefreshCw } from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';

const LIFECYCLE_COLORS = {
  candidate: '#6b7280',
  hired:     '#0a5d2a',
  active:    '#0369a1',
  separated: '#991b1b',
};

const STAGES = [
  'New', 'Call for Interview', 'Interview Set', 'Interview Passed', 'Potential Hire',
  'Training Scheduled', 'Training Completed', 'Hired',
  'No-Show', 'Unresponsive', 'Withdrawn', 'Rejected',
];

export default function OnboardingPeople({ onOpenCandidate }) {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'super_admin'
    || (user?.additionalRoles || []).includes('super_admin');

  const [boardMeta, setBoardMeta] = useState({ tracks: [], positions: [] });
  const [people, setPeople] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filters, setFilters] = useState({
    q: '',
    lifecycle_status: '',
    stage: '',
    track_id: '',
    position_id: '',
    rehire_eligible: '',
    date_from: '',
    date_to: '',
  });

  const loadMeta = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding');
      setBoardMeta({ tracks: data.tracks || [], positions: data.positions || [] });
    } catch (_) {}
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = Object.fromEntries(
        Object.entries(filters).filter(([_, v]) => v !== '' && v !== null)
      );
      const { data } = await api.get('/api/onboarding/people', { params });
      setPeople(data.people || []);
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load people.');
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => { void loadMeta(); }, [loadMeta]);
  useEffect(() => {
    const t = setTimeout(() => { void load(); }, 220);
    return () => clearTimeout(t);
  }, [load]);

  function setFilter(key, value) {
    setFilters(f => ({ ...f, [key]: value }));
  }

  function resetFilters() {
    setFilters({
      q: '', lifecycle_status: '', stage: '', track_id: '',
      position_id: '', rehire_eligible: '', date_from: '', date_to: '',
    });
  }

  function exportCsv() {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v !== '' && v != null) params.set(k, v);
    }
    window.location.href = `/api/onboarding/people/export.csv?${params.toString()}`;
  }

  const filteredPositions = useMemo(
    () => boardMeta.positions.filter(p => !filters.track_id || String(p.track_id) === filters.track_id),
    [boardMeta.positions, filters.track_id],
  );

  const activeFilterCount = Object.values(filters).filter(v => v !== '' && v !== null).length;

  return (
    <div className="people">
      <div className="people-toolbar">
        <div className="people-search">
          <Search size={14} />
          <input
            placeholder="Search name, email, or phone"
            value={filters.q}
            onChange={e => setFilter('q', e.target.value)}
          />
        </div>
        <button type="button" onClick={load} title="Refresh"><RefreshCw size={13} className={loading ? 'spin' : ''} /></button>
        {isSuperAdmin && (
          <button type="button" className="people-export" onClick={exportCsv}>
            <Download size={13} /> CSV
          </button>
        )}
      </div>

      <div className="people-filters">
        <select value={filters.lifecycle_status} onChange={e => setFilter('lifecycle_status', e.target.value)}>
          <option value="">Any lifecycle</option>
          <option value="candidate">Candidate</option>
          <option value="hired">Hired</option>
          <option value="active">Active</option>
          <option value="separated">Separated</option>
        </select>
        <select value={filters.stage} onChange={e => setFilter('stage', e.target.value)}>
          <option value="">Any stage</option>
          {STAGES.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={filters.track_id} onChange={e => setFilter('track_id', e.target.value)}>
          <option value="">Any track</option>
          {boardMeta.tracks.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <select value={filters.position_id} onChange={e => setFilter('position_id', e.target.value)} disabled={!boardMeta.positions.length}>
          <option value="">Any position</option>
          {filteredPositions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={filters.rehire_eligible} onChange={e => setFilter('rehire_eligible', e.target.value)}>
          <option value="">Any rehire status</option>
          <option value="yes">Rehire: yes</option>
          <option value="no">Rehire: no</option>
          <option value="review">Rehire: review</option>
        </select>
        <input type="date" value={filters.date_from} onChange={e => setFilter('date_from', e.target.value)} title="Applied from" />
        <input type="date" value={filters.date_to} onChange={e => setFilter('date_to', e.target.value)} title="Applied to" />
        {activeFilterCount > 1 && (
          <button type="button" className="people-reset" onClick={resetFilters}>Clear</button>
        )}
      </div>

      {error && <div className="onboarding-error">{error}</div>}

      <div className="people-count">
        <Users size={13} /> {people.length} {people.length === 1 ? 'person' : 'people'}{activeFilterCount > 0 ? ' matching filters' : ''}
      </div>

      <div className="people-table-wrap">
        <table className="people-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Track / Position</th>
              <th>Stage</th>
              <th>Lifecycle</th>
              <th>Source</th>
              <th>Applied</th>
              <th>Last activity</th>
              <th>Reason</th>
              <th>Rehire</th>
            </tr>
          </thead>
          <tbody>
            {people.length === 0 && !loading && (
              <tr><td colSpan={9} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 36 }}>No people match.</td></tr>
            )}
            {people.map(p => {
              const reason = p.rejection_reason || p.separation_type || '';
              return (
                <tr
                  key={p.id}
                  onClick={() => onOpenCandidate?.(p.id)}
                  className="people-row"
                >
                  <td>
                    <strong>{p.name}</strong>
                    <div className="people-sub">{p.email || '—'}</div>
                  </td>
                  <td>
                    {p.track}
                    <div className="people-sub">{p.position}</div>
                  </td>
                  <td><span className="people-chip">{p.stage}</span></td>
                  <td>
                    <span className="people-lifecycle" style={{ color: LIFECYCLE_COLORS[p.lifecycle_status] || 'var(--text)' }}>
                      {p.lifecycle_status}
                    </span>
                  </td>
                  <td className="people-sub">{p.source || '—'}</td>
                  <td className="people-sub">{p.created_at?.slice(0, 10) || '—'}</td>
                  <td className="people-sub">{p.last_activity?.slice(0, 10) || '—'}</td>
                  <td className="people-sub">{reason || '—'}</td>
                  <td className="people-sub">{p.rehire_eligible || '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
