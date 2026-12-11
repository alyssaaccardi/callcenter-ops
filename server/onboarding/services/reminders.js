// Scheduled reminder engine. Runs on an interval (default 60s).
// Sends interview reminders at 24h and 1h before start, training reminders
// at 24h before start, and an application-not-submitted nudge 24h before
// the interview. All sends go through gmail.sendCompose from the shared
// mailbox and are idempotent — we set sent_at columns so we never
// double-send.

const { db } = require('../db');
const gmail = require('./gmail');
const notifications = require('./notifications');

const UNRESPONSIVE_DAYS = Number(process.env.ONBOARDING_UNRESPONSIVE_DAYS) || 3;
let consecutiveSendFailures = 0;
const SEND_FAILURE_THRESHOLD = 5;

const APPLICATION_BASE_URL = process.env.ONBOARDING_APP_BASE_URL || 'https://ops.answeringlegal.com';
const CHECK_INTERVAL_MS = 60 * 1000;
let timer = null;
let tickInFlight = false;

const TIME_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric',
  hour: 'numeric', minute: '2-digit',
});

function formatEt(sqlLike) {
  if (!sqlLike) return '';
  return TIME_FMT.format(new Date(`${String(sqlLike).replace(' ', 'T')}Z`)) + ' ET';
}

function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'there';
}

function minutesUntil(sqlLike) {
  if (!sqlLike) return Infinity;
  const target = new Date(`${String(sqlLike).replace(' ', 'T')}Z`);
  return Math.round((target.getTime() - Date.now()) / 60000);
}

function applicationLink(token) {
  return token ? `${APPLICATION_BASE_URL}/apply/${token}` : APPLICATION_BASE_URL;
}

function templateInterviewReminder({ candidate, interview, hoursBefore }) {
  const when = formatEt(interview.start_at);
  const link = interview.meet_link || '(link unavailable)';
  const who = interview.interviewer_name || 'our team';
  if (hoursBefore === 1) {
    return {
      subject: `Reminder: your interview starts in 1 hour — ${when}`,
      body: `Hi ${firstName(candidate.name)},

Just a quick reminder that your interview with ${who} starts in about an hour.

When: ${when}
Where: ${link}

Please be ready a few minutes early. Reply to this email if anything changes.`,
    };
  }
  return {
    subject: `Interview tomorrow: ${when}`,
    body: `Hi ${firstName(candidate.name)},

A quick reminder that your interview with ${who} is tomorrow.

When: ${when}
Where: ${link}

See you then — reply if you need to reschedule.`,
  };
}

function templateApplicationNudge({ candidate, interview }) {
  return {
    subject: `Please complete your application before your interview`,
    body: `Hi ${firstName(candidate.name)},

Looking forward to our interview tomorrow (${formatEt(interview.start_at)}).

If you haven't already, please complete your application here — it only takes a few minutes and we'll have it on hand during the call:

${applicationLink(candidate.application_token)}

Thanks!`,
  };
}

function templateTrainingReminder({ candidate, training }) {
  return {
    subject: `Reminder: Training tomorrow — ${formatEt(training.start_at)}`,
    body: `Hi ${firstName(candidate.name)},

A quick reminder that your training session is tomorrow.

When: ${formatEt(training.start_at)}
Where: ${training.meet_link || '(link TBD)'}

See you then!`,
  };
}

function markSent(table, column, id) {
  db.prepare(`UPDATE ${table} SET ${column} = datetime('now') WHERE id = ?`).run(id);
}

async function dispatchInterviewReminders() {
  const status = gmail.getConnectionStatus();
  if (!status.connected || status.healthy === false) return;

  // 24h window: 20–28 hours out, not yet sent
  const next24h = db.prepare(`
    SELECT i.*, c.id AS cid, c.name AS candidate_name, c.email AS candidate_email,
           c.application_token, c.application_status
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    WHERE i.status = 'scheduled'
      AND i.reminder_24h_sent_at IS NULL
      AND datetime(i.start_at) > datetime('now', '+20 hours')
      AND datetime(i.start_at) <= datetime('now', '+28 hours')
  `).all();
  for (const iv of next24h) {
    if (!iv.candidate_email) { markSent('interviews', 'reminder_24h_sent_at', iv.id); continue; }
    try {
      const { subject, body } = templateInterviewReminder({
        candidate: { name: iv.candidate_name },
        interview: iv,
        hoursBefore: 24,
      });
      await gmail.sendCompose({
        to: iv.candidate_email, subject, body,
        sentByUser: 'system@onboarding',
      });
      markSent('interviews', 'reminder_24h_sent_at', iv.id);
      console.log(`[reminders] sent 24h interview reminder for ${iv.candidate_name}`);
    } catch (error) {
      console.error('[reminders] 24h interview send failed:', error.message);
    }
  }

  // 1h window: 30–90 min out
  const next1h = db.prepare(`
    SELECT i.*, c.id AS cid, c.name AS candidate_name, c.email AS candidate_email
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    WHERE i.status = 'scheduled'
      AND i.reminder_1h_sent_at IS NULL
      AND datetime(i.start_at) > datetime('now', '+30 minutes')
      AND datetime(i.start_at) <= datetime('now', '+90 minutes')
  `).all();
  for (const iv of next1h) {
    if (!iv.candidate_email) { markSent('interviews', 'reminder_1h_sent_at', iv.id); continue; }
    try {
      const { subject, body } = templateInterviewReminder({
        candidate: { name: iv.candidate_name },
        interview: iv,
        hoursBefore: 1,
      });
      await gmail.sendCompose({
        to: iv.candidate_email, subject, body,
        sentByUser: 'system@onboarding',
      });
      markSent('interviews', 'reminder_1h_sent_at', iv.id);
      console.log(`[reminders] sent 1h interview reminder for ${iv.candidate_name}`);
    } catch (error) {
      console.error('[reminders] 1h interview send failed:', error.message);
    }
  }

  // Application nudge: 24h window and application not submitted
  const nudges = db.prepare(`
    SELECT i.*, c.id AS cid, c.name AS candidate_name, c.email AS candidate_email,
           c.application_token, c.application_status
    FROM interviews i
    JOIN candidates c ON c.id = i.candidate_id
    WHERE i.status = 'scheduled'
      AND i.application_nudge_sent_at IS NULL
      AND datetime(i.start_at) > datetime('now', '+12 hours')
      AND datetime(i.start_at) <= datetime('now', '+28 hours')
      AND (c.application_status IS NULL OR c.application_status != 'submitted')
  `).all();
  for (const iv of nudges) {
    if (!iv.candidate_email) { markSent('interviews', 'application_nudge_sent_at', iv.id); continue; }
    try {
      const { subject, body } = templateApplicationNudge({
        candidate: { name: iv.candidate_name, application_token: iv.application_token },
        interview: iv,
      });
      await gmail.sendCompose({
        to: iv.candidate_email, subject, body,
        sentByUser: 'system@onboarding',
      });
      markSent('interviews', 'application_nudge_sent_at', iv.id);
      console.log(`[reminders] sent application nudge for ${iv.candidate_name}`);
    } catch (error) {
      console.error('[reminders] application nudge failed:', error.message);
    }
  }
}

async function dispatchTrainingReminders() {
  const status = gmail.getConnectionStatus();
  if (!status.connected || status.healthy === false) return;

  // No training enrollment flow built yet, but the engine handles it when
  // candidate_training rows exist: 20–28 hours before training.start_at.
  const upcoming = db.prepare(`
    SELECT ts.*, c.id AS candidate_id, c.name AS candidate_name, c.email AS candidate_email
    FROM training_sessions ts
    JOIN candidate_training ct ON ct.training_session_id = ts.id
    JOIN candidates c ON c.id = ct.candidate_id
    WHERE ts.reminder_24h_sent_at IS NULL
      AND datetime(ts.start_at) > datetime('now', '+20 hours')
      AND datetime(ts.start_at) <= datetime('now', '+28 hours')
  `).all();
  for (const row of upcoming) {
    if (!row.candidate_email) continue;
    try {
      const { subject, body } = templateTrainingReminder({
        candidate: { name: row.candidate_name },
        training: row,
      });
      await gmail.sendCompose({
        to: row.candidate_email, subject, body,
        sentByUser: 'system@onboarding',
      });
      markSent('training_sessions', 'reminder_24h_sent_at', row.id);
    } catch (error) {
      console.error('[reminders] training 24h send failed:', error.message);
    }
  }
}

async function autoMoveUnresponsive() {
  const status = gmail.getConnectionStatus();
  if (!status.connected) return;
  const rows = db.prepare(`
    SELECT c.id, c.name, c.followup_sent_at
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
      console.log(`[reminders] auto-moved ${row.name} to Unresponsive (no reply ${UNRESPONSIVE_DAYS}d after follow-up)`);
    } catch (error) {
      console.error('[reminders] auto-move failed:', error.message);
    }
  }
}

async function tick() {
  if (tickInFlight) return;
  tickInFlight = true;
  let hadFailure = false;
  try {
    await dispatchInterviewReminders();
    await dispatchTrainingReminders();
    await autoMoveUnresponsive();
    consecutiveSendFailures = 0;
  } catch (error) {
    hadFailure = true;
    consecutiveSendFailures += 1;
    console.error('[reminders] tick failed:', error.message);
    if (consecutiveSendFailures === SEND_FAILURE_THRESHOLD) {
      void notifications.notifySuperAdmins({
        subject: `Onboarding reminders: ${SEND_FAILURE_THRESHOLD} consecutive send failures`,
        body: `The reminders dispatcher has failed ${SEND_FAILURE_THRESHOLD} ticks in a row. Last error:\n\n${error.message}\n\nCheck the server logs for details. If this is a transient Gmail API issue it may clear on its own.`,
        slack: `:rotating_light: Onboarding reminders dispatcher failing — ${SEND_FAILURE_THRESHOLD} consecutive ticks. Last error: ${error.message}`,
        gmail,
      });
    }
  } finally {
    tickInFlight = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, CHECK_INTERVAL_MS);
  if (timer.unref) timer.unref();
  console.log('[reminders] loop started, interval', CHECK_INTERVAL_MS, 'ms');
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { start, stop, tick, minutesUntil };
