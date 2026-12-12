// Onboarding Home page: alerts, action queue, today's view, reports.
// Heavy queries are cached in-process for 5 minutes keyed by filter args.

const { db } = require('../db');
const gmail = require('./gmail');
const backup = require('./backup');
const templates = require('../templates');

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();

function cacheKey(name, args) {
  return `${name}:${JSON.stringify(args || {})}`;
}
function cached(name, args, fn) {
  const key = cacheKey(name, args);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = fn();
  cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}
function invalidate() { cache.clear(); }

// ─── Utility ──────────────────────────────────────────────────────────────

function trackFilter(trackId) {
  if (trackId == null || trackId === '' || String(trackId).toLowerCase() === 'all') {
    return { clause: '', params: [] };
  }
  if (Number.isInteger(Number(trackId))) {
    return { clause: ' AND c.track_id = ? ', params: [Number(trackId)] };
  }
  // String name match (US / TeamB)
  return { clause: ' AND t.name = ? ', params: [String(trackId)] };
}

function dateFromParam(iso, fallback) {
  const d = iso ? new Date(iso) : fallback;
  if (!d || isNaN(d)) return fallback;
  return d;
}

function windowDays(dateFrom, dateTo) {
  const now = new Date();
  const to = dateFromParam(dateTo, now);
  const from = dateFromParam(dateFrom, new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000));
  return {
    from: from.toISOString().slice(0, 19).replace('T', ' '),
    to:   to.toISOString().slice(0, 19).replace('T', ' '),
  };
}

// ─── Alerts ───────────────────────────────────────────────────────────────

function getAlerts({ trackId } = {}) {
  const alerts = [];

  const status = gmail.getConnectionStatus();
  if (!status.connected) {
    alerts.push({ kind: 'err',  key: 'mailbox_disconnected', title: 'Shared mailbox not connected',
      detail: 'The recruiting inbox is not linked; email features are offline.' });
  } else if (status.healthy === false) {
    alerts.push({ kind: 'err',  key: 'mailbox_unhealthy', title: 'Mailbox sync failed authentication',
      detail: status.lastSyncError || 'Reconnect the shared mailbox.' });
  } else if (status.lastSyncAt) {
    const ageMin = Math.round((Date.now() - new Date(`${status.lastSyncAt.replace(' ', 'T')}Z`).getTime()) / 60000);
    if (ageMin > 10) {
      alerts.push({ kind: 'warn', key: 'sync_stale', title: 'Mailbox sync is stale',
        detail: `Last sync ${ageMin} minutes ago.` });
    }
  }

  const lastBackup = backup.recent(1)[0];
  if (lastBackup && lastBackup.status === 'failed') {
    alerts.push({ kind: 'err', key: 'backup_failed', title: 'Nightly backup failed',
      detail: lastBackup.error || 'Check iDrive e2 credentials.' });
  }

  try {
    const sample = templates.sampleMergeContext();
    const badTemplates = [];
    for (const row of templates.listTemplates({})) {
      const subject = templates.render(row.subject, sample);
      const body    = templates.render(row.body_html || row.body, sample);
      const missing = [...new Set([
        ...templates.findMissingPlaceholders(subject),
        ...templates.findMissingPlaceholders(body),
      ])];
      if (missing.length) badTemplates.push({ key: row.key, missing });
    }
    if (badTemplates.length) {
      alerts.push({ kind: 'warn', key: 'template_errors', title: 'Templates have unresolved merge fields',
        detail: badTemplates.map(t => `${t.key}: ${t.missing.join(', ')}`).join(' · ') });
    }
  } catch (_) {}

  // Stuck candidates per stage
  const thresholds = (() => {
    try { return JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'stuck_thresholds_json'").get()?.value || '{}'); }
    catch { return {}; }
  })();
  const { clause, params } = trackFilter(trackId);
  for (const [stage, days] of Object.entries(thresholds)) {
    const row = db.prepare(`
      SELECT COUNT(*) AS n
      FROM candidates c
      JOIN tracks t ON t.id = c.track_id
      WHERE c.merged_into_candidate_id IS NULL
        AND c.stage = ?
        AND c.updated_at <= datetime('now', '-${Number(days)} days')
        ${clause}
    `).get(stage, ...params);
    if (row.n > 0) {
      alerts.push({
        kind: 'warn', key: `stuck_${stage.replace(/\s+/g, '_').toLowerCase()}`,
        title: `${row.n} candidate${row.n === 1 ? '' : 's'} stuck in ${stage}`,
        detail: `No stage change for over ${days} day${days === 1 ? '' : 's'}.`,
      });
    }
  }
  return { alerts, generatedAt: new Date().toISOString() };
}

// ─── Action queue ─────────────────────────────────────────────────────────

function getActionQueue({ trackId, me, ownerFilter } = {}) {
  const { clause, params } = trackFilter(trackId);
  const ownerWhere = ownerFilter === 'mine' ? ` AND c.owner_user = ? ` :
                     ownerFilter === 'unassigned' ? ` AND c.owner_user IS NULL ` : '';
  const ownerParams = ownerFilter === 'mine' && me ? [me] : [];

  // 1. Emails awaiting reply (oldest first)
  const awaitingReply = db.prepare(`
    SELECT t.thread_id, t.subject, t.from_address, t.last_message_at, c.id AS candidate_id, c.name AS candidate_name
    FROM email_threads t
    LEFT JOIN candidates c ON c.id = t.candidate_id
    LEFT JOIN tracks tr    ON tr.id = c.track_id
    WHERE t.needs_reply = 1 AND t.candidate_id IS NOT NULL
      ${clause.replace(/\bc\./g, 'c.')} ${ownerWhere}
    ORDER BY t.last_message_at ASC
    LIMIT 25
  `).all(...params, ...ownerParams);

  // 2. New resumes to review (stage='New' with resume on file)
  const newResumes = db.prepare(`
    SELECT c.id, c.name, c.email, c.resume_s3_key, c.created_at
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.stage = 'New' AND c.merged_into_candidate_id IS NULL AND c.resume_s3_key IS NOT NULL
      ${clause} ${ownerWhere}
    ORDER BY c.created_at ASC LIMIT 25
  `).all(...params, ...ownerParams);

  // 3. Calls due: Call for Interview + no attempt in last 24h
  const callsDue = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone, c.created_at,
      (SELECT MAX(created_at) FROM call_attempts WHERE candidate_id = c.id) AS last_attempt
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.stage = 'Call for Interview' AND c.merged_into_candidate_id IS NULL
      AND (
        (SELECT MAX(created_at) FROM call_attempts WHERE candidate_id = c.id) IS NULL
        OR (SELECT MAX(created_at) FROM call_attempts WHERE candidate_id = c.id) < datetime('now', '-24 hours')
      )
      ${clause} ${ownerWhere}
    ORDER BY c.created_at ASC LIMIT 25
  `).all(...params, ...ownerParams);

  // 4. Interviews needing an outcome (past start + no outcome)
  const outcomesNeeded = db.prepare(`
    SELECT i.id AS interview_id, i.start_at, i.end_at, i.interviewer_name,
           c.id AS candidate_id, c.name AS candidate_name
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE i.status = 'scheduled' AND i.outcome IS NULL
      AND datetime(i.end_at) < datetime('now', '-10 minutes')
      AND c.merged_into_candidate_id IS NULL
      ${clause} ${ownerWhere}
    ORDER BY i.start_at ASC LIMIT 25
  `).all(...params, ...ownerParams);

  // 5. Interviews in next 48h with application missing
  const appMissing = db.prepare(`
    SELECT i.id AS interview_id, i.start_at, c.id AS candidate_id, c.name AS candidate_name, c.application_status
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE i.status = 'scheduled'
      AND datetime(i.start_at) > datetime('now')
      AND datetime(i.start_at) <= datetime('now', '+48 hours')
      AND (c.application_status IS NULL OR c.application_status != 'submitted')
      AND c.merged_into_candidate_id IS NULL
      ${clause} ${ownerWhere}
    ORDER BY i.start_at ASC LIMIT 25
  `).all(...params, ...ownerParams);

  // 6. Trainees needing attendance for today
  const todayTraining = db.prepare(`
    SELECT ts.id AS session_id, ts.title, ts.start_at, ts.num_days,
      ct.candidate_id, c.name AS candidate_name, ct.attendance_json
    FROM training_sessions ts
    JOIN candidate_training ct ON ct.training_session_id = ts.id
    JOIN candidates c ON c.id = ct.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE ts.status = 'scheduled' AND ct.status = 'enrolled'
      AND date(ts.start_at) <= date('now')
      AND date(ts.start_at, '+' || (ts.num_days - 1) || ' days') >= date('now')
      AND c.merged_into_candidate_id IS NULL
      ${clause} ${ownerWhere}
    LIMIT 50
  `).all(...params, ...ownerParams);
  const attendanceToday = todayTraining.filter(row => {
    try {
      const start = new Date(`${row.start_at.replace(' ', 'T')}Z`);
      const today = new Date();
      const dayIdx = Math.floor((today.setHours(0,0,0,0) - start.setHours(0,0,0,0)) / 86_400_000);
      if (dayIdx < 0 || dayIdx >= row.num_days) return false;
      const att = JSON.parse(row.attendance_json || '[]');
      return !att[dayIdx];
    } catch { return false; }
  });

  // 7. Unmatched emails (needs attention regardless of owner)
  const unmatched = db.prepare(`
    SELECT thread_id, subject, from_address, last_message_at
    FROM email_threads
    WHERE candidate_id IS NULL AND labels_json LIKE '%INBOX%'
    ORDER BY last_message_at DESC LIMIT 25
  `).all();

  // 8. New applications to review: submitted in last 7 days, still at stage=New
  const newApplications = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone, c.stage, c.owner_user,
           c.knockout_flags_json, s.submitted_at
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    JOIN application_submissions s ON s.candidate_id = c.id
    WHERE c.application_status = 'submitted'
      AND c.stage = 'New'
      AND c.merged_into_candidate_id IS NULL
      AND datetime(s.submitted_at) >= datetime('now', '-7 days')
      ${clause} ${ownerWhere}
    GROUP BY c.id
    ORDER BY s.submitted_at DESC LIMIT 25
  `).all(...params, ...ownerParams).map(row => {
    let knockoutCount = 0;
    try { knockoutCount = (JSON.parse(row.knockout_flags_json || '[]') || []).length; } catch (_) {}
    return { ...row, knockout_count: knockoutCount };
  });

  return {
    new_applications: { title: 'New applications to review',   items: newApplications, type: 'new_applications' },
    awaiting_reply:   { title: 'Emails awaiting reply',       items: awaitingReply, type: 'awaiting_reply' },
    new_resumes:      { title: 'New resumes to review',        items: newResumes, type: 'new_resumes' },
    calls_due:        { title: 'Calls due (no attempt 24h+)',  items: callsDue, type: 'calls_due' },
    outcomes_needed:  { title: 'Interviews needing an outcome', items: outcomesNeeded, type: 'outcomes_needed' },
    app_missing:      { title: 'Interviews in next 48h missing an application', items: appMissing, type: 'app_missing' },
    attendance_today: { title: `Attendance to mark today`,     items: attendanceToday, type: 'attendance_today' },
    unmatched:        { title: 'Unmatched inbox threads',      items: unmatched, type: 'unmatched' },
  };
}

// ─── Today ────────────────────────────────────────────────────────────────

function getToday({ trackId } = {}) {
  const { clause, params } = trackFilter(trackId);
  const interviews = db.prepare(`
    SELECT i.id, i.start_at, i.end_at, i.meet_link, i.interviewer_name, i.status, i.outcome,
           c.id AS candidate_id, c.name AS candidate_name, c.email AS candidate_email
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE i.status = 'scheduled'
      AND date(i.start_at) = date('now')
      ${clause}
    ORDER BY i.start_at ASC
  `).all(...params);

  const trainings = db.prepare(`
    SELECT ts.id, ts.title, ts.start_at, ts.num_days, ts.meet_link, ts.trainer_name, ts.capacity,
      (SELECT COUNT(*) FROM candidate_training ct WHERE ct.training_session_id = ts.id AND ct.status != 'moved') AS enrolled_count
    FROM training_sessions ts
    WHERE ts.status = 'scheduled'
      AND date(ts.start_at) <= date('now')
      AND date(ts.start_at, '+' || (ts.num_days - 1) || ' days') >= date('now')
    ORDER BY ts.start_at ASC
  `).all();

  const activity = db.prepare(`
    SELECT id, user, action, target_type, target_id, payload_json, created_at
    FROM activity_log
    ORDER BY id DESC LIMIT 50
  `).all().map(r => ({ ...r, payload: JSON.parse(r.payload_json || '{}') }));

  return { interviews, trainings, activity };
}

// ─── Reports ──────────────────────────────────────────────────────────────

function pipelineSnapshot({ trackId } = {}) {
  const { clause, params } = trackFilter(trackId);
  const rows = db.prepare(`
    SELECT c.stage, COUNT(*) AS n
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.merged_into_candidate_id IS NULL
    ${clause}
    GROUP BY c.stage
  `).all(...params);
  return { stages: rows };
}

function funnel({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const applied = db.prepare(`
    SELECT COUNT(*) AS n FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.created_at BETWEEN ? AND ? AND c.merged_into_candidate_id IS NULL
    ${clause}
  `).get(win.from, win.to, ...params).n;
  const stages = ['Call for Interview', 'Interview Set', 'Interview Passed', 'Training Scheduled', 'Training Completed', 'Hired'];
  const reached = {};
  for (const stage of stages) {
    reached[stage] = db.prepare(`
      SELECT COUNT(DISTINCT sh.candidate_id) AS n
      FROM stage_history sh
      JOIN candidates c ON c.id = sh.candidate_id
      JOIN tracks t ON t.id = c.track_id
      WHERE sh.to_stage = ?
        AND sh.created_at BETWEEN ? AND ?
        AND c.merged_into_candidate_id IS NULL
      ${clause}
    `).get(stage, win.from, win.to, ...params).n;
  }
  return { applied, reached, stages };
}

function volumeOverTime({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const newPerDay = db.prepare(`
    SELECT date(c.created_at) AS day, COUNT(*) AS n
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.created_at BETWEEN ? AND ? AND c.merged_into_candidate_id IS NULL
    ${clause}
    GROUP BY day ORDER BY day ASC
  `).all(win.from, win.to, ...params);
  const hiresPerWeek = db.prepare(`
    SELECT strftime('%Y-%W', sh.created_at) AS week, COUNT(DISTINCT sh.candidate_id) AS n
    FROM stage_history sh
    JOIN candidates c ON c.id = sh.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE sh.to_stage = 'Hired'
      AND sh.created_at BETWEEN ? AND ?
      AND c.merged_into_candidate_id IS NULL
    ${clause}
    GROUP BY week ORDER BY week ASC
  `).all(win.from, win.to, ...params);
  return { newPerDay, hiresPerWeek };
}

function timeMetrics({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const appToInterview = db.prepare(`
    SELECT (julianday(iv.start_at) - julianday(c.created_at)) AS days
    FROM candidates c
    JOIN interviews iv ON iv.candidate_id = c.id
    JOIN tracks t ON t.id = c.track_id
    WHERE iv.start_at BETWEEN ? AND ?
    ${clause}
  `).all(win.from, win.to, ...params).map(r => r.days).filter(n => n >= 0);

  const interviewToHire = db.prepare(`
    SELECT (julianday(sh.created_at) - julianday(iv.start_at)) AS days
    FROM candidates c
    JOIN interviews iv ON iv.candidate_id = c.id
    JOIN stage_history sh ON sh.candidate_id = c.id AND sh.to_stage = 'Hired'
    JOIN tracks t ON t.id = c.track_id
    WHERE sh.created_at BETWEEN ? AND ?
    ${clause}
  `).all(win.from, win.to, ...params).map(r => r.days).filter(n => n >= 0);

  function median(arr) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
  }
  return {
    median_app_to_interview: median(appToInterview),
    median_interview_to_hire: median(interviewToHire),
    sample_sizes: { app_to_interview: appToInterview.length, interview_to_hire: interviewToHire.length },
  };
}

function noShowRates({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const interviews = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN outcome = 'no_show' THEN 1 ELSE 0 END) AS no_shows
    FROM interviews iv
    JOIN candidates c ON c.id = iv.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE iv.outcome_at BETWEEN ? AND ?
    ${clause}
  `).get(win.from, win.to, ...params);
  const trainings = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN ct.status = 'no_show' THEN 1 ELSE 0 END) AS no_shows
    FROM candidate_training ct
    JOIN candidates c ON c.id = ct.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE ct.outcome_at BETWEEN ? AND ?
    ${clause}
  `).get(win.from, win.to, ...params);
  return { interviews, trainings };
}

function rejectionReasons({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const rows = db.prepare(`
    SELECT c.rejection_reason AS reason, COUNT(*) AS n
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.stage = 'Rejected'
      AND c.updated_at BETWEEN ? AND ?
      AND c.rejection_reason IS NOT NULL
    ${clause}
    GROUP BY c.rejection_reason ORDER BY n DESC
  `).all(win.from, win.to, ...params);
  return { reasons: rows };
}

function sourcePerformance({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const rows = db.prepare(`
    SELECT COALESCE(c.source, 'unknown') AS source,
      COUNT(*) AS applicants,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM interviews iv WHERE iv.candidate_id = c.id) THEN 1 ELSE 0 END) AS interviewed,
      SUM(CASE WHEN c.stage = 'Hired' OR c.lifecycle_status IN ('hired','active','separated') THEN 1 ELSE 0 END) AS hired
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    WHERE c.created_at BETWEEN ? AND ?
      AND c.merged_into_candidate_id IS NULL
    ${clause}
    GROUP BY source ORDER BY applicants DESC
  `).all(win.from, win.to, ...params);
  return { sources: rows.map(r => ({ ...r, hire_rate_pct: r.applicants ? Math.round((r.hired / r.applicants) * 100) : 0 })) };
}

function teamPerformance({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  // Track filter applied at the candidate level after join; keep SQL simple
  const rows = db.prepare(`
    SELECT
      a.user,
      COUNT(DISTINCT CASE WHEN a.action = 'stage_changed' AND json_extract(a.payload_json,'$.from') = 'New' THEN a.target_id END) AS resumes_reviewed,
      COUNT(CASE WHEN a.action = 'call_attempt_logged' THEN 1 END) AS calls_logged,
      COUNT(CASE WHEN a.action = 'interview_scheduled' THEN 1 END) AS interviews_set,
      COUNT(CASE WHEN a.action IN ('gmail_reply_sent', 'trigger_sent', 'followup_sent', 'template_test_sent') THEN 1 END) AS emails_sent
    FROM activity_log a
    WHERE a.created_at BETWEEN ? AND ?
      AND a.user NOT IN ('system', 'candidate', 'system@onboarding', 'Unknown user')
    GROUP BY a.user
    ORDER BY (resumes_reviewed + calls_logged + interviews_set + emails_sent) DESC
  `).all(win.from, win.to);
  return { team: rows };
}

function interviewerOutcomes({ trackId, dateFrom, dateTo } = {}) {
  const win = windowDays(dateFrom, dateTo);
  const { clause, params } = trackFilter(trackId);
  const rows = db.prepare(`
    SELECT iv.interviewer_name AS name,
      COUNT(*) AS interviews,
      SUM(CASE WHEN iv.outcome = 'passed' THEN 1 ELSE 0 END) AS passed,
      SUM(CASE WHEN iv.outcome = 'no_show' THEN 1 ELSE 0 END) AS no_shows,
      SUM(CASE WHEN iv.outcome = 'not_a_fit' THEN 1 ELSE 0 END) AS not_a_fit
    FROM interviews iv
    JOIN candidates c ON c.id = iv.candidate_id
    JOIN tracks t ON t.id = c.track_id
    WHERE iv.outcome IS NOT NULL
      AND iv.outcome_at BETWEEN ? AND ?
      AND iv.interviewer_name IS NOT NULL
    ${clause}
    GROUP BY iv.interviewer_name
    ORDER BY interviews DESC
  `).all(win.from, win.to, ...params);
  return { interviewers: rows };
}

// ─── Public API ───────────────────────────────────────────────────────────

const REPORTS = {
  pipeline:         (opts) => cached('pipeline',     opts, () => pipelineSnapshot(opts)),
  funnel:           (opts) => cached('funnel',       opts, () => funnel(opts)),
  volume:           (opts) => cached('volume',       opts, () => volumeOverTime(opts)),
  'time-metrics':   (opts) => cached('time',         opts, () => timeMetrics(opts)),
  'no-show':        (opts) => cached('noShow',       opts, () => noShowRates(opts)),
  rejections:       (opts) => cached('rejections',   opts, () => rejectionReasons(opts)),
  sources:          (opts) => cached('sources',      opts, () => sourcePerformance(opts)),
  team:             (opts) => cached('team',         opts, () => teamPerformance(opts)),
  interviewers:     (opts) => cached('interviewers', opts, () => interviewerOutcomes(opts)),
};

module.exports = {
  getAlerts,
  getActionQueue,
  getToday,
  REPORTS,
  invalidate,
};
