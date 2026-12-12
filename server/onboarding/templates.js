// Email template system for the Onboarding app.
//
// Everything a human might send to a candidate flows through here:
//   - Reminders cron (24h/1h, nudge, training reminder)
//   - Interview invite modal
//   - Stage transition triggers (reject, no-show, training, hired)
//   - Manual compose in the inbox
//
// Each template is scoped by (key, track, position). The resolver prefers
// an exact match, then falls back to the 'all' scope so admins can tailor
// per track without duplicating every template.

const { db } = require('./db');

const MERGE_FIELDS = [
  'first_name', 'last_name', 'position',
  'interview_date', 'interview_time', 'duration',
  'meet_link', 'application_link', 'interviewer_name',
  'training_session_name', 'training_dates', 'training_meet_link',
  'training_day1_date', 'training_day1_time', 'training_day1_link',
  'training_day2_date', 'training_day2_time', 'training_day2_link',
  'qc_shifts_table',
  'onboarding_phone', 'staff_site_url', 'helpline_phone',
  'brand_signature',
  'sender_name', 'notes',
];

// Patterns we refuse to send — credentials never go through email.
const CREDENTIAL_PATTERNS = [
  /\bpassword\s*[:=]/i,
  /\bpass(word)?\s+is\b/i,
  /\busername\s*[:=]/i,
  /\blogin\s*(credentials|info)\b/i,
  /\bcredentials?\s*[:=]/i,
  /\btemp(orary)?\s+password\b/i,
  /\bapi[_\-\s]?key\b/i,
  /\bauth[_\-\s]?token\b/i,
];

function findCredentialViolations(text) {
  if (!text) return [];
  const hits = [];
  for (const re of CREDENTIAL_PATTERNS) {
    const m = String(text).match(re);
    if (m) hits.push(m[0]);
  }
  return hits;
}

const TEMPLATE_KEYS = [
  'application_received',
  'interview_invite',
  'interview_reschedule',
  'interview_reminder_24h',
  'interview_reminder_1h',
  'application_nudge',
  'tried_to_reach',
  'no_show_followup',
  'reject_resume',
  'reject_interview',
  'training_scheduled',
  'training_reminder_24h',
  'training_day1',
  'training_day2',
  'passed_training',
  'hired_welcome',
  'general_blank',
];

const TRIGGER_DEFAULTS = [
  { trigger_key: 'application_received',              template_key: 'application_received',    send_mode: 'auto' },
  { trigger_key: 'stage_interview_set',               template_key: 'interview_invite',        send_mode: 'confirm' },
  { trigger_key: 'stage_interview_reschedule',        template_key: 'interview_reschedule',    send_mode: 'confirm' },
  { trigger_key: 'stage_rejected_pre_interview',      template_key: 'reject_resume',           send_mode: 'confirm' },
  { trigger_key: 'stage_rejected_post_interview',     template_key: 'reject_interview',        send_mode: 'confirm' },
  { trigger_key: 'stage_no_show',                     template_key: 'no_show_followup',        send_mode: 'confirm' },
  // Training day stages: the stage-transition commit endpoints always send
  // via the MJML composer directly (not via trigger-preview/send-trigger),
  // so these triggers are informational only. send_mode is kept at 'confirm'
  // so admins know code-managed templates are the source of truth.
  { trigger_key: 'stage_training_day1',               template_key: 'training_day1',           send_mode: 'confirm' },
  { trigger_key: 'stage_training_day2',               template_key: 'training_day2',           send_mode: 'confirm' },
  { trigger_key: 'stage_passed_training',             template_key: 'passed_training',         send_mode: 'confirm' },
  { trigger_key: 'stage_hired',                       template_key: 'hired_welcome',           send_mode: 'confirm' },
  { trigger_key: 'cron_interview_reminder_24h',       template_key: 'interview_reminder_24h',  send_mode: 'auto' },
  { trigger_key: 'cron_interview_reminder_1h',        template_key: 'interview_reminder_1h',   send_mode: 'auto' },
  { trigger_key: 'cron_application_nudge',            template_key: 'application_nudge',       send_mode: 'auto' },
  { trigger_key: 'manual_tried_to_reach',             template_key: 'tried_to_reach',          send_mode: 'confirm' },
];

// Templates rendered by the MJML composer rather than flat-text in the DB.
// The admin UI should mark these read-only and show a preview button instead
// of an edit form.
const COMPOSER_MANAGED_KEYS = new Set([
  'interview_invite',
  'interview_reschedule',
  'training_day1',
  'training_day2',
  'passed_training',
]);

const DEFAULT_TEMPLATES = {
  interview_invite: {
    subject: 'Interview with Answering Legal — {{interview_date}} at {{interview_time}}',
    body:
`Hi {{first_name}},

Thanks for applying to Answering Legal. We'd like to meet you for a short interview for the {{position}} role.

When:  {{interview_date}} at {{interview_time}} ({{duration}} minutes)
Where: {{meet_link}}
With:  {{interviewer_name}}

Before the interview, please take a few minutes to complete your application if you haven't already:
{{application_link}}

{{notes}}

Looking forward to speaking with you.

{{sender_name}}
Answering Legal Recruiting`,
  },
  interview_reschedule: {
    subject: 'Interview rescheduled — {{interview_date}} at {{interview_time}}',
    body:
`Hi {{first_name}},

Your interview with Answering Legal has been rescheduled.

New time: {{interview_date}} at {{interview_time}} ({{duration}} minutes)
Where:    {{meet_link}}
With:     {{interviewer_name}}

{{notes}}

If this new time doesn't work, just reply and we'll find another.

{{sender_name}}
Answering Legal Recruiting`,
  },
  interview_reminder_24h: {
    subject: 'Reminder: Interview tomorrow at {{interview_time}}',
    body:
`Hi {{first_name}},

A quick reminder that your interview with {{interviewer_name}} is tomorrow.

When: {{interview_date}} at {{interview_time}}
Where: {{meet_link}}

See you then — reply if you need to reschedule.

{{sender_name}}
Answering Legal Recruiting`,
  },
  interview_reminder_1h: {
    subject: 'Reminder: Your interview starts in 1 hour',
    body:
`Hi {{first_name}},

Just a quick reminder that your interview with {{interviewer_name}} starts in about an hour.

When:  {{interview_date}} at {{interview_time}}
Where: {{meet_link}}

Please be ready a few minutes early. Reply to this email if anything changes.

{{sender_name}}
Answering Legal Recruiting`,
  },
  application_nudge: {
    subject: 'Please complete your application before your interview',
    body:
`Hi {{first_name}},

Looking forward to our interview on {{interview_date}} at {{interview_time}}.

If you haven't already, please complete your application here — it only takes a few minutes and we'll have it ready to reference during the call:

{{application_link}}

Thanks!

{{sender_name}}
Answering Legal Recruiting`,
  },
  tried_to_reach: {
    subject: `We've tried to reach you — Answering Legal`,
    body:
`Hi {{first_name}},

We've tried calling a few times about your application for the {{position}} role and haven't been able to get through yet. No problem — the easiest way to connect is just to reply to this email with a time that works for you this week.

If your plans have changed and you're no longer interested, just let us know and we'll close out your file.

Thanks,

{{sender_name}}
Answering Legal Recruiting`,
  },
  no_show_followup: {
    subject: 'Missed our interview? Let\'s reschedule',
    body:
`Hi {{first_name}},

We were looking forward to speaking with you on {{interview_date}} but didn't see you join. Things come up — if you'd still like to interview, reply with a couple of times that work for you this week and we'll get it on the calendar.

If you'd rather not continue, no hard feelings — just let us know and we'll close your file.

{{sender_name}}
Answering Legal Recruiting`,
  },
  reject_resume: {
    subject: 'Update on your application with Answering Legal',
    body:
`Hi {{first_name}},

Thank you for your interest in the {{position}} role at Answering Legal. After careful review, we've decided not to move forward with your application at this time.

We appreciate the time you took to apply and wish you the best in your job search.

{{sender_name}}
Answering Legal Recruiting`,
  },
  reject_interview: {
    subject: 'Thank you for interviewing with Answering Legal',
    body:
`Hi {{first_name}},

Thank you for taking the time to interview for the {{position}} role at Answering Legal. After careful consideration, we've decided to move forward with other candidates whose experience more closely aligns with what we're looking for.

We really appreciate your time and the conversation, and wish you the best in your search.

{{sender_name}}
Answering Legal Recruiting`,
  },
  training_scheduled: {
    subject: `You're scheduled for training — {{training_dates}}`,
    body:
`Hi {{first_name}},

Congratulations — you're scheduled for training for the {{position}} role.

Session: {{training_session_name}}
Dates:   {{training_dates}}
Where:   {{training_meet_link}}

Please plan to attend every session. Reply to this email with any questions or if anything prevents you from making it.

{{sender_name}}
Answering Legal Recruiting`,
  },
  training_reminder_24h: {
    subject: 'Reminder: Training tomorrow',
    body:
`Hi {{first_name}},

A quick reminder that your training session starts tomorrow.

Session: {{training_session_name}}
When:    {{training_dates}}
Where:   {{training_meet_link}}

See you then!

{{sender_name}}
Answering Legal Recruiting`,
  },
  hired_welcome: {
    subject: 'Welcome to Ring Savvy | Answering Legal!',
    body:
`Hi {{first_name}},

Welcome to the team! We're excited to have you on board as a {{position}}.

Your staff site is here: {{staff_site_url}}

If you ever need the helpline, call {{helpline_phone}}. For anything onboarding-related, we're at {{onboarding_phone}}.

Welcome aboard,

{{brand_signature}}`,
  },
  training_day1: {
    subject: 'Training Day 1 — {{training_day1_date}}',
    body:
`Hi {{first_name}},

Congratulations — you're scheduled for Training Day 1.

When:  {{training_day1_date}} at {{training_day1_time}}
Where: {{training_day1_link}}

Please plan to be ready a few minutes early.
Questions? {{onboarding_phone}}

{{brand_signature}}

[STUB — replace with reviewed copy]`,
  },
  training_day2: {
    subject: 'Training Day 2 — {{training_day2_date}}',
    body:
`Hi {{first_name}},

During today's training, you were scheduled for Day 2.

When:  {{training_day2_date}} at {{training_day2_time}}
Where: {{training_day2_link}}

Reach out with any questions: {{onboarding_phone}}

{{brand_signature}}

[STUB — replace with reviewed copy]`,
  },
  passed_training: {
    subject: `You passed training — here are your QC shifts`,
    body:
`Hi {{first_name}},

Great job finishing training. Here are your five QC shifts:

{{qc_shifts_table}}

Staff site: {{staff_site_url}}
Helpline:   {{helpline_phone}}
Onboarding: {{onboarding_phone}}

{{brand_signature}}

[STUB — replace with reviewed copy]`,
  },
  application_received: {
    subject: 'We got your application — Answering Legal',
    body:
`Hi {{first_name}},

Thanks for submitting your application for the {{position}} role at Answering Legal. We've got everything and the recruiting team will review shortly.

If we're moving forward, you'll hear from us within a few business days.

{{sender_name}}
Answering Legal Recruiting`,
  },
  general_blank: {
    subject: '',
    body:
`Hi {{first_name}},

{{notes}}

{{sender_name}}
Answering Legal Recruiting`,
  },
};

// ─── Seed on module load ────────────────────────────────────────────────────

// Triggers that referenced now-deleted stages. Removed at startup so admins
// don't see dead options in Settings → Triggers.
const DEAD_TRIGGER_KEYS = [
  'stage_training_scheduled',
  'cron_training_reminder_24h',
];

function seedDefaults(user = 'system') {
  for (const [key, def] of Object.entries(DEFAULT_TEMPLATES)) {
    // Each default lives under track='all', position='all'
    db.prepare(`
      INSERT OR IGNORE INTO email_templates
        (key, name, track, position, subject, body, body_html, active, version, updated_by)
      VALUES (?, ?, 'all', 'all', ?, ?, ?, 1, 1, ?)
    `).run(key, key, def.subject, def.body, def.body, user);
  }
  for (const t of TRIGGER_DEFAULTS) {
    db.prepare(`
      INSERT OR IGNORE INTO template_triggers
        (trigger_key, template_key, send_mode, delay_minutes, updated_by)
      VALUES (?, ?, ?, 0, 'system')
    `).run(t.trigger_key, t.template_key, t.send_mode);
  }
  // Purge triggers that referenced deleted stages
  for (const key of DEAD_TRIGGER_KEYS) {
    db.prepare('DELETE FROM template_triggers WHERE trigger_key = ?').run(key);
  }
}

// ─── Renderer + validation ──────────────────────────────────────────────────

function render(text, merge) {
  return String(text || '').replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key) => {
    const value = merge[key];
    return value == null || value === '' ? '{{' + key + '}}' : String(value);
  });
}

function findMissingPlaceholders(text) {
  const matches = String(text || '').match(/\{\{\s*[a-z0-9_]+\s*\}\}/gi) || [];
  return [...new Set(matches.map(m => m.replace(/[{}\s]/g, '')))];
}

function getTemplate(key, { track = 'all', position = 'all' } = {}) {
  // Prefer specific scope, fall back to 'all'
  const scopes = [
    { track, position },
    { track, position: 'all' },
    { track: 'all', position },
    { track: 'all', position: 'all' },
  ];
  for (const scope of scopes) {
    const row = db.prepare(`
      SELECT * FROM email_templates WHERE key = ? AND track = ? AND position = ? AND active = 1 LIMIT 1
    `).get(key, scope.track, scope.position);
    if (row) return row;
  }
  return null;
}

function renderByKey(key, merge, { track = 'all', position = 'all', strict = true } = {}) {
  const tmpl = getTemplate(key, { track, position });
  if (!tmpl) throw new Error(`Template '${key}' not found (scope ${track}/${position})`);
  const subject = render(tmpl.subject, merge);
  const body    = render(tmpl.body_html || tmpl.body, merge);
  if (strict) {
    const missing = [...new Set([
      ...findMissingPlaceholders(subject),
      ...findMissingPlaceholders(body),
    ])];
    if (missing.length) {
      const err = new Error(`Template '${key}' has unresolved merge fields: ${missing.join(', ')}`);
      err.code = 'TEMPLATE_MISSING_FIELDS';
      err.missing = missing;
      throw err;
    }
  }
  return { subject, body, template: tmpl };
}

// ─── Merge-context builder ──────────────────────────────────────────────────

const DATE_FMT = new Intl.DateTimeFormat('en-US', {
  weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  timeZone: 'America/New_York',
});
const TIME_FMT = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
});

function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}
function lastName(name) {
  const parts = String(name || '').trim().split(/\s+/);
  return parts.length > 1 ? parts.slice(1).join(' ') : '';
}
function sqlDateToJs(sqlLike) {
  if (!sqlLike) return null;
  return new Date(`${String(sqlLike).replace(' ', 'T')}Z`);
}
function fmtDate(d) { return d ? DATE_FMT.format(d) : null; }
function fmtTime(d) { return d ? `${TIME_FMT.format(d)} ET` : null; }

function getTrackSettings(trackName) {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'track_settings_json'").get();
    const map = JSON.parse(row?.value || '{}');
    return map[trackName] || map[String(trackName || '').replace(/\s+/g, '')] || null;
  } catch (_) { return null; }
}

// Render a timestamp in a given IANA timezone. For Team B we render Belize time
// plus an ET companion so recruiting can read either at a glance.
function fmtDateInTz(d, tz) {
  if (!d) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  }).format(d);
}

function fmtTimeInTz(d, tz, label) {
  if (!d) return null;
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour: 'numeric', minute: '2-digit',
  }).format(d);
  return label ? `${formatted} ${label}` : formatted;
}

function renderDayWithTz(d, trackSettings) {
  if (!d) return null;
  const tz = trackSettings?.timezone || 'America/New_York';
  return fmtDateInTz(d, tz);
}

function renderTimeWithTz(d, trackSettings) {
  if (!d) return null;
  const tz    = trackSettings?.timezone || 'America/New_York';
  const label = trackSettings?.tz_label || 'ET';
  const primary = fmtTimeInTz(d, tz, label);
  // Team B: also show ET for convenience
  if (tz !== 'America/New_York') {
    const et = fmtTimeInTz(d, 'America/New_York', 'ET');
    return `${primary} (${et})`;
  }
  return primary;
}

function renderQcShiftsTable(shifts, trackSettings) {
  if (!Array.isArray(shifts) || shifts.length === 0) return '';
  const rows = shifts.map((s, i) => {
    const start = sqlDateToJs(s.start_at);
    const end   = sqlDateToJs(s.end_at);
    return `<tr>
      <td style="padding:6px 10px;border:1px solid #e5e7eb;">Shift ${i + 1}</td>
      <td style="padding:6px 10px;border:1px solid #e5e7eb;">${renderDayWithTz(start, trackSettings) || ''}</td>
      <td style="padding:6px 10px;border:1px solid #e5e7eb;">${renderTimeWithTz(start, trackSettings) || ''} – ${renderTimeWithTz(end, trackSettings) || ''}</td>
    </tr>`;
  }).join('');
  return `<table style="border-collapse:collapse;margin:8px 0;font-size:14px;">
    <thead><tr>
      <th style="padding:6px 10px;border:1px solid #e5e7eb;background:#f3f4f6;text-align:left;">#</th>
      <th style="padding:6px 10px;border:1px solid #e5e7eb;background:#f3f4f6;text-align:left;">Date</th>
      <th style="padding:6px 10px;border:1px solid #e5e7eb;background:#f3f4f6;text-align:left;">Time</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function buildBrandSignature(senderName) {
  const name = senderName || 'Answering Legal Recruiting';
  return `${name}\nRing Savvy Inc. | Answering Legal`;
}

function buildMergeContext({
  candidate,
  interview,
  training,
  sender,            // { name, email }
  applicationBaseUrl,
  extraNotes,
  trainingDay,       // { label: 'Training Day 1' | 'Training Day 2', date: Date, link: string }
  qcShifts,          // [{ start_at, end_at }, ...]
} = {}) {
  const ctx = {};
  const trackSettings = candidate ? getTrackSettings(candidate.track) : null;

  if (candidate) {
    ctx.first_name = firstName(candidate.name);
    ctx.last_name  = lastName(candidate.name);
    ctx.position   = candidate.position || null;
    ctx.application_link = candidate.application_token && applicationBaseUrl
      ? `${applicationBaseUrl}/apply/${candidate.application_token}`
      : null;
  }
  if (interview) {
    const start = sqlDateToJs(interview.start_at);
    const end   = sqlDateToJs(interview.end_at);
    ctx.interview_date = fmtDate(start);
    ctx.interview_time = fmtTime(start);
    ctx.duration = start && end ? String(Math.round((end.getTime() - start.getTime()) / 60000)) : null;
    ctx.meet_link = interview.meet_link || null;
    ctx.interviewer_name = interview.interviewer_name || null;
  }
  if (training) {
    ctx.training_session_name = training.title || training.name || null;
    const start = sqlDateToJs(training.start_at);
    const end   = sqlDateToJs(training.end_at);
    if (start) {
      ctx.training_dates = end
        ? `${fmtDate(start)} ${fmtTime(start)} — ${fmtTime(end)}`
        : fmtDate(start);
    }
    ctx.training_meet_link = training.meet_link || null;
  }

  // Candidate-level Day 1/2 fields: populated when scheduling either day or
  // re-rendering a stage transition template for a candidate who already has
  // dates stored on their record.
  const day1At = trainingDay?.day === 1 ? trainingDay.date : sqlDateToJs(candidate?.training_day1_at);
  const day2At = trainingDay?.day === 2 ? trainingDay.date : sqlDateToJs(candidate?.training_day2_at);
  if (day1At) {
    ctx.training_day1_date = renderDayWithTz(day1At, trackSettings);
    ctx.training_day1_time = renderTimeWithTz(day1At, trackSettings);
  }
  if (day2At) {
    ctx.training_day2_date = renderDayWithTz(day2At, trackSettings);
    ctx.training_day2_time = renderTimeWithTz(day2At, trackSettings);
  }
  // Meet link gets set per-event at schedule time via trainingDay.link
  if (trainingDay?.link) {
    if (trainingDay.day === 1) ctx.training_day1_link = trainingDay.link;
    if (trainingDay.day === 2) ctx.training_day2_link = trainingDay.link;
  }

  // QC shifts table — only rendered if the stage transition modal supplied
  // them or the candidate has qc_shifts_json on record.
  const effectiveShifts = qcShifts || (() => {
    try { return JSON.parse(candidate?.qc_shifts_json || '[]'); } catch { return []; }
  })();
  if (effectiveShifts.length) {
    ctx.qc_shifts_table = renderQcShiftsTable(effectiveShifts, trackSettings);
  }

  // Track-scoped support info
  ctx.onboarding_phone = trackSettings?.onboarding_phone || 'reply to this email';
  ctx.staff_site_url   = trackSettings?.staff_site_url   || 'https://www.ringsavvystaff.com';
  ctx.helpline_phone   = trackSettings?.helpline_phone   || '631-600-1221';

  ctx.sender_name = sender?.name || sender?.email || 'Answering Legal Recruiting';
  ctx.brand_signature = buildBrandSignature(ctx.sender_name);
  ctx.notes = extraNotes || '';
  return ctx;
}

// ─── Sample context for live preview ────────────────────────────────────────

function sampleMergeContext() {
  return {
    first_name: 'Jamie',
    last_name: 'Rivera',
    position: 'Telephone Operator',
    interview_date: 'Monday, December 15, 2026',
    interview_time: '2:00 PM ET',
    duration: '30',
    meet_link: 'https://meet.google.com/abc-defg-hij',
    application_link: 'https://ops.answeringlegal.com/apply/sample-token',
    interviewer_name: 'Alyssa Accardi',
    training_session_name: 'US Telephone Operator Week 1',
    training_dates: 'January 6–10, 2027 (9:00 AM–12:00 PM ET)',
    training_meet_link: 'https://meet.google.com/xyz-trnng-01',
    training_day1_date: 'Monday, January 6, 2027',
    training_day1_time: '9:00 AM ET',
    training_day1_link: 'https://meet.google.com/day1-sample',
    training_day2_date: 'Tuesday, January 7, 2027',
    training_day2_time: '9:00 AM ET',
    training_day2_link: 'https://meet.google.com/day2-sample',
    qc_shifts_table: '<table><tbody><tr><td>Shift 1</td><td>Jan 10</td><td>9:00 AM – 1:00 PM ET</td></tr></tbody></table>',
    onboarding_phone: '631-892-2004',
    staff_site_url: 'https://www.ringsavvystaff.com',
    helpline_phone: '631-600-1221',
    brand_signature: 'Alyssa Accardi\nRing Savvy Inc. | Answering Legal',
    sender_name: 'Alyssa Accardi',
    notes: 'This is sample preview content — your merge fields will be filled from the real candidate at send time.',
  };
}

// ─── CRUD helpers ───────────────────────────────────────────────────────────

function listTemplates({ track, position, search } = {}) {
  const conditions = ['1=1'];
  const params = [];
  if (track)    { conditions.push('track = ?');    params.push(track); }
  if (position) { conditions.push('position = ?'); params.push(position); }
  if (search) {
    conditions.push('(LOWER(name) LIKE ? OR LOWER(key) LIKE ? OR LOWER(subject) LIKE ?)');
    const q = `%${String(search).toLowerCase()}%`;
    params.push(q, q, q);
  }
  return db.prepare(`
    SELECT id, key, name, track, position, subject, body, body_html, active, version, updated_by, updated_at
    FROM email_templates
    WHERE ${conditions.join(' AND ')}
    ORDER BY key ASC, track ASC, position ASC
  `).all(...params);
}

function getTemplateById(id) {
  return db.prepare('SELECT * FROM email_templates WHERE id = ?').get(id) || null;
}

function updateTemplate(id, { subject, body, body_html, name, active }, user) {
  const existing = getTemplateById(id);
  if (!existing) throw new Error('Template not found');
  // Credentials never belong in templates — reject before touching history.
  const violations = [
    ...findCredentialViolations(subject),
    ...findCredentialViolations(body),
    ...findCredentialViolations(body_html),
  ];
  if (violations.length) {
    const error = new Error(
      `Template contains credential-like content (${violations.join(', ')}). ` +
      'Passwords, usernames, and API keys are never emailed from this system.',
    );
    error.code = 'credential_pattern';
    throw error;
  }
  // Save current to history before overwriting
  db.prepare(`
    INSERT INTO email_template_versions (template_id, version, subject, body, body_html, updated_by)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, existing.version, existing.subject, existing.body, existing.body_html, existing.updated_by || 'unknown');
  const nextVersion = existing.version + 1;
  db.prepare(`
    UPDATE email_templates
    SET subject = COALESCE(?, subject),
        body    = COALESCE(?, body),
        body_html = COALESCE(?, body_html),
        name    = COALESCE(?, name),
        active  = COALESCE(?, active),
        version = ?,
        updated_by = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(
    subject ?? null,
    body ?? null,
    body_html ?? null,
    name ?? null,
    active == null ? null : (active ? 1 : 0),
    nextVersion,
    user,
    id,
  );
  return getTemplateById(id);
}

function listVersions(id) {
  return db.prepare(`
    SELECT id, version, subject, body, body_html, updated_by, updated_at
    FROM email_template_versions
    WHERE template_id = ?
    ORDER BY version DESC
  `).all(id);
}

function restoreVersion(id, versionId, user) {
  const version = db.prepare('SELECT * FROM email_template_versions WHERE id = ? AND template_id = ?')
    .get(versionId, id);
  if (!version) throw new Error('Version not found');
  return updateTemplate(id, {
    subject: version.subject,
    body: version.body,
    body_html: version.body_html,
  }, user);
}

function listTriggers() {
  return db.prepare(`
    SELECT trigger_key, template_key, send_mode, delay_minutes, updated_at, updated_by
    FROM template_triggers
    ORDER BY trigger_key ASC
  `).all();
}

function setTrigger({ trigger_key, template_key, send_mode, delay_minutes }, user) {
  if (!['auto', 'confirm', 'off'].includes(send_mode)) {
    throw new Error("send_mode must be one of 'auto', 'confirm', 'off'");
  }
  db.prepare(`
    INSERT INTO template_triggers (trigger_key, template_key, send_mode, delay_minutes, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(trigger_key) DO UPDATE SET
      template_key = excluded.template_key,
      send_mode    = excluded.send_mode,
      delay_minutes = excluded.delay_minutes,
      updated_by   = excluded.updated_by,
      updated_at   = datetime('now')
  `).run(trigger_key, template_key, send_mode, Number(delay_minutes) || 0, user);
  return getTrigger(trigger_key);
}

function getTrigger(trigger_key) {
  return db.prepare('SELECT * FROM template_triggers WHERE trigger_key = ?').get(trigger_key) || null;
}

module.exports = {
  seedDefaults,
  render,
  renderByKey,
  getTemplate,
  getTemplateById,
  listTemplates,
  updateTemplate,
  listVersions,
  restoreVersion,
  listTriggers,
  setTrigger,
  getTrigger,
  buildMergeContext,
  sampleMergeContext,
  findMissingPlaceholders,
  findCredentialViolations,
  getTrackSettings,
  renderDayWithTz,
  renderTimeWithTz,
  renderQcShiftsTable,
  buildBrandSignature,
  MERGE_FIELDS,
  TEMPLATE_KEYS,
  TRIGGER_DEFAULTS,
  COMPOSER_MANAGED_KEYS,
  CREDENTIAL_PATTERNS,
  // Preserved for backward-compat with old interview_set callers
  INTERVIEW_SET_TEMPLATE: DEFAULT_TEMPLATES.interview_invite,
  buildInterviewMerge: (opts) => buildMergeContext({ ...opts, sender: { name: opts.interviewer?.name } }),
};
