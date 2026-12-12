// "How are we doing?" tab — the 9 pipeline reports that used to live
// inside OnboardingHome. Split out so recruiters can glance at metrics
// without wading through the action queue, and so the action view stays
// focused on what's due today.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { TrendingUp, Download, RefreshCw } from 'lucide-react';
import api from '../api';
import { fmtRelative } from '../utils/dates';

const DEFAULT_WINDOW_DAYS = 30;
function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}
function todayIso() { return new Date().toISOString().slice(0, 10); }

const REPORTS = [
  { key: 'pipeline',     title: 'Pipeline snapshot' },
  { key: 'funnel',       title: 'Funnel conversion' },
  { key: 'volume',       title: 'Volume over time' },
  { key: 'time-metrics', title: 'Time metrics' },
  { key: 'sources',      title: 'Source performance' },
  { key: 'team',         title: 'Team performance' },
  { key: 'interviewers', title: 'Interviewer outcomes' },
  { key: 'no-show',      title: 'No-show rates' },
  { key: 'rejections',   title: 'Rejection reasons' },
];

// ─── Inline chart helpers (mirror the ones inside OnboardingHome) ─────────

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

// ─── Report renderers ─────────────────────────────────────────────────────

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

export default function OnboardingReports() {
  const [trackId, setTrackId] = useState('all');
  const [dateFrom, setDateFrom] = useState(isoDaysAgo(DEFAULT_WINDOW_DAYS));
  const [dateTo, setDateTo] = useState(todayIso());
  const [reports, setReports] = useState({});
  const [loading, setLoading] = useState(false);
  const [lastRefresh, setLastRefresh] = useState(null);

  const params = useMemo(() => ({
    trackId: trackId === 'all' ? undefined : trackId,
    dateFrom, dateTo,
  }), [trackId, dateFrom, dateTo]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const pairs = await Promise.all(
        REPORTS.map(async r => [r.key, (await api.get(`/api/onboarding/home/reports/${r.key}`, { params })).data]),
      );
      setReports(Object.fromEntries(pairs));
      setLastRefresh(new Date());
    } catch (_) { /* silent per-report, UI shows loading */ }
    finally { setLoading(false); }
  }, [params]);

  useEffect(() => { void load(); }, [load]);

  function exportCsv(reportKey) {
    const qs = new URLSearchParams();
    if (params.trackId) qs.set('trackId', params.trackId);
    if (params.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params.dateTo)   qs.set('dateTo',   params.dateTo);
    window.location.href = `/api/onboarding/home/reports/${reportKey}/export.csv?${qs.toString()}`;
  }

  return (
    <div className="hb">
      <div className="hb-toolbar">
        <div className="hb-toolbar-group">
          <label>Track
            <select value={trackId} onChange={e => setTrackId(e.target.value)}>
              <option value="all">All tracks</option>
              <option value="US">US</option>
            </select>
          </label>
          <label>From<input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
          <label>To<input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
        </div>
        <div className="hb-toolbar-group">
          <button type="button" onClick={load} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> Refresh
          </button>
          {lastRefresh && (
            <span className="hb-muted">updated {fmtRelative(lastRefresh.toISOString())}</span>
          )}
        </div>
      </div>

      <header className="hb-section-head">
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
