import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Mail, FileText, Phone, Clock, Users, Video,
  RefreshCw, Download, UserPlus, Activity, Calendar as CalendarIcon,
  TrendingUp, Zap, ClipboardCheck,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { fmtRelative, fmtDayTime, fmtTime } from '../utils/dates';

const DEFAULT_WINDOW_DAYS = 30;
function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}
function todayIso() { return new Date().toISOString().slice(0, 10); }

const QUEUE_ICONS = {
  new_applications: ClipboardCheck,
  awaiting_reply:   Mail,
  new_resumes:      FileText,
  calls_due:        Phone,
  outcomes_needed:  Clock,
  app_missing:      FileText,
  attendance_today: Users,
  unmatched:        Mail,
};

const REPORTS = [
  { key: 'pipeline',     title: 'Pipeline snapshot',     Component: null },
  { key: 'funnel',       title: 'Funnel conversion',     Component: null },
  { key: 'volume',       title: 'Volume over time',      Component: null },
  { key: 'time-metrics', title: 'Time metrics',          Component: null },
  { key: 'sources',      title: 'Source performance',    Component: null },
  { key: 'team',         title: 'Team performance',      Component: null },
  { key: 'interviewers', title: 'Interviewer outcomes',  Component: null },
  { key: 'no-show',      title: 'No-show rates',         Component: null },
  { key: 'rejections',   title: 'Rejection reasons',     Component: null },
];

// ─── Small chart helpers ────────────────────────────────────────────────────

function BarList({ rows, labelKey, valueKey, color = 'var(--royal-600)' }) {
  const max = Math.max(1, ...rows.map(r => Number(r[valueKey]) || 0));
  return (
    <div className="hb-bars">
      {rows.length === 0 && <div className="hb-muted">No data</div>}
      {rows.map((r, i) => (
        <div key={i} className="hb-bar-row">
          <div className="hb-bar-label">{r[labelKey]}</div>
          <div className="hb-bar-track">
            <div className="hb-bar-fill" style={{ width: `${(r[valueKey] / max) * 100}%`, background: color }} />
          </div>
          <div className="hb-bar-value">{r[valueKey]}</div>
        </div>
      ))}
    </div>
  );
}

function SparkLine({ points, height = 60, color = 'var(--royal-600)' }) {
  if (!points.length) return <div className="hb-muted">No data</div>;
  const w = 320, h = height, pad = 8;
  const max = Math.max(1, ...points.map(p => p.value));
  const step = points.length > 1 ? (w - pad * 2) / (points.length - 1) : 0;
  const path = points.map((p, i) => {
    const x = pad + i * step;
    const y = h - pad - ((p.value / max) * (h - pad * 2));
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const area = `${path} L${(pad + (points.length - 1) * step).toFixed(1)},${h - pad} L${pad},${h - pad} Z`;
  return (
    <svg className="hb-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ width: '100%', height, display: 'block' }}>
      <path d={area} fill={color} opacity="0.12" />
      <path d={path} fill="none" stroke={color} strokeWidth="2" />
    </svg>
  );
}

// ─── Report renderers ──────────────────────────────────────────────────────

function PipelineSnapshot({ data }) {
  if (!data?.stages) return null;
  const sorted = [...data.stages].sort((a, b) => b.n - a.n);
  const total = sorted.reduce((s, r) => s + r.n, 0);
  return (
    <>
      <div className="hb-metric-big">{total}</div>
      <div className="hb-muted">total active</div>
      <BarList rows={sorted} labelKey="stage" valueKey="n" />
    </>
  );
}

function FunnelConversion({ data }) {
  if (!data) return null;
  const steps = [{ label: 'Applied', n: data.applied }];
  for (const s of data.stages || []) steps.push({ label: s, n: data.reached[s] });
  return (
    <div className="hb-funnel">
      {steps.map((step, i) => {
        const prev = i > 0 ? steps[i - 1].n : null;
        const pct = prev && prev > 0 ? Math.round((step.n / prev) * 100) : null;
        return (
          <div key={step.label} className="hb-funnel-step">
            <div>
              <div className="hb-funnel-label">{step.label}</div>
              {pct != null && <div className="hb-muted" style={{ fontSize: 11 }}>{pct}% from prev</div>}
            </div>
            <div className="hb-funnel-count">{step.n || 0}</div>
          </div>
        );
      })}
    </div>
  );
}

function VolumeChart({ data }) {
  if (!data) return null;
  const newPoints = (data.newPerDay || []).map(r => ({ label: r.day, value: r.n }));
  const hirePoints = (data.hiresPerWeek || []).map(r => ({ label: r.week, value: r.n }));
  return (
    <>
      <div className="hb-chart-label">New candidates per day</div>
      <SparkLine points={newPoints} color="var(--royal-600)" />
      <div className="hb-chart-label" style={{ marginTop: 10 }}>Hires per week</div>
      <SparkLine points={hirePoints} color="var(--ok-800, #0a5d2a)" />
    </>
  );
}

function TimeMetrics({ data }) {
  if (!data) return null;
  const a = data.median_app_to_interview;
  const h = data.median_interview_to_hire;
  return (
    <div className="hb-metrics-grid">
      <div className="hb-metric-tile">
        <div className="hb-metric-label">Applied → Interview</div>
        <div className="hb-metric-big">{a != null ? a.toFixed(1) : '—'}</div>
        <div className="hb-muted">median days (n={data.sample_sizes.app_to_interview})</div>
      </div>
      <div className="hb-metric-tile">
        <div className="hb-metric-label">Interview → Hire</div>
        <div className="hb-metric-big">{h != null ? h.toFixed(1) : '—'}</div>
        <div className="hb-muted">median days (n={data.sample_sizes.interview_to_hire})</div>
      </div>
    </div>
  );
}

function SourcePerformance({ data }) {
  if (!data?.sources) return null;
  return (
    <table className="hb-table">
      <thead><tr><th>Source</th><th>Applicants</th><th>Interviewed</th><th>Hired</th><th>Hire %</th></tr></thead>
      <tbody>
        {data.sources.length === 0 && <tr><td colSpan={5} className="hb-muted" style={{ textAlign: 'center' }}>No data</td></tr>}
        {data.sources.map(r => (
          <tr key={r.source}>
            <td><strong>{r.source}</strong></td>
            <td>{r.applicants}</td>
            <td>{r.interviewed}</td>
            <td>{r.hired}</td>
            <td><strong>{r.hire_rate_pct}%</strong></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TeamPerformance({ data }) {
  if (!data?.team) return null;
  return (
    <table className="hb-table">
      <thead><tr><th>User</th><th>Resumes</th><th>Calls</th><th>Interviews set</th><th>Emails</th></tr></thead>
      <tbody>
        {data.team.length === 0 && <tr><td colSpan={5} className="hb-muted" style={{ textAlign: 'center' }}>No data</td></tr>}
        {data.team.map(r => (
          <tr key={r.user}>
            <td><strong>{r.user?.split('@')[0]}</strong></td>
            <td>{r.resumes_reviewed}</td>
            <td>{r.calls_logged}</td>
            <td>{r.interviews_set}</td>
            <td>{r.emails_sent}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function InterviewerOutcomes({ data }) {
  if (!data?.interviewers) return null;
  return (
    <table className="hb-table">
      <thead><tr><th>Interviewer</th><th>Interviews</th><th>Passed</th><th>Not a fit</th><th>No-show</th><th>Pass %</th></tr></thead>
      <tbody>
        {data.interviewers.length === 0 && <tr><td colSpan={6} className="hb-muted" style={{ textAlign: 'center' }}>No data</td></tr>}
        {data.interviewers.map(r => {
          const rate = r.interviews ? Math.round((r.passed / r.interviews) * 100) : 0;
          return (
            <tr key={r.name}>
              <td><strong>{r.name}</strong></td>
              <td>{r.interviews}</td>
              <td>{r.passed}</td>
              <td>{r.not_a_fit}</td>
              <td>{r.no_shows}</td>
              <td><strong>{rate}%</strong></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function NoShowRates({ data }) {
  if (!data) return null;
  const iv = data.interviews || { total: 0, no_shows: 0 };
  const tr = data.trainings || { total: 0, no_shows: 0 };
  const ivRate = iv.total ? Math.round((iv.no_shows / iv.total) * 100) : 0;
  const trRate = tr.total ? Math.round((tr.no_shows / tr.total) * 100) : 0;
  return (
    <div className="hb-metrics-grid">
      <div className="hb-metric-tile">
        <div className="hb-metric-label">Interview no-show</div>
        <div className="hb-metric-big">{ivRate}%</div>
        <div className="hb-muted">{iv.no_shows} / {iv.total}</div>
      </div>
      <div className="hb-metric-tile">
        <div className="hb-metric-label">Training no-show</div>
        <div className="hb-metric-big">{trRate}%</div>
        <div className="hb-muted">{tr.no_shows} / {tr.total}</div>
      </div>
    </div>
  );
}

function RejectionReasons({ data }) {
  if (!data?.reasons) return null;
  return <BarList rows={data.reasons} labelKey="reason" valueKey="n" color="var(--crit-700)" />;
}

const REPORT_RENDERERS = {
  pipeline: PipelineSnapshot,
  funnel: FunnelConversion,
  volume: VolumeChart,
  'time-metrics': TimeMetrics,
  sources: SourcePerformance,
  team: TeamPerformance,
  interviewers: InterviewerOutcomes,
  'no-show': NoShowRates,
  rejections: RejectionReasons,
};

// ─── Main component ────────────────────────────────────────────────────────

export default function OnboardingHome({ onOpenCandidate, onNavigate }) {
  const { user } = useAuth();
  const [trackId, setTrackId] = useState('all');
  const [dateFrom, setDateFrom] = useState(isoDaysAgo(DEFAULT_WINDOW_DAYS));
  const [dateTo, setDateTo] = useState(todayIso());
  const [owner, setOwner] = useState('all');
  const [alerts, setAlerts] = useState(null);
  const [queue, setQueue] = useState(null);
  const [today, setToday] = useState(null);
  const [reports, setReports] = useState({});
  const [reportsLoading, setReportsLoading] = useState(false);
  const [lastRefresh, setLastRefresh] = useState(null);
  const streamRef = useRef(null);

  const params = useMemo(() => ({
    trackId: trackId === 'all' ? undefined : trackId,
    dateFrom, dateTo,
  }), [trackId, dateFrom, dateTo]);

  const loadLight = useCallback(async () => {
    try {
      const [a, q, t] = await Promise.all([
        api.get('/api/onboarding/home/alerts', { params: { trackId: params.trackId } }),
        api.get('/api/onboarding/home/action-queue', { params: { trackId: params.trackId, owner } }),
        api.get('/api/onboarding/home/today', { params: { trackId: params.trackId } }),
      ]);
      setAlerts(a.data);
      setQueue(q.data);
      setToday(t.data);
      setLastRefresh(new Date());
    } catch (err) {
      console.warn('[home] loadLight failed:', err?.response?.data?.error || err?.message);
    }
  }, [params.trackId, owner]);

  const loadReports = useCallback(async () => {
    setReportsLoading(true);
    try {
      const pairs = await Promise.all(
        REPORTS.map(r =>
          api.get(`/api/onboarding/home/reports/${r.key}`, { params })
            .then(res => [r.key, res.data])
            .catch(err => [r.key, { error: err?.response?.data?.error || err?.message }])
        )
      );
      setReports(Object.fromEntries(pairs));
    } finally {
      setReportsLoading(false);
    }
  }, [params]);

  useEffect(() => { void loadLight(); }, [loadLight]);
  useEffect(() => { void loadReports(); }, [loadReports]);

  // Live refresh via SSE for the alerts + queue + today sections
  useEffect(() => {
    const stream = new EventSource('/api/onboarding/stream', { withCredentials: true });
    streamRef.current = stream;
    stream.onmessage = () => { void loadLight(); };
    stream.onerror = () => {};
    return () => stream.close();
  }, [loadLight]);

  async function claim(candidateId) {
    try {
      await api.post(`/api/onboarding/candidates/${candidateId}/claim`);
      await loadLight();
    } catch (err) { console.warn('[home] claim failed', err); }
  }

  function exportCsv(reportKey) {
    const qs = new URLSearchParams();
    if (params.trackId) qs.set('trackId', params.trackId);
    if (params.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params.dateTo) qs.set('dateTo', params.dateTo);
    window.location.href = `/api/onboarding/home/reports/${reportKey}/export.csv?${qs.toString()}`;
  }

  function handleQueueItemClick(groupType, item) {
    if (item.candidate_id) onOpenCandidate?.(item.candidate_id);
    else if (item.id) onOpenCandidate?.(item.id);
    else if (groupType === 'unmatched' || groupType === 'awaiting_reply') onNavigate?.('inbox');
    else if (groupType === 'attendance_today') onNavigate?.('training');
  }

  const queueTotal = queue
    ? Object.values(queue).reduce((s, g) => s + (g.items?.length || 0), 0)
    : 0;

  return (
    <div className="hb">
      {/* Toolbar */}
      <div className="hb-toolbar">
        <div className="hb-toolbar-group">
          <label>Track
            <select value={trackId} onChange={e => setTrackId(e.target.value)}>
              <option value="all">All tracks</option>
              <option value="US">US</option>
              <option value="TeamB">Team B</option>
            </select>
          </label>
          <label>From
            <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
          </label>
          <label>To
            <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} />
          </label>
        </div>
        <div className="hb-toolbar-group">
          <button type="button" onClick={() => { void loadLight(); void loadReports(); }}>
            <RefreshCw size={12} className={reportsLoading ? 'spin' : ''} /> Refresh
          </button>
          {lastRefresh && (
            <span className="hb-muted">updated {fmtRelative(lastRefresh.toISOString())}</span>
          )}
        </div>
      </div>

      {/* Alerts bar */}
      {alerts?.alerts?.length > 0 && (
        <div className="hb-alerts">
          {alerts.alerts.map(a => (
            <div key={a.key} className={`hb-alert is-${a.kind}`}>
              <AlertTriangle size={14} />
              <div>
                <strong>{a.title}</strong>
                {a.detail && <div className="hb-muted">{a.detail}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="hb-grid">
        {/* ─── LEFT: What needs doing ─── */}
        <section className="hb-section">
          <header className="hb-section-head">
            <div>
              <h2>Needs attention</h2>
              <div className="hb-muted">{queueTotal} items</div>
            </div>
            <div className="hb-owner-filter">
              {['all', 'mine', 'unassigned'].map(f => (
                <button
                  key={f}
                  type="button"
                  className={owner === f ? 'is-active' : ''}
                  onClick={() => setOwner(f)}
                >
                  {f === 'all' ? 'All' : f === 'mine' ? 'Mine' : 'Unassigned'}
                </button>
              ))}
            </div>
          </header>

          {queue && Object.entries(queue).map(([key, group]) => {
            const Icon = QUEUE_ICONS[key] || Users;
            if (!group.items?.length) return null;
            return (
              <div key={key} className="hb-queue-group">
                <div className="hb-queue-head">
                  <Icon size={13} /> {group.title}
                  <span className="hb-queue-count">{group.items.length}</span>
                </div>
                <div className="hb-queue-items">
                  {group.items.slice(0, 8).map((item, i) => (
                    <button
                      key={i}
                      type="button"
                      className="hb-queue-item"
                      onClick={() => handleQueueItemClick(key, item)}
                    >
                      <div className="hb-queue-item-main">
                        <strong>
                          {item.candidate_name || item.name || item.subject || item.from_address || '—'}
                          {key === 'new_applications' && item.knockout_count > 0 && (
                            <span className="onboarding-badge is-crit" style={{ marginLeft: 6 }}>
                              ⚠ {item.knockout_count} flag{item.knockout_count === 1 ? '' : 's'}
                            </span>
                          )}
                        </strong>
                        <span className="hb-queue-item-meta">
                          {item.last_message_at && fmtRelative(item.last_message_at)}
                          {item.start_at && ` · ${fmtDayTime(item.start_at)}`}
                          {item.last_attempt && ` · last call ${fmtRelative(item.last_attempt)}`}
                          {item.submitted_at && `submitted ${fmtRelative(item.submitted_at)}`}
                          {item.created_at && !item.last_message_at && !item.start_at && !item.submitted_at && fmtRelative(item.created_at)}
                        </span>
                      </div>
                      {(item.candidate_id || (key === 'new_applications' && item.id)) && owner !== 'mine' && (
                        <button
                          type="button"
                          className="hb-claim-btn"
                          onClick={e => { e.stopPropagation(); claim(item.candidate_id || item.id); }}
                          title="Claim as mine"
                        >
                          <UserPlus size={11} /> Claim
                        </button>
                      )}
                    </button>
                  ))}
                  {group.items.length > 8 && (
                    <div className="hb-queue-more">+{group.items.length - 8} more</div>
                  )}
                </div>
              </div>
            );
          })}

          {queue && queueTotal === 0 && (
            <div className="hb-queue-empty">
              <CheckCircle2 size={24} />
              <p>All caught up.</p>
            </div>
          )}
        </section>

        {/* ─── RIGHT: Today ─── */}
        <section className="hb-section">
          <header className="hb-section-head">
            <h2>Today</h2>
            <span className="hb-muted">{new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</span>
          </header>

          <div className="hb-today-block">
            <div className="hb-queue-head"><CalendarIcon size={13} /> Interviews</div>
            {today?.interviews?.length === 0 && <div className="hb-muted">None scheduled.</div>}
            {today?.interviews?.map(iv => (
              <div key={iv.id} className="hb-today-item">
                <div>
                  <strong onClick={() => onOpenCandidate?.(iv.candidate_id)} style={{ cursor: 'pointer' }}>
                    {iv.candidate_name}
                  </strong>
                  <div className="hb-muted">{fmtTime(iv.start_at)} · {iv.interviewer_name}</div>
                </div>
                {iv.meet_link && (
                  <a href={iv.meet_link} target="_blank" rel="noreferrer" className="hb-join-btn">
                    <Video size={11} /> Join
                  </a>
                )}
              </div>
            ))}
          </div>

          <div className="hb-today-block">
            <div className="hb-queue-head"><Users size={13} /> Training sessions</div>
            {today?.trainings?.length === 0 && <div className="hb-muted">None.</div>}
            {today?.trainings?.map(ts => (
              <div key={ts.id} className="hb-today-item">
                <div>
                  <strong>{ts.title}</strong>
                  <div className="hb-muted">{fmtTime(ts.start_at)} · {ts.trainer_name} · {ts.enrolled_count}/{ts.capacity || '∞'}</div>
                </div>
                {ts.meet_link && (
                  <a href={ts.meet_link} target="_blank" rel="noreferrer" className="hb-join-btn">
                    <Video size={11} /> Join
                  </a>
                )}
              </div>
            ))}
          </div>

          <div className="hb-today-block">
            <div className="hb-queue-head"><Activity size={13} /> Team activity</div>
            <div className="hb-activity-feed">
              {today?.activity?.slice(0, 15).map(a => (
                <div key={a.id} className="hb-activity-row">
                  <span className="hb-muted">{fmtRelative(a.created_at)}</span>
                  <span><strong>{a.user?.split('@')[0] || a.user}</strong> {describeAction(a.action, a.payload)}</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Reports grid */}
      <header className="hb-section-head" style={{ marginTop: 28 }}>
        <div>
          <h2><TrendingUp size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />How are we doing</h2>
          <div className="hb-muted">{dateFrom} to {dateTo}{trackId !== 'all' ? ` · ${trackId}` : ''}</div>
        </div>
      </header>

      <div className="hb-reports-grid">
        {REPORTS.map(({ key, title }) => {
          const data = reports[key];
          const R = REPORT_RENDERERS[key];
          return (
            <div key={key} className="hb-report-card">
              <header className="hb-report-head">
                <strong>{title}</strong>
                <button type="button" className="hb-icon-btn" onClick={() => exportCsv(key)} title="Export CSV">
                  <Download size={12} />
                </button>
              </header>
              {!data && <div className="hb-muted">Loading…</div>}
              {data?.error && <div className="hb-muted hb-err">Report failed: {data.error}</div>}
              {data && !data.error && R && <R data={data} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function describeAction(action, payload = {}) {
  const name = payload?.name || '';
  switch (action) {
    case 'candidate_created':        return `added ${name}`;
    case 'candidate_from_inbox':     return `created ${name} from inbox`;
    case 'stage_changed':            return `moved ${name} to ${payload.to}`;
    case 'interview_scheduled':      return `scheduled interview for ${name}`;
    case 'interview_rescheduled':    return `rescheduled interview for ${name}`;
    case 'interview_cancelled':      return `cancelled interview for ${name}`;
    case 'interview_outcome_recorded': return `recorded ${payload.outcome} for ${name}`;
    case 'call_attempt_logged':      return `logged call for ${name} (${payload.outcome})`;
    case 'followup_sent':            return `sent follow-up to ${name}`;
    case 'application_submitted':    return `application received from ${name}`;
    case 'training_enrolled':        return payload.candidate_name
                                            ? `enrolled ${payload.candidate_name} in training`
                                            : `enrolled in ${payload.session_title}`;
    case 'training_outcome':         return `recorded ${payload.outcome} for ${name}`;
    case 'candidate_claimed':        return `claimed ${name}`;
    case 'candidate_released':       return `released ${name}`;
    case 'note_added':               return `added a note to ${name}`;
    case 'gmail_reply_sent':         return `replied to ${payload.subject || name || 'a thread'}`;
    case 'trigger_sent':             return `sent ${payload.template_key || 'email'} to ${name}`;
    default:                         return action.replace(/_/g, ' ');
  }
}
