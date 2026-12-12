// Scheduled reminder engine. Runs on an interval (default 60s).
// All outbound mail flows through the template system so copy can be edited
// in Settings → Templates without touching code. Trigger send_mode gates
// whether each reminder dispatches at all ('auto' sends, 'off' skips).

const { db } = require('../db');
const gmail = require('./gmail');
const templates = require('../templates');
const notifications = require('./notifications');

const APPLICATION_BASE_URL = process.env.ONBOARDING_APP_BASE_URL || 'https://ops.answeringlegal.com';
const UNRESPONSIVE_DAYS = Number(process.env.ONBOARDING_UNRESPONSIVE_DAYS) || 3;
const JOBS_ENABLED = String(process.env.ONBOARDING_JOBS_ENABLED || 'true').toLowerCase() !== 'false';
const CHECK_INTERVAL_MS = 60 * 1000;
const SEND_FAILURE_THRESHOLD = 5;
let timer = null;
let tickInFlight = false;
let consecutiveSendFailures = 0;

function markSent(table, column, id) {
  db.prepare(`UPDATE ${table} SET ${column} = datetime('now') WHERE id = ?`).run(id);
}

function triggerMode(key) {
  const row = db.prepare('SELECT send_mode FROM template_triggers WHERE trigger_key = ?').get(key);
  return row?.send_mode || 'auto';
}
function triggerTemplate(key) {
  const row = db.prepare('SELECT template_key FROM template_triggers WHERE trigger_key = ?').get(key);
  return row?.template_key || null;
}

async function sendTemplate({ templateKey, candidate, interview, training, to }) {
  const merge = templates.buildMergeContext({
    candidate,
    interview,
    training,
    sender: { name: 'Answering Legal Recruiting', email: 'system@onboarding' },
    applicationBaseUrl: APPLICATION_BASE_URL,
  });
  const { subject, body, template } = templates.renderByKey(templateKey, merge, { strict: true });
  await gmail.sendCompose({
    to, subject, body,
    sentByUser: 'system@onboarding',
    candidateId: candidate?.cid || candidate?.id || null,
    templateKey,
    templateVersion: template?.version || null,
  });
}

async function dispatchInterviewReminders() {
  const status = gmail.getConnectionStatus();
  if (!status.connected || status.healthy === false) return;

  // 24h window
  if (triggerMode('cron_interview_reminder_24h') === 'auto') {
    const templateKey = triggerTemplate('cron_interview_reminder_24h') || 'interview_reminder_24h';
    const rows = db.prepare(`
      SELECT i.*, c.id AS cid, c.name, c.email, c.application_token, c.application_status,
             p.name AS position
      FROM interviews i
      JOIN candidates c ON c.id = i.candidate_id
      JOIN positions p ON p.id = c.position_id
      WHERE i.status = 'scheduled'
        AND i.reminder_24h_sent_at IS NULL
        AND datetime(i.start_at) > datetime('now', '+20 hours')
        AND datetime(i.start_at) <= datetime('now', '+28 hours')
    `).all();
    for (const iv of rows) {
      if (!iv.email) { markSent('interviews', 'reminder_24h_sent_at', iv.id); continue; }
      try {
        await sendTemplate({
          templateKey,
          candidate: { ...iv, name: iv.name, position: iv.position },
          interview: iv,
          to: iv.email,
        });
        markSent('interviews', 'reminder_24h_sent_at', iv.id);
        console.log(`[reminders] sent 24h interview reminder for ${iv.name}`);
      } catch (error) {
        console.error('[reminders] 24h interview send failed:', error.message);
      }
    }
  }

  // 1h window
  if (triggerMode('cron_interview_reminder_1h') === 'auto') {
    const templateKey = triggerTemplate('cron_interview_reminder_1h') || 'interview_reminder_1h';
    const rows = db.prepare(`
      SELECT i.*, c.id AS cid, c.name, c.email, p.name AS position
      FROM interviews i
      JOIN candidates c ON c.id = i.candidate_id
      JOIN positions p ON p.id = c.position_id
      WHERE i.status = 'scheduled'
        AND i.reminder_1h_sent_at IS NULL
        AND datetime(i.start_at) > datetime('now', '+30 minutes')
        AND datetime(i.start_at) <= datetime('now', '+90 minutes')
    `).all();
    for (const iv of rows) {
      if (!iv.email) { markSent('interviews', 'reminder_1h_sent_at', iv.id); continue; }
      try {
        await sendTemplate({
          templateKey,
          candidate: { ...iv, name: iv.name, position: iv.position },
          interview: iv,
          to: iv.email,
        });
        markSent('interviews', 'reminder_1h_sent_at', iv.id);
      } catch (error) {
        console.error('[reminders] 1h interview send failed:', error.message);
      }
    }
  }

  // Application nudge
  if (triggerMode('cron_application_nudge') === 'auto') {
    const templateKey = triggerTemplate('cron_application_nudge') || 'application_nudge';
    const rows = db.prepare(`
      SELECT i.*, c.id AS cid, c.name, c.email, c.application_token, c.application_status,
             p.name AS position
      FROM interviews i
      JOIN candidates c ON c.id = i.candidate_id
      JOIN positions p ON p.id = c.position_id
      WHERE i.status = 'scheduled'
        AND i.application_nudge_sent_at IS NULL
        AND datetime(i.start_at) > datetime('now', '+12 hours')
        AND datetime(i.start_at) <= datetime('now', '+28 hours')
        AND (c.application_status IS NULL OR c.application_status != 'submitted')
    `).all();
    for (const iv of rows) {
      if (!iv.email) { markSent('interviews', 'application_nudge_sent_at', iv.id); continue; }
      try {
        await sendTemplate({
          templateKey,
          candidate: { ...iv, name: iv.name, position: iv.position },
          interview: iv,
          to: iv.email,
        });
        markSent('interviews', 'application_nudge_sent_at', iv.id);
      } catch (error) {
        console.error('[reminders] application nudge failed:', error.message);
      }
    }
  }
}

async function dispatchTrainingReminders() {
  const status = gmail.getConnectionStatus();
  if (!status.connected || status.healthy === false) return;
  if (triggerMode('cron_training_reminder_24h') !== 'auto') return;
  const templateKey = triggerTemplate('cron_training_reminder_24h') || 'training_reminder_24h';

  const rows = db.prepare(`
    SELECT ts.*, c.id AS cid, c.name, c.email
    FROM training_sessions ts
    JOIN candidate_training ct ON ct.training_session_id = ts.id
    JOIN candidates c ON c.id = ct.candidate_id
    WHERE ts.reminder_24h_sent_at IS NULL
      AND datetime(ts.start_at) > datetime('now', '+20 hours')
      AND datetime(ts.start_at) <= datetime('now', '+28 hours')
  `).all();
  for (const row of rows) {
    if (!row.email) continue;
    try {
      await sendTemplate({
        templateKey,
        candidate: { name: row.name },
        training: row,
        to: row.email,
      });
      markSent('training_sessions', 'reminder_24h_sent_at', row.id);
    } catch (error) {
      console.error('[reminders] training 24h send failed:', error.message);
    }
  }
}

async function autoMoveUnresponsive() {
  const rows = db.prepare(`
    SELECT c.id, c.name
    FROM candidates c
    WHERE c.stage = 'Call for Interview'
      AND c.followup_sent_at IS NOT NULL
      AND c.merged_into_candidate_id IS NULL
      AND datetime(c.followup_sent_at) <= datetime('now', '-${UNRESPONSIVE_DAYS} days')
      AND NOT EXISTS (
        SELECT 1 FROM email_threads t
        WHERE t.candidate_id = c.id
          AND datetime(t.last_message_at) > datetime(c.followup_sent_at)
      )
      AND NOT EXISTS (
        SELECT 1 FROM call_attempts ca
        WHERE ca.candidate_id = c.id
          AND datetime(ca.created_at) > datetime(c.followup_sent_at)
      )
  `).all();
  for (const row of rows) {
    try {
      const tx = db.transaction(() => {
        db.prepare("UPDATE candidates SET stage = 'Unresponsive', updated_at = datetime('now') WHERE id = ?")
          .run(row.id);
        db.prepare(`
          INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
          VALUES (?, 'Call for Interview', 'Unresponsive', 'system')
        `).run(row.id);
        db.prepare(`
          INSERT INTO activity_log (user, action, target_type, target_id, payload_json)
          VALUES ('system', 'auto_moved_unresponsive', 'candidate', ?, ?)
        `).run(String(row.id), JSON.stringify({ name: row.name, days: UNRESPONSIVE_DAYS }));
      });
      tx();
      console.log(`[reminders] auto-moved ${row.name} to Unresponsive`);
    } catch (error) {
      console.error('[reminders] auto-move failed:', error.message);
    }
  }
}

async function tick() {
  if (tickInFlight) return;
  if (!JOBS_ENABLED) return;
  tickInFlight = true;
  try {
    await dispatchInterviewReminders();
    await dispatchTrainingReminders();
    await autoMoveUnresponsive();
    consecutiveSendFailures = 0;
  } catch (error) {
    consecutiveSendFailures += 1;
    console.error('[reminders] tick failed:', error.message);
    if (consecutiveSendFailures === SEND_FAILURE_THRESHOLD) {
      void notifications.notifySuperAdmins({
        subject: `Onboarding reminders: ${SEND_FAILURE_THRESHOLD} consecutive send failures`,
        body: `The reminders dispatcher has failed ${SEND_FAILURE_THRESHOLD} ticks in a row. Last error:\n\n${error.message}`,
        slack: `:rotating_light: Onboarding reminders failing — ${SEND_FAILURE_THRESHOLD} consecutive ticks. ${error.message}`,
        gmail,
      });
    }
  } finally {
    tickInFlight = false;
  }
}

function start() {
  if (timer) return;
  if (!JOBS_ENABLED) {
    console.log('[reminders] loop NOT STARTED (ONBOARDING_JOBS_ENABLED=false)');
    return;
  }
  timer = setInterval(() => { void tick(); }, CHECK_INTERVAL_MS);
  if (timer.unref) timer.unref();
  console.log('[reminders] loop started, interval', CHECK_INTERVAL_MS, 'ms');
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { start, stop, tick };
