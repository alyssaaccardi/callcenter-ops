import { useCallback, useEffect, useState } from 'react';
import {
  Headset, Users as UsersIcon, Video, Calendar as CalIcon, RefreshCw,
  AlertTriangle, Plus,
} from 'lucide-react';
import api from '../api';
import TrainingSessionPage from './TrainingSessionPage';

function fmtDate(sqlLike) {
  if (!sqlLike) return '—';
  return new Date(`${String(sqlLike).replace(' ', 'T')}Z`).toLocaleString('en-US', {
    timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }) + ' ET';
}

const DAY_LABELS = { 1: 'Training Day 1', 2: 'Training Day 2' };
const FILTER_OPTIONS = [
  { key: 'upcoming',  label: 'Upcoming' },
  { key: 'past',      label: 'Past' },
  { key: 'cancelled', label: 'Cancelled' },
];

export default function OnboardingTraining({ onOpenCandidate }) {
  const [filter, setFilter] = useState('upcoming');
  const [dayFilter, setDayFilter] = useState('all');
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = { track: 'US' };
      if (dayFilter !== 'all') params.day = Number(dayFilter);
      if (filter === 'upcoming') {
        params.from = new Date().toISOString().slice(0, 19).replace('T', ' ');
        params.status = 'scheduled';
      } else if (filter === 'past') {
        params.through = new Date().toISOString().slice(0, 19).replace('T', ' ');
        params.status = 'scheduled';
      } else if (filter === 'cancelled') {
        params.status = 'cancelled';
      }
      const { data } = await api.get('/api/onboarding/training/sessions', { params });
      setSessions(data.sessions || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load sessions.');
    } finally {
      setLoading(false);
    }
  }, [filter, dayFilter]);

  useEffect(() => { void load(); }, [load]);

  if (selectedSessionId) {
    return (
      <TrainingSessionPage
        sessionId={selectedSessionId}
        onClose={() => { setSelectedSessionId(null); void load(); }}
        onOpenCandidate={onOpenCandidate}
      />
    );
  }

  return (
    <div className="ot">
      <header className="ot-head">
        <div>
          <h2><Headset size={18} /> Training sessions</h2>
          <p className="ot-sub">Create sessions by dropping a candidate onto Training Day 1 or Day 2 on the board. Click a session below to manage its roster.</p>
        </div>
        <button type="button" onClick={load} disabled={loading} className="ot-refresh" title="Refresh">
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
        </button>
      </header>

      <div className="ot-filters">
        <div className="ot-filter-group">
          {FILTER_OPTIONS.map(opt => (
            <button
              key={opt.key}
              type="button"
              className={filter === opt.key ? 'is-active' : ''}
              onClick={() => setFilter(opt.key)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="ot-filter-group">
          <button type="button" className={dayFilter === 'all' ? 'is-active' : ''} onClick={() => setDayFilter('all')}>All days</button>
          <button type="button" className={dayFilter === '1'   ? 'is-active' : ''} onClick={() => setDayFilter('1')}>Day 1</button>
          <button type="button" className={dayFilter === '2'   ? 'is-active' : ''} onClick={() => setDayFilter('2')}>Day 2</button>
        </div>
      </div>

      {error && <div className="onboarding-error" role="alert"><AlertTriangle size={13} /> {error}</div>}

      {!loading && sessions.length === 0 && (
        <div className="ot-empty">
          <CalIcon size={32} />
          <p>No {filter} sessions{dayFilter !== 'all' ? ` for Day ${dayFilter}` : ''}.</p>
          <p className="ot-sub">Drop a candidate on Training Day 1 or Day 2 to create a session.</p>
        </div>
      )}

      <div className="ot-session-grid">
        {sessions.map(s => {
          const atCap = s.capacity && Number(s.enrolled_count) >= Number(s.capacity);
          return (
            <button
              key={s.id}
              type="button"
              className={`ot-session-card is-day${s.day} ${s.status === 'cancelled' ? 'is-cancelled' : ''}`}
              onClick={() => setSelectedSessionId(s.id)}
            >
              <div className="ot-session-day">{DAY_LABELS[s.day] || `Day ${s.day}`}</div>
              <div className="ot-session-title">{fmtDate(s.start_at)}</div>
              <div className="ot-session-meta">
                {s.trainer_name && <span><UsersIcon size={11} /> {s.trainer_name}</span>}
                <span className={atCap ? 'ot-session-cap is-full' : 'ot-session-cap'}>
                  {s.enrolled_count}{s.capacity ? `/${s.capacity}` : ''} enrolled
                </span>
                {s.meet_link && <span><Video size={11} /> Meet</span>}
              </div>
              {s.status === 'cancelled' && <span className="ot-session-cancelled">Cancelled</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
