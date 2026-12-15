const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = process.env.ONBOARDING_DB_PATH || path.join(__dirname, '..', '..', 'onboarding.db');
const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id INTEGER NOT NULL REFERENCES tracks(id),
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(track_id, key)
);

CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id INTEGER NOT NULL REFERENCES tracks(id),
  position_id INTEGER NOT NULL REFERENCES positions(id),
  stage TEXT NOT NULL DEFAULT 'New',
  owner_user TEXT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  resume_s3_key TEXT,
  application_token TEXT UNIQUE,
  application_status TEXT NOT NULL DEFAULT 'not_started',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS stage_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_threads (
  thread_id TEXT PRIMARY KEY,
  candidate_id INTEGER REFERENCES candidates(id) ON DELETE SET NULL,
  from_address TEXT,
  subject TEXT,
  snippet TEXT,
  last_message_at TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES email_threads(thread_id) ON DELETE CASCADE,
  from_address TEXT,
  to_address TEXT,
  subject TEXT,
  body_text TEXT,
  body_html TEXT,
  sent_at TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS interviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  calendar_event_id TEXT UNIQUE,
  meet_link TEXT,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS training_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  calendar_event_id TEXT UNIQUE,
  title TEXT NOT NULL,
  meet_link TEXT,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  capacity INTEGER,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS candidate_training (
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  training_session_id INTEGER NOT NULL REFERENCES training_sessions(id) ON DELETE CASCADE,
  enrolled_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(candidate_id, training_session_id)
);

CREATE TABLE IF NOT EXISTS application_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  answers_json TEXT NOT NULL,
  submitted_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  user TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS gmail_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL,
  refresh_token_cipher TEXT NOT NULL,
  refresh_token_iv TEXT NOT NULL,
  refresh_token_tag TEXT NOT NULL,
  last_history_id TEXT,
  last_sync_at TEXT,
  last_sync_error TEXT,
  connected_by TEXT NOT NULL,
  connected_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_candidates_stage ON candidates(stage, created_at);
CREATE INDEX IF NOT EXISTS idx_candidates_track_position ON candidates(track_id, position_id);
CREATE INDEX IF NOT EXISTS idx_stage_history_candidate ON stage_history(candidate_id, created_at);
CREATE INDEX IF NOT EXISTS idx_email_threads_candidate ON email_threads(candidate_id, last_message_at);
CREATE INDEX IF NOT EXISTS idx_email_messages_thread ON email_messages(thread_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_activity_log_created ON activity_log(created_at);
CREATE INDEX IF NOT EXISTS idx_activity_log_target ON activity_log(target_type, target_id, created_at);
`);

function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('interviews', 'interviewer_email', 'TEXT');
ensureColumn('interviews', 'interviewer_name', 'TEXT');
ensureColumn('interviews', 'notes', 'TEXT');
ensureColumn('interviews', 'candidate_invited', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('interviews', 'email_message_id', 'TEXT');
ensureColumn('interviews', 'email_subject', 'TEXT');
ensureColumn('interviews', 'email_to', 'TEXT');
ensureColumn('interviews', 'status', "TEXT NOT NULL DEFAULT 'scheduled'");

db.exec('CREATE INDEX IF NOT EXISTS idx_interviews_candidate ON interviews(candidate_id, status)');

// Gmail sync cache columns
ensureColumn('email_threads', 'labels_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('email_threads', 'unread', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('email_threads', 'message_count', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('email_threads', 'last_history_id', 'TEXT');
ensureColumn('email_threads', 'needs_reply', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('email_messages', 'snippet', 'TEXT');
ensureColumn('email_messages', 'cc_address', 'TEXT');
ensureColumn('email_messages', 'bcc_address', 'TEXT');
ensureColumn('email_messages', 'is_outbound', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('email_messages', 'label_ids_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('email_messages', 'headers_json', "TEXT NOT NULL DEFAULT '{}'");
ensureColumn('email_messages', 'in_reply_to', 'TEXT');
ensureColumn('email_messages', 'message_header_id', 'TEXT');
ensureColumn('email_messages', 'attachments_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('email_messages', 'template_key', 'TEXT');
ensureColumn('email_messages', 'template_version', 'INTEGER');
ensureColumn('email_messages', 'reply_to_tag', 'TEXT');

// ─── Public candidate application form ──────────────────────────────────────
ensureColumn('candidates', 'application_expires_at', 'TEXT');
ensureColumn('candidates', 'knockout_flags_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('application_submissions', 'form_version', 'INTEGER');
ensureColumn('application_submissions', 'ip_address', 'TEXT');
ensureColumn('application_submissions', 'user_agent', 'TEXT');
ensureColumn('application_submissions', 'knockout_flags_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('application_submissions', 'resume_s3_key', 'TEXT');
ensureColumn('application_submissions', 'signature_text', 'TEXT');

db.exec(`
CREATE TABLE IF NOT EXISTS application_forms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track TEXT NOT NULL,
  position TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  schema_json TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_application_forms_scope ON application_forms(track, position, active);

CREATE TABLE IF NOT EXISTS application_form_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  form_id INTEGER NOT NULL REFERENCES application_forms(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  schema_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS application_drafts (
  token TEXT PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  form_id INTEGER REFERENCES application_forms(id),
  form_version INTEGER,
  draft_json TEXT NOT NULL,
  current_section INTEGER DEFAULT 0,
  last_saved_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Rejection reason captured when a candidate moves to Rejected
ensureColumn('candidates', 'rejection_reason', 'TEXT');
ensureColumn('candidates', 'rejection_notes', 'TEXT');
ensureColumn('candidates', 'merged_into_candidate_id', 'INTEGER');
ensureColumn('candidates', 'followup_sent_at', 'TEXT');
ensureColumn('candidates', 'lifecycle_status', "TEXT NOT NULL DEFAULT 'candidate'");
ensureColumn('candidates', 'hire_date', 'TEXT');
ensureColumn('candidates', 'separation_date', 'TEXT');
ensureColumn('candidates', 'separation_type', 'TEXT');
ensureColumn('candidates', 'separation_notes', 'TEXT');
ensureColumn('candidates', 'rehire_eligible', 'TEXT');
ensureColumn('candidates', 'archived_at', 'TEXT');
ensureColumn('candidates', 'owner_user', 'TEXT');
ensureColumn('candidates', 'training_day1_at', 'TEXT');
ensureColumn('candidates', 'training_day2_at', 'TEXT');
ensureColumn('candidates', 'qc_shifts_json', 'TEXT');
ensureColumn('candidates', 'training_day1_event_id', 'TEXT');
ensureColumn('candidates', 'training_day2_event_id', 'TEXT');
ensureColumn('candidates', 'qc_shift_event_ids_json', 'TEXT');
// Group-session association: which session the candidate is enrolled in
// for each training day. Null when they've been scheduled individually.
ensureColumn('candidates', 'training_day1_session_id', 'INTEGER');
ensureColumn('candidates', 'training_day2_session_id', 'INTEGER');

// Training session shape upgrade (Day 1 / Day 2 split, trainer, per-trainee
// attendance). Existing rows get defaults.
ensureColumn('training_sessions', 'track', "TEXT NOT NULL DEFAULT 'US'");
ensureColumn('training_sessions', 'day',   "INTEGER NOT NULL DEFAULT 1");
ensureColumn('training_sessions', 'status', "TEXT NOT NULL DEFAULT 'scheduled'");
ensureColumn('training_sessions', 'trainer_name',  'TEXT');
ensureColumn('training_sessions', 'trainer_email', 'TEXT');
ensureColumn('training_sessions', 'notes', 'TEXT');
ensureColumn('training_sessions', 'updated_at', "TEXT NOT NULL DEFAULT (datetime('now'))");
ensureColumn('candidate_training', 'status',           "TEXT NOT NULL DEFAULT 'enrolled'");
ensureColumn('candidate_training', 'attendance',       "TEXT");   // 'present'|'absent'|'late'
ensureColumn('candidate_training', 'trainee_notes',    'TEXT');
ensureColumn('candidate_training', 'outcome_at',       'TEXT');
ensureColumn('candidate_training', 'moved_from_session_id', 'INTEGER');

db.exec('CREATE INDEX IF NOT EXISTS idx_training_sessions_day_date ON training_sessions(day, start_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_training_sessions_track_day ON training_sessions(track, day, start_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_candidate_training_session ON candidate_training(training_session_id)');

// One-time stage rename: the old 'Training Scheduled' / 'Training Completed'
// stages collapse into 'Training Day 1' so the restructured flow has a clean
// starting point. Existing candidates re-enter Day 1 and progress forward.
try {
  const renameTx = db.transaction(() => {
    const oldStages = ['Training Scheduled', 'Training Completed'];
    for (const old of oldStages) {
      const rows = db.prepare('SELECT id FROM candidates WHERE stage = ?').all(old);
      for (const row of rows) {
        db.prepare("UPDATE candidates SET stage = 'Training Day 1', updated_at = datetime('now') WHERE id = ?").run(row.id);
        db.prepare(`
          INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
          VALUES (?, ?, 'Training Day 1', 'system_migration')
        `).run(row.id, old);
      }
    }
  });
  renameTx();
} catch (error) {
  console.error('[db] training stage migration failed:', error.message);
}

db.exec('CREATE INDEX IF NOT EXISTS idx_candidates_owner ON candidates(owner_user)');
db.exec('CREATE INDEX IF NOT EXISTS idx_stage_history_candidate_time ON stage_history(candidate_id, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_activity_log_user_action ON activity_log(user, action, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_email_threads_needs_reply ON email_threads(needs_reply, last_message_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_interviews_outcome ON interviews(outcome, outcome_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_call_attempts_cand_time ON call_attempts(candidate_id, created_at)');

// Config-driven pipeline. Stage keys are stable; labels and behavior are
// editable. Candidates reference keys (candidates.stage holds the key, but
// displayed as label via pipeline_stages).
db.exec(`
CREATE TABLE IF NOT EXISTS pipeline_stages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  track TEXT NOT NULL DEFAULT 'all',
  color TEXT NOT NULL DEFAULT '#6b7280',
  is_terminal INTEGER NOT NULL DEFAULT 0,
  entry_modal TEXT NOT NULL DEFAULT 'none',
  entry_template_key TEXT,
  send_mode TEXT NOT NULL DEFAULT 'off',
  active INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_stages_key_track ON pipeline_stages(key, track);
CREATE INDEX IF NOT EXISTS idx_pipeline_stages_order ON pipeline_stages(sort_order);
`);

// Seed the canonical pipeline once. Existing rows are preserved.
(() => {
  const existing = db.prepare('SELECT COUNT(*) AS n FROM pipeline_stages').get();
  if (existing.n > 0) return;
  const defaults = [
    { key: 'New',                label: 'New',                order: 10,  color: '#6b7280', entry_modal: 'none',          entry_template_key: null,                send_mode: 'off' },
    { key: 'Call for Interview', label: 'Call for Interview', order: 20,  color: '#2563eb', entry_modal: 'none',          entry_template_key: null,                send_mode: 'off' },
    { key: 'Interview Set',      label: 'Interview Set',      order: 30,  color: '#7c3aed', entry_modal: 'interview',     entry_template_key: 'interview_invite',  send_mode: 'confirm' },
    { key: 'Interview Passed',   label: 'Interview Passed',   order: 40,  color: '#059669', entry_modal: 'outcome',       entry_template_key: null,                send_mode: 'off' },
    { key: 'Potential Hire',     label: 'Potential Hire',     order: 45,  color: '#f59e0b', entry_modal: 'none',          entry_template_key: null,                send_mode: 'off' },
    { key: 'Training Day 1',     label: 'Training Day 1',     order: 50,  color: '#0891b2', entry_modal: 'training_day',  entry_template_key: 'training_day1',     send_mode: 'confirm' },
    { key: 'Training Day 2',     label: 'Training Day 2',     order: 60,  color: '#0e7490', entry_modal: 'training_day',  entry_template_key: 'training_day2',     send_mode: 'confirm' },
    { key: 'Passed Training',    label: 'Passed Training',    order: 70,  color: '#16a34a', entry_modal: 'qc_shifts',     entry_template_key: 'passed_training',   send_mode: 'confirm' },
    { key: 'Hired',              label: 'Hired',              order: 80,  color: '#15803d', entry_modal: 'none',          entry_template_key: 'hired_welcome',     send_mode: 'off', is_terminal: 1 },
    { key: 'No-Show',            label: 'No-Show',            order: 90,  color: '#d97706', entry_modal: 'none',          entry_template_key: 'no_show_followup',  send_mode: 'confirm', is_terminal: 1 },
    { key: 'Unresponsive',       label: 'Unresponsive',       order: 100, color: '#ca8a04', entry_modal: 'none',          entry_template_key: null,                send_mode: 'off',    is_terminal: 1 },
    { key: 'Withdrawn',          label: 'Withdrawn',          order: 110, color: '#6b7280', entry_modal: 'none',          entry_template_key: null,                send_mode: 'off',    is_terminal: 1 },
    { key: 'Rejected',           label: 'Rejected',           order: 120, color: '#dc2626', entry_modal: 'rejection',     entry_template_key: 'reject_resume',     send_mode: 'confirm', is_terminal: 1 },
  ];
  const insert = db.prepare(`
    INSERT INTO pipeline_stages
      (key, label, sort_order, track, color, is_terminal, entry_modal,
       entry_template_key, send_mode, updated_by)
    VALUES (?, ?, ?, 'all', ?, ?, ?, ?, ?, 'system_seed')
  `);
  const seed = db.transaction((rows) => {
    for (const r of rows) {
      insert.run(r.key, r.label, r.order, r.color, r.is_terminal ? 1 : 0,
                 r.entry_modal, r.entry_template_key, r.send_mode);
    }
  });
  seed(defaults);
})();

// Interview checklists. One row per interview attempt — admins create a new
// one each time a candidate is interviewed (even after a reschedule). The
// answers_json blob holds the 14 checklist items + 12 free-text questions;
// completed_at goes from NULL → timestamp when the admin hits "Mark complete".
db.exec(`
CREATE TABLE IF NOT EXISTS interview_checklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_interview_checklists_candidate ON interview_checklists(candidate_id, created_at DESC);
`);

// Default stuck thresholds (per-stage, days). Admin can override via settings.
db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('stuck_thresholds_json', ?)`).run(JSON.stringify({
  'New': 7,
  'Call for Interview': 3,
  'Interview Set': 2,
  'Interview Passed': 5,
  'Training Day 1': 2,
  'Training Day 2': 2,
  'Passed Training': 7,
  'No-Show': 14,
  'Unresponsive': 14,
  'Withdrawn': 30,
}));

// Per-track settings: training links, support phone numbers, staff site URL.
// Stored as JSON so admins can edit per-track values on the Settings page.
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('track_settings_json', ?)").run(JSON.stringify({
  US: {
    onboarding_phone: '631-892-2004',
    helpline_phone:   '631-600-1221',
    staff_site_url:   'https://www.ringsavvystaff.com',
    timezone:         'America/New_York',
    tz_label:         'ET',
  },
  TeamB: {
    onboarding_phone: '',
    helpline_phone:   '631-600-1221',
    staff_site_url:   'https://www.ringsavvystaff.com',
    timezone:         'America/Belize',
    tz_label:         'Belize time',
  },
}));

db.exec(`
CREATE TABLE IF NOT EXISTS backups_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  status TEXT NOT NULL,
  s3_key TEXT,
  size_bytes INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_backups_log_started ON backups_log(started_at);
CREATE INDEX IF NOT EXISTS idx_candidates_lifecycle ON candidates(lifecycle_status);
CREATE INDEX IF NOT EXISTS idx_candidates_archived ON candidates(archived_at);
`);
// Integrity + off-droplet columns added after the initial schema.
ensureColumn('backups_log', 'sha256',         'TEXT');
ensureColumn('backups_log', 'local_path',     'TEXT');
ensureColumn('backups_log', 'email_sent_to',  'TEXT');
ensureColumn('backups_log', 'email_message_id','TEXT');

// Seed the retention-months setting as disabled (0). User confirms policy
// before anyone runs the archiver.
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('retention_months', '0')").run();

// Email template system
ensureColumn('email_templates', 'key', 'TEXT');
ensureColumn('email_templates', 'track', "TEXT NOT NULL DEFAULT 'all'");
ensureColumn('email_templates', 'position', "TEXT NOT NULL DEFAULT 'all'");
ensureColumn('email_templates', 'body_html', 'TEXT');
ensureColumn('email_templates', 'active', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('email_templates', 'version', 'INTEGER NOT NULL DEFAULT 1');

// Backfill key from name for pre-existing rows
db.exec("UPDATE email_templates SET key = name WHERE key IS NULL");
// Unique index on (key, track, position) so templates can be scoped
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_email_templates_scope ON email_templates(key, track, position)');

db.exec(`
CREATE TABLE IF NOT EXISTS email_template_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id INTEGER NOT NULL REFERENCES email_templates(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  body_html TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_template_versions_template ON email_template_versions(template_id, version);

CREATE TABLE IF NOT EXISTS template_triggers (
  trigger_key TEXT PRIMARY KEY,
  template_key TEXT NOT NULL,
  send_mode TEXT NOT NULL DEFAULT 'confirm',
  delay_minutes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);
`);

// Interview outcome recorded when the card leaves Interview Set
ensureColumn('interviews', 'outcome', 'TEXT');
ensureColumn('interviews', 'outcome_notes', 'TEXT');
ensureColumn('interviews', 'outcome_at', 'TEXT');
ensureColumn('interviews', 'reminder_24h_sent_at', 'TEXT');
ensureColumn('interviews', 'reminder_1h_sent_at', 'TEXT');
ensureColumn('interviews', 'application_nudge_sent_at', 'TEXT');

ensureColumn('training_sessions', 'reminder_24h_sent_at', 'TEXT');
ensureColumn('training_sessions', 'trainer_email', 'TEXT');
ensureColumn('training_sessions', 'trainer_name', 'TEXT');
ensureColumn('training_sessions', 'num_days', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('training_sessions', 'daily_start_time', 'TEXT');
ensureColumn('training_sessions', 'daily_end_time', 'TEXT');
ensureColumn('training_sessions', 'notes', 'TEXT');
ensureColumn('training_sessions', 'status', "TEXT NOT NULL DEFAULT 'scheduled'");
ensureColumn('training_sessions', 'updated_at', 'TEXT');

ensureColumn('candidate_training', 'status', "TEXT NOT NULL DEFAULT 'enrolled'");
ensureColumn('candidate_training', 'attendance_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('candidate_training', 'trainee_notes', 'TEXT');
ensureColumn('candidate_training', 'moved_from_session_id', 'INTEGER');
ensureColumn('candidate_training', 'outcome_at', 'TEXT');

db.exec('CREATE INDEX IF NOT EXISTS idx_training_sessions_status ON training_sessions(status, start_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_candidate_training_status ON candidate_training(training_session_id, status)');

ensureColumn('email_messages', 'sent_by_user', 'TEXT');

// Needs-reply override: if someone clicks "Mark handled" we set this to 0
// and incremental sync won't recompute until a new inbound arrives.
ensureColumn('email_threads', 'needs_reply_override', 'INTEGER');

// Gmail connection health. When invalid_grant or 401 shows up we flip to 0
// and the sync loop pauses until the user reconnects.
ensureColumn('gmail_connection', 'healthy', 'INTEGER NOT NULL DEFAULT 1');

db.exec(`
CREATE TABLE IF NOT EXISTS call_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  user TEXT NOT NULL,
  outcome TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_call_attempts_candidate ON call_attempts(candidate_id, created_at);
`);

db.exec('CREATE INDEX IF NOT EXISTS idx_email_threads_candidate ON email_threads(candidate_id, last_message_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_email_threads_unread ON email_threads(unread, last_message_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_email_messages_outbound ON email_messages(is_outbound, sent_at)');

const seedTrack = db.prepare('INSERT OR IGNORE INTO tracks (key, name) VALUES (?, ?)');
seedTrack.run('us', 'US');
const usTrack = db.prepare("SELECT id FROM tracks WHERE key = 'us'").get();
const seedPosition = db.prepare('INSERT OR IGNORE INTO positions (track_id, key, name) VALUES (?, ?, ?)');
seedPosition.run(usTrack.id, 'telephone_operator', 'Telephone Operator');
seedPosition.run(usTrack.id, 'remote_customer_solutions_specialist', 'Remote Customer Solutions Specialist');

module.exports = { db, DB_PATH };
