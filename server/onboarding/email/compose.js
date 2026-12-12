// Single entry point that resolves a composed template (new MJML-based stack).
// Falls back to the legacy flat-text template system if a key isn't registered
// in the composer map, so existing triggers keep working while we migrate.

const usTemplates = require('./templates-us');
const templates   = require('../templates');
const icsLib      = require('./ics');

// Format a Date into a human label for a given IANA timezone.
function fmtDay(date, tz = 'America/New_York') {
  if (!date) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  }).format(date);
}

function fmtTime(date, tz = 'America/New_York', tzLabel = 'ET') {
  if (!date) return '';
  const base = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour: 'numeric', minute: '2-digit',
  }).format(date);
  return `${base} ${tzLabel}`;
}

function sqlDateToJs(sql) {
  if (!sql) return null;
  const d = new Date(`${String(sql).replace(' ', 'T')}Z`);
  return isNaN(d.getTime()) ? null : d;
}

function firstName(full) {
  return String(full || '').trim().split(/\s+/)[0] || '';
}

function senderInfo(user, usersFile) {
  const fallbackName = user || 'The Onboarding Team';
  if (!user || !usersFile) return { name: fallbackName, title: 'Recruiting' };
  const entry = usersFile[user];
  return {
    name:  entry?.name  || fallbackName,
    title: entry?.title || 'Recruiting',
  };
}

// Build a rich context suitable for the new composers. Prefers explicit inputs
// over anything persisted on the candidate (so preview matches commit exactly).
function buildContext({
  candidate,
  user,
  usersFile,
  trackSettings,
  interview,         // { start_at, end_at, interviewer_name, meet_link, duration_min }
  trainingDay,       // { day: 1|2, start: Date, trainer_name, meet_link }
  trainingDayOther,  // { date, time } for Day 1 inside a Day 2 context (hero)
  qcShifts,          // [{ start_at, end_at }] (sql strings or Dates)
  applicationBaseUrl,
}) {
  const sender = senderInfo(user, usersFile);
  const ctx = {
    first_name:  firstName(candidate?.name),
    last_name:   String(candidate?.name || '').trim().split(/\s+/).slice(1).join(' '),
    position:    candidate?.position || '',
    sender_name:  sender.name,
    sender_title: sender.title,
    onboarding_phone: trackSettings?.onboarding_phone || 'reply to this email',
    staff_site_url:   trackSettings?.staff_site_url   || 'https://www.ringsavvystaff.com',
    helpline_phone:   trackSettings?.helpline_phone   || '631-600-1221',
    application_link: candidate?.application_token && applicationBaseUrl
      ? `${applicationBaseUrl}/apply/${candidate.application_token}`
      : '',
  };

  if (interview) {
    const start = interview.start instanceof Date ? interview.start : sqlDateToJs(interview.start_at);
    const end   = interview.end   instanceof Date ? interview.end   : sqlDateToJs(interview.end_at);
    const durationMin = interview.duration_min != null
      ? Number(interview.duration_min)
      : (start && end ? Math.round((end - start) / 60000) : 30);
    ctx.interview_date = fmtDay(start);
    ctx.interview_time = fmtTime(start);
    ctx.duration       = String(durationMin);
    ctx.interviewer_name = interview.interviewer_name || '';
    ctx.meet_link        = interview.meet_link || '';
  }

  if (trainingDay) {
    const start = trainingDay.start instanceof Date ? trainingDay.start : sqlDateToJs(trainingDay.start_at);
    if (trainingDay.day === 1) {
      ctx.training_day1_date = fmtDay(start);
      ctx.training_day1_time = fmtTime(start);
      ctx.training_day1_meet_link = trainingDay.meet_link || '';
    } else if (trainingDay.day === 2) {
      ctx.training_day2_date = fmtDay(start);
      ctx.training_day2_time = fmtTime(start);
      ctx.training_day2_meet_link = trainingDay.meet_link || '';
    }
    ctx.trainer_name = trainingDay.trainer_name || '';
  }

  if (qcShifts && qcShifts.length) {
    ctx.qc_shifts = qcShifts.map(s => {
      const start = s.start instanceof Date ? s.start : sqlDateToJs(s.start_at);
      const end   = s.end   instanceof Date ? s.end   : sqlDateToJs(s.end_at);
      return {
        date_label: fmtDay(start),
        time_label: `${fmtTime(start).replace(/ET$/, '').trim()} – ${fmtTime(end)}`,
        start, end,
      };
    });
  }

  return ctx;
}

// Compose a template by key. Returns { subject, html, text, calendarGoogle, calendarIcs? }.
async function composeByKey(key, ctx, { calendarGoogle, calendarIcsUrl } = {}) {
  const composer = usTemplates[key];
  if (!composer) {
    // Legacy fallback: flat template with merge render (no HTML upgrade)
    const legacy = templates.getTemplate(key);
    if (!legacy) throw new Error(`No template registered for key "${key}"`);
    const merge = { ...ctx }; // ctx is already a merge map
    return {
      subject: templates.render(legacy.subject, merge),
      html:    null,
      text:    templates.render(legacy.body, merge),
      legacy:  true,
    };
  }
  const result = await composer(ctx, { calendarGoogle, calendarIcs: calendarIcsUrl });
  return result;
}

// Google Calendar "Add to Google Calendar" URL for an event — zero-infra path.
function googleCalendarUrlForTraining({ title, description, start, end, meetLink }) {
  return icsLib.googleCalendarUrl({
    title,
    details: [description || '', meetLink ? `Meet: ${meetLink}` : ''].filter(Boolean).join('\n\n'),
    location: meetLink || '',
    start, end,
  });
}

module.exports = {
  buildContext,
  composeByKey,
  googleCalendarUrlForTraining,
  fmtDay, fmtTime,
};
