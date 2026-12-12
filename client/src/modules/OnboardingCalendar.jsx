import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon, Video, Users, AlertTriangle, RefreshCw,
  ChevronLeft, ChevronRight,
} from 'lucide-react';
import api from '../api';

const FILTERS = [
  { key: 'all',       label: 'All' },
  { key: 'interview', label: 'Interviews' },
  { key: 'training',  label: 'Trainings' },
];

const TZ = 'America/New_York';
const DAY_START_HOUR = 8;  // 8 AM
const DAY_END_HOUR = 20;   // 8 PM
const SLOT_HEIGHT = 30;    // pixels per 30-min slot
const SLOTS_PER_HOUR = 2;
const TOTAL_SLOTS = (DAY_END_HOUR - DAY_START_HOUR) * SLOTS_PER_HOUR;

// ─── Date helpers (all operate in local time; UTC SQL strings are converted via toLocalDate) ──

function sqlToLocalDate(sqlLike) {
  if (!sqlLike) return null;
  return new Date(`${String(sqlLike).replace(' ', 'T')}Z`);
}

function startOfWeekLocal(date) {
  // Monday as the first day of the week
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function sameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear()
      && a.getMonth() === b.getMonth()
      && a.getDate() === b.getDate();
}

function fmtWeekday(date) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: TZ }).format(date);
}

function fmtDayNum(date) {
  return new Intl.DateTimeFormat('en-US', { day: 'numeric', timeZone: TZ }).format(date);
}

function fmtWeekRange(weekStart) {
  const weekEnd = addDays(weekStart, 6);
  const sameMonth = weekStart.getMonth() === weekEnd.getMonth();
  const m1 = new Intl.DateTimeFormat('en-US', { month: 'short' }).format(weekStart);
  const m2 = new Intl.DateTimeFormat('en-US', { month: 'short' }).format(weekEnd);
  const d1 = weekStart.getDate();
  const d2 = weekEnd.getDate();
  const y  = weekEnd.getFullYear();
  if (sameMonth) return `${m1} ${d1}–${d2}, ${y}`;
  return `${m1} ${d1} – ${m2} ${d2}, ${y}`;
}

function fmtHourLabel(hour) {
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h} ${ampm}`;
}

function fmtTime(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour: 'numeric', minute: '2-digit',
  }).format(date);
}

function fmtDayLong(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric',
  }).format(date);
}

// Position/size an event block within the day column.
// Returns null if the event is entirely outside the visible window.
function eventGeometry(event) {
  const start = sqlToLocalDate(event.start_at);
  const end = sqlToLocalDate(event.end_at) || new Date(start.getTime() + 30 * 60 * 1000);
  const dayStart = new Date(start);
  dayStart.setHours(DAY_START_HOUR, 0, 0, 0);
  const dayEnd = new Date(start);
  dayEnd.setHours(DAY_END_HOUR, 0, 0, 0);

  if (end <= dayStart || start >= dayEnd) return null;

  const clampedStart = start < dayStart ? dayStart : start;
  const clampedEnd   = end   > dayEnd   ? dayEnd   : end;

  const minutesFromStart = (clampedStart - dayStart) / 60000;
  const duration = Math.max(15, (clampedEnd - clampedStart) / 60000);
  const top = (minutesFromStart / 30) * SLOT_HEIGHT;
  const height = (duration / 30) * SLOT_HEIGHT;
  return { top, height };
}

// ─── Component ──────────────────────────────────────────────────────────────

export default function OnboardingCalendar() {
  const [health, setHealth] = useState(null);
  const [events, setEvents] = useState([]);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [weekStart, setWeekStart] = useState(() => startOfWeekLocal(new Date()));
  const [now, setNow] = useState(new Date());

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

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);

  const weekDays = useMemo(
    () => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)),
    [weekStart],
  );

  const filteredEvents = useMemo(() => (
    filter === 'all' ? events : events.filter(e => e.type === filter)
  ), [events, filter]);

  // Bucket events into day columns within the visible week
  const eventsByDay = useMemo(() => {
    const buckets = weekDays.map(() => []);
    for (const ev of filteredEvents) {
      const start = sqlToLocalDate(ev.start_at);
      if (!start) continue;
      const idx = weekDays.findIndex(d => sameLocalDay(d, start));
      if (idx >= 0) buckets[idx].push(ev);
    }
    return buckets;
  }, [filteredEvents, weekDays]);

  const upcoming = useMemo(() => (
    filteredEvents
      .filter(e => sqlToLocalDate(e.start_at) >= now)
      .slice(0, 12)
  ), [filteredEvents, now]);

  const todayIdx = weekDays.findIndex(d => sameLocalDay(d, now));
  const nowMinutes = (now.getHours() - DAY_START_HOUR) * 60 + now.getMinutes();
  const nowTop = (nowMinutes / 30) * SLOT_HEIGHT;
  const nowInVisibleRange = nowMinutes >= 0 && nowMinutes < (DAY_END_HOUR - DAY_START_HOUR) * 60;

  function goToday() { setWeekStart(startOfWeekLocal(new Date())); }
  function goPrev()  { setWeekStart(addDays(weekStart, -7)); }
  function goNext()  { setWeekStart(addDays(weekStart, 7)); }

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

      <div className="ocal-toolbar">
        <div className="ocal-toolbar-nav">
          <button type="button" onClick={goPrev} title="Previous week"><ChevronLeft size={14} /></button>
          <button type="button" onClick={goToday} className="ocal-today-btn">Today</button>
          <button type="button" onClick={goNext} title="Next week"><ChevronRight size={14} /></button>
          <h2 className="ocal-range">{fmtWeekRange(weekStart)}</h2>
        </div>
        <div className="ocal-toolbar-right">
          <div className="ocal-filter">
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
          <button type="button" className="ocal-refresh" onClick={load} disabled={loading} title="Refresh">
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {error && <div className="onboarding-error" role="alert">{error}</div>}

      <div className="onboarding-calendar-layout">
        <div className="ocal-grid-wrap">
          <div className="ocal-grid-head">
            <div className="ocal-gutter" />
            {weekDays.map((d, i) => (
              <div key={i} className={`ocal-day-head ${i === todayIdx ? 'is-today' : ''}`}>
                <div className="ocal-day-weekday">{fmtWeekday(d)}</div>
                <div className="ocal-day-num">{fmtDayNum(d)}</div>
              </div>
            ))}
          </div>

          <div className="ocal-grid-body" style={{ height: TOTAL_SLOTS * SLOT_HEIGHT }}>
            <div className="ocal-gutter ocal-time-gutter">
              {Array.from({ length: DAY_END_HOUR - DAY_START_HOUR }, (_, i) => (
                <div key={i} className="ocal-hour-label" style={{ height: SLOT_HEIGHT * SLOTS_PER_HOUR }}>
                  {fmtHourLabel(DAY_START_HOUR + i)}
                </div>
              ))}
            </div>

            {weekDays.map((d, dayIdx) => (
              <div key={dayIdx} className={`ocal-day-col ${dayIdx === todayIdx ? 'is-today' : ''}`}>
                {Array.from({ length: DAY_END_HOUR - DAY_START_HOUR }, (_, i) => (
                  <div key={i} className="ocal-hour-slot" style={{ height: SLOT_HEIGHT * SLOTS_PER_HOUR }} />
                ))}

                {dayIdx === todayIdx && nowInVisibleRange && (
                  <div className="ocal-now-line" style={{ top: nowTop }}>
                    <span className="ocal-now-dot" />
                  </div>
                )}

                {eventsByDay[dayIdx].map(ev => {
                  const geo = eventGeometry(ev);
                  if (!geo) return null;
                  return (
                    <div
                      key={`${ev.type}-${ev.id}`}
                      className={`ocal-event is-${ev.type}`}
                      style={{ top: geo.top, height: geo.height }}
                      title={ev.summary}
                    >
                      <div className="ocal-event-time">
                        {fmtTime(sqlToLocalDate(ev.start_at))}
                        {ev.end_at && ` – ${fmtTime(sqlToLocalDate(ev.end_at))}`}
                      </div>
                      <div className="ocal-event-title">{ev.summary}</div>
                      {ev.type === 'interview' && ev.interviewer_name && (
                        <div className="ocal-event-sub">{ev.interviewer_name}</div>
                      )}
                      {ev.meet_link && (
                        <a
                          href={ev.meet_link}
                          target="_blank"
                          rel="noreferrer"
                          className="ocal-event-join"
                          onClick={e => e.stopPropagation()}
                        >
                          <Video size={10} /> Join
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        <aside className="onboarding-calendar-list">
          <header>
            <h2><CalendarIcon size={16} /> Upcoming</h2>
          </header>
          {!loading && upcoming.length === 0 && (
            <p className="onboarding-muted">No upcoming onboarding events.</p>
          )}
          {upcoming.map(event => (
            <article
              key={`${event.type}-${event.id}`}
              className={`onboarding-calendar-event is-${event.type}`}
            >
              <div className="onboarding-calendar-event-time">
                {fmtDayLong(sqlToLocalDate(event.start_at))} · {fmtTime(sqlToLocalDate(event.start_at))}
              </div>
              <div className="onboarding-calendar-event-summary">{event.summary}</div>
              <div className="onboarding-calendar-event-meta">
                {event.interviewer_name && (
                  <span><Users size={11} /> {event.interviewer_name}</span>
                )}
                {event.type === 'training' && event.capacity != null && (
                  <span>Capacity: {event.capacity}</span>
                )}
                {event.meet_link && (
                  <a href={event.meet_link} target="_blank" rel="noreferrer">
                    <Video size={11} /> Meet
                  </a>
                )}
              </div>
            </article>
          ))}
        </aside>
      </div>
    </div>
  );
}
