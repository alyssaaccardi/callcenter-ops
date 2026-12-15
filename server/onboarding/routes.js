const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const templates = require('./templates');
const google = require('./services/google');
const gmail = require('./services/gmail');
const emailParser = require('./services/email-parser');
const resumeStorage = require('./services/resume-storage');
const reminders = require('./services/reminders');
const backup = require('./services/backup');
const applicationForm = require('./application-form');
const preflight = require('./services/preflight');
const home = require('./services/home');
const compose = require('./email/compose');
const icsLib = require('./email/ics');
const pipelineStages = require('./services/pipeline-stages');

const router = express.Router();
// Stage keys come from the pipeline_stages table. This fallback array is only
// used for sanity checks before the DB has booted (shouldn't happen in prod).
const STAGE_FALLBACK = [
  'New', 'Call for Interview', 'Interview Set', 'Interview Passed', 'Potential Hire',
  'Training Day 1', 'Training Day 2', 'Passed Training',
  'Hired', 'No-Show', 'Unresponsive', 'Withdrawn', 'Rejected',
];
function isValidStage(key) {
  try {
    const row = db.prepare('SELECT 1 FROM pipeline_stages WHERE key = ? AND active = 1 LIMIT 1').get(key);
    if (row) return true;
  } catch (_) {}
  return STAGE_FALLBACK.includes(key);
}
const TRAINING_STAGES = new Set(['Training Day 1', 'Training Day 2', 'Passed Training']);
const LIFECYCLE_STATUSES = ['candidate', 'hired', 'active', 'separated'];
const SEPARATION_TYPES = ['voluntary', 'involuntary', 'no-call-no-show', 'failed training', 'other'];
const REHIRE_OPTIONS = ['yes', 'no', 'review'];
const REJECTION_REASONS = [
  'Failed interview',
  'Failed training',
  'Failed QC',
  'Not qualified',
  'Salary mismatch',
  'Schedule conflict',
  'Lost contact',
  'Withdrew',
  'Duplicate',
  'Other',
];
const ONBOARDING_USER_ROLES = new Set(['super_admin', 'onboarding']);
const USERS_FILE = path.join(__dirname, '..', '..', 'users.json');
const APPLICATION_BASE_URL = process.env.ONBOARDING_APP_BASE_URL || 'https://ops.answeringlegal.com';
const clients = new Set();

templates.seedDefaults();
applicationForm.seedDefault();

// Start the Gmail sync loop. It no-ops on each tick until the mailbox is
// connected + config is complete.
gmail.startSyncLoop({
  onChange: () => broadcast({ type: 'refresh' }),
});
// Reminder dispatcher — interview 24h/1h, training 24h, application nudge.
reminders.start();
// Nightly SQLite backup to iDrive e2.
backup.start({ gmail });

function actor(req) {
  return req.user?.email || req.user?.name || 'Unknown user';
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[+\d().\-\s]{7,30}$/;
function isValidEmail(v)     { return !v || EMAIL_PATTERN.test(String(v).trim()); }
function isValidPhone(v)     { return !v || PHONE_PATTERN.test(String(v).trim()); }

function isSuperAdmin(req) {
  if (!req.user) return false;
  const roles = [req.user.role, ...(req.user.additionalRoles || [])].filter(Boolean);
  return roles.includes('super_admin');
}

function requireSuperAdmin(req, res, next) {
  if (!isSuperAdmin(req)) return res.status(403).json({ error: 'Super admin required' });
  next();
}

function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch (_) {
    return {};
  }
}

function listInterviewers() {
  const users = loadUsers();
  const result = [];
  for (const [email, info] of Object.entries(users)) {
    const roles = new Set([info.role, ...(info.additionalRoles || [])].filter(Boolean));
    if ([...roles].some(r => ONBOARDING_USER_ROLES.has(r))) {
      result.push({ email, name: info.name || email, role: info.role });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function recordActivity(user, action, targetType, targetId, payload = {}) {
  db.prepare(`
    INSERT INTO activity_log (user, action, target_type, target_id, payload_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(user, action, targetType, String(targetId), JSON.stringify(payload));
}

function broadcast(payload) {
  const message = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) {
    try {
      client.write(message);
    } catch (error) {
      clients.delete(client);
    }
  }
}

function toSqlDate(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function sqlDateToDate(value) {
  // Stored as 'YYYY-MM-DD HH:MM:SS' UTC
  return new Date(`${String(value).replace(' ', 'T')}Z`);
}

function fetchCandidate(id) {
  return db.prepare(`
    SELECT c.*, t.name AS track, t.key AS track_key,
           p.name AS position, p.key AS position_key
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    JOIN positions p ON p.id = c.position_id
    WHERE c.id = ?
  `).get(id);
}

function fetchActiveInterview(candidateId) {
  return db.prepare(`
    SELECT * FROM interviews
    WHERE candidate_id = ? AND status = 'scheduled'
    ORDER BY id DESC LIMIT 1
  `).get(candidateId);
}

function getBoard() {
  const candidates = db.prepare(`
    SELECT c.*, t.name AS track, t.key AS track_key,
           p.name AS position, p.key AS position_key
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    JOIN positions p ON p.id = c.position_id
    WHERE c.merged_into_candidate_id IS NULL
    ORDER BY c.created_at DESC, c.id DESC
  `).all();

  const interviewRows = db.prepare(`
    SELECT * FROM interviews WHERE status = 'scheduled'
  `).all();
  const interviewsByCandidate = Object.create(null);
  for (const iv of interviewRows) interviewsByCandidate[iv.candidate_id] = iv;
  for (const c of candidates) c.interview = interviewsByCandidate[c.id] || null;

  // Call attempts + needs_reply roll-ups
  const callAttemptStats = db.prepare(`
    SELECT candidate_id, COUNT(*) AS attempts, MAX(created_at) AS last_attempt
    FROM call_attempts
    GROUP BY candidate_id
  `).all();
  const callStatsByCandidate = Object.create(null);
  for (const row of callAttemptStats) callStatsByCandidate[row.candidate_id] = row;

  const threadBadges = db.prepare(`
    SELECT candidate_id, SUM(unread) AS unread_count,
           SUM(CASE WHEN needs_reply = 1 THEN 1 ELSE 0 END) AS needs_reply_count
    FROM email_threads
    WHERE candidate_id IS NOT NULL
    GROUP BY candidate_id
  `).all();
  const badgesByCandidate = Object.create(null);
  for (const row of threadBadges) badgesByCandidate[row.candidate_id] = row;

  // Failed-call counts for the follow-up prompt
  const failedCallStats = db.prepare(`
    SELECT candidate_id, COUNT(*) AS failed_attempts
    FROM call_attempts
    WHERE outcome IN (${FAILED_CALL_OUTCOMES.map(() => '?').join(',')})
    GROUP BY candidate_id
  `).all(...FAILED_CALL_OUTCOMES);
  const failedByCandidate = Object.create(null);
  for (const row of failedCallStats) failedByCandidate[row.candidate_id] = row.failed_attempts;

  // Interview checklist status per candidate — used for the kanban badge and
  // the soft gate warning when moving a candidate out of Interview Set.
  const checklistStats = db.prepare(`
    SELECT candidate_id,
           COUNT(*) AS total,
           SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed
    FROM interview_checklists
    GROUP BY candidate_id
  `).all();
  const checklistByCandidate = Object.create(null);
  for (const row of checklistStats) checklistByCandidate[row.candidate_id] = row;

  for (const c of candidates) {
    const stats = callStatsByCandidate[c.id];
    c.call_attempt_count = stats?.attempts || 0;
    c.last_call_attempt  = stats?.last_attempt || null;
    c.failed_call_count  = failedByCandidate[c.id] || 0;
    c.needs_followup     = c.stage === 'Call for Interview'
                        && c.failed_call_count >= FOLLOWUP_ATTEMPT_THRESHOLD
                        && !c.followup_sent_at
                        ? 1 : 0;
    const badges = badgesByCandidate[c.id];
    c.unread_count = badges?.unread_count || 0;
    c.needs_reply_count = badges?.needs_reply_count || 0;
    const ck = checklistByCandidate[c.id];
    c.interview_checklist_count = ck?.total || 0;
    c.interview_checklist_completed_count = ck?.completed || 0;
  }

  const tracks = db.prepare('SELECT id, key, name FROM tracks WHERE active = 1 ORDER BY name').all();
  const positions = db.prepare(`
    SELECT id, track_id, key, name FROM positions WHERE active = 1 ORDER BY name
  `).all();
  const activity = db.prepare(`
    SELECT id, user, action, target_type, target_id, payload_json, created_at
    FROM activity_log ORDER BY id DESC LIMIT 30
  `).all().map(row => ({ ...row, payload: JSON.parse(row.payload_json) }));

  // Pipeline stages come from the config table. We return both the full
  // objects (label, color, modal, template) and a flat key list for callers
  // that still only need names.
  const stageRows = pipelineStages.listStages({ activeOnly: true });
  const stages = stageRows.map(s => s.key);
  return { candidates, tracks, positions, stages, stageConfig: stageRows, activity };
}

router.get('/', (req, res) => {
  res.json(getBoard());
});

router.get('/interviewers', (req, res) => {
  res.json({ interviewers: listInterviewers() });
});

router.get('/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`);
  clients.add(res);

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(':heartbeat\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
});

// ─── Candidate notes ────────────────────────────────────────────────────────

router.get('/candidates/:id/notes', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const notes = db.prepare(`
    SELECT id, user, body, created_at FROM notes
    WHERE candidate_id = ?
    ORDER BY id DESC
  `).all(candidateId);
  res.json({ notes });
});

router.post('/candidates/:id/notes', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Note body required' });
  if (body.length > 5000) return res.status(400).json({ error: 'Note too long (5000 character max)' });
  const candidate = db.prepare('SELECT name FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  try {
    const row = db.prepare(`
      INSERT INTO notes (candidate_id, user, body) VALUES (?, ?, ?) RETURNING id, created_at
    `).get(candidateId, actor(req), body);
    recordActivity(actor(req), 'note_added', 'candidate', candidateId, {
      name: candidate.name, note_id: row.id,
    });
    broadcast({ type: 'refresh' });
    res.status(201).json({ id: row.id, created_at: row.created_at });
  } catch (error) {
    console.error('[onboarding] note create failed:', error.message);
    res.status(500).json({ error: 'Could not save note.' });
  }
});

router.delete('/candidates/:id/notes/:noteId', (req, res) => {
  const candidateId = Number(req.params.id);
  const noteId = Number(req.params.noteId);
  const note = db.prepare('SELECT * FROM notes WHERE id = ? AND candidate_id = ?').get(noteId, candidateId);
  if (!note) return res.status(404).json({ error: 'Note not found' });
  const me = actor(req);
  if (note.user !== me && !isSuperAdmin(req)) {
    return res.status(403).json({ error: 'Only the author or a super admin can delete this note.' });
  }
  db.prepare('DELETE FROM notes WHERE id = ?').run(noteId);
  recordActivity(me, 'note_deleted', 'candidate', candidateId, { note_id: noteId });
  broadcast({ type: 'refresh' });
  res.json({ ok: true });
});

// ── Interview checklists ───────────────────────────────────────────────────
// One per interview attempt, not per candidate. Admin creates a new one each
// time the candidate interviews so reschedules keep separate history.
router.get('/candidates/:id/interview-checklists', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const rows = db.prepare(`
    SELECT id, candidate_id, answers_json, created_by, created_at,
           updated_by, updated_at, completed_at
    FROM interview_checklists
    WHERE candidate_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(candidateId).map(r => ({
    ...r,
    answers: (() => { try { return JSON.parse(r.answers_json || '{}'); } catch (_) { return {}; } })(),
    answers_json: undefined,
  }));
  res.json({ checklists: rows });
});

router.post('/candidates/:id/interview-checklists', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = db.prepare('SELECT id FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  const me = actor(req);
  const info = db.prepare(`
    INSERT INTO interview_checklists (candidate_id, answers_json, created_by, updated_by)
    VALUES (?, '{}', ?, ?)
  `).run(candidateId, me, me);
  recordActivity(me, 'interview_checklist_created', 'candidate', candidateId, { checklist_id: info.lastInsertRowid });
  broadcast({ type: 'refresh' });
  const row = db.prepare('SELECT id, candidate_id, answers_json, created_by, created_at, updated_by, updated_at, completed_at FROM interview_checklists WHERE id = ?').get(info.lastInsertRowid);
  res.json({ checklist: { ...row, answers: {}, answers_json: undefined } });
});

router.patch('/interview-checklists/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid checklist id' });
  const existing = db.prepare('SELECT * FROM interview_checklists WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Checklist not found' });
  const me = actor(req);
  const answers = req.body?.answers;
  if (!answers || typeof answers !== 'object') return res.status(400).json({ error: 'answers object required' });
  // Size guard: 14 checklist items * (bool+note) + 12 questions can't reasonably exceed ~16 KB.
  const json = JSON.stringify(answers);
  if (json.length > 64 * 1024) return res.status(400).json({ error: 'Payload too large' });
  db.prepare(`
    UPDATE interview_checklists
    SET answers_json = ?, updated_by = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(json, me, id);
  recordActivity(me, 'interview_checklist_updated', 'candidate', existing.candidate_id, { checklist_id: id });
  const row = db.prepare('SELECT id, candidate_id, answers_json, created_by, created_at, updated_by, updated_at, completed_at FROM interview_checklists WHERE id = ?').get(id);
  res.json({ checklist: { ...row, answers: JSON.parse(row.answers_json || '{}'), answers_json: undefined } });
});

router.post('/interview-checklists/:id/complete', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid checklist id' });
  const existing = db.prepare('SELECT * FROM interview_checklists WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Checklist not found' });
  const me = actor(req);
  db.prepare(`
    UPDATE interview_checklists
    SET completed_at = datetime('now'), updated_by = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(me, id);
  recordActivity(me, 'interview_checklist_completed', 'candidate', existing.candidate_id, { checklist_id: id });
  broadcast({ type: 'refresh' });
  res.json({ ok: true });
});

router.delete('/interview-checklists/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid checklist id' });
  const existing = db.prepare('SELECT * FROM interview_checklists WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Checklist not found' });
  const me = actor(req);
  if (existing.created_by !== me && !isSuperAdmin(req)) {
    return res.status(403).json({ error: 'Only the author or a super admin can delete this checklist.' });
  }
  db.prepare('DELETE FROM interview_checklists WHERE id = ?').run(id);
  recordActivity(me, 'interview_checklist_deleted', 'candidate', existing.candidate_id, { checklist_id: id });
  broadcast({ type: 'refresh' });
  res.json({ ok: true });
});

router.get('/candidates/:id', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId) || candidateId < 1) {
    return res.status(400).json({ error: 'Invalid candidate id' });
  }
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const activeInterview = fetchActiveInterview(candidateId);
  const allInterviews = db.prepare(`
    SELECT id, calendar_event_id, meet_link, start_at, end_at,
           interviewer_name, interviewer_email, notes,
           outcome, outcome_notes, outcome_at, status, created_at
    FROM interviews WHERE candidate_id = ? ORDER BY start_at DESC
  `).all(candidateId);
  const stageHistory = db.prepare(`
    SELECT id, from_stage, to_stage, changed_by, created_at
    FROM stage_history WHERE candidate_id = ? ORDER BY id DESC
  `).all(candidateId);
  const threads = db.prepare(`
    SELECT thread_id, subject, snippet, from_address, last_message_at,
           unread, message_count, needs_reply
    FROM email_threads
    WHERE candidate_id = ?
    ORDER BY last_message_at DESC
  `).all(candidateId);
  const activity = db.prepare(`
    SELECT id, user, action, target_type, target_id, payload_json, created_at
    FROM activity_log
    WHERE target_type = 'candidate' AND target_id = ?
    ORDER BY id DESC LIMIT 50
  `).all(String(candidateId)).map(row => ({ ...row, payload: JSON.parse(row.payload_json) }));

  res.json({
    candidate,
    interview: activeInterview,
    interviews: allInterviews,
    stageHistory,
    threads,
    activity,
  });
});

router.patch('/candidates/:id', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const { name, email, phone, trackId, positionId } = req.body || {};
  if (typeof email === 'string' && email.trim() && !isValidEmail(email)) {
    return res.status(400).json({ error: 'Invalid email format', field: 'email' });
  }
  if (typeof phone === 'string' && phone.trim() && !isValidPhone(phone)) {
    return res.status(400).json({ error: 'Invalid phone format', field: 'phone' });
  }
  const fields = [];
  const values = [];
  if (typeof name === 'string' && name.trim()) { fields.push('name = ?'); values.push(name.trim()); }
  if (typeof email === 'string') { fields.push('email = ?'); values.push(email.trim().toLowerCase()); }
  if (typeof phone === 'string') { fields.push('phone = ?'); values.push(phone.trim()); }
  if (Number.isInteger(Number(trackId))) { fields.push('track_id = ?'); values.push(Number(trackId)); }
  if (Number.isInteger(Number(positionId))) { fields.push('position_id = ?'); values.push(Number(positionId)); }
  if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });

  fields.push("updated_at = datetime('now')");
  values.push(candidateId);
  try {
    db.prepare(`UPDATE candidates SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    recordActivity(actor(req), 'candidate_edited', 'candidate', candidateId, { name: candidate.name });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] candidate update failed:', error.message);
    res.status(500).json({ error: 'Could not update candidate.' });
  }
});

router.post('/candidates/:id/merge-into', async (req, res) => {
  const sourceId = Number(req.params.id);
  const targetId = Number(req.body?.targetId);
  if (!Number.isInteger(sourceId) || !Number.isInteger(targetId) || sourceId === targetId) {
    return res.status(400).json({ error: 'Source and target candidate ids must differ.' });
  }
  const source = db.prepare('SELECT * FROM candidates WHERE id = ?').get(sourceId);
  const target = db.prepare('SELECT * FROM candidates WHERE id = ?').get(targetId);
  if (!source || !target) return res.status(404).json({ error: 'Candidate not found' });

  const user = actor(req);
  try {
    const tx = db.transaction(() => {
      // Reassign all email threads
      db.prepare('UPDATE email_threads SET candidate_id = ? WHERE candidate_id = ?').run(targetId, sourceId);
      // Reassign interviews (they stay under the target)
      db.prepare('UPDATE interviews SET candidate_id = ? WHERE candidate_id = ?').run(targetId, sourceId);
      // Promote resume if target lacks one
      if (!target.resume_s3_key && source.resume_s3_key) {
        db.prepare('UPDATE candidates SET resume_s3_key = ? WHERE id = ?').run(source.resume_s3_key, targetId);
      }
      // Copy stage history (prefixed) into target so the audit trail stays
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by, created_at)
        SELECT ?, from_stage, to_stage, 'merged:' || changed_by, created_at
        FROM stage_history WHERE candidate_id = ?
      `).run(targetId, sourceId);
      // Soft-delete source: mark as merged_into and move to Withdrawn so the card leaves the active board
      db.prepare(`
        UPDATE candidates SET merged_into_candidate_id = ?, stage = 'Withdrawn',
          updated_at = datetime('now')
        WHERE id = ?
      `).run(targetId, sourceId);
      recordActivity(user, 'candidate_merged', 'candidate', targetId, {
        from: { id: sourceId, name: source.name },
        into: { id: targetId, name: target.name },
      });
    });
    tx();
    broadcast({ type: 'refresh' });
    res.json({ ok: true, mergedInto: targetId });
  } catch (error) {
    console.error('[onboarding] merge failed:', error.message);
    res.status(500).json({ error: 'Merge failed.' });
  }
});

function buildPeopleQuery(filters) {
  const conditions = ['c.merged_into_candidate_id IS NULL'];
  const params = [];
  if (filters.lifecycleStatus && LIFECYCLE_STATUSES.includes(filters.lifecycleStatus)) {
    conditions.push('c.lifecycle_status = ?');
    params.push(filters.lifecycleStatus);
  }
  if (filters.stage && isValidStage(filters.stage)) {
    conditions.push('c.stage = ?');
    params.push(filters.stage);
  }
  if (filters.trackId && Number.isInteger(Number(filters.trackId))) {
    conditions.push('c.track_id = ?');
    params.push(Number(filters.trackId));
  }
  if (filters.positionId && Number.isInteger(Number(filters.positionId))) {
    conditions.push('c.position_id = ?');
    params.push(Number(filters.positionId));
  }
  if (filters.source) {
    conditions.push('c.source = ?');
    params.push(String(filters.source));
  }
  if (filters.rehireEligible && REHIRE_OPTIONS.includes(filters.rehireEligible)) {
    conditions.push('c.rehire_eligible = ?');
    params.push(filters.rehireEligible);
  }
  if (filters.dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateFrom)) {
    conditions.push("date(c.created_at) >= ?");
    params.push(filters.dateFrom);
  }
  if (filters.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo)) {
    conditions.push("date(c.created_at) <= ?");
    params.push(filters.dateTo);
  }
  if (filters.reason) {
    conditions.push('(c.rejection_reason = ? OR c.separation_type = ?)');
    params.push(String(filters.reason), String(filters.reason));
  }
  if (filters.search) {
    const like = `%${String(filters.search).toLowerCase()}%`;
    conditions.push('(LOWER(c.name) LIKE ? OR LOWER(c.email) LIKE ? OR c.phone LIKE ?)');
    params.push(like, like, like);
  }
  if (!filters.includeArchived) {
    conditions.push('c.archived_at IS NULL');
  }
  return { where: conditions.join(' AND '), params };
}

router.get('/people', (req, res) => {
  const filters = {
    lifecycleStatus:  req.query.lifecycle_status,
    stage:            req.query.stage,
    trackId:          req.query.track_id,
    positionId:       req.query.position_id,
    source:           req.query.source,
    rehireEligible:   req.query.rehire_eligible,
    dateFrom:         req.query.date_from,
    dateTo:           req.query.date_to,
    reason:           req.query.reason,
    search:           req.query.q,
    includeArchived:  req.query.include_archived === '1',
  };
  const { where, params } = buildPeopleQuery(filters);
  const rows = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone, c.stage, c.lifecycle_status,
           c.source, c.created_at, c.updated_at, c.hire_date, c.separation_date,
           c.separation_type, c.rehire_eligible, c.rejection_reason,
           c.archived_at, c.resume_s3_key,
           t.name AS track, p.name AS position,
           (SELECT MAX(created_at) FROM activity_log
             WHERE target_type = 'candidate' AND target_id = CAST(c.id AS TEXT)) AS last_activity
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    JOIN positions p ON p.id = c.position_id
    WHERE ${where}
    ORDER BY c.created_at DESC
    LIMIT 500
  `).all(...params);
  res.json({ people: rows, count: rows.length });
});

router.get('/system/preflight', requireSuperAdmin, async (req, res) => {
  try {
    const result = await preflight.run();
    res.json(result);
  } catch (error) {
    console.error('[onboarding] preflight failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get('/system/env-flags', (req, res) => {
  const jobs = String(process.env.ONBOARDING_JOBS_ENABLED || 'true').toLowerCase() !== 'false';
  res.json({
    jobsEnabled: jobs,
    devEmailOverride: Boolean(process.env.ONBOARDING_DEV_EMAIL_OVERRIDE),
    devEmailOverrideAddress: isSuperAdmin(req)
      ? (process.env.ONBOARDING_DEV_EMAIL_OVERRIDE || null) : null,
  });
});

router.post('/users/:email/role/onboarding', requireSuperAdmin, (req, res) => {
  const email = String(req.params.email).toLowerCase();
  const fs = require('fs');
  const path = require('path');
  const USERS_FILE = path.join(__dirname, '..', '..', 'users.json');
  try {
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    const u = users[email] || Object.entries(users).find(([k]) => k.toLowerCase() === email)?.[1];
    if (!u) return res.status(404).json({ error: 'User not found' });
    const additional = new Set([...(u.additionalRoles || [])]);
    const grant = req.body?.action !== 'revoke';
    if (grant) additional.add('onboarding');
    else additional.delete('onboarding');
    u.additionalRoles = [...additional];
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
    recordActivity(actor(req), grant ? 'onboarding_role_granted' : 'onboarding_role_revoked',
      'user', email, {});
    broadcast({ type: 'refresh' });
    res.json({ ok: true, additionalRoles: u.additionalRoles });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/system/backups', requireSuperAdmin, (req, res) => {
  res.json({
    configured: backup.isConfigured(),
    recent: backup.recent(20),
  });
});

router.post('/system/backup-now', requireSuperAdmin, async (req, res) => {
  try {
    const result = await backup.runOnce();
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Backup failed' });
  }
});

router.get('/system/retention', requireSuperAdmin, (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'retention_months'").get();
  res.json({ retention_months: Number(row?.value || 0) });
});

router.patch('/system/retention', requireSuperAdmin, (req, res) => {
  const months = Number(req.body?.retention_months);
  if (!Number.isInteger(months) || months < 0 || months > 120) {
    return res.status(400).json({ error: 'retention_months must be an integer 0-120' });
  }
  db.prepare("UPDATE settings SET value = ?, updated_at = datetime('now') WHERE key = 'retention_months'").run(String(months));
  recordActivity(actor(req), 'retention_updated', 'onboarding', 'settings', { retention_months: months });
  res.json({ ok: true, retention_months: months });
});

// Per-track onboarding settings (phone numbers, staff site URL, timezone).
// Lives as a single JSON blob keyed by track name. US-only today — Team B
// has a dormant placeholder in the seeded value but nothing reads it yet.
router.get('/system/track-settings', (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
  let value = {};
  try { value = JSON.parse(row?.value || '{}'); } catch (_) {}
  res.json({ tracks: value });
});

const TRACK_SETTING_FIELDS = {
  onboarding_phone: { max: 32,  label: 'Onboarding phone' },
  helpline_phone:   { max: 32,  label: 'Helpline phone' },
  staff_site_url:   { max: 256, label: 'Staff site URL' },
  timezone:         { max: 64,  label: 'IANA timezone' },
  tz_label:         { max: 16,  label: 'Timezone label' },
};

router.patch('/system/track-settings/:track', requireSuperAdmin, (req, res) => {
  const track = String(req.params.track || '').trim();
  if (!track) return res.status(400).json({ error: 'Track name required' });

  const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
  let current = {};
  try { current = JSON.parse(row?.value || '{}'); } catch (_) {}
  const existing = current[track] || {};

  const patch = {};
  const errors = [];
  for (const [field, meta] of Object.entries(TRACK_SETTING_FIELDS)) {
    if (!(field in (req.body || {}))) continue;
    const raw = req.body[field];
    if (raw == null || raw === '') {
      patch[field] = '';
      continue;
    }
    const value = String(raw).trim();
    if (value.length > meta.max) {
      errors.push(`${meta.label} is too long (max ${meta.max}).`);
      continue;
    }
    if (field === 'staff_site_url' && !/^https?:\/\//.test(value)) {
      errors.push('Staff site URL must start with http:// or https://');
      continue;
    }
    if (field === 'timezone') {
      try { new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date()); }
      catch (_) { errors.push(`"${value}" is not a valid IANA timezone.`); continue; }
    }
    patch[field] = value;
  }
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });

  const merged = { ...existing, ...patch };
  current[track] = merged;
  db.prepare("UPDATE settings SET value = ?, updated_at = datetime('now') WHERE key = 'track_settings_json'")
    .run(JSON.stringify(current));
  recordActivity(actor(req), 'track_settings_updated', 'onboarding', `settings:${track}`, {
    track,
    changed_fields: Object.keys(patch),
  });
  res.json({ ok: true, track, settings: merged });
});

// ─── Pipeline stages config ─────────────────────────────────────────────────

function isOnboardingManager(req) {
  const role = req.user?.role;
  const extra = req.user?.additionalRoles || [];
  return role === 'super_admin' || role === 'onboarding_manager'
      || extra.includes('super_admin') || extra.includes('onboarding_manager');
}

function requirePipelineAdmin(req, res, next) {
  if (!isOnboardingManager(req)) return res.status(403).json({ error: 'Super admin or onboarding manager required' });
  next();
}

router.get('/pipeline-stages', (req, res) => {
  const activeOnly = req.query.active !== 'all';
  res.json({ stages: pipelineStages.listStages({ activeOnly }) });
});

router.post('/pipeline-stages', requirePipelineAdmin, (req, res) => {
  try {
    const created = pipelineStages.createStage(req.body || {}, actor(req));
    recordActivity(actor(req), 'pipeline_stage_created', 'pipeline_stage', created.id, {
      key: created.key, label: created.label,
    });
    broadcast({ type: 'refresh' });
    res.status(201).json({ stage: created });
  } catch (error) {
    const code = error.code === 'invalid_input' ? 400
              : error.code === 'duplicate' ? 409 : 500;
    res.status(code).json({ error: error.message });
  }
});

router.patch('/pipeline-stages/:id', requirePipelineAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const updated = pipelineStages.updateStage(id, req.body || {}, actor(req));
    recordActivity(actor(req), 'pipeline_stage_updated', 'pipeline_stage', id, {
      changed_fields: Object.keys(req.body || {}),
      key: updated.key,
    });
    broadcast({ type: 'refresh' });
    res.json({ stage: updated });
  } catch (error) {
    const code = error.code === 'not_found' ? 404
              : error.code === 'invalid_input' ? 400
              : error.code === 'key_in_use' ? 409 : 500;
    res.status(code).json({ error: error.message });
  }
});

router.post('/pipeline-stages/:id/deactivate', requirePipelineAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    pipelineStages.deactivateStage(id);
    recordActivity(actor(req), 'pipeline_stage_deactivated', 'pipeline_stage', id, {});
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    const code = error.code === 'not_found' ? 404
              : error.code === 'stage_in_use' ? 409 : 500;
    res.status(code).json({ error: error.message });
  }
});

router.post('/pipeline-stages/reorder', requirePipelineAdmin, (req, res) => {
  const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
  if (!orderedIds.length) return res.status(400).json({ error: 'orderedIds required' });
  try {
    pipelineStages.reorder(orderedIds, actor(req));
    recordActivity(actor(req), 'pipeline_stages_reordered', 'pipeline_stage', null, {
      count: orderedIds.length,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Email preview + test send ──────────────────────────────────────────────
// Render a composed template with sample/overridable data; also lets super
// admins fire a test email to themselves to validate deliverability + design.

const COMPOSER_KEYS = ['interview_invite', 'training_day1', 'training_day2', 'passed_training'];

function loadUsersFileForSender() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); }
  catch (_) { return {}; }
}

function loadTrackSettings(trackName) {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
    const map = JSON.parse(row?.value || '{}');
    return map[trackName] || map.US || null;
  } catch (_) { return null; }
}

function sampleEmailContext(user) {
  const now = new Date();
  const d1 = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000); d1.setHours(14, 0, 0, 0);
  const d1End = new Date(d1.getTime() + 60 * 60 * 1000);
  const td1 = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); td1.setHours(9, 0, 0, 0);
  const td1End = new Date(td1.getTime() + 3 * 60 * 60 * 1000);
  const td2 = new Date(td1.getTime() + 24 * 60 * 60 * 1000);
  const td2End = new Date(td2.getTime() + 3 * 60 * 60 * 1000);
  const qc = Array.from({ length: 5 }, (_, i) => {
    const start = new Date(td2.getTime() + (i + 1) * 24 * 60 * 60 * 1000);
    start.setHours(9 + i, 0, 0, 0);
    return { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) };
  });
  const candidate = {
    name:  'Jamie Rivera',
    email: 'test@example.com',
    track: 'US',
    position: 'Call Center Operator',
    application_token: 'sample-token',
  };
  return {
    candidate,
    interview: {
      start: d1, end: d1End,
      interviewer_name: 'Alyssa Accardi',
      meet_link: 'https://meet.google.com/abc-defg-hij',
    },
    trainingDay1: { day: 1, start: td1, meet_link: 'https://meet.google.com/day1-sample' },
    trainingDay2: { day: 2, start: td2, meet_link: 'https://meet.google.com/day2-sample', trainer_name: 'Pat Trainer' },
    qcShifts: qc,
  };
}

router.get('/email-preview/:key', async (req, res) => {
  const key = String(req.params.key);
  if (!COMPOSER_KEYS.includes(key)) return res.status(404).json({ error: 'Unknown template key' });
  const sample = sampleEmailContext(actor(req));
  const trackSettings = loadTrackSettings('US');
  const usersFile = loadUsersFileForSender();

  let ctx;
  if (key === 'interview_invite') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      interview: sample.interview, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else if (key === 'training_day1') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      trainingDay: sample.trainingDay1, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else if (key === 'training_day2') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      trainingDay: sample.trainingDay2, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else if (key === 'passed_training') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      qcShifts: sample.qcShifts, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  }

  try {
    const result = await compose.composeByKey(key, ctx);
    res.json({ key, subject: result.subject, html: result.html, text: result.text });
  } catch (error) {
    console.error('[onboarding] email-preview failed:', error.message);
    res.status(500).json({ error: error.message || 'Preview failed' });
  }
});

router.post('/email-test-send', requireSuperAdmin, async (req, res) => {
  const key = String(req.body?.key || '').trim();
  const toRaw = String(req.body?.to || '').trim();
  if (!COMPOSER_KEYS.includes(key)) return res.status(400).json({ error: 'Unknown template key' });
  if (!toRaw) return res.status(400).json({ error: 'Recipient email required' });

  const sample = sampleEmailContext(actor(req));
  const trackSettings = loadTrackSettings('US');
  const usersFile = loadUsersFileForSender();

  let ctx;
  if (key === 'interview_invite') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      interview: sample.interview, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else if (key === 'training_day1') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      trainingDay: sample.trainingDay1, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else if (key === 'training_day2') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      trainingDay: sample.trainingDay2, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else if (key === 'passed_training') {
    ctx = compose.buildContext({
      candidate: sample.candidate, user: actor(req), usersFile, trackSettings,
      qcShifts: sample.qcShifts, applicationBaseUrl: APPLICATION_BASE_URL,
    });
  }

  try {
    const result = await compose.composeByKey(key, ctx);
    const prefixedSubject = `[TEST] ${result.subject}`;
    const sent = await gmail.sendCompose({
      to: toRaw,
      subject: prefixedSubject,
      html: result.html,
      plainBody: result.text,
      sentByUser: actor(req),
      templateKey: key,
    });
    recordActivity(actor(req), 'email_test_sent', 'onboarding', `template:${key}`, {
      to: toRaw, key,
      message_id: sent.messageId,
    });
    res.json({ ok: true, messageId: sent.messageId, to: toRaw, key });
  } catch (error) {
    console.error('[onboarding] email-test-send failed:', error.message);
    res.status(error.code === 'credential_pattern' ? 400 : 500).json({ error: error.message || 'Send failed' });
  }
});

// Minimal .ics download for an event — used by "Add to Outlook / Apple" links.
router.get('/ics/training/:candidateId/:day', (req, res) => {
  const candidateId = Number(req.params.candidateId);
  const day = Number(req.params.day);
  if (!Number.isInteger(candidateId) || ![1, 2].includes(day)) return res.status(400).send('Bad request');
  const candidate = db.prepare(`
    SELECT c.id, c.name, c.email, c.training_day1_at, c.training_day2_at
    FROM candidates c WHERE c.id = ?
  `).get(candidateId);
  if (!candidate) return res.status(404).send('Not found');
  const start = day === 1 ? candidate.training_day1_at : candidate.training_day2_at;
  if (!start) return res.status(404).send('Event not set');
  const startDate = new Date(`${String(start).replace(' ', 'T')}Z`);
  const endDate   = new Date(startDate.getTime() + 3 * 60 * 60 * 1000);
  const ics = icsLib.buildIcs({
    uid: `training-day${day}-${candidateId}@onboarding.ringsavvy`,
    summary: `Ring Savvy Training — Day ${day}`,
    description: `Day ${day} of your onboarding training with Ring Savvy Inc.`,
    start: startDate,
    end:   endDate,
    attendeeEmail: candidate.email || null,
  });
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ring-savvy-training-day-${day}.ics"`);
  res.send(ics);
});

router.get('/people/export.csv', (req, res) => {
  if (!isSuperAdmin(req)) return res.status(403).send('Super admin required');
  const filters = {
    lifecycleStatus:  req.query.lifecycle_status,
    stage:            req.query.stage,
    trackId:          req.query.track_id,
    positionId:       req.query.position_id,
    source:           req.query.source,
    rehireEligible:   req.query.rehire_eligible,
    dateFrom:         req.query.date_from,
    dateTo:           req.query.date_to,
    reason:           req.query.reason,
    search:           req.query.q,
    includeArchived:  req.query.include_archived === '1',
  };
  const { where, params } = buildPeopleQuery(filters);
  const rows = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone, c.stage, c.lifecycle_status,
           c.source, c.created_at, c.hire_date, c.separation_date,
           c.separation_type, c.separation_notes, c.rehire_eligible,
           c.rejection_reason, c.rejection_notes,
           t.name AS track, p.name AS position
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    JOIN positions p ON p.id = c.position_id
    WHERE ${where}
    ORDER BY c.created_at DESC
    LIMIT 10000
  `).all(...params);

  const headers = [
    'id', 'name', 'email', 'phone', 'stage', 'lifecycle_status', 'track',
    'position', 'source', 'created_at', 'hire_date', 'separation_date',
    'separation_type', 'rehire_eligible', 'rejection_reason',
    'separation_notes', 'rejection_notes',
  ];
  const escape = v => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.join(',')];
  for (const r of rows) lines.push(headers.map(h => escape(r[h])).join(','));
  const csv = lines.join('\r\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="onboarding-people-${new Date().toISOString().slice(0, 10)}.csv"`);
  recordActivity(actor(req), 'people_csv_exported', 'onboarding', 'people', { row_count: rows.length });
  res.send(csv);
});

// ─── Training sessions ──────────────────────────────────────────────────────

const TIME_ZONE = 'America/New_York';

function dailyStartAsUtcIso(dateStr, timeStr) {
  const [y, mo, d] = String(dateStr).split('-').map(Number);
  const [h, mi] = String(timeStr).split(':').map(Number);
  let utc = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(utc));
    const m = Object.fromEntries(parts.map(p => [p.type, p.value]));
    const etUtc = Date.UTC(+m.year, +m.month - 1, +m.day,
      m.hour === '24' ? 0 : +m.hour, +m.minute);
    const target = Date.UTC(y, mo - 1, d, h, mi);
    const diff = target - etUtc;
    if (diff === 0) break;
    utc += diff;
  }
  return new Date(utc).toISOString();
}

function trainingSessionTitle(name, n) {
  return `Training – ${name} (${n} attendee${n === 1 ? '' : 's'})`;
}

function fetchTrainingSession(id) {
  const session = db.prepare(`
    SELECT ts.*,
      (SELECT COUNT(*) FROM candidate_training ct WHERE ct.training_session_id = ts.id AND ct.status != 'moved') AS enrolled_count
    FROM training_sessions ts WHERE ts.id = ?
  `).get(id);
  if (!session) return null;
  const roster = db.prepare(`
    SELECT ct.candidate_id, ct.status, ct.attendance_json, ct.trainee_notes, ct.enrolled_at, ct.outcome_at,
           c.name, c.email, c.phone, c.stage, c.rejection_reason
    FROM candidate_training ct
    JOIN candidates c ON c.id = ct.candidate_id
    WHERE ct.training_session_id = ?
    ORDER BY ct.enrolled_at ASC
  `).all(id).map(r => ({ ...r, attendance: JSON.parse(r.attendance_json || '[]') }));
  return { ...session, roster };
}

router.get('/trainings', (req, res) => {
  const filter = String(req.query.filter || 'all');
  let where = 'ts.status != ?';
  const params = ['cancelled'];
  if (filter === 'upcoming')  { where += " AND datetime(ts.start_at) >= datetime('now', '-6 hours')"; }
  if (filter === 'past')      { where += " AND datetime(ts.start_at) <  datetime('now', '-6 hours')"; }
  const rows = db.prepare(`
    SELECT ts.*,
      (SELECT COUNT(*) FROM candidate_training ct WHERE ct.training_session_id = ts.id AND ct.status != 'moved') AS enrolled_count
    FROM training_sessions ts
    WHERE ${where}
    ORDER BY ts.start_at ${filter === 'past' ? 'DESC' : 'ASC'}
    LIMIT 200
  `).all(...params);
  res.json({ trainings: rows });
});

router.post('/trainings', async (req, res) => {
  const {
    title, start_date, num_days, daily_start_time, daily_end_time,
    trainerEmail, capacity, notes,
  } = req.body || {};
  if (!title || !start_date || !num_days || !daily_start_time || !daily_end_time || !trainerEmail) {
    return res.status(400).json({ error: 'title, start_date, num_days, daily_start_time, daily_end_time, trainerEmail required' });
  }
  const interviewer = listInterviewers().find(u => u.email.toLowerCase() === String(trainerEmail).toLowerCase());
  if (!interviewer) return res.status(400).json({ error: 'Trainer must be an onboarding user.' });

  const startIso = dailyStartAsUtcIso(start_date, daily_start_time);
  const endIso   = dailyStartAsUtcIso(start_date, daily_end_time);
  if (new Date(endIso) <= new Date(startIso)) {
    return res.status(400).json({ error: 'Daily end time must be after daily start time.' });
  }

  const user = actor(req);
  let eventId = null, meetLink = null;

  try {
    const { data: calendarResult } = { data: await google.createTrainingEvent({
      session: {
        id: 'pending', name: title,
        start: new Date(startIso), end: new Date(endIso),
        numDays: Number(num_days),
        notes,
      },
      attendeeEmails: [interviewer.email],
    }) };
    eventId = calendarResult.eventId;
    meetLink = calendarResult.meetLink;
  } catch (error) {
    console.error('[onboarding] createTrainingEvent failed:', error.message);
    return res.status(502).json({ error: error.message || 'Calendar event failed.' });
  }

  let sessionId;
  try {
    const result = db.prepare(`
      INSERT INTO training_sessions
        (calendar_event_id, title, meet_link, start_at, end_at, capacity,
         trainer_email, trainer_name, num_days, daily_start_time, daily_end_time,
         notes, status, created_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, datetime('now'))
    `).run(
      eventId, title, meetLink,
      toSqlDate(new Date(startIso)), toSqlDate(new Date(endIso)),
      Number(capacity) || null,
      interviewer.email, interviewer.name,
      Number(num_days),
      daily_start_time, daily_end_time,
      String(notes || '').trim() || null,
      user,
    );
    sessionId = result.lastInsertRowid;
    // Patch event extendedProperties with the final session_id now that we have it
    try {
      await google.updateTrainingEvent(eventId, {
        session: {
          id: sessionId, name: title,
          start: new Date(startIso), end: new Date(endIso),
          numDays: Number(num_days),
          notes,
        },
        attendeeEmails: [interviewer.email],
      });
    } catch (_) { /* best-effort */ }
    recordActivity(user, 'training_session_created', 'training_session', sessionId, {
      title, trainer: interviewer.name, start_at: startIso, num_days,
    });
    broadcast({ type: 'refresh' });
    res.status(201).json({ sessionId, eventId, meetLink });
  } catch (error) {
    console.error('[onboarding] training session insert failed:', error.message);
    try { await google.cancelTrainingEvent(eventId); } catch (_) {}
    res.status(500).json({ error: 'Could not save the training session.' });
  }
});

router.get('/trainings/:id', (req, res) => {
  const session = fetchTrainingSession(Number(req.params.id));
  if (!session) return res.status(404).json({ error: 'Session not found' });
  res.json({ session });
});

router.patch('/trainings/:id', async (req, res) => {
  const id = Number(req.params.id);
  const session = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const { title, start_date, num_days, daily_start_time, daily_end_time, notes, status } = req.body || {};

  const user = actor(req);
  try {
    const updates = [];
    const vals = [];
    if (title) { updates.push('title = ?'); vals.push(title); }
    if (notes !== undefined) { updates.push('notes = ?'); vals.push(String(notes || '').trim() || null); }
    if (status) { updates.push('status = ?'); vals.push(String(status)); }
    let newStart = null, newEnd = null;
    if (start_date && daily_start_time && daily_end_time) {
      newStart = new Date(dailyStartAsUtcIso(start_date, daily_start_time));
      newEnd   = new Date(dailyStartAsUtcIso(start_date, daily_end_time));
      updates.push('start_at = ?', 'end_at = ?', 'daily_start_time = ?', 'daily_end_time = ?');
      vals.push(toSqlDate(newStart), toSqlDate(newEnd), daily_start_time, daily_end_time);
    }
    if (num_days) { updates.push('num_days = ?'); vals.push(Number(num_days)); }
    if (updates.length) {
      updates.push("updated_at = datetime('now')");
      vals.push(id);
      db.prepare(`UPDATE training_sessions SET ${updates.join(', ')} WHERE id = ?`).run(...vals);
    }

    // Push changes to the calendar event
    if (session.calendar_event_id && (newStart || title || num_days)) {
      const latest = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(id);
      const emails = db.prepare(`
        SELECT c.email FROM candidate_training ct
        JOIN candidates c ON c.id = ct.candidate_id
        WHERE ct.training_session_id = ? AND ct.status = 'enrolled' AND c.email IS NOT NULL
      `).all(id).map(r => r.email);
      await google.updateTrainingEvent(session.calendar_event_id, {
        session: {
          id, name: latest.title,
          start: new Date(`${latest.start_at.replace(' ', 'T')}Z`),
          end:   new Date(`${latest.end_at.replace(' ', 'T')}Z`),
          numDays: latest.num_days, notes: latest.notes,
        },
        attendeeEmails: [latest.trainer_email, ...emails],
      });
    }
    recordActivity(user, 'training_session_updated', 'training_session', id, { title, status });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] training update failed:', error.message);
    res.status(500).json({ error: error.message || 'Update failed' });
  }
});

router.delete('/trainings/:id', async (req, res) => {
  const id = Number(req.params.id);
  const session = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.calendar_event_id) {
    try { await google.cancelTrainingEvent(session.calendar_event_id); }
    catch (error) { console.error('[onboarding] cancelTrainingEvent failed:', error.message); }
  }
  db.prepare("UPDATE training_sessions SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?").run(id);
  recordActivity(actor(req), 'training_session_cancelled', 'training_session', id, {});
  broadcast({ type: 'refresh' });
  res.json({ ok: true });
});

router.post('/trainings/:id/enroll', async (req, res) => {
  const sessionId = Number(req.params.id);
  const candidateId = Number(req.body?.candidateId);
  const override = Boolean(req.body?.override);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'candidateId required' });
  const session = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.status !== 'scheduled') return res.status(409).json({ error: 'Session is not scheduled.' });

  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const existing = db.prepare(`
    SELECT status FROM candidate_training WHERE candidate_id = ? AND training_session_id = ?
  `).get(candidateId, sessionId);
  if (existing && existing.status === 'enrolled') {
    return res.status(409).json({ error: 'Candidate already enrolled.' });
  }

  const enrolled = db.prepare(`
    SELECT COUNT(*) AS n FROM candidate_training WHERE training_session_id = ? AND status != 'moved'
  `).get(sessionId).n;
  if (session.capacity && enrolled >= session.capacity && !override) {
    return res.status(409).json({ error: 'Session is at capacity.', code: 'full', capacity: session.capacity, enrolled });
  }

  const user = actor(req);
  try {
    if (existing) {
      db.prepare(`UPDATE candidate_training SET status = 'enrolled', enrolled_at = datetime('now')
                   WHERE candidate_id = ? AND training_session_id = ?`).run(candidateId, sessionId);
    } else {
      db.prepare(`INSERT INTO candidate_training (candidate_id, training_session_id, enrolled_at, status, attendance_json)
                   VALUES (?, ?, datetime('now'), 'enrolled', '[]')`).run(candidateId, sessionId);
    }
    // Map enrollment to the correct new-world stage based on the session's day.
    // Falls back to Training Day 1 for legacy sessions without a day column.
    const nextStage = session.day === 2 ? 'Training Day 2' : 'Training Day 1';
    const sessionCol = session.day === 2 ? 'training_day2_session_id' : 'training_day1_session_id';
    db.prepare(`UPDATE candidates SET stage = ?, ${sessionCol} = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(nextStage, sessionId, candidateId);
    db.prepare(`INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by) VALUES (?, ?, ?, ?)`)
      .run(candidateId, candidate.stage, nextStage, user);

    // Patch calendar event — add candidate as attendee + update title count
    const newCount = enrolled + (existing && existing.status !== 'enrolled' ? 1 : (existing ? 0 : 1));
    const newTitle = trainingSessionTitle(session.title, newCount);
    if (session.calendar_event_id && candidate.email) {
      try {
        await google.updateAttendees(session.calendar_event_id, { add: [candidate.email], newTitle });
      } catch (error) {
        console.error('[onboarding] calendar updateAttendees failed:', error.message);
      }
    }
    recordActivity(user, 'training_enrolled', 'candidate', candidateId, {
      name: candidate.name, session_id: sessionId, session_title: session.title,
    });
    recordActivity(user, 'training_enrolled', 'training_session', sessionId, {
      candidate_id: candidateId, candidate_name: candidate.name,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true, sessionId, candidateId });
  } catch (error) {
    console.error('[onboarding] enroll failed:', error.message);
    res.status(500).json({ error: 'Could not enroll candidate.' });
  }
});

router.post('/trainings/:id/enrollments/:candidateId/outcome', async (req, res) => {
  const sessionId = Number(req.params.id);
  const candidateId = Number(req.params.candidateId);
  const { outcome, notes } = req.body || {};
  const map = {
    completed: { stage: 'Training Completed' },
    failed:    { stage: 'Rejected', rejectionReason: 'Failed training' },
    no_show:   { stage: 'No-Show' },
  };
  if (!map[outcome]) return res.status(400).json({ error: 'Invalid outcome' });
  const session = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const user = actor(req);
  const nextStage = map[outcome].stage;
  try {
    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE candidate_training SET status = ?, outcome_at = datetime('now'), trainee_notes = COALESCE(?, trainee_notes)
        WHERE candidate_id = ? AND training_session_id = ?
      `).run(outcome, notes || null, candidateId, sessionId);
      db.prepare("UPDATE candidates SET stage = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextStage, candidateId);
      if (nextStage === 'Rejected') {
        db.prepare('UPDATE candidates SET rejection_reason = ?, rejection_notes = ? WHERE id = ?')
          .run('Failed training', notes || null, candidateId);
      }
      db.prepare(`INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by) VALUES (?, ?, ?, ?)`)
        .run(candidateId, candidate.stage, nextStage, user);
      recordActivity(user, 'training_outcome', 'candidate', candidateId, {
        name: candidate.name, outcome, next_stage: nextStage,
        session_id: sessionId, session_title: session.title,
      });
    });
    tx();
    broadcast({ type: 'refresh' });
    res.json({ ok: true, nextStage });
  } catch (error) {
    console.error('[onboarding] training outcome failed:', error.message);
    res.status(500).json({ error: error.message || 'Could not record outcome.' });
  }
});

router.post('/trainings/:id/enrollments/:candidateId/attendance', (req, res) => {
  const sessionId = Number(req.params.id);
  const candidateId = Number(req.params.candidateId);
  const { attendance, notes } = req.body || {};
  if (!Array.isArray(attendance)) return res.status(400).json({ error: 'attendance array required' });
  try {
    db.prepare(`
      UPDATE candidate_training
      SET attendance_json = ?, trainee_notes = COALESCE(?, trainee_notes)
      WHERE candidate_id = ? AND training_session_id = ?
    `).run(JSON.stringify(attendance), notes || null, candidateId, sessionId);
    recordActivity(actor(req), 'training_attendance_updated', 'candidate', candidateId, {
      session_id: sessionId, day_count: attendance.length,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/trainings/:id/enrollments/:candidateId/move', async (req, res) => {
  const fromSessionId = Number(req.params.id);
  const candidateId = Number(req.params.candidateId);
  const toSessionId = Number(req.body?.toSessionId);
  if (!Number.isInteger(toSessionId)) return res.status(400).json({ error: 'toSessionId required' });

  const from = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(fromSessionId);
  const to   = db.prepare('SELECT * FROM training_sessions WHERE id = ?').get(toSessionId);
  if (!from || !to) return res.status(404).json({ error: 'Session not found' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const user = actor(req);
  try {
    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE candidate_training SET status = 'moved', moved_from_session_id = ? WHERE candidate_id = ? AND training_session_id = ?
      `).run(fromSessionId, candidateId, fromSessionId);
      db.prepare(`
        INSERT INTO candidate_training (candidate_id, training_session_id, enrolled_at, status, attendance_json, moved_from_session_id)
        VALUES (?, ?, datetime('now'), 'enrolled', '[]', ?)
      `).run(candidateId, toSessionId, fromSessionId);
      recordActivity(user, 'training_moved', 'candidate', candidateId, {
        name: candidate.name, from_session_id: fromSessionId, to_session_id: toSessionId,
      });
    });
    tx();
    // Calendar: remove from old event, add to new
    if (candidate.email) {
      try {
        if (from.calendar_event_id) {
          const remainCount = db.prepare(`
            SELECT COUNT(*) AS n FROM candidate_training WHERE training_session_id = ? AND status = 'enrolled'
          `).get(fromSessionId).n;
          await google.updateAttendees(from.calendar_event_id, {
            remove: [candidate.email], newTitle: trainingSessionTitle(from.title, remainCount),
          });
        }
        if (to.calendar_event_id) {
          const newCount = db.prepare(`
            SELECT COUNT(*) AS n FROM candidate_training WHERE training_session_id = ? AND status = 'enrolled'
          `).get(toSessionId).n;
          await google.updateAttendees(to.calendar_event_id, {
            add: [candidate.email], newTitle: trainingSessionTitle(to.title, newCount),
          });
        }
      } catch (error) {
        console.error('[onboarding] training move calendar failed:', error.message);
      }
    }
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] training move failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get('/candidates-list', (req, res) => {
  const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const excludeId = Number(req.query.exclude) || 0;
  let rows;
  if (search) {
    const like = `%${search.toLowerCase()}%`;
    rows = db.prepare(`
      SELECT id, name, email, phone, stage FROM candidates
      WHERE id != ? AND merged_into_candidate_id IS NULL AND
        (LOWER(name) LIKE ? OR LOWER(email) LIKE ? OR phone LIKE ?)
      ORDER BY name ASC LIMIT 20
    `).all(excludeId, like, like, like);
  } else {
    rows = db.prepare(`
      SELECT id, name, email, phone, stage FROM candidates
      WHERE id != ? AND merged_into_candidate_id IS NULL
      ORDER BY name ASC LIMIT 20
    `).all(excludeId);
  }
  res.json({ candidates: rows });
});

router.post('/candidates', (req, res) => {
  const { name, email = '', phone = '', trackId, positionId } = req.body || {};
  const candidateName = typeof name === 'string' ? name.trim() : '';
  if (!candidateName) return res.status(400).json({ error: 'Candidate name is required' });

  const parsedTrackId = Number(trackId);
  const parsedPositionId = Number(positionId);
  if (!Number.isInteger(parsedTrackId) || !Number.isInteger(parsedPositionId)) {
    return res.status(400).json({ error: 'Select a valid track and position' });
  }
  const track = db.prepare('SELECT id FROM tracks WHERE id = ? AND active = 1').get(parsedTrackId);
  const position = db.prepare('SELECT id FROM positions WHERE id = ? AND track_id = ? AND active = 1')
    .get(parsedPositionId, parsedTrackId);
  if (!track || !position) return res.status(400).json({ error: 'Select a valid track and position' });
  if (typeof email !== 'string' || typeof phone !== 'string') {
    return res.status(400).json({ error: 'Email and phone must be text values' });
  }
  if (email.trim() && !isValidEmail(email)) {
    return res.status(400).json({ error: 'Invalid email format', field: 'email' });
  }
  if (phone.trim() && !isValidPhone(phone)) {
    return res.status(400).json({ error: 'Invalid phone format', field: 'phone' });
  }

  const user = actor(req);
  const create = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO candidates
        (track_id, position_id, name, email, phone, application_token)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(track.id, position.id, candidateName, email.trim(), phone.trim(), crypto.randomBytes(32).toString('base64url'));

    db.prepare(`
      INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
      VALUES (?, NULL, 'New', ?)
    `).run(result.lastInsertRowid, user);
    recordActivity(user, 'candidate_created', 'candidate', result.lastInsertRowid, {
      name: candidateName,
      email: email.trim(),
    });
    return result.lastInsertRowid;
  });

  try {
    const id = create();
    const board = getBoard();
    broadcast({ type: 'refresh' });
    res.status(201).json({ candidate: board.candidates.find(candidate => candidate.id === id) });
  } catch (error) {
    console.error('[onboarding] Failed to create candidate:', error.message);
    res.status(500).json({ error: 'Could not create candidate' });
  }
});

router.patch('/candidates/:id/stage', (req, res) => {
  const candidateId = Number(req.params.id);
  const { stage, rejectionReason, rejectionNotes } = req.body || {};
  if (!Number.isInteger(candidateId) || candidateId < 1) {
    return res.status(400).json({ error: 'Invalid candidate id' });
  }
  if (!isValidStage(stage)) return res.status(400).json({ error: 'Invalid candidate stage' });

  const candidate = db.prepare('SELECT id, name, stage FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (candidate.stage === stage) return res.json({ ok: true });

  // Predecessor rules — which stages can precede which. Not yet configurable;
  // these encode business rules the pipeline_stages table doesn't model.
  const PREDECESSOR_RULES = {
    'Training Day 2':  { from: 'Training Day 1',   failCode: 'needs_training_day1' },
    'Passed Training': { from: 'Training Day 2',   failCode: 'needs_training_day2' },
    'Hired':           { from: 'Passed Training',  failCode: 'needs_passed_training' },
  };
  const predRule = PREDECESSOR_RULES[stage];
  if (predRule && candidate.stage !== predRule.from) {
    return res.status(409).json({
      error: `${stage} is only reachable from ${predRule.from}.`,
      code: predRule.failCode,
    });
  }
  if (stage === 'Training Day 1' && !['Training Day 1', 'Interview Passed', 'Potential Hire'].includes(candidate.stage)) {
    return res.status(409).json({
      error: 'A candidate must pass their interview (or be in Potential Hire) before Training Day 1 can be scheduled.',
      code: 'needs_interview_passed',
    });
  }

  // Modal dispatch — read entry_modal from pipeline_stages. The map below
  // tells us which client-side modal code to hand back. Admins can turn this
  // off for a stage by setting entry_modal = 'none' in Settings → Pipeline.
  const nextConfig = pipelineStages.getStage(stage);
  const MODAL_CODES = {
    interview:    'needs_interview_modal',
    outcome:      'needs_outcome_modal',
    rejection:    'needs_rejection_reason',
    training_day: stage === 'Training Day 2' ? 'needs_training_day2_modal' : 'needs_training_day1_modal',
    qc_shifts:    'needs_qc_shifts_modal',
  };
  if (nextConfig?.entry_modal && nextConfig.entry_modal !== 'none') {
    // Outcome modal is special — only required when coming out of Interview Set.
    if (nextConfig.entry_modal === 'outcome') {
      if (candidate.stage === 'Interview Set' && ['Interview Passed', 'No-Show', 'Rejected'].includes(stage)) {
        return res.status(409).json({
          error: 'Use the outcome recorder to move a candidate out of Interview Set.',
          code: 'needs_outcome_modal',
        });
      }
      // From anywhere else, outcome modal doesn't apply — fall through to a normal stage change.
    } else if (nextConfig.entry_modal === 'rejection') {
      // Rejection reason is enforced below in the rejectionReason check.
    } else {
      const code = MODAL_CODES[nextConfig.entry_modal];
      if (code) {
        return res.status(409).json({
          error: `Use the ${nextConfig.label} entry workflow.`,
          code,
        });
      }
    }
  }
  // Gatekeep: rejection reason required when moving to Rejected
  if (stage === 'Rejected' && !String(rejectionReason || '').trim()) {
    return res.status(409).json({
      error: 'A rejection reason is required when moving a candidate to Rejected.',
      code: 'needs_rejection_reason',
      reasons: REJECTION_REASONS,
    });
  }
  if (stage === 'Rejected' && !REJECTION_REASONS.includes(String(rejectionReason))) {
    return res.status(400).json({ error: 'Pick a valid rejection reason.', reasons: REJECTION_REASONS });
  }

  const user = actor(req);
  try {
    const update = db.transaction(() => {
      db.prepare("UPDATE candidates SET stage = ?, updated_at = datetime('now') WHERE id = ?")
        .run(stage, candidateId);
      if (stage === 'Rejected') {
        db.prepare('UPDATE candidates SET rejection_reason = ?, rejection_notes = ? WHERE id = ?')
          .run(String(rejectionReason), String(rejectionNotes || '').trim() || null, candidateId);
      }
      // Hired stage transition sets lifecycle=hired + hire_date
      if (stage === 'Hired') {
        db.prepare("UPDATE candidates SET lifecycle_status = 'hired', hire_date = date('now') WHERE id = ?")
          .run(candidateId);
      }
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, ?, ?, ?)
      `).run(candidateId, candidate.stage, stage, user);
      recordActivity(user, 'stage_changed', 'candidate', candidateId, {
        name: candidate.name,
        from: candidate.stage,
        to: stage,
        rejection_reason: stage === 'Rejected' ? rejectionReason : undefined,
        lifecycle_transition: stage === 'Hired' ? 'hired' : undefined,
      });
    });
    update();
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] Failed to update candidate stage:', error.message);
    res.status(500).json({ error: 'Could not update candidate stage' });
  }
});

// ─── Candidate training transitions ─────────────────────────────────────────
// Each "move to training stage" goes through its own endpoint so we can
// validate the scheduling data, create the calendar event(s), and render the
// email preview with full merge context before the user confirms.

function parseTrainingDayInput({ date, time, durationMinutes }) {
  const dateStr = String(date || '').trim();
  const timeStr = String(time || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return { error: 'Date must be YYYY-MM-DD' };
  if (!/^\d{2}:\d{2}$/.test(timeStr)) return { error: 'Time must be HH:MM (24h)' };
  const start = new Date(`${dateStr}T${timeStr}:00-05:00`); // interpret as ET
  if (Number.isNaN(start.getTime())) return { error: 'Invalid date/time' };
  const duration = Math.max(30, Math.min(480, Number(durationMinutes) || 180));
  const end = new Date(start.getTime() + duration * 60000);
  return { start, end, duration };
}

function parseQcShiftsInput(shifts) {
  if (!Array.isArray(shifts) || shifts.length !== 5) {
    return { error: 'Exactly 5 QC shifts are required.' };
  }
  const parsed = [];
  for (let i = 0; i < shifts.length; i++) {
    const s = shifts[i] || {};
    const date = String(s.date || '').trim();
    const start = String(s.start_time || s.start || '').trim();
    const end   = String(s.end_time   || s.end   || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: `Shift ${i + 1}: date must be YYYY-MM-DD` };
    if (!/^\d{2}:\d{2}$/.test(start))      return { error: `Shift ${i + 1}: start time must be HH:MM` };
    if (!/^\d{2}:\d{2}$/.test(end))        return { error: `Shift ${i + 1}: end time must be HH:MM` };
    const startAt = new Date(`${date}T${start}:00-05:00`);
    const endAt   = new Date(`${date}T${end}:00-05:00`);
    if (Number.isNaN(startAt) || Number.isNaN(endAt)) return { error: `Shift ${i + 1}: invalid date/time` };
    if (endAt <= startAt) return { error: `Shift ${i + 1}: end must be after start` };
    parsed.push({ start_at: toSqlDate(startAt), end_at: toSqlDate(endAt) });
  }
  return { shifts: parsed };
}

async function renderTrainingDayEmail({ candidate, trainingDay, user }) {
  const template = templates.getTemplate(
    trainingDay.day === 1 ? 'training_day1' : 'training_day2',
    { track: candidate.track, position: candidate.position },
  );
  const merge = templates.buildMergeContext({
    candidate,
    sender: { name: user, email: user },
    applicationBaseUrl: APPLICATION_BASE_URL,
    trainingDay,
  });
  return {
    to: candidate.email || '',
    subject: templates.render(template.subject, merge),
    body: templates.render(template.body, merge),
    templateKey: template.key,
    templateVersion: template.version,
  };
}

// Helper: resolve inputs into a { session (resolved or new-draft), start, end,
// trainerName, meetLink } shape that both preview and commit flows can use.
// Preview with a sessionId uses the session's real Meet link; preview with a
// "new session" shape uses a placeholder since no event has been created yet.
function resolveDayScheduleInput(req, day) {
  const body = req.body || {};
  if (body.sessionId) {
    const session = require('./services/training-sessions').getSession(Number(body.sessionId));
    if (!session) return { error: 'Session not found' };
    if (Number(session.day) !== day) return { error: `That session is Day ${session.day}, not Day ${day}` };
    if (session.status !== 'scheduled') return { error: 'Session is not active' };
    return {
      mode: 'existing',
      session,
      start: new Date(`${session.start_at.replace(' ', 'T')}Z`),
      end:   new Date(`${session.end_at.replace(' ', 'T')}Z`),
      trainerName: session.trainer_name,
      meetLink: session.meet_link,
    };
  }
  const parsed = parseTrainingDayInput(body);
  if (parsed.error) return { error: parsed.error };
  return {
    mode: 'new',
    session: null,
    start: parsed.start,
    end: parsed.end,
    trainerName: body.trainerName || null,
    trainerEmail: body.trainerEmail || null,
    capacity: body.capacity != null ? Number(body.capacity) : null,
    meetLink: null, // created at commit time
  };
}

async function renderComposedTrainingEmail({ candidate, day, start, trainerName, meetLink, user }) {
  const usersFile = (() => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; } })();
  const trackSettings = (() => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
      const map = JSON.parse(row?.value || '{}');
      return map[candidate.track] || map.US;
    } catch (_) { return null; }
  })();
  const ctx = compose.buildContext({
    candidate, user, usersFile, trackSettings,
    applicationBaseUrl: APPLICATION_BASE_URL,
    trainingDay: {
      day, start,
      trainer_name: trainerName || 'Your Training Specialist',
      meet_link: meetLink || 'https://meet.google.com/pending-at-send-time',
    },
  });
  return compose.composeByKey(day === 1 ? 'training_day1' : 'training_day2', ctx);
}

// Preview endpoints
router.post('/candidates/:id/training-day1/preview', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  const resolved = resolveDayScheduleInput(req, 1);
  if (resolved.error) return res.status(400).json({ error: resolved.error });

  try {
    const result = await renderComposedTrainingEmail({
      candidate, day: 1,
      start: resolved.start, trainerName: resolved.trainerName, meetLink: resolved.meetLink,
      user: actor(req),
    });
    res.json({
      to: candidate.email || '',
      subject: result.subject,
      html: result.html,
      text: result.text,
      session: resolved.session,
      mode: resolved.mode,
    });
  } catch (error) {
    console.error('[onboarding] day1 preview failed:', error.message);
    res.status(500).json({ error: error.message || 'Could not render preview' });
  }
});

router.post('/candidates/:id/training-day2/preview', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  const resolved = resolveDayScheduleInput(req, 2);
  if (resolved.error) return res.status(400).json({ error: resolved.error });

  try {
    const result = await renderComposedTrainingEmail({
      candidate, day: 2,
      start: resolved.start, trainerName: resolved.trainerName, meetLink: resolved.meetLink,
      user: actor(req),
    });
    res.json({
      to: candidate.email || '',
      subject: result.subject,
      html: result.html,
      text: result.text,
      session: resolved.session,
      mode: resolved.mode,
    });
  } catch (error) {
    console.error('[onboarding] day2 preview failed:', error.message);
    res.status(500).json({ error: error.message || 'Could not render preview' });
  }
});

router.post('/candidates/:id/passed-training/preview', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  const parsed = parseQcShiftsInput(req.body?.shifts);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  const user = actor(req);
  const usersFile = (() => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; } })();
  const trackSettings = (() => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
      const map = JSON.parse(row?.value || '{}');
      return map[candidate.track] || map.US;
    } catch (_) { return null; }
  })();
  try {
    const qcShifts = parsed.shifts.map(s => ({
      start: new Date(`${s.start_at.replace(' ', 'T')}Z`),
      end:   new Date(`${s.end_at.replace(' ', 'T')}Z`),
    }));
    const ctx = compose.buildContext({
      candidate, user, usersFile, trackSettings,
      applicationBaseUrl: APPLICATION_BASE_URL,
      qcShifts,
    });
    const result = await compose.composeByKey('passed_training', ctx);
    res.json({
      to: candidate.email || '',
      subject: result.subject,
      html: result.html,
      text: result.text,
    });
  } catch (error) {
    console.error('[onboarding] passed_training preview failed:', error.message);
    res.status(500).json({ error: error.message || 'Could not render preview' });
  }
});

// Commit endpoints — create calendar event, persist to candidate record,
// transition stage, send email. All DB writes happen in a single transaction
// after the calendar/email external calls settle.

async function commitTrainingDay(req, res, day) {
  const trainingSessionsLib = require('./services/training-sessions');
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const allowedPrecursors = day === 1 ? ['Interview Passed', 'Potential Hire'] : ['Training Day 1'];
  if (!allowedPrecursors.includes(candidate.stage)) {
    const label = allowedPrecursors.length === 1 ? allowedPrecursors[0] : allowedPrecursors.slice(0, -1).join(', ') + ' or ' + allowedPrecursors.slice(-1);
    return res.status(409).json({ error: `Candidate must be in ${label} to schedule Training Day ${day}.` });
  }

  const resolved = resolveDayScheduleInput(req, day);
  if (resolved.error) return res.status(400).json({ error: resolved.error });

  const user = actor(req);

  // If creating a new session, do it now so the real Meet link lives in the
  // composed email. Then enroll either way.
  let session = resolved.session;
  if (!session) {
    try {
      session = await trainingSessionsLib.createSession({
        track: candidate.track || 'US',
        day,
        start: resolved.start, end: resolved.end,
        trainerName: resolved.trainerName,
        trainerEmail: resolved.trainerEmail,
        capacity: resolved.capacity,
      }, user);
      recordActivity(user, 'training_session_created', 'training_session', session.id, {
        day, start: session.start_at, capacity: session.capacity,
      });
    } catch (error) {
      console.error(`[onboarding] training day${day} create-session failed:`, error.message);
      return res.status(502).json({ error: `Could not create the Training Day ${day} session. Try again.` });
    }
  }

  // Enroll candidate (adds them as calendar attendee)
  try {
    await trainingSessionsLib.enroll(session.id, candidateId, user);
  } catch (error) {
    console.error(`[onboarding] training day${day} enroll failed:`, error.message);
    const code = error.code === 'capacity_reached' ? 409 : 500;
    return res.status(code).json({ error: error.message });
  }

  // Compose and send the email with the REAL Meet link
  let emailMessageId = null;
  let emailError = null;
  if (candidate.email) {
    try {
      const result = await renderComposedTrainingEmail({
        candidate, day,
        start: resolved.start,
        trainerName: session.trainer_name,
        meetLink: session.meet_link,
        user,
      });
      const sent = await gmail.sendCompose({
        to: candidate.email,
        subject: result.subject,
        html:    result.html,
        plainBody: result.text,
        sentByUser: user,
        candidateId,
        templateKey: day === 1 ? 'training_day1' : 'training_day2',
      });
      emailMessageId = sent.messageId;
    } catch (error) {
      emailError = error.message || 'Email send failed';
      console.error(`[onboarding] training_day${day} email failed:`, emailError);
    }
  }

  // Persist candidate stage + per-day timestamp + session link
  try {
    const persist = db.transaction(() => {
      if (day === 1) {
        db.prepare(`
          UPDATE candidates
          SET stage = 'Training Day 1',
              training_day1_at = ?, training_day1_session_id = ?,
              training_day1_event_id = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `).run(session.start_at, session.id, session.calendar_event_id, candidateId);
      } else {
        db.prepare(`
          UPDATE candidates
          SET stage = 'Training Day 2',
              training_day2_at = ?, training_day2_session_id = ?,
              training_day2_event_id = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `).run(session.start_at, session.id, session.calendar_event_id, candidateId);
      }
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, ?, ?, ?)
      `).run(candidateId, candidate.stage, `Training Day ${day}`, user);
      recordActivity(user, `training_day${day}_scheduled`, 'candidate', candidateId, {
        name: candidate.name,
        session_id: session.id,
        start: session.start_at,
        meet_link: session.meet_link,
        email_sent: Boolean(emailMessageId),
      });
    });
    persist();
    broadcast({ type: 'refresh' });
    res.status(201).json({
      ok: true,
      session,
      emailSent: Boolean(emailMessageId), emailError,
    });
  } catch (error) {
    console.error(`[onboarding] training_day${day} persist failed:`, error.message);
    res.status(500).json({ error: `Could not save Training Day ${day} record.` });
  }
}

router.post('/candidates/:id/training-day1', async (req, res) => commitTrainingDay(req, res, 1));
router.post('/candidates/:id/training-day2', async (req, res) => commitTrainingDay(req, res, 2));

router.post('/candidates/:id/passed-training', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (candidate.stage !== 'Training Day 2') {
    return res.status(409).json({ error: 'Candidate must be in Training Day 2 to pass training.' });
  }

  const parsed = parseQcShiftsInput(req.body?.shifts);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  const user = actor(req);
  const shiftEventIds = [];
  const shiftErrors = [];
  for (let i = 0; i < parsed.shifts.length; i++) {
    const shift = parsed.shifts[i];
    try {
      const { eventId } = await google.createQcShiftEvent({
        candidate,
        start: new Date(`${shift.start_at.replace(' ', 'T')}Z`),
        end:   new Date(`${shift.end_at.replace(' ', 'T')}Z`),
        shiftIndex: i,
        trackName: candidate.track,
      });
      shiftEventIds.push(eventId);
    } catch (error) {
      shiftErrors.push(`Shift ${i + 1}: ${error.message}`);
      for (const id of shiftEventIds) {
        try { await google.cancelEvent(id); } catch (_) {}
      }
      return res.status(502).json({ error: `Could not create QC shift events: ${shiftErrors.join('; ')}` });
    }
  }

  let emailMessageId = null;
  let emailError = null;
  if (candidate.email) {
    try {
      const usersFile = (() => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; } })();
      const trackSettings = (() => {
        try {
          const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
          const map = JSON.parse(row?.value || '{}');
          return map[candidate.track] || map.US;
        } catch (_) { return null; }
      })();
      const qcShiftObjs = parsed.shifts.map(s => ({
        start: new Date(`${s.start_at.replace(' ', 'T')}Z`),
        end:   new Date(`${s.end_at.replace(' ', 'T')}Z`),
      }));
      const ctx = compose.buildContext({
        candidate, user, usersFile, trackSettings,
        applicationBaseUrl: APPLICATION_BASE_URL,
        qcShifts: qcShiftObjs,
      });
      const result = await compose.composeByKey('passed_training', ctx);
      const sent = await gmail.sendCompose({
        to: candidate.email,
        subject: result.subject,
        html:    result.html,
        plainBody: result.text,
        sentByUser: user,
        candidateId,
        templateKey: 'passed_training',
      });
      emailMessageId = sent.messageId;
    } catch (error) {
      emailError = error.message || 'Email send failed';
      console.error('[onboarding] passed_training email failed:', emailError);
    }
  }

  try {
    const persist = db.transaction(() => {
      db.prepare(`
        UPDATE candidates
        SET stage = 'Passed Training',
            qc_shifts_json = ?,
            qc_shift_event_ids_json = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(
        JSON.stringify(parsed.shifts),
        JSON.stringify(shiftEventIds),
        candidateId,
      );
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, 'Training Day 2', 'Passed Training', ?)
      `).run(candidateId, user);
      recordActivity(user, 'passed_training_recorded', 'candidate', candidateId, {
        name: candidate.name,
        shifts: parsed.shifts,
        event_ids: shiftEventIds,
        email_sent: Boolean(emailMessageId),
      });
    });
    persist();
    broadcast({ type: 'refresh' });
    res.status(201).json({
      ok: true, shifts: parsed.shifts, eventIds: shiftEventIds,
      emailSent: Boolean(emailMessageId), emailError,
    });
  } catch (error) {
    console.error('[onboarding] passed_training persist failed:', error.message);
    res.status(500).json({ error: 'Could not save Passed Training record.' });
  }
});

// ─── Group training sessions ────────────────────────────────────────────────

const trainingSessions = require('./services/training-sessions');

router.get('/training/sessions', (req, res) => {
  const track = req.query.track || 'US';
  const day = req.query.day ? Number(req.query.day) : null;
  const from = req.query.from || toSqlDate(new Date());
  const through = req.query.through || null;
  res.json({ sessions: trainingSessions.listSessions({ track, day, from, through }) });
});

router.get('/training/sessions/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const session = trainingSessions.getSession(id);
  if (!session) return res.status(404).json({ error: 'Not found' });
  const roster = trainingSessions.getRoster(id);
  res.json({ session, roster });
});

router.post('/training/sessions', async (req, res) => {
  const { track, day, date, time, durationMinutes, trainerName, trainerEmail, capacity, notes } = req.body || {};
  if (![1, 2].includes(Number(day))) return res.status(400).json({ error: 'day must be 1 or 2' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  if (!/^\d{2}:\d{2}$/.test(String(time))) return res.status(400).json({ error: 'time must be HH:MM' });

  const start = new Date(`${date}T${time}:00-05:00`);
  const duration = Math.max(30, Math.min(600, Number(durationMinutes) || 240));
  const end = new Date(start.getTime() + duration * 60000);
  try {
    const session = await trainingSessions.createSession({
      track: track || 'US', day: Number(day), start, end,
      trainerName, trainerEmail, capacity, notes,
    }, actor(req));
    recordActivity(actor(req), 'training_session_created', 'training_session', session.id, {
      day: session.day, start: session.start_at, capacity: session.capacity,
    });
    broadcast({ type: 'refresh' });
    res.status(201).json({ session });
  } catch (error) {
    const code = error.code === 'calendar_create_failed' ? 502 : 500;
    res.status(code).json({ error: error.message });
  }
});

router.post('/training/sessions/:id/attendance', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const { candidateId, attendance, notes } = req.body || {};
  if (!candidateId) return res.status(400).json({ error: 'candidateId required' });
  try {
    trainingSessions.updateAttendance(id, Number(candidateId), attendance, notes);
    recordActivity(actor(req), 'training_attendance_marked', 'training_session', id, {
      candidate_id: Number(candidateId), attendance,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/training/sessions/:id/move', async (req, res) => {
  const fromId = Number(req.params.id);
  const toId = Number(req.body?.toSessionId);
  const candidateId = Number(req.body?.candidateId);
  if (!fromId || !toId || !candidateId) return res.status(400).json({ error: 'from/to session ids and candidateId required' });
  try {
    const result = await trainingSessions.moveCandidate(fromId, toId, candidateId);
    recordActivity(actor(req), 'training_candidate_moved', 'candidate', candidateId, {
      from_session_id: fromId, to_session_id: toId,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true, ...result });
  } catch (error) {
    const code = error.code === 'not_found' ? 404
              : error.code === 'day_mismatch' ? 400 : 500;
    res.status(code).json({ error: error.message });
  }
});

// Per-trainee outcome. action = 'advance' | 'fail' | 'no_show'.
// advance + day=1 → Training Day 2 (needs new session_id in body)
// advance + day=2 → Passed Training (needs qc_shifts flow afterwards)
// fail      → Rejected (Failed training / Failed QC based on day)
// no_show   → No-Show
router.post('/training/sessions/:id/trainee-outcome', async (req, res) => {
  const sessionId  = Number(req.params.id);
  const candidateId = Number(req.body?.candidateId);
  const action     = String(req.body?.action || '').trim();
  const nextSessionId = req.body?.nextSessionId ? Number(req.body.nextSessionId) : null;
  if (!['advance', 'fail', 'no_show'].includes(action)) return res.status(400).json({ error: 'action must be advance/fail/no_show' });
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'candidateId required' });

  const session = trainingSessions.getSession(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const user = actor(req);
  const day = Number(session.day);
  const expectedStage = day === 1 ? 'Training Day 1' : 'Training Day 2';
  if (candidate.stage !== expectedStage) {
    return res.status(409).json({ error: `Candidate is in ${candidate.stage}, expected ${expectedStage}.` });
  }

  // Handle 'advance' separately — needs a target (another session for day1→day2,
  // or the Passed Training modal flow for day2→passed).
  if (action === 'advance') {
    if (day === 1) {
      if (!nextSessionId) return res.status(400).json({ error: 'nextSessionId required to advance to Day 2' });
      // Enroll in day2 session, flip stage
      try {
        const enrollResult = await trainingSessions.enroll(nextSessionId, candidateId, user);
        if (enrollResult.session.day !== 2) return res.status(400).json({ error: 'nextSessionId must be a Day 2 session' });
        db.transaction(() => {
          db.prepare(`
            UPDATE candidate_training
              SET status = 'completed', outcome_at = datetime('now')
              WHERE candidate_id = ? AND training_session_id = ?
          `).run(candidateId, sessionId);
          db.prepare(`
            UPDATE candidates
              SET stage = 'Training Day 2',
                  training_day2_at = ?, training_day2_session_id = ?,
                  training_day2_event_id = ?, updated_at = datetime('now')
              WHERE id = ?
          `).run(enrollResult.session.start_at, enrollResult.session.id, enrollResult.session.calendar_event_id, candidateId);
          db.prepare(`
            INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
            VALUES (?, 'Training Day 1', 'Training Day 2', ?)
          `).run(candidateId, user);
          recordActivity(user, 'trainee_advanced', 'candidate', candidateId, {
            name: candidate.name, from_session_id: sessionId, to_session_id: nextSessionId,
          });
        })();
        broadcast({ type: 'refresh' });
        return res.json({ ok: true, nextStage: 'Training Day 2' });
      } catch (error) {
        const code = error.code === 'capacity_reached' ? 409 : 500;
        return res.status(code).json({ error: error.message });
      }
    }
    if (day === 2) {
      // Day 2 → Passed Training requires the QC-shifts modal. Return the
      // code that the client already knows how to handle.
      return res.status(409).json({
        error: 'Use the QC-shifts scheduler to move the candidate to Passed Training.',
        code: 'needs_qc_shifts_modal',
      });
    }
  }

  // Fail / No-show — terminal transitions. Log + stage history + outcome.
  const nextStage = action === 'fail' ? 'Rejected' : 'No-Show';
  const rejectionReason = action === 'fail'
    ? (day === 2 ? 'Failed training' : 'Failed training')
    : null;

  try {
    db.transaction(() => {
      db.prepare(`
        UPDATE candidate_training
        SET status = ?, outcome_at = datetime('now')
        WHERE candidate_id = ? AND training_session_id = ?
      `).run(action === 'fail' ? 'failed' : 'no_show', candidateId, sessionId);
      db.prepare(`
        UPDATE candidates
        SET stage = ?, updated_at = datetime('now')
        ${action === 'fail' ? ', rejection_reason = ?' : ''}
        WHERE id = ?
      `).run(...(action === 'fail' ? [nextStage, rejectionReason, candidateId] : [nextStage, candidateId]));
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, ?, ?, ?)
      `).run(candidateId, expectedStage, nextStage, user);
      recordActivity(user, `trainee_${action}`, 'candidate', candidateId, {
        name: candidate.name, session_id: sessionId, day,
        rejection_reason: rejectionReason || undefined,
      });
    })();
    broadcast({ type: 'refresh' });
    res.json({ ok: true, nextStage });
  } catch (error) {
    console.error('[onboarding] trainee outcome failed:', error.message);
    res.status(500).json({ error: 'Could not record trainee outcome.' });
  }
});

// Reschedule a session (update start/end + calendar event). Attendees stay
// enrolled and get the Google event update email (sendUpdates=all).
router.patch('/training/sessions/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const session = trainingSessions.getSession(id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.status !== 'scheduled') return res.status(409).json({ error: 'Session is not active' });

  const patch = req.body || {};
  const hasSchedule = patch.date && patch.time;
  let newStart = null;
  let newEnd   = null;
  if (hasSchedule) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    if (!/^\d{2}:\d{2}$/.test(patch.time))      return res.status(400).json({ error: 'time must be HH:MM' });
    newStart = new Date(`${patch.date}T${patch.time}:00-05:00`);
    const duration = Math.max(30, Math.min(600, Number(patch.durationMinutes) || 240));
    newEnd = new Date(newStart.getTime() + duration * 60000);
    try {
      await google.updateInterviewEvent(session.calendar_event_id, {
        candidate: { name: session.title },
        start: newStart, end: newEnd,
        attendees: [],
        notes: '',
      });
    } catch (error) {
      return res.status(502).json({ error: `Calendar update failed: ${error.message}` });
    }
  }
  const fields = [];
  const params = [];
  if (hasSchedule) {
    fields.push('start_at = ?', 'end_at = ?');
    params.push(toSqlDate(newStart), toSqlDate(newEnd));
  }
  if (patch.trainerName  !== undefined) { fields.push('trainer_name = ?');  params.push(patch.trainerName || null); }
  if (patch.trainerEmail !== undefined) { fields.push('trainer_email = ?'); params.push(patch.trainerEmail || null); }
  if (patch.capacity     !== undefined) { fields.push('capacity = ?');      params.push(patch.capacity == null ? null : Number(patch.capacity)); }
  if (patch.notes        !== undefined) { fields.push('notes = ?');         params.push(patch.notes || null); }
  if (!fields.length) return res.json({ session });
  fields.push("updated_at = datetime('now')");
  params.push(id);
  db.prepare(`UPDATE training_sessions SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  recordActivity(actor(req), 'training_session_rescheduled', 'training_session', id, {
    changed_fields: Object.keys(patch),
    new_start: newStart?.toISOString(),
  });
  broadcast({ type: 'refresh' });
  res.json({ session: trainingSessions.getSession(id) });
});

// Cancel a session: delete the calendar event, mark cancelled, remove attendees.
// Enrolled candidates fall back to Interview Passed (Day 1) or Training Day 1 (Day 2).
router.post('/training/sessions/:id/cancel', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const session = trainingSessions.getSession(id);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  if (session.calendar_event_id) {
    try { await google.cancelEvent(session.calendar_event_id); }
    catch (error) { console.error('[onboarding] cancelEvent failed:', error.message); }
  }
  const rollbackStage = session.day === 2 ? 'Training Day 1' : 'Interview Passed';
  db.transaction(() => {
    db.prepare("UPDATE training_sessions SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?").run(id);
    const enrolled = db.prepare(`
      SELECT candidate_id FROM candidate_training
      WHERE training_session_id = ? AND status = 'enrolled'
    `).all(id);
    for (const row of enrolled) {
      db.prepare("UPDATE candidate_training SET status = 'moved', outcome_at = datetime('now') WHERE candidate_id = ? AND training_session_id = ?")
        .run(row.candidate_id, id);
      db.prepare(`
        UPDATE candidates
        SET stage = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(rollbackStage, row.candidate_id);
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, ?, ?, ?)
      `).run(row.candidate_id, session.day === 2 ? 'Training Day 2' : 'Training Day 1', rollbackStage, actor(req));
    }
    recordActivity(actor(req), 'training_session_cancelled', 'training_session', id, {
      rolled_back: enrolled.length, rollback_stage: rollbackStage,
    });
  })();
  broadcast({ type: 'refresh' });
  res.json({ ok: true, rolledBack: true });
});

router.post('/candidates/:id/outcome', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = db.prepare('SELECT id, name, stage FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (candidate.stage !== 'Interview Set') {
    return res.status(409).json({ error: 'Candidate is not currently in Interview Set.' });
  }

  const { outcome, rejectionReason, rejectionNotes, notes } = req.body || {};
  const outcomeMap = {
    passed:     'Interview Passed',
    no_show:    'No-Show',
    not_a_fit:  'Rejected',
  };
  const nextStage = outcomeMap[outcome];
  if (!nextStage) return res.status(400).json({ error: 'Invalid outcome', outcomes: Object.keys(outcomeMap) });

  if (nextStage === 'Rejected') {
    if (!String(rejectionReason || '').trim()) {
      return res.status(409).json({
        error: 'A rejection reason is required.',
        code: 'needs_rejection_reason',
        reasons: REJECTION_REASONS,
      });
    }
    if (!REJECTION_REASONS.includes(String(rejectionReason))) {
      return res.status(400).json({ error: 'Pick a valid rejection reason.', reasons: REJECTION_REASONS });
    }
  }

  const user = actor(req);
  try {
    const tx = db.transaction(() => {
      // Mark the active interview with the outcome
      const activeInterview = fetchActiveInterview(candidateId);
      if (activeInterview) {
        db.prepare(`
          UPDATE interviews
          SET outcome = ?, outcome_notes = ?, outcome_at = datetime('now')
          WHERE id = ?
        `).run(outcome, String(notes || '').trim() || null, activeInterview.id);
      }
      db.prepare("UPDATE candidates SET stage = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextStage, candidateId);
      if (nextStage === 'Rejected') {
        db.prepare('UPDATE candidates SET rejection_reason = ?, rejection_notes = ? WHERE id = ?')
          .run(String(rejectionReason), String(rejectionNotes || '').trim() || null, candidateId);
      }
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, 'Interview Set', ?, ?)
      `).run(candidateId, nextStage, user);
      recordActivity(user, 'interview_outcome_recorded', 'candidate', candidateId, {
        name: candidate.name,
        outcome,
        next_stage: nextStage,
        rejection_reason: rejectionReason || undefined,
        interview_id: activeInterview?.id,
      });
    });
    tx();
    broadcast({ type: 'refresh' });
    res.json({ ok: true, nextStage });
  } catch (error) {
    console.error('[onboarding] outcome record failed:', error.message);
    res.status(500).json({ error: 'Could not record outcome.' });
  }
});

router.get('/rejection-reasons', (req, res) => {
  res.json({ reasons: REJECTION_REASONS });
});

// ─── Home page (alerts + action queue + today + reports) ────────────────────

router.get('/home/alerts', (req, res) => {
  res.json(home.getAlerts({ trackId: req.query.trackId }));
});

router.get('/home/action-queue', (req, res) => {
  res.json(home.getActionQueue({
    trackId: req.query.trackId,
    me: actor(req),
    ownerFilter: req.query.owner || 'all',
  }));
});

router.get('/home/today', (req, res) => {
  res.json(home.getToday({ trackId: req.query.trackId }));
});

router.get('/home/reports/:name', (req, res) => {
  const fn = home.REPORTS[req.params.name];
  if (!fn) return res.status(404).json({ error: 'Report not found' });
  try {
    res.json(fn({
      trackId: req.query.trackId,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
    }));
  } catch (error) {
    console.error('[onboarding/home]', req.params.name, 'failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get('/home/reports/:name/export.csv', (req, res) => {
  const fn = home.REPORTS[req.params.name];
  if (!fn) return res.status(404).send('Report not found');
  try {
    const data = fn({
      trackId: req.query.trackId,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
    });
    // Flatten to CSV: pick the first array-valued property
    const arrKey = Object.keys(data).find(k => Array.isArray(data[k]));
    if (!arrKey || data[arrKey].length === 0) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="onboarding-${req.params.name}-${new Date().toISOString().slice(0,10)}.csv"`);
      res.send('no data\n');
      return;
    }
    const headers = Object.keys(data[arrKey][0]);
    const escape = v => {
      if (v == null) return '';
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.join(',')];
    for (const row of data[arrKey]) lines.push(headers.map(h => escape(row[h])).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="onboarding-${req.params.name}-${new Date().toISOString().slice(0,10)}.csv"`);
    recordActivity(actor(req), 'report_exported', 'report', req.params.name, { trackId: req.query.trackId });
    res.send(lines.join('\r\n'));
  } catch (error) {
    console.error('[onboarding/home] CSV export failed:', error.message);
    res.status(500).send(error.message);
  }
});

router.post('/candidates/:id/claim', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const action = String(req.body?.action || 'claim');
  const candidate = db.prepare('SELECT id, name FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  const me = actor(req);
  try {
    if (action === 'release') {
      db.prepare("UPDATE candidates SET owner_user = NULL, updated_at = datetime('now') WHERE id = ?").run(candidateId);
      recordActivity(me, 'candidate_released', 'candidate', candidateId, { name: candidate.name });
    } else {
      db.prepare("UPDATE candidates SET owner_user = ?, updated_at = datetime('now') WHERE id = ?").run(me, candidateId);
      recordActivity(me, 'candidate_claimed', 'candidate', candidateId, { name: candidate.name });
    }
    home.invalidate();
    broadcast({ type: 'refresh' });
    res.json({ ok: true, owner: action === 'release' ? null : me });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Email templates ────────────────────────────────────────────────────────

router.get('/templates', (req, res) => {
  const rows = templates.listTemplates({
    track:    req.query.track,
    position: req.query.position,
    search:   req.query.q,
  });
  // Decorate rows with a flag telling the UI "this template is rendered by
  // the MJML composer, DB edits here do nothing". The UI shows a lock badge
  // and swaps the editor for a preview.
  const decorated = rows.map(r => ({
    ...r,
    composer_managed: templates.COMPOSER_MANAGED_KEYS.has(r.key),
  }));
  res.json({
    templates: decorated,
    mergeFields: templates.MERGE_FIELDS,
    templateKeys: templates.TEMPLATE_KEYS,
    composerManagedKeys: [...templates.COMPOSER_MANAGED_KEYS],
  });
});

router.get('/templates/:id', (req, res) => {
  const row = templates.getTemplateById(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Template not found' });
  res.json({ template: row });
});

router.patch('/templates/:id', requireSuperAdmin, (req, res) => {
  const existing = templates.getTemplateById(Number(req.params.id));
  if (existing && templates.COMPOSER_MANAGED_KEYS.has(existing.key)) {
    return res.status(409).json({
      error: `"${existing.key}" is rendered by the MJML composer. Edit it in server/onboarding/email/templates-us.js — DB edits have no effect.`,
      code: 'composer_managed',
    });
  }
  try {
    const updated = templates.updateTemplate(
      Number(req.params.id),
      {
        subject: req.body?.subject,
        body:    req.body?.body,
        body_html: req.body?.body_html,
        name:    req.body?.name,
        active:  req.body?.active,
      },
      actor(req),
    );
    recordActivity(actor(req), 'template_edited', 'template', updated.id, {
      key: updated.key, version: updated.version,
    });
    broadcast({ type: 'refresh' });
    res.json({ template: updated });
  } catch (error) {
    console.error('[onboarding] template update failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get('/templates/:id/versions', (req, res) => {
  const list = templates.listVersions(Number(req.params.id));
  res.json({ versions: list });
});

router.post('/templates/:id/restore/:versionId', requireSuperAdmin, (req, res) => {
  try {
    const restored = templates.restoreVersion(
      Number(req.params.id),
      Number(req.params.versionId),
      actor(req),
    );
    recordActivity(actor(req), 'template_restored', 'template', restored.id, {
      key: restored.key, restored_from_version_id: Number(req.params.versionId),
    });
    broadcast({ type: 'refresh' });
    res.json({ template: restored });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/templates/:id/preview', (req, res) => {
  const row = templates.getTemplateById(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Template not found' });
  const candidateId = Number(req.body?.candidateId);
  let merge;
  if (Number.isInteger(candidateId) && candidateId > 0) {
    const candidate = fetchCandidate(candidateId);
    if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
    merge = templates.buildMergeContext({
      candidate,
      interview: fetchActiveInterview(candidateId),
      sender: { name: req.user?.name, email: actor(req) },
      applicationBaseUrl: APPLICATION_BASE_URL,
    });
  } else {
    merge = templates.sampleMergeContext();
  }
  const subject = templates.render(row.subject, merge);
  const body    = templates.render(row.body_html || row.body, merge);
  const missing = [...new Set([
    ...templates.findMissingPlaceholders(subject),
    ...templates.findMissingPlaceholders(body),
  ])];
  res.json({ subject, body, missing });
});

router.post('/templates/:id/send-test', requireSuperAdmin, async (req, res) => {
  const row = templates.getTemplateById(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Template not found' });
  const to = actor(req);
  try {
    const merge = templates.sampleMergeContext();
    merge.sender_name = req.user?.name || to;
    const subject = `[TEST] ${templates.render(row.subject, merge)}`;
    const body    = `(Template test send — merge fields filled with sample data.)\n\n${templates.render(row.body_html || row.body, merge)}`;
    const result = await gmail.sendCompose({ to, subject, body, sentByUser: to });
    recordActivity(to, 'template_test_sent', 'template', row.id, { key: row.key });
    res.json({ ok: true, messageId: result.messageId, to });
  } catch (error) {
    console.error('[onboarding] template test send failed:', error.message);
    res.status(502).json({ error: error.message });
  }
});

router.get('/triggers', (req, res) => {
  res.json({ triggers: templates.listTriggers() });
});

router.get('/candidates/:id/trigger-preview', (req, res) => {
  const candidateId = Number(req.params.id);
  const triggerKey = String(req.query.trigger || '');
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  if (!triggerKey) return res.status(400).json({ error: 'trigger query param required' });
  const trigger = templates.getTrigger(triggerKey);
  if (!trigger) return res.status(404).json({ error: 'Trigger not found' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const template = templates.getTemplate(trigger.template_key);
  if (!template) return res.status(404).json({ error: `Template '${trigger.template_key}' not found` });
  const merge = templates.buildMergeContext({
    candidate,
    interview: fetchActiveInterview(candidateId),
    sender: { name: req.user?.name, email: actor(req) },
    applicationBaseUrl: APPLICATION_BASE_URL,
  });
  const subject = templates.render(template.subject, merge);
  const body    = templates.render(template.body_html || template.body, merge);
  const missing = [...new Set([
    ...templates.findMissingPlaceholders(subject),
    ...templates.findMissingPlaceholders(body),
  ])];
  res.json({
    trigger,
    template: { id: template.id, key: template.key, name: template.name },
    subject,
    body,
    to: candidate.email || '',
    missing,
  });
});

router.post('/candidates/:id/send-trigger', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const { triggerKey, subject, body, to } = req.body || {};
  if (!triggerKey) return res.status(400).json({ error: 'triggerKey required' });
  if (!to || !subject || !body) return res.status(400).json({ error: 'to, subject, and body are required' });
  const missing = [...new Set([
    ...templates.findMissingPlaceholders(subject),
    ...templates.findMissingPlaceholders(body),
  ])];
  if (missing.length) {
    return res.status(400).json({ error: `Unresolved merge fields: ${missing.join(', ')}`, missing });
  }
  const trigger = templates.getTrigger(triggerKey);
  if (trigger?.send_mode === 'off') {
    return res.status(409).json({ error: `Trigger '${triggerKey}' is set to off.` });
  }

  // Look up the template version at send time for audit
  const template = trigger ? templates.getTemplate(trigger.template_key) : null;

  const user = actor(req);
  try {
    const result = await gmail.sendCompose({
      to: String(to), subject: String(subject), body: String(body),
      sentByUser: user,
      candidateId,
      templateKey: trigger?.template_key || null,
      templateVersion: template?.version || null,
    });
    recordActivity(user, 'trigger_sent', 'candidate', candidateId, {
      name: candidate.name, trigger_key: triggerKey,
      template_key: trigger?.template_key,
      template_version: template?.version,
      messageId: result.messageId,
      reply_to_tag: result.replyTo,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true, messageId: result.messageId, replyTo: result.replyTo });
  } catch (error) {
    console.error('[onboarding] trigger send failed:', error.message);
    res.status(502).json({ error: error.message });
  }
});

// ─── Application forms (admin) ──────────────────────────────────────────────

router.get('/application-forms', (req, res) => {
  res.json({ forms: applicationForm.listForms() });
});

router.get('/application-forms/:id', (req, res) => {
  const form = applicationForm.getForm(Number(req.params.id));
  if (!form) return res.status(404).json({ error: 'Form not found' });
  res.json({ form: { ...form, schema: JSON.parse(form.schema_json) } });
});

router.patch('/application-forms/:id', requireSuperAdmin, (req, res) => {
  try {
    const updated = applicationForm.updateForm(
      Number(req.params.id),
      { schema: req.body?.schema, active: req.body?.active },
      actor(req),
    );
    recordActivity(actor(req), 'application_form_edited', 'application_form', updated.id, {
      version: updated.version,
    });
    broadcast({ type: 'refresh' });
    res.json({ form: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/application-forms/:id/versions', (req, res) => {
  res.json({ versions: applicationForm.listVersions(Number(req.params.id)) });
});

router.post('/application-forms/:id/restore/:version', requireSuperAdmin, (req, res) => {
  try {
    const restored = applicationForm.restoreVersion(
      Number(req.params.id),
      Number(req.params.version),
      actor(req),
    );
    recordActivity(actor(req), 'application_form_restored', 'application_form', restored.id, {
      version: restored.version,
    });
    broadcast({ type: 'refresh' });
    res.json({ form: restored });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/candidates/:id/application', (req, res) => {
  const candidateId = Number(req.params.id);
  const sub = db.prepare(`
    SELECT * FROM application_submissions
    WHERE candidate_id = ?
    ORDER BY submitted_at DESC LIMIT 1
  `).get(candidateId);
  if (!sub) return res.json({ submitted: false });
  let form = null;
  if (sub.form_version) {
    // Find the form for this candidate and pull the right version
    const candidate = fetchCandidate(candidateId);
    const current = applicationForm.resolveFormForCandidate(candidate);
    if (current) {
      const schema = current.version === sub.form_version
        ? JSON.parse(current.schema_json)
        : applicationForm.getVersionSchema(current.id, sub.form_version);
      form = { id: current.id, version: sub.form_version, schema };
    }
  }
  res.json({
    submitted: true,
    submission: {
      id: sub.id,
      submitted_at: sub.submitted_at,
      answers: JSON.parse(sub.answers_json),
      form_version: sub.form_version,
      ip_address: sub.ip_address,
      user_agent: sub.user_agent,
      knockout_flags: JSON.parse(sub.knockout_flags_json || '[]'),
      resume_s3_key: sub.resume_s3_key,
      signature: sub.signature_text,
    },
    form,
  });
});

router.patch('/triggers/:trigger_key', requireSuperAdmin, (req, res) => {
  try {
    const updated = templates.setTrigger({
      trigger_key:   String(req.params.trigger_key),
      template_key:  String(req.body?.template_key || ''),
      send_mode:     String(req.body?.send_mode || 'confirm'),
      delay_minutes: Number(req.body?.delay_minutes) || 0,
    }, actor(req));
    recordActivity(actor(req), 'trigger_updated', 'trigger', req.params.trigger_key, {
      template_key: updated.template_key, send_mode: updated.send_mode,
    });
    broadcast({ type: 'refresh' });
    res.json({ trigger: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/lifecycle-options', (req, res) => {
  res.json({
    lifecycleStatuses: LIFECYCLE_STATUSES,
    separationTypes: SEPARATION_TYPES,
    rehireOptions: REHIRE_OPTIONS,
  });
});

router.post('/candidates/:id/set-active', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  if (!isSuperAdmin(req) && req.user?.role !== 'onboarding'
      && !(req.user?.additionalRoles || []).includes('onboarding')) {
    return res.status(403).json({ error: 'super_admin or onboarding role required' });
  }
  const candidate = db.prepare('SELECT id, name, lifecycle_status FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (candidate.lifecycle_status !== 'hired') {
    return res.status(409).json({ error: `Only hired candidates can be moved to Active (currently ${candidate.lifecycle_status}).` });
  }
  try {
    db.prepare("UPDATE candidates SET lifecycle_status = 'active', updated_at = datetime('now') WHERE id = ?").run(candidateId);
    recordActivity(actor(req), 'lifecycle_set_active', 'candidate', candidateId, { name: candidate.name });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] set-active failed:', error.message);
    res.status(500).json({ error: 'Could not set active.' });
  }
});

router.post('/candidates/:id/separate', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = db.prepare('SELECT id, name, lifecycle_status FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (!['hired', 'active'].includes(candidate.lifecycle_status)) {
    return res.status(409).json({ error: `Only hired or active people can be separated (currently ${candidate.lifecycle_status}).` });
  }

  const { separationDate, separationType, separationNotes, rehireEligible } = req.body || {};
  if (!separationType || !SEPARATION_TYPES.includes(String(separationType))) {
    return res.status(400).json({ error: 'Invalid separation type', types: SEPARATION_TYPES });
  }
  if (!rehireEligible || !REHIRE_OPTIONS.includes(String(rehireEligible))) {
    return res.status(400).json({ error: 'Invalid rehire eligible value', options: REHIRE_OPTIONS });
  }
  const effectiveDate = separationDate && /^\d{4}-\d{2}-\d{2}$/.test(separationDate)
    ? separationDate
    : new Date().toISOString().slice(0, 10);

  try {
    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE candidates
        SET lifecycle_status = 'separated',
            separation_date = ?,
            separation_type = ?,
            separation_notes = ?,
            rehire_eligible = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(
        effectiveDate,
        String(separationType),
        String(separationNotes || '').trim() || null,
        String(rehireEligible),
        candidateId,
      );
      recordActivity(actor(req), 'lifecycle_separated', 'candidate', candidateId, {
        name: candidate.name,
        separation_type: separationType,
        rehire_eligible: rehireEligible,
      });
    });
    tx();
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] separate failed:', error.message);
    res.status(500).json({ error: 'Could not record separation.' });
  }
});

// ─── Interview scheduling ───────────────────────────────────────────────────

function validateInterviewInput(body) {
  const startAt = typeof body?.startAt === 'string' ? body.startAt.trim() : '';
  const durationMin = Number(body?.durationMin ?? 30);
  const interviewerEmail = typeof body?.interviewerEmail === 'string'
    ? body.interviewerEmail.trim().toLowerCase()
    : '';
  const notes = typeof body?.notes === 'string' ? body.notes : '';
  const inviteCandidate = Boolean(body?.inviteCandidate);

  if (!startAt) return { error: 'Start time is required' };
  const start = new Date(startAt);
  if (isNaN(start.getTime())) return { error: 'Invalid start time' };
  if (!Number.isFinite(durationMin) || durationMin < 5 || durationMin > 600) {
    return { error: 'Duration must be between 5 and 600 minutes' };
  }
  if (!interviewerEmail) return { error: 'Interviewer is required' };

  const interviewer = listInterviewers().find(u => u.email === interviewerEmail);
  if (!interviewer) return { error: 'Interviewer is not an onboarding user' };

  const end = new Date(start.getTime() + durationMin * 60000);
  return { start, end, durationMin, interviewerEmail, interviewer, notes, inviteCandidate };
}

router.post('/candidates/:id/interview/preview', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const parsed = validateInterviewInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  const mode = req.body?.mode === 'reschedule' ? 'reschedule' : 'invite';
  const composerKey = mode === 'reschedule' ? 'interview_reschedule' : 'interview_invite';

  // Use the existing interview's meet_link for reschedule preview so the
  // candidate sees the real link they'll use.
  let existingMeetLink = null;
  if (mode === 'reschedule') {
    const row = db.prepare(`
      SELECT meet_link FROM interviews WHERE candidate_id = ? AND status = 'scheduled'
      ORDER BY id DESC LIMIT 1
    `).get(candidateId);
    existingMeetLink = row?.meet_link || null;
  }

  const usersFile = (() => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; } })();
  const trackSettings = (() => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
      const map = JSON.parse(row?.value || '{}');
      return map[candidate.track] || map.US;
    } catch (_) { return null; }
  })();

  try {
    const ctx = compose.buildContext({
      candidate,
      user: actor(req),
      usersFile,
      trackSettings,
      applicationBaseUrl: APPLICATION_BASE_URL,
      interview: {
        start: parsed.start,
        end:   parsed.end,
        interviewer_name: parsed.interviewer.name,
        meet_link: existingMeetLink || 'https://meet.google.com/pending-at-send-time',
        duration_min: parsed.durationMin,
      },
    });
    const result = await compose.composeByKey(composerKey, ctx);
    res.json({
      to: candidate.email || '',
      subject: result.subject,
      html:    result.html,
      text:    result.text,
      mode,
    });
  } catch (error) {
    console.error('[onboarding] interview preview failed:', error.message);
    res.status(500).json({ error: error.message || 'Could not render preview' });
  }
});

router.post('/candidates/:id/interview', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const existing = fetchActiveInterview(candidateId);
  if (existing) {
    return res.status(409).json({
      error: 'An interview is already scheduled. Reschedule or cancel it first.',
      interview: existing,
    });
  }

  const parsed = validateInterviewInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (parsed.start.getTime() < Date.now()) {
    return res.status(400).json({ error: 'Start time must be in the future' });
  }

  const recipientEmail = typeof req.body?.recipientEmail === 'string'
    ? req.body.recipientEmail.trim()
    : (candidate.email || '');
  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const bodyText = typeof req.body?.body === 'string' ? req.body.body : '';
  if (!recipientEmail) return res.status(400).json({ error: 'Candidate email is required to send the invite' });
  // subject/body no longer required — the composer owns both. Kept in the payload
  // only for the (deprecated) preview-edit UX; server ignores them for interview sends.

  const user = actor(req);

  let eventId;
  let meetLink;
  try {
    const event = await google.createInterviewEvent({
      candidate,
      start: parsed.start,
      end: parsed.end,
      attendees: parsed.inviteCandidate && candidate.email ? [candidate.email] : [],
      notes: parsed.notes,
    });
    eventId = event.eventId;
    meetLink = event.meetLink;
  } catch (error) {
    console.error('[onboarding] createInterviewEvent failed:', error.message);
    return res.status(502).json({ error: 'Could not create the calendar event. Try again.' });
  }

  // Compose the branded invite with the real Meet link. Ignore any
  // client-sent body (older UI sent plain text); the composer is the source
  // of truth. Keep client-sent subject only as a fallback.
  let emailMessageId = null;
  let emailError = null;
  try {
    const usersFile = (() => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; } })();
    const trackSettings = (() => {
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
        const map = JSON.parse(row?.value || '{}');
        return map[candidate.track] || map.US;
      } catch (_) { return null; }
    })();
    const ctx = compose.buildContext({
      candidate,
      user: actor(req),
      usersFile,
      trackSettings,
      applicationBaseUrl: APPLICATION_BASE_URL,
      interview: {
        start: parsed.start, end: parsed.end,
        interviewer_name: parsed.interviewer.name,
        meet_link: meetLink,
        duration_min: parsed.durationMin,
      },
    });
    const result = await compose.composeByKey('interview_invite', ctx);
    const sent = await gmail.sendCompose({
      to: recipientEmail,
      subject: result.subject,
      html:    result.html,
      plainBody: result.text,
      sentByUser: actor(req),
      candidateId,
      templateKey: 'interview_invite',
    });
    emailMessageId = sent.messageId;
  } catch (error) {
    emailError = error.message || 'Email send failed';
    console.error('[onboarding] interview invite send failed:', emailError);
  }

  let interviewId;
  try {
    const persist = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO interviews
          (candidate_id, calendar_event_id, meet_link, start_at, end_at,
           interviewer_email, interviewer_name, notes, candidate_invited,
           email_message_id, email_subject, email_to, status, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?)
      `).run(
        candidateId, eventId, meetLink,
        toSqlDate(parsed.start), toSqlDate(parsed.end),
        parsed.interviewer.email, parsed.interviewer.name, parsed.notes || null,
        parsed.inviteCandidate ? 1 : 0,
        emailMessageId, subject, recipientEmail, user,
      );
      db.prepare("UPDATE candidates SET stage = 'Interview Set', updated_at = datetime('now') WHERE id = ?")
        .run(candidateId);
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, ?, 'Interview Set', ?)
      `).run(candidateId, candidate.stage, user);
      recordActivity(user, 'interview_scheduled', 'candidate', candidateId, {
        name: candidate.name,
        interviewer: parsed.interviewer.name,
        start: parsed.start.toISOString(),
        email_sent: Boolean(emailMessageId),
        stub: google.isStub,
      });
      return result.lastInsertRowid;
    });
    interviewId = persist();
  } catch (error) {
    console.error('[onboarding] Failed to persist interview:', error.message);
    try { await google.cancelInterviewEvent(eventId); } catch (_) {}
    return res.status(500).json({ error: 'Could not save the interview. The calendar event was rolled back.' });
  }

  broadcast({ type: 'refresh' });
  res.status(201).json({
    interviewId,
    meetLink,
    emailSent: Boolean(emailMessageId),
    emailError,
    stub: google.isStub,
  });
});

router.patch('/interviews/:id', async (req, res) => {
  const interviewId = Number(req.params.id);
  if (!Number.isInteger(interviewId)) return res.status(400).json({ error: 'Invalid interview id' });
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(interviewId);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (interview.status !== 'scheduled') {
    return res.status(409).json({ error: 'Interview is not active' });
  }
  const candidate = fetchCandidate(interview.candidate_id);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const parsed = validateInterviewInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (parsed.start.getTime() < Date.now()) {
    return res.status(400).json({ error: 'Start time must be in the future' });
  }

  const recipientEmail = typeof req.body?.recipientEmail === 'string'
    ? req.body.recipientEmail.trim()
    : (interview.email_to || candidate.email || '');
  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const bodyText = typeof req.body?.body === 'string' ? req.body.body : '';
  if (!recipientEmail) return res.status(400).json({ error: 'Candidate email is required to send the update' });
  // subject/body no longer required — the composer owns both. Kept in the payload
  // only for the (deprecated) preview-edit UX; server ignores them for interview sends.

  const user = actor(req);

  try {
    await google.updateInterviewEvent(interview.calendar_event_id, {
      candidate,
      start: parsed.start,
      end: parsed.end,
      attendees: parsed.inviteCandidate && candidate.email ? [candidate.email] : [],
      notes: parsed.notes,
      meetLink: interview.meet_link,
    });
  } catch (error) {
    console.error('[onboarding] updateInterviewEvent failed:', error.message);
    return res.status(502).json({ error: 'Could not update the calendar event. Try again.' });
  }

  // Compose the branded reschedule with the existing Meet link (preserved).
  let emailMessageId = null;
  let emailError = null;
  try {
    const usersFile = (() => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; } })();
    const trackSettings = (() => {
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
        const map = JSON.parse(row?.value || '{}');
        return map[candidate.track] || map.US;
      } catch (_) { return null; }
    })();
    const ctx = compose.buildContext({
      candidate,
      user: actor(req),
      usersFile,
      trackSettings,
      applicationBaseUrl: APPLICATION_BASE_URL,
      interview: {
        start: parsed.start, end: parsed.end,
        interviewer_name: parsed.interviewer.name,
        meet_link: interview.meet_link,
        duration_min: parsed.durationMin,
      },
    });
    const result = await compose.composeByKey('interview_reschedule', ctx);
    const sent = await gmail.sendCompose({
      to: recipientEmail,
      subject: result.subject,
      html:    result.html,
      plainBody: result.text,
      sentByUser: actor(req),
      candidateId: interview.candidate_id,
      templateKey: 'interview_reschedule',
    });
    emailMessageId = sent.messageId;
  } catch (error) {
    emailError = error.message || 'Email send failed';
    console.error('[onboarding] reschedule email send failed:', emailError);
  }

  try {
    db.prepare(`
      UPDATE interviews
      SET start_at = ?, end_at = ?,
          interviewer_email = ?, interviewer_name = ?,
          notes = ?, candidate_invited = ?,
          email_message_id = ?, email_subject = ?, email_to = ?
      WHERE id = ?
    `).run(
      toSqlDate(parsed.start), toSqlDate(parsed.end),
      parsed.interviewer.email, parsed.interviewer.name,
      parsed.notes || null, parsed.inviteCandidate ? 1 : 0,
      emailMessageId, subject, recipientEmail, interviewId,
    );
    recordActivity(user, 'interview_rescheduled', 'candidate', interview.candidate_id, {
      name: candidate.name,
      interview_id: interviewId,
      interviewer: parsed.interviewer.name,
      start: parsed.start.toISOString(),
      email_sent: Boolean(emailMessageId),
    });
  } catch (error) {
    console.error('[onboarding] Failed to save rescheduled interview:', error.message);
    return res.status(500).json({ error: 'Could not save the rescheduled interview.' });
  }

  broadcast({ type: 'refresh' });
  res.json({
    interviewId,
    meetLink: interview.meet_link,
    emailSent: Boolean(emailMessageId),
    emailError,
    stub: google.isStub,
  });
});

router.delete('/interviews/:id', async (req, res) => {
  const interviewId = Number(req.params.id);
  if (!Number.isInteger(interviewId)) return res.status(400).json({ error: 'Invalid interview id' });
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(interviewId);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (interview.status !== 'scheduled') return res.json({ ok: true, alreadyCancelled: true });

  try {
    await google.cancelInterviewEvent(interview.calendar_event_id);
  } catch (error) {
    console.error('[onboarding] cancelInterviewEvent failed:', error.message);
    return res.status(502).json({ error: 'Could not cancel the calendar event. Try again.' });
  }

  const user = actor(req);
  const candidate = fetchCandidate(interview.candidate_id);
  try {
    db.prepare("UPDATE interviews SET status = 'cancelled' WHERE id = ?").run(interviewId);
    recordActivity(user, 'interview_cancelled', 'candidate', interview.candidate_id, {
      name: candidate?.name,
      interview_id: interviewId,
    });
  } catch (error) {
    console.error('[onboarding] Failed to cancel interview:', error.message);
    return res.status(500).json({ error: 'Could not update the interview record.' });
  }

  broadcast({ type: 'refresh' });
  res.json({ ok: true, stub: google.isStub });
});

router.post('/interviews/:id/retry-send', async (req, res) => {
  const interviewId = Number(req.params.id);
  if (!Number.isInteger(interviewId)) return res.status(400).json({ error: 'Invalid interview id' });
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(interviewId);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (interview.status !== 'scheduled') return res.status(409).json({ error: 'Interview is not active' });
  if (interview.email_message_id) return res.status(409).json({ error: 'Email was already sent' });

  const candidate = fetchCandidate(interview.candidate_id);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const start = sqlDateToDate(interview.start_at);
  const end = sqlDateToDate(interview.end_at);
  const durationMin = Math.max(5, Math.round((end.getTime() - start.getTime()) / 60000));
  const template = templates.getTemplate('interview_set');
  const merge = templates.buildInterviewMerge({
    candidate,
    start,
    durationMin,
    interviewer: { name: interview.interviewer_name, email: interview.interviewer_email },
    notes: interview.notes,
    meetLink: interview.meet_link,
    applicationBaseUrl: APPLICATION_BASE_URL,
  });
  const subject = interview.email_subject || templates.render(template.subject, merge);
  const body = templates.render(template.body, merge);
  const to = interview.email_to || candidate.email || '';
  if (!to) return res.status(400).json({ error: 'Candidate has no email on file' });

  try {
    const sent = await gmail.sendCompose({
      to, subject, body,
      sentByUser: actor(req),
      candidateId: interview.candidate_id,
      templateKey: 'interview_invite',
    });
    db.prepare('UPDATE interviews SET email_message_id = ?, email_subject = ?, email_to = ? WHERE id = ?')
      .run(sent.messageId, subject, to, interviewId);
    recordActivity(actor(req), 'interview_email_retried', 'candidate', interview.candidate_id, {
      name: candidate.name,
      interview_id: interviewId,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true, messageId: sent.messageId, stub: google.isStub });
  } catch (error) {
    console.error('[onboarding] retry sendEmail failed:', error.message);
    res.status(502).json({ error: 'Email send failed. Try again.' });
  }
});

// ─── Calendar (shared onboarding calendar) ──────────────────────────────────

router.get('/calendar/health', async (req, res) => {
  try {
    const health = await google.checkCalendarAccess();
    res.json(health);
  } catch (error) {
    console.error('[onboarding] calendar health check failed:', error.message);
    res.status(500).json({ error: 'Health check failed' });
  }
});

router.get('/calendar/events', (req, res) => {
  const now = toSqlDate(new Date());
  const typeFilter = typeof req.query.type === 'string' ? req.query.type : '';

  const interviews = typeFilter === 'training' ? [] : db.prepare(`
    SELECT i.id, i.start_at, i.end_at, i.meet_link, i.interviewer_name, i.interviewer_email,
           i.calendar_event_id, i.status,
           c.id AS candidate_id, c.name AS candidate_name, c.email AS candidate_email,
           p.name AS position, t.name AS track
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    JOIN positions p ON p.id = c.position_id
    JOIN tracks t ON t.id = c.track_id
    WHERE i.status = 'scheduled' AND i.start_at >= ?
    ORDER BY i.start_at ASC
    LIMIT 100
  `).all(now).map(row => ({
    type: 'interview',
    id: row.id,
    summary: `Interview – ${row.candidate_name}${row.position ? ` – ${row.position}` : ''}`,
    start_at: row.start_at,
    end_at: row.end_at,
    meet_link: row.meet_link,
    calendar_event_id: row.calendar_event_id,
    interviewer_name: row.interviewer_name,
    interviewer_email: row.interviewer_email,
    candidate_id: row.candidate_id,
    candidate_name: row.candidate_name,
    position: row.position,
    track: row.track,
  }));

  const trainings = typeFilter === 'interview' ? [] : db.prepare(`
    SELECT id, title, start_at, end_at, meet_link, capacity, calendar_event_id
    FROM training_sessions
    WHERE start_at >= ?
    ORDER BY start_at ASC
    LIMIT 100
  `).all(now).map(row => ({
    type: 'training',
    id: row.id,
    summary: `Training – ${row.title}`,
    start_at: row.start_at,
    end_at: row.end_at,
    meet_link: row.meet_link,
    calendar_event_id: row.calendar_event_id,
    capacity: row.capacity,
  }));

  const events = [...interviews, ...trainings]
    .sort((a, b) => (a.start_at || '').localeCompare(b.start_at || ''));

  res.json({
    calendarId: google.CALENDAR_ID,
    source: 'database',
    stub: google.isStub,
    events,
  });
});

// ─── Gmail (shared mailbox inbox) ───────────────────────────────────────────

router.get('/gmail/status', (req, res) => {
  const status = gmail.getConnectionStatus();
  // Non-super_admins see redacted status (no callbackUrl / configGaps details)
  if (!isSuperAdmin(req)) {
    return res.json({
      connected: status.connected,
      email: status.email,
      lastSyncAt: status.lastSyncAt,
      ready: status.ready,
    });
  }
  res.json(status);
});

router.get('/gmail/connect', requireSuperAdmin, (req, res) => {
  const gaps = gmail.configurationGaps();
  if (gaps.length) {
    return res.status(400).json({
      error: `Missing environment variables: ${gaps.join(', ')}. Set them and restart the server.`,
      configGaps: gaps,
    });
  }
  const state = gmail.generateState();
  req.session.gmailOAuthState = state;
  res.redirect(gmail.generateAuthUrl(state));
});

router.get('/gmail/callback', requireSuperAdmin, async (req, res) => {
  const { code, state, error: oauthError } = req.query;
  const expectedState = req.session?.gmailOAuthState;
  delete req.session.gmailOAuthState;

  if (oauthError) {
    return res.redirect(`/?onboarding_connect=error&reason=${encodeURIComponent(String(oauthError))}`);
  }
  if (!code || !state || state !== expectedState) {
    return res.redirect('/?onboarding_connect=error&reason=state_mismatch');
  }

  try {
    const { email } = await gmail.handleCallback(String(code), actor(req));
    recordActivity(actor(req), 'gmail_connected', 'gmail_connection', 1, { email });
    broadcast({ type: 'refresh' });
    // Kick off the initial 30-day sync in the background; don't block the redirect
    setImmediate(() => {
      gmail.runInitialSync({ log: (...args) => console.log(...args) })
        .then(result => {
          console.log('[onboarding] initialSync after connect:', result);
          broadcast({ type: 'refresh' });
        })
        .catch(err => console.error('[onboarding] initialSync after connect failed:', err.message));
    });
    res.redirect('/?onboarding_connect=ok');
  } catch (error) {
    console.error('[onboarding] gmail OAuth callback failed:', error.message);
    res.redirect(`/?onboarding_connect=error&reason=${encodeURIComponent(error.message || 'unknown')}`);
  }
});

router.post('/gmail/disconnect', requireSuperAdmin, (req, res) => {
  const { previousEmail } = gmail.disconnect();
  recordActivity(actor(req), 'gmail_disconnected', 'gmail_connection', 1, { email: previousEmail });
  broadcast({ type: 'refresh' });
  res.json({ ok: true, previousEmail });
});

router.post('/gmail/resync', requireSuperAdmin, async (req, res) => {
  try {
    const result = await gmail.runInitialSync({ log: (...a) => console.log(...a) });
    broadcast({ type: 'refresh' });
    res.json({ ok: true, ...result });
  } catch (error) {
    console.error('[onboarding] resync failed:', error.message);
    res.status(500).json({ error: error.message || 'Resync failed' });
  }
});

router.get('/inbox/threads', (req, res) => {
  const status = gmail.getConnectionStatus();
  if (!status.connected) {
    return res.json({
      connected: false,
      threads: [],
      message: 'Shared mailbox is not connected yet.',
    });
  }
  try {
    const threads = gmail.listThreadsFromCache({
      tab: String(req.query.tab || 'inbox'),
      limit: Number(req.query.limit) || 100,
    });
    res.json({ connected: true, threads, pending: !status.lastHistoryId });
  } catch (error) {
    console.error('[onboarding] listThreadsFromCache failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get('/inbox/threads/:id', (req, res) => {
  const thread = gmail.getThreadFromCache(String(req.params.id));
  if (!thread) return res.status(404).json({ error: 'Thread not found in cache' });
  res.json({ thread });
});

router.post('/inbox/threads/:id/reply', async (req, res) => {
  const threadId = String(req.params.id);
  const { to, subject, body, templateKey } = req.body || {};
  if (!to || !subject || !body) {
    return res.status(400).json({ error: 'to, subject, and body are required' });
  }
  // Resolve candidate for Reply-To tagging + template version
  const threadRow = gmail.getThreadFromCache(threadId);
  const candidateId = threadRow?.candidateId || null;
  const template = templateKey ? templates.getTemplate(templateKey) : null;
  try {
    const result = await gmail.sendReply({
      threadId,
      to: String(to),
      subject: String(subject),
      body: String(body),
      sentByUser: actor(req),
      candidateId,
      templateKey: templateKey || null,
      templateVersion: template?.version || null,
    });
    recordActivity(actor(req), 'gmail_reply_sent', 'thread', threadId, {
      to,
      subject,
      messageId: result.messageId,
      template_key: templateKey || null,
      template_version: template?.version || null,
      reply_to_tag: result.replyTo,
    });
    if (candidateId) {
      recordActivity(actor(req), 'gmail_reply_sent', 'candidate', candidateId, {
        subject,
        messageId: result.messageId,
        template_key: templateKey || null,
        template_version: template?.version || null,
      });
    }
    broadcast({ type: 'refresh' });
    res.json({ ok: true, ...result });
  } catch (error) {
    console.error('[onboarding] sendReply failed:', error.message);
    res.status(502).json({ error: error.message || 'Reply failed' });
  }
});

router.post('/inbox/threads/:id/archive', async (req, res) => {
  const threadId = String(req.params.id);
  try {
    await gmail.archiveThread(threadId);
    recordActivity(actor(req), 'gmail_archived', 'thread', threadId, {});
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] archiveThread failed:', error.message);
    res.status(502).json({ error: error.message || 'Archive failed' });
  }
});

router.post('/inbox/threads/:id/read', async (req, res) => {
  const threadId = String(req.params.id);
  try {
    await gmail.markRead(threadId);
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] markRead failed:', error.message);
    res.status(502).json({ error: error.message || 'Mark read failed' });
  }
});

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function findDuplicateCandidate({ email, phone }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);
  const selectCols = `
    id, name, email, phone, stage, resume_s3_key,
    lifecycle_status, hire_date, separation_date, separation_type,
    separation_notes, rehire_eligible, rejection_reason
  `;
  if (normalizedEmail) {
    const byEmail = db.prepare(
      `SELECT ${selectCols} FROM candidates WHERE LOWER(email) = ? LIMIT 1`,
    ).get(normalizedEmail);
    if (byEmail) return { ...byEmail, matchedOn: 'email' };
  }
  if (normalizedPhone) {
    const byPhone = db.prepare(`
      SELECT ${selectCols} FROM candidates
      WHERE phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '-', ''), ' ', ''), '(', ''), ')', ''), '+', '') LIKE ?
      LIMIT 1
    `).get(`%${normalizedPhone}`);
    if (byPhone) return { ...byPhone, matchedOn: 'phone' };
  }
  return null;
}

async function uploadResumeFor(candidateId, resume) {
  if (!resume?.messageId || !resume?.attachmentId) return { uploaded: false };
  if (!resumeStorage.isConfigured()) {
    return {
      uploaded: false,
      error: 'Resume storage is not configured (IDRIVE_E2_* env vars missing).',
    };
  }
  try {
    const { buffer } = await gmail.getAttachment({
      messageId: resume.messageId,
      attachmentId: resume.attachmentId,
    });
    const upload = await resumeStorage.uploadResume({
      candidateId,
      filename: resume.filename || 'resume',
      buffer,
      mimeType: resume.mimeType || 'application/octet-stream',
    });
    return { uploaded: true, key: upload.key };
  } catch (error) {
    console.error('[onboarding] resume upload failed:', error.message);
    return { uploaded: false, error: error.message || 'Resume upload failed' };
  }
}

router.post('/inbox/threads/:id/parse-for-candidate', async (req, res) => {
  const threadId = String(req.params.id);
  const thread = gmail.getThreadFromCache(threadId);
  if (!thread) return res.status(404).json({ error: 'Thread not found in cache' });
  try {
    const parsed = await emailParser.parseThreadForCandidate(thread);

    // For job-board threads the body rarely contains the applicant's contact
    // info, but the attached resume usually does. Try to pull email + phone
    // out of the first PDF attachment and prefill the draft. This is
    // best-effort — failures are silent and the admin can still type.
    let resumeExtract = null;
    const likelyResume = (parsed.attachments || []).find(att => {
      const mime = String(att.mimeType || '').toLowerCase();
      const name = String(att.filename || '').toLowerCase();
      return mime.includes('pdf') || /\.pdf$/.test(name);
    });
    if (likelyResume && parsed.requiresEmailFromAdmin) {
      try {
        const { buffer } = await gmail.getAttachment({
          messageId: likelyResume.messageId,
          attachmentId: likelyResume.attachmentId,
        });
        const extracted = await emailParser.extractContactFromResume({
          buffer,
          mimeType: likelyResume.mimeType,
          filename: likelyResume.filename,
        });
        if (extracted.email || extracted.phone) {
          resumeExtract = { ...extracted, filename: likelyResume.filename };
          // Merge into the draft. Resume values trump what we had before
          // (empty strings for job-board drafts, Claude guesses otherwise).
          if (extracted.email) parsed.draft.email = extracted.email;
          if (extracted.phone) parsed.draft.phone = extracted.phone;
        }
      } catch (err) {
        console.warn('[parse-for-candidate] resume extract failed:', err.message);
      }
    }

    // Try to map a parsed position_hint onto an actual DB position row. The
    // client uses matchedPositionId to preselect the Position dropdown.
    let matchedPosition = null;
    const hint = String(parsed.draft?.position_hint || '').trim();
    if (hint) matchedPosition = findPositionByHint(hint);

    // Diagnostic log — surfaces in pm2 logs when a parse goes sideways.
    console.log(`[parse-for-candidate] thread=${threadId} parser=${parsed.draft?.parser || 'direct'} name="${parsed.draft?.name || ''}" email="${parsed.draft?.email || ''}" phone="${parsed.draft?.phone || ''}" position_hint="${hint}" matchedPosition=${matchedPosition ? `#${matchedPosition.id}:${matchedPosition.name}${matchedPosition.created ? ' (auto-created)' : ''}` : 'NONE'}`);

    res.json({
      ...parsed,
      threadSubject: thread.subject,
      existingCandidateId: thread.candidateId,
      existingCandidateName: thread.candidateName,
      matchedPosition,   // { id, track_id, name } | null
      resumeExtract,     // { email, phone, filename } | null — provenance badge in the modal
    });
  } catch (error) {
    console.error('[onboarding] parse-for-candidate failed:', error.message);
    res.status(500).json({ error: error.message || 'Parse failed' });
  }
});

// Fuzzy-match a free-text position hint ("Remote Customer Solutions Specialist")
// to a row in the positions table. Exact case-insensitive match wins; next
// try normalized (strip punctuation, collapse spaces); last, substring. If
// nothing matches AND the hint looks like a real job title, auto-insert it
// as a new position on the default track so it shows up in the dropdown.
// Returns { id, track_id, name, created: bool } | null.
function findPositionByHint(hint) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const target = norm(hint);
  if (!target) return null;

  const rows = db.prepare('SELECT id, track_id, key, name FROM positions WHERE active = 1').all();
  for (const r of rows) {
    if (norm(r.name) === target) return { ...r, created: false };
  }
  for (const r of rows) {
    const n = norm(r.name);
    if (n && (target.includes(n) || n.includes(target))) return { ...r, created: false };
  }

  // No match — auto-add as a new position so the admin doesn't have to
  // create it manually before saving the candidate. Guard against junk:
  // reasonable length, at least one letter, and not just one word.
  const cleanName = String(hint).trim().replace(/\s+/g, ' ');
  if (cleanName.length < 3 || cleanName.length > 80) return null;
  if (!/[A-Za-z]/.test(cleanName)) return null;

  const defaultTrack = db.prepare("SELECT id FROM tracks WHERE key = 'us' AND active = 1").get();
  if (!defaultTrack) return null;
  const key = target.replace(/\s+/g, '_').slice(0, 48);

  try {
    const info = db.prepare(`
      INSERT INTO positions (track_id, key, name, active) VALUES (?, ?, ?, 1)
    `).run(defaultTrack.id, key, cleanName);
    recordActivity('system', 'position_auto_created', 'onboarding', 'positions', { position_id: info.lastInsertRowid, name: cleanName, source: 'indeed_parse' });
    return { id: info.lastInsertRowid, track_id: defaultTrack.id, key, name: cleanName, created: true };
  } catch (err) {
    // UNIQUE constraint — rare race with a previous parse creating the same
    // slug under a different name. Fall back to lookup by key.
    const existing = db.prepare('SELECT id, track_id, key, name FROM positions WHERE track_id = ? AND key = ?').get(defaultTrack.id, key);
    return existing ? { ...existing, created: false } : null;
  }
}

router.post('/inbox/threads/:id/create-candidate', async (req, res) => {
  const threadId = String(req.params.id);
  const thread = gmail.getThreadFromCache(threadId);
  if (!thread) return res.status(404).json({ error: 'Thread not found in cache' });
  if (thread.candidateId) {
    return res.status(409).json({ error: 'This thread is already linked to a candidate.', candidateId: thread.candidateId });
  }

  const { name, email, phone, trackId, positionId, resume } = req.body || {};
  const candidateName = typeof name === 'string' ? name.trim() : '';
  if (!candidateName) return res.status(400).json({ error: 'Candidate name is required' });
  const parsedTrackId = Number(trackId);
  const parsedPositionId = Number(positionId);
  if (!Number.isInteger(parsedTrackId) || !Number.isInteger(parsedPositionId)) {
    return res.status(400).json({ error: 'Select a valid track and position' });
  }
  const track = db.prepare('SELECT id FROM tracks WHERE id = ? AND active = 1').get(parsedTrackId);
  const position = db.prepare('SELECT id FROM positions WHERE id = ? AND track_id = ? AND active = 1')
    .get(parsedPositionId, parsedTrackId);
  if (!track || !position) return res.status(400).json({ error: 'Select a valid track and position' });

  const user = actor(req);

  // Dedup by normalized email or phone (last 10 digits)
  const duplicate = findDuplicateCandidate({ email, phone });
  if (duplicate) {
    return res.status(409).json({
      error: `${duplicate.name} is already in the pipeline (matched on ${duplicate.matchedOn}).`,
      code: 'duplicate_candidate',
      existing: duplicate,
      linkEndpoint: `/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/link-to-candidate`,
    });
  }

  // Create candidate
  let candidateId;
  try {
    const create = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO candidates
          (track_id, position_id, name, email, phone, source, application_token, stage)
        VALUES (?, ?, ?, ?, ?, 'inbox', ?, 'New')
      `).run(
        track.id, position.id, candidateName,
        String(email || '').trim().toLowerCase(),
        String(phone || '').trim(),
        crypto.randomBytes(32).toString('base64url'),
      );
      db.prepare(`
        INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
        VALUES (?, NULL, 'New', ?)
      `).run(result.lastInsertRowid, user);
      return result.lastInsertRowid;
    });
    candidateId = create();
  } catch (error) {
    console.error('[onboarding] create candidate failed:', error.message);
    return res.status(500).json({ error: 'Could not create candidate record.' });
  }

  const resumeResult = await uploadResumeFor(candidateId, resume);
  if (resumeResult.key) {
    db.prepare('UPDATE candidates SET resume_s3_key = ? WHERE id = ?').run(resumeResult.key, candidateId);
  }

  try {
    db.prepare('UPDATE email_threads SET candidate_id = ? WHERE thread_id = ?').run(candidateId, threadId);
  } catch (error) {
    console.error('[onboarding] link thread failed:', error.message);
  }

  recordActivity(user, 'candidate_from_inbox', 'candidate', candidateId, {
    name: candidateName,
    email,
    source: 'inbox',
    thread_id: threadId,
    resume_uploaded: resumeResult.uploaded,
    resume_error: resumeResult.error,
  });
  broadcast({ type: 'refresh' });

  res.status(201).json({
    candidateId,
    resumeUploaded: resumeResult.uploaded,
    resumeError: resumeResult.error,
  });
});

router.post('/inbox/threads/:id/link-to-candidate', async (req, res) => {
  const threadId = String(req.params.id);
  const { candidateId: rawCandidateId, resume, reason } = req.body || {};
  const candidateId = Number(rawCandidateId);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'candidateId required' });

  const candidate = db.prepare(
    'SELECT id, name, resume_s3_key, merged_into_candidate_id, lifecycle_status FROM candidates WHERE id = ?',
  ).get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (candidate.merged_into_candidate_id) {
    return res.status(409).json({
      error: 'That candidate was merged into another record. Pick the primary candidate instead.',
      mergedInto: candidate.merged_into_candidate_id,
    });
  }
  const thread = gmail.getThreadFromCache(threadId);
  if (!thread) return res.status(404).json({ error: 'Thread not found' });
  if (thread.candidateId && thread.candidateId !== candidateId) {
    return res.status(409).json({ error: 'Thread already linked to a different candidate.', existingCandidateId: thread.candidateId });
  }

  const user = actor(req);
  const previousResumeKey = candidate.resume_s3_key || null;

  // Upload resume first (outside tx — network IO). If it fails, abort before any DB writes.
  const resumeResult = await uploadResumeFor(candidateId, resume);
  if (resume && !resumeResult.uploaded && resumeResult.error) {
    return res.status(502).json({ error: `Resume upload failed: ${resumeResult.error}` });
  }

  try {
    db.transaction(() => {
      if (resumeResult.key) {
        db.prepare('UPDATE candidates SET resume_s3_key = ? WHERE id = ?').run(resumeResult.key, candidateId);
      }
      db.prepare('UPDATE email_threads SET candidate_id = ? WHERE thread_id = ?').run(candidateId, threadId);
    })();
  } catch (error) {
    console.error('[onboarding] link thread tx failed:', error.message);
    return res.status(500).json({ error: 'Could not link thread.' });
  }

  recordActivity(user, 'thread_linked_to_candidate', 'candidate', candidateId, {
    name: candidate.name,
    thread_id: threadId,
    thread_subject: thread.subject || null,
    resume_uploaded: resumeResult.uploaded,
    resume_replaced_previous: Boolean(resumeResult.key && previousResumeKey && previousResumeKey !== resumeResult.key),
    reason: reason ? String(reason).slice(0, 200) : undefined,
  });
  broadcast({ type: 'refresh' });

  res.json({
    candidateId,
    candidateName: candidate.name,
    linked: true,
    resumeUploaded: resumeResult.uploaded,
    resumeError: resumeResult.error,
  });
});

// Type-ahead search over active candidates (name/email/phone)
router.get('/candidates/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 25);
  if (q.length < 2) return res.json({ candidates: [] });

  const likeTerm = `%${q.toLowerCase()}%`;
  const phoneDigits = q.replace(/\D/g, '');
  const phoneLike = phoneDigits.length >= 3 ? `%${phoneDigits}%` : null;

  const rows = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone, c.stage, c.lifecycle_status,
           c.rehire_eligible, c.separation_type, c.owner_user,
           t.name AS track_name, p.name AS position_name,
           c.updated_at
    FROM candidates c
    LEFT JOIN tracks t ON t.id = c.track_id
    LEFT JOIN positions p ON p.id = c.position_id
    WHERE c.merged_into_candidate_id IS NULL
      AND (
        LOWER(c.name) LIKE ?
        OR LOWER(c.email) LIKE ?
        ${phoneLike ? `OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(c.phone, '-', ''), ' ', ''), '(', ''), ')', ''), '+', '') LIKE ?` : ''}
      )
    ORDER BY
      CASE WHEN LOWER(c.name) LIKE ? THEN 0 ELSE 1 END,
      c.updated_at DESC
    LIMIT ?
  `).all(
    likeTerm, likeTerm,
    ...(phoneLike ? [phoneLike] : []),
    `${q.toLowerCase()}%`,
    limit,
  );

  res.json({ candidates: rows });
});

// Suggest candidates for an inbox thread (phone-last-10 match, email-domain, name tokens)
router.get('/inbox/threads/:id/suggest-candidates', async (req, res) => {
  const threadId = String(req.params.id);
  const thread = gmail.getThreadFromCache(threadId);
  if (!thread) return res.status(404).json({ error: 'Thread not found' });

  let parsed = {};
  try {
    parsed = await emailParser.parseThreadForCandidate(thread);
  } catch (error) {
    console.error('[onboarding] suggest parse failed:', error.message);
  }
  const draft = parsed.draft || {};

  const selectCols = `
    c.id, c.name, c.email, c.phone, c.stage, c.lifecycle_status,
    c.rehire_eligible, c.separation_type, c.owner_user,
    t.name AS track_name, p.name AS position_name, c.updated_at
  `;
  const base = `
    FROM candidates c
    LEFT JOIN tracks t ON t.id = c.track_id
    LEFT JOIN positions p ON p.id = c.position_id
    WHERE c.merged_into_candidate_id IS NULL
  `;

  const suggestions = [];
  const seen = new Set();
  const push = (row, reason, confidence) => {
    if (!row || seen.has(row.id)) return;
    seen.add(row.id);
    suggestions.push({ ...row, suggestionReason: reason, suggestionConfidence: confidence });
  };

  // 1. Phone-last-10 match (strongest for urphonemessages)
  const phoneDigits = String(draft.phone || '').replace(/\D/g, '');
  const last10 = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : '';
  if (last10) {
    const byPhone = db.prepare(`
      SELECT ${selectCols} ${base}
        AND c.phone IS NOT NULL
        AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(c.phone, '-', ''), ' ', ''), '(', ''), ')', ''), '+', '') LIKE ?
      ORDER BY c.updated_at DESC LIMIT 3
    `).all(`%${last10}`);
    for (const row of byPhone) push(row, `phone match: ${draft.phone}`, 'high');
  }

  // 2. Exact email match
  const email = String(draft.email || '').trim().toLowerCase();
  if (email) {
    const byEmail = db.prepare(`
      SELECT ${selectCols} ${base} AND LOWER(c.email) = ? LIMIT 3
    `).all(email);
    for (const row of byEmail) push(row, `email match: ${email}`, 'high');
  }

  // 3. Name tokens (first+last) — only if we still have no strong match
  const name = String(draft.name || '').trim();
  if (name && suggestions.length === 0) {
    const tokens = name.split(/\s+/).filter(t => t.length >= 2);
    if (tokens.length) {
      const likeClauses = tokens.map(() => 'LOWER(c.name) LIKE ?').join(' AND ');
      const params = tokens.map(t => `%${t.toLowerCase()}%`);
      const byName = db.prepare(`
        SELECT ${selectCols} ${base} AND (${likeClauses})
        ORDER BY c.updated_at DESC LIMIT 3
      `).all(...params);
      for (const row of byName) push(row, `name match: ${name}`, 'medium');
    }
  }

  res.json({
    threadId,
    kind: parsed.kind || (parsed.needsAi ? 'job_board' : 'direct'),
    source: parsed.source,
    draft,
    suggestions,
  });
});

router.get('/inbox/attachments/:messageId/:attachmentId', async (req, res) => {
  const { messageId, attachmentId } = req.params;
  const filename = typeof req.query.filename === 'string' ? req.query.filename : 'attachment';
  const mimeType = typeof req.query.mimeType === 'string' ? req.query.mimeType : 'application/octet-stream';
  try {
    const { buffer } = await gmail.getAttachment({ messageId, attachmentId });
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${String(filename).replace(/[^\w.\- ]+/g, '_')}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (error) {
    console.error('[onboarding] attachment download failed:', error.message);
    res.status(500).json({ error: error.message || 'Could not fetch attachment.' });
  }
});

router.get('/candidates/:id/resume', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const row = db.prepare('SELECT resume_s3_key, name FROM candidates WHERE id = ?').get(candidateId);
  if (!row || !row.resume_s3_key) return res.status(404).json({ error: 'No resume on file' });
  try {
    const { body, mimeType } = await resumeStorage.getResumeObject(row.resume_s3_key);
    const filename = resumeStorage.filenameFromKey(row.resume_s3_key);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    body.pipe(res);
  } catch (error) {
    console.error('[onboarding] resume download failed:', error.message);
    res.status(500).json({ error: 'Could not fetch resume.' });
  }
});

router.post('/inbox/threads/:id/mark-handled', (req, res) => {
  const threadId = String(req.params.id);
  try {
    const result = db.prepare(`
      UPDATE email_threads SET needs_reply_override = 0, needs_reply = 0 WHERE thread_id = ?
    `).run(threadId);
    if (!result.changes) return res.status(404).json({ error: 'Thread not found' });
    recordActivity(actor(req), 'thread_marked_handled', 'thread', threadId, {});
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] mark-handled failed:', error.message);
    res.status(500).json({ error: 'Could not mark handled.' });
  }
});

router.post('/candidates/:id/call-attempts', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = db.prepare('SELECT id, name FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const { outcome, notes } = req.body || {};
  const validOutcomes = ['No answer', 'Left voicemail', 'Wrong number', 'Spoke - scheduling', 'Spoke - not interested'];
  if (!validOutcomes.includes(outcome)) {
    return res.status(400).json({ error: 'Invalid outcome', outcomes: validOutcomes });
  }
  try {
    const result = db.prepare(`
      INSERT INTO call_attempts (candidate_id, user, outcome, notes)
      VALUES (?, ?, ?, ?)
    `).run(candidateId, actor(req), outcome, String(notes || '').trim() || null);
    recordActivity(actor(req), 'call_attempt_logged', 'candidate', candidateId, {
      name: candidate.name,
      outcome,
    });
    broadcast({ type: 'refresh' });
    res.status(201).json({ id: result.lastInsertRowid, outcome });
  } catch (error) {
    console.error('[onboarding] call-attempt failed:', error.message);
    res.status(500).json({ error: 'Could not log call attempt.' });
  }
});

router.get('/candidates/:id/call-attempts', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const rows = db.prepare(`
    SELECT id, user, outcome, notes, created_at
    FROM call_attempts
    WHERE candidate_id = ?
    ORDER BY id DESC
    LIMIT 20
  `).all(candidateId);
  res.json({ attempts: rows });
});

const FAILED_CALL_OUTCOMES = ['No answer', 'Left voicemail', 'Wrong number'];
const FOLLOWUP_ATTEMPT_THRESHOLD = Number(process.env.ONBOARDING_FOLLOWUP_THRESHOLD) || 3;
const FOLLOWUP_UNRESPONSIVE_DAYS = Number(process.env.ONBOARDING_UNRESPONSIVE_DAYS) || 3;

router.get('/call-outcomes', (req, res) => {
  res.json({
    outcomes: ['No answer', 'Left voicemail', 'Wrong number', 'Spoke - scheduling', 'Spoke - not interested'],
    failedOutcomes: FAILED_CALL_OUTCOMES,
    followupThreshold: FOLLOWUP_ATTEMPT_THRESHOLD,
    unresponsiveDays: FOLLOWUP_UNRESPONSIVE_DAYS,
  });
});

function buildFollowupTemplate(candidate) {
  const firstName = String(candidate.name || '').trim().split(/\s+/)[0] || 'there';
  return {
    subject: 'We tried to reach you — Answering Legal',
    body: `Hi ${firstName},

We've tried calling a few times about your application for the ${candidate.position || 'position'} and haven't been able to get through yet. No problem — the best way to connect is by replying to this email with a time that works for you this week.

If your plans have changed and you're no longer interested, just let us know and we'll close out your file.

Thanks,
Answering Legal Recruiting`,
  };
}

router.get('/candidates/:id/followup-preview', (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

  const failedAttempts = db.prepare(`
    SELECT COUNT(*) AS n FROM call_attempts
    WHERE candidate_id = ? AND outcome IN (${FAILED_CALL_OUTCOMES.map(() => '?').join(',')})
  `).get(candidateId, ...FAILED_CALL_OUTCOMES);

  const { subject, body } = buildFollowupTemplate(candidate);
  res.json({
    to: candidate.email || '',
    subject,
    body,
    failedAttemptCount: failedAttempts.n,
    threshold: FOLLOWUP_ATTEMPT_THRESHOLD,
    alreadySentAt: candidate.followup_sent_at,
  });
});

router.post('/candidates/:id/send-followup', async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
  const candidate = fetchCandidate(candidateId);
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  if (!candidate.email) return res.status(400).json({ error: 'Candidate has no email on file' });

  const { subject, body } = req.body || {};
  if (!subject || !body) return res.status(400).json({ error: 'subject and body are required' });

  const user = actor(req);
  try {
    const result = await gmail.sendCompose({
      to: candidate.email,
      subject: String(subject),
      body: String(body),
      sentByUser: user,
    });
    db.prepare("UPDATE candidates SET followup_sent_at = datetime('now') WHERE id = ?").run(candidateId);
    recordActivity(user, 'followup_sent', 'candidate', candidateId, {
      name: candidate.name,
      messageId: result.messageId,
    });
    broadcast({ type: 'refresh' });
    res.json({ ok: true, messageId: result.messageId });
  } catch (error) {
    console.error('[onboarding] send-followup failed:', error.message);
    res.status(502).json({ error: error.message || 'Send failed' });
  }
});

router.post('/inbox/threads/:id/unread', async (req, res) => {
  const threadId = String(req.params.id);
  try {
    await gmail.markUnread(threadId);
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] markUnread failed:', error.message);
    res.status(502).json({ error: error.message || 'Mark unread failed' });
  }
});

// Expose the SSE broadcast so the public application routes can poke the
// same stream when a candidate submits.
router.__broadcast = broadcast;
module.exports = router;
