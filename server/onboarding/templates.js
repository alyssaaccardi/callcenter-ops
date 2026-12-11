const { db } = require('./db');

const INTERVIEW_SET_TEMPLATE = {
  name: 'interview_set',
  subject: 'Interview with Answering Legal — {{interview_date}} at {{interview_time}}',
  body: `Hi {{first_name}},

Thanks for applying to Answering Legal. We'd like to meet you for a short interview.

When:  {{interview_date}} at {{interview_time}} ({{duration}} minutes)
Where: {{meet_link}}
With:  {{interviewer_name}}

Before the interview, please complete your application if you haven't already:
{{application_link}}

{{notes}}

Looking forward to speaking with you.

{{interviewer_name}}
Answering Legal Recruiting`,
};

function seedDefaults(user = 'system') {
  db.prepare(`
    INSERT OR IGNORE INTO email_templates (name, subject, body, updated_by)
    VALUES (?, ?, ?, ?)
  `).run(
    INTERVIEW_SET_TEMPLATE.name,
    INTERVIEW_SET_TEMPLATE.subject,
    INTERVIEW_SET_TEMPLATE.body,
    user
  );
}

function getTemplate(name) {
  return db.prepare('SELECT name, subject, body FROM email_templates WHERE name = ?').get(name)
    || (name === INTERVIEW_SET_TEMPLATE.name ? INTERVIEW_SET_TEMPLATE : null);
}

function render(templateText, merge) {
  return String(templateText || '').replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key) => {
    const value = merge[key];
    return value == null ? '' : String(value);
  });
}

const DATE_FMT = new Intl.DateTimeFormat('en-US', {
  weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  timeZone: 'America/New_York',
});
const TIME_FMT = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
});

function buildInterviewMerge({ candidate, start, durationMin, interviewer, notes, meetLink, applicationBaseUrl }) {
  const firstName = (candidate.name || '').trim().split(/\s+/)[0] || candidate.name || '';
  const applicationLink = candidate.application_token
    ? `${applicationBaseUrl}/apply/${candidate.application_token}`
    : '';
  return {
    first_name: firstName,
    full_name: candidate.name || '',
    interview_date: DATE_FMT.format(start),
    interview_time: `${TIME_FMT.format(start)} ET`,
    duration: String(durationMin),
    meet_link: meetLink || 'Google Meet link generated on send',
    application_link: applicationLink,
    interviewer_name: interviewer?.name || '',
    notes: notes || '',
  };
}

module.exports = {
  seedDefaults,
  getTemplate,
  render,
  buildInterviewMerge,
  INTERVIEW_SET_TEMPLATE,
};
