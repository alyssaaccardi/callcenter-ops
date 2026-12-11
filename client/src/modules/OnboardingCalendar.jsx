import { useCallback, useEffect, useMemo, useState } from 'react';
import { Calendar as CalendarIcon, Video, Users, AlertTriangle, RefreshCw } from 'lucide-react';
import api from '../api';

const FILTERS = [
  { key: 'all',       label: 'All' },
  { key: 'interview', label: 'Interviews' },
  { key: 'training',  label: 'Trainings' },
];

function formatSlot(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(`${String(sqlDate).replace(' ', 'T')}Z`);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(d) + ' ET';
}

function formatDay(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(`${String(sqlDate).replace(' ', 'T')}Z`);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long', month: 'long', day: 'numeric',
  }).format(d);
}

export default function OnboardingCalendar() {
  const [health, setHealth] = useState(null);
  const [events, setEvents] = useState([]);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [healthRes, eventsRes] = await Promise.all([
        api.get('/api/onboarding/calendar/health'),
        api.get('/api/onboarding/calendar/events'),
      ]);
      setHealth(healthRes.data);
      setEvents(eventsRes.data.events || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load the onboarding calendar.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const filteredEvents = useMemo(() => (
    filter === 'all' ? events : events.filter(e => e.type === filter)
  ), [events, filter]);

  const grouped = useMemo(() => {
    const groups = new Map();
    for (const event of filteredEvents) {
      const day = formatDay(event.start_at);
      if (!groups.has(day)) groups.set(day, []);
      groups.get(day).push(event);
    }
    return Array.from(groups.entries());
  }, [filteredEvents]);

  const embedSrc = health?.calendarId
    ? `https://calendar.google.com/calendar/embed?src=${encodeURIComponent(health.calendarId)}&ctz=America%2FNew_York&mode=WEEK`
    : null;

  return (
    <div className="onboarding-calendar">
      {health && health.error && (
        <div className="onboarding-calendar-banner" role="alert">
          <AlertTriangle size={14} />
          <div>
            <strong>
              {!health.calendarId ? 'Calendar not configured'
                : !health.connected ? 'Calendar not connected'
                : !health.writerAccess ? 'Shared mailbox is missing write access'
                : 'Calendar check failed'}
            </strong>
            <div>{health.error}</div>
          </div>
        </div>
      )}
      {health && health.connected && health.writerAccess && (
        <div className="onboarding-calendar-ok" role="status">
          <span>✓ Connected to <strong>{health.calendarName || health.calendarId}</strong> as <code>{health.accessRole}</code></span>
        </div>
      )}

      <div className="onboarding-calendar-layout">
        <div className="onboarding-calendar-embed">
          {embedSrc ? (
            <iframe
              title="Onboarding calendar"
              src={embedSrc}
              frameBorder="0"
              scrolling="no"
            />
          ) : (
            <div className="onboarding-calendar-empty-embed">
              <CalendarIcon size={32} aria-hidden="true" />
              <p>Set <code>ONBOARDING_CALENDAR_ID</code> to embed the shared calendar here.</p>
            </div>
          )}
        </div>

        <aside className="onboarding-calendar-list">
          <header>
            <h2><CalendarIcon size={16} /> Upcoming</h2>
            <button type="button" onClick={load} disabled={loading} title="Refresh">
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
            </button>
          </header>

          <div className="onboarding-calendar-filter">
            {FILTERS.map(f => (
              <button
                type="button"
                key={f.key}
                className={filter === f.key ? 'active' : ''}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>

          {error && <div className="onboarding-error" role="alert">{error}</div>}

          {!loading && !grouped.length && (
            <p className="onboarding-muted">No upcoming onboarding events.</p>
          )}

          {grouped.map(([day, dayEvents]) => (
            <section key={day} className="onboarding-calendar-day">
              <h3>{day}</h3>
              {dayEvents.map(event => (
                <article
                  key={`${event.type}-${event.id}`}
                  className={`onboarding-calendar-event is-${event.type}`}
                >
                  <div className="onboarding-calendar-event-time">{formatSlot(event.start_at)}</div>
                  <div className="onboarding-calendar-event-summary">{event.summary}</div>
                  {event.type === 'interview' && (
                    <div className="onboarding-calendar-event-meta">
                      {event.interviewer_name && (
                        <span><Users size={11} /> {event.interviewer_name}</span>
                      )}
                      {event.meet_link && (
                        <a href={event.meet_link} target="_blank" rel="noreferrer">
                          <Video size={11} /> Meet
                        </a>
                      )}
                    </div>
                  )}
                  {event.type === 'training' && event.capacity != null && (
                    <div className="onboarding-calendar-event-meta">
                      <span>Capacity: {event.capacity}</span>
                    </div>
                  )}
                </article>
              ))}
            </section>
          ))}
        </aside>
      </div>
    </div>
  );
}
