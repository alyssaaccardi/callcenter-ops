// Phase 1 stub for Google Calendar + Gmail.
// Returns deterministic fake values and logs the full event shape that would
// be sent to the real API. No network calls.
// Replace with real googleapis calls in Phase 2 by implementing the same
// exported functions; the event shape here is what the real impl should send.

const crypto = require('crypto');

const CALENDAR_ID = process.env.ONBOARDING_CALENDAR_ID || null;
const TIME_ZONE = 'America/New_York';
const INTERVIEW_COLOR_ID = '9';
const TRAINING_COLOR_ID = '10';

function stubMeetCode() {
  const raw = crypto.randomBytes(5).toString('hex');
  return `${raw.slice(0, 3)}-${raw.slice(3, 7)}-${raw.slice(7, 10)}`;
}

function cleanTitle(parts) {
  return parts.filter(Boolean).map(s => String(s).trim()).filter(Boolean).join(' – ');
}

function buildInterviewEventShape({ candidate, start, end, attendees, notes, meetLink }) {
  return {
    calendarId: CALENDAR_ID || '(ONBOARDING_CALENDAR_ID not set)',
    summary: cleanTitle(['Interview', candidate?.name, candidate?.position]),
    description: notes || '',
    start: { dateTime: start.toISOString(), timeZone: TIME_ZONE },
    end: { dateTime: end.toISOString(), timeZone: TIME_ZONE },
    colorId: INTERVIEW_COLOR_ID,
    extendedProperties: {
      private: {
        app: 'onboarding',
        type: 'interview',
        candidate_id: String(candidate?.id || ''),
      },
    },
    attendees: (attendees || []).filter(Boolean).map(email => ({ email })),
    conferenceData: meetLink ? { entryPoints: [{ entryPointType: 'video', uri: meetLink }] } : undefined,
  };
}

function buildTrainingEventShape({ session, attendeeEmails }) {
  const n = (attendeeEmails || []).length;
  return {
    calendarId: CALENDAR_ID || '(ONBOARDING_CALENDAR_ID not set)',
    summary: `Training – ${session?.name || 'session'} (${n} attendee${n === 1 ? '' : 's'})`,
    description: session?.description || '',
    start: { dateTime: session?.start?.toISOString?.(), timeZone: TIME_ZONE },
    end: { dateTime: session?.end?.toISOString?.(), timeZone: TIME_ZONE },
    colorId: TRAINING_COLOR_ID,
    extendedProperties: {
      private: {
        app: 'onboarding',
        type: 'training',
        session_id: String(session?.id || ''),
      },
    },
    attendees: (attendeeEmails || []).filter(Boolean).map(email => ({ email })),
  };
}

async function createInterviewEvent(options) {
  const eventId = `stub_evt_${crypto.randomBytes(8).toString('hex')}`;
  const meetLink = `https://meet.google.com/stub-${stubMeetCode()}`;
  const event = buildInterviewEventShape({ ...options, meetLink });
  console.log('[onboarding/google:stub] createInterviewEvent', { eventId, meetLink, event });
  return { eventId, meetLink };
}

async function updateInterviewEvent(eventId, options) {
  const event = buildInterviewEventShape({ ...options, meetLink: options.meetLink });
  console.log('[onboarding/google:stub] updateInterviewEvent', { eventId, event });
  return { eventId };
}

async function cancelInterviewEvent(eventId) {
  console.log('[onboarding/google:stub] cancelInterviewEvent', {
    eventId,
    calendarId: CALENDAR_ID || '(ONBOARDING_CALENDAR_ID not set)',
  });
  return { ok: true };
}

async function createTrainingEvent(options) {
  const eventId = `stub_evt_${crypto.randomBytes(8).toString('hex')}`;
  const meetLink = `https://meet.google.com/stub-${stubMeetCode()}`;
  const event = buildTrainingEventShape(options);
  console.log('[onboarding/google:stub] createTrainingEvent', { eventId, meetLink, event });
  return { eventId, meetLink };
}

async function sendEmail(options) {
  const messageId = `stub_msg_${crypto.randomBytes(8).toString('hex')}`;
  console.log('[onboarding/google:stub] sendEmail', {
    messageId,
    to: options.to,
    subject: options.subject,
    bodyPreview: String(options.body || '').slice(0, 120),
  });
  return { messageId };
}

async function checkCalendarAccess() {
  if (!CALENDAR_ID) {
    return {
      connected: false,
      calendarId: null,
      writerAccess: null,
      timeZone: TIME_ZONE,
      error: 'ONBOARDING_CALENDAR_ID is not set in the environment',
      stub: true,
    };
  }
  return {
    connected: false,
    calendarId: CALENDAR_ID,
    writerAccess: null,
    timeZone: TIME_ZONE,
    error: 'Google API client is in stub mode — configure OAuth creds to verify writer access',
    stub: true,
  };
}

module.exports = {
  createInterviewEvent,
  updateInterviewEvent,
  cancelInterviewEvent,
  createTrainingEvent,
  sendEmail,
  checkCalendarAccess,
  buildInterviewEventShape,
  buildTrainingEventShape,
  CALENDAR_ID,
  TIME_ZONE,
  INTERVIEW_COLOR_ID,
  TRAINING_COLOR_ID,
  isStub: true,
};
