// Default application form schema (US / Telephone Operator) + helpers for
// resolving the right form for a candidate, bumping version on edit, and
// keeping a full version history.

const { db } = require('./db');

const DEFAULT_SCHEMA = {
  title: 'Answering Legal — Candidate Application',
  intro: 'Thanks for your interest in joining our team. This application takes about 10 minutes. Your answers autosave as you go, so you can come back from the same link if you need to.',
  sections: [
    {
      key: 'contact',
      title: 'Contact information',
      fields: [
        { key: 'name',  type: 'text',  label: 'Full name',       required: true,  prefill: 'candidate.name' },
        { key: 'email', type: 'email', label: 'Email address',   required: true,  prefill: 'candidate.email' },
        { key: 'phone', type: 'tel',   label: 'Phone number',    required: true,  prefill: 'candidate.phone' },
      ],
    },
    {
      key: 'address',
      title: 'Address',
      fields: [
        { key: 'street', type: 'text', label: 'Street address', required: true },
        { key: 'city',   type: 'text', label: 'City',           required: true },
        { key: 'state',  type: 'text', label: 'State',          required: true, maxLength: 2, placeholder: 'NY' },
        { key: 'zip',    type: 'text', label: 'ZIP code',       required: true, maxLength: 10 },
      ],
    },
    {
      key: 'eligibility',
      title: 'Eligibility',
      fields: [
        { key: 'work_auth',  type: 'yes_no', label: 'Are you legally authorized to work in the United States?', required: true, knockout_if: 'no' },
        { key: 'age_18',     type: 'yes_no', label: 'Are you 18 years of age or older?', required: true, knockout_if: 'no' },
      ],
    },
    {
      key: 'availability',
      title: 'Availability',
      fields: [
        { key: 'days_available', type: 'multi', label: 'Which days can you work?', required: true,
          options: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] },
        { key: 'shifts',         type: 'multi', label: 'Which shifts can you work?', required: true,
          options: ['Morning (6a–2p)', 'Day (10a–6p)', 'Evening (2p–10p)', 'Overnight (10p–6a)'] },
        { key: 'earliest_start', type: 'date',  label: 'Earliest start date', required: true },
      ],
    },
    {
      key: 'skills',
      title: 'Skills',
      fields: [
        { key: 'typing_speed', type: 'select', label: 'Your typing speed (self-reported)', required: true,
          options: ['Under 25 WPM', '25–40 WPM', '40–60 WPM', '60–80 WPM', '80+ WPM'] },
      ],
    },
    {
      key: 'remote_setup',
      title: 'Remote work setup',
      fields: [
        { key: 'quiet_space',     type: 'yes_no', label: 'Do you have a quiet, private space to take calls?', required: true },
        { key: 'own_computer',    type: 'yes_no', label: 'Do you have a reliable computer?',                 required: true },
        { key: 'internet_speed',  type: 'select', label: 'Internet speed',  required: true,
          options: ['Under 25 Mbps', '25–50 Mbps', '50–100 Mbps', '100+ Mbps', 'Not sure'] },
        { key: 'headset',         type: 'yes_no', label: 'Do you have a headset with microphone?',           required: true },
      ],
    },
    {
      key: 'work_history',
      title: 'Work history',
      repeatable: true,
      min_entries: 1,
      max_entries: 5,
      description: 'List your last few jobs, starting with the most recent.',
      fields: [
        { key: 'employer',    type: 'text', label: 'Employer',    required: true },
        { key: 'title',       type: 'text', label: 'Job title',   required: true },
        { key: 'start_date',  type: 'date', label: 'Start date',  required: true },
        { key: 'end_date',    type: 'date', label: 'End date (leave blank if current)' },
        { key: 'reason_left', type: 'textarea', label: 'Reason for leaving' },
      ],
    },
    {
      key: 'education',
      title: 'Education',
      fields: [
        { key: 'highest_level', type: 'select', label: 'Highest level of education', required: true,
          options: ['High school / GED', 'Some college', 'Associate', 'Bachelor', 'Graduate degree'] },
        { key: 'school',        type: 'text',   label: 'Most recent school' },
      ],
    },
    {
      key: 'references',
      title: 'References',
      repeatable: true,
      min_entries: 2,
      max_entries: 3,
      description: 'Please provide at least two professional references.',
      fields: [
        { key: 'name',         type: 'text', label: 'Name',         required: true },
        { key: 'relationship', type: 'text', label: 'Relationship', required: true },
        { key: 'phone',        type: 'tel',  label: 'Phone',        required: true },
        { key: 'email',        type: 'email', label: 'Email' },
      ],
    },
    {
      key: 'resume',
      title: 'Resume',
      fields: [
        { key: 'resume_file', type: 'file', label: 'Upload your resume (PDF/DOC/DOCX)',
          description: 'Optional if you have already sent it to us.',
          accept: '.pdf,.doc,.docx' },
      ],
    },
    {
      key: 'source',
      title: 'How did you hear about us?',
      fields: [
        { key: 'source', type: 'select', label: '',
          options: ['Indeed', 'LinkedIn', 'ZipRecruiter', 'Referral', 'Google search', 'Facebook', 'Other'] },
        { key: 'source_other', type: 'text', label: 'Other (please specify)' },
      ],
    },
    {
      key: 'attestation',
      title: 'Attestation',
      fields: [
        { key: 'truthful', type: 'yes_no', label: 'I attest that the information provided is true and complete to the best of my knowledge.', required: true, knockout_if: 'no' },
        { key: 'signature', type: 'text',  label: 'Type your full name as your signature', required: true },
      ],
    },
  ],
};

function seedDefault(user = 'system') {
  const existing = db.prepare(`
    SELECT id FROM application_forms WHERE track = 'US' AND position = 'Telephone Operator' AND active = 1
  `).get();
  if (existing) return existing;
  const result = db.prepare(`
    INSERT INTO application_forms (track, position, version, active, schema_json, updated_by)
    VALUES ('US', 'Telephone Operator', 1, 1, ?, ?)
  `).run(JSON.stringify(DEFAULT_SCHEMA), user);
  db.prepare(`
    INSERT INTO application_form_versions (form_id, version, schema_json, updated_by)
    VALUES (?, 1, ?, ?)
  `).run(result.lastInsertRowid, JSON.stringify(DEFAULT_SCHEMA), user);
  return { id: result.lastInsertRowid };
}

function resolveFormForCandidate(candidate) {
  // Try exact track/position match, then fall through to 'all' scope
  const trackName = candidate.track || 'US';
  const positionName = candidate.position || 'Telephone Operator';
  const scopes = [
    { track: trackName,      position: positionName },
    { track: trackName,      position: 'all' },
    { track: 'all',          position: positionName },
    { track: 'US',           position: 'Telephone Operator' }, // final fallback to seeded default
  ];
  for (const s of scopes) {
    const form = db.prepare(`
      SELECT * FROM application_forms
      WHERE track = ? AND position = ? AND active = 1
      ORDER BY version DESC LIMIT 1
    `).get(s.track, s.position);
    if (form) return form;
  }
  return null;
}

function listForms() {
  return db.prepare(`
    SELECT id, track, position, version, active, updated_by, updated_at
    FROM application_forms ORDER BY track, position, version DESC
  `).all();
}

function getForm(id) {
  return db.prepare('SELECT * FROM application_forms WHERE id = ?').get(id) || null;
}

function updateForm(id, { schema, active }, user) {
  const existing = getForm(id);
  if (!existing) throw new Error('Form not found');
  if (schema) {
    db.prepare(`
      INSERT INTO application_form_versions (form_id, version, schema_json, updated_by)
      VALUES (?, ?, ?, ?)
    `).run(id, existing.version, existing.schema_json, existing.updated_by);
    db.prepare(`
      UPDATE application_forms
      SET schema_json = ?, version = ?, updated_by = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(JSON.stringify(schema), existing.version + 1, user, id);
  }
  if (active != null) {
    db.prepare(`UPDATE application_forms SET active = ? WHERE id = ?`).run(active ? 1 : 0, id);
  }
  return getForm(id);
}

function listVersions(id) {
  return db.prepare(`
    SELECT id, version, updated_by, updated_at
    FROM application_form_versions WHERE form_id = ? ORDER BY version DESC
  `).all(id);
}

function getVersionSchema(formId, version) {
  const row = db.prepare(`
    SELECT schema_json FROM application_form_versions WHERE form_id = ? AND version = ?
  `).get(formId, version);
  return row ? JSON.parse(row.schema_json) : null;
}

function restoreVersion(id, version, user) {
  const schema = getVersionSchema(id, version);
  if (!schema) throw new Error('Version not found');
  return updateForm(id, { schema }, user);
}

function evaluateKnockouts(schema, answers) {
  const flags = [];
  function check(field, container) {
    if (!field.knockout_if) return;
    const value = container?.[field.key];
    if (field.type === 'yes_no' && field.knockout_if === 'no' && value === 'no') {
      flags.push({ field: field.key, label: field.label, reason: 'answered No' });
    }
    if (field.knockout_if === value) {
      flags.push({ field: field.key, label: field.label, reason: `answered ${value}` });
    }
  }
  for (const section of schema.sections || []) {
    if (section.repeatable) {
      const entries = answers?.[section.key] || [];
      for (const entry of entries) {
        for (const field of section.fields) check(field, entry);
      }
    } else {
      for (const field of section.fields) check(field, answers?.[section.key]);
    }
  }
  return flags;
}

module.exports = {
  DEFAULT_SCHEMA,
  seedDefault,
  resolveFormForCandidate,
  listForms,
  getForm,
  updateForm,
  listVersions,
  getVersionSchema,
  restoreVersion,
  evaluateKnockouts,
};
