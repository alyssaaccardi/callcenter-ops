// Google Calendar wrapper. Uses the OAuth2 client stored by the Gmail connect
// flow — the shared mailbox needs writer access on the onboarding calendar.
// Reverts to a safe stub if the shared mailbox is not connected or the token
// is missing the calendar scope.

const crypto = require('crypto');
const { google: googleApi } = require('googleapis');
const gmail = require('./gmail');

const CALENDAR_ID = process.env.ONBOARDING_CALENDAR_ID || null;
const TIME_ZONE = 'America/New_York';
const INTERVIEW_COLOR_ID = '9';
const TRAINING_COLOR_ID = '10';

function cleanTitle(parts) {
  return parts.filter(Boolean).map(s => String(s).trim()).filter(Boolean).join(' – ');
}

function buildInterviewEventShape({ candidate, start, end, attendees, notes, meetLink }) {
  return {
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
    summary: `Training – ${session?.name || 'session'} (${n} attendee${n === 1 ? '' : 's'})`,
    description: session?.description || session?.notes || '',
    start: { dateTime: session?.start?.toISOString?.(), timeZone: TIME_ZONE },
    end:   { dateTime: session?.end?.toISOString?.(),   timeZone: TIME_ZONE },
    colorId: TRAINING_COLOR_ID,
    extendedProperties: {
      private: {
        app: 'onboarding',
        type: 'training',
        session_id: String(session?.id || ''),
      },
    },
    attendees: (attendeeEmails || []).filter(Boolean).map(email => ({ email })),
    guestsCanSeeOtherGuests: false,
    guestsCanInviteOthers: false,
    recurrence: session?.numDays && session.numDays > 1
      ? [`RRULE:FREQ=DAILY;COUNT=${session.numDays}`]
      : undefined,
  };
}

function isReady() {
  if (!CALENDAR_ID) return false;
  const status = gmail.getConnectionStatus();
  return Boolean(status.connected);
}

function calendarClient() {
  const oauth = gmail.getAuthorizedClient();
  return googleApi.calendar({ version: 'v3', auth: oauth });
}

function describeError(error) {
  const status = error.code || error.response?.status;
  const details = error.response?.data?.error;
  const message = details?.message || error.message || 'Unknown Calendar API error';
  const reason = details?.errors?.[0]?.reason || '';
  if (status === 403 && (reason === 'forbidden' || reason === 'rateLimitExceeded')) {
    return `Calendar API rejected the request (403): ${message}. Verify the shared mailbox has "Make changes to events" on the onboarding calendar.`;
  }
  if (status === 401 || reason === 'authError' || message.includes('invalid_grant')) {
    return 'Shared mailbox token is missing the Calendar scope. Click Disconnect in the Inbox tab then Connect again to grant it.';
  }
  return `${status ? `${status} ` : ''}${message}`;
}

async function createInterviewEvent(options) {
  if (!isReady()) {
    const eventId = `stub_evt_${crypto.randomBytes(8).toString('hex')}`;
    const meetLink = `https://meet.google.com/stub-xxx-xxxx`;
    console.warn('[onboarding/google] not ready, returning stub values', { reason: 'not_ready' });
    return { eventId, meetLink, stub: true };
  }
  const shape = buildInterviewEventShape({ ...options, meetLink: undefined });
  const calendar = calendarClient();
  try {
    const { data } = await calendar.events.insert({
      calendarId: CALENDAR_ID,
      conferenceDataVersion: 1,
      sendUpdates: 'all',
      requestBody: {
        ...shape,
        conferenceData: {
          createRequest: {
            requestId: crypto.randomUUID(),
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
      },
    });
    const meetLink = data.conferenceData?.entryPoints?.find(e => e.entryPointType === 'video')?.uri
      || data.hangoutLink
      || null;
    return { eventId: data.id, meetLink };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

async function updateInterviewEvent(eventId, options) {
  if (!isReady()) {
    console.warn('[onboarding/google] updateInterviewEvent skipped, not ready');
    return { eventId };
  }
  const shape = buildInterviewEventShape({ ...options });
  const calendar = calendarClient();
  try {
    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId,
      sendUpdates: 'all',
      requestBody: {
        summary: shape.summary,
        description: shape.description,
        start: shape.start,
        end: shape.end,
        colorId: shape.colorId,
        extendedProperties: shape.extendedProperties,
        attendees: shape.attendees,
      },
    });
    return { eventId };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

async function cancelInterviewEvent(eventId) {
  if (!isReady()) {
    console.warn('[onboarding/google] cancelInterviewEvent skipped, not ready');
    return { ok: true };
  }
  const calendar = calendarClient();
  try {
    await calendar.events.delete({
      calendarId: CALENDAR_ID,
      eventId,
      sendUpdates: 'all',
    });
    return { ok: true };
  } catch (error) {
    if (error.code === 410 || error.response?.status === 410) return { ok: true, alreadyGone: true };
    throw new Error(describeError(error));
  }
}

async function createTrainingEvent(options) {
  if (!isReady()) {
    return { eventId: `stub_evt_${crypto.randomBytes(8).toString('hex')}`, meetLink: null, stub: true };
  }
  const shape = buildTrainingEventShape(options);
  const calendar = calendarClient();
  try {
    const { data } = await calendar.events.insert({
      calendarId: CALENDAR_ID,
      conferenceDataVersion: 1,
      sendUpdates: 'all',
      requestBody: {
        ...shape,
        conferenceData: {
          createRequest: {
            requestId: crypto.randomUUID(),
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
      },
    });
    const meetLink = data.conferenceData?.entryPoints?.find(e => e.entryPointType === 'video')?.uri
      || data.hangoutLink
      || null;
    return { eventId: data.id, meetLink };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

async function updateTrainingEvent(eventId, options) {
  if (!isReady()) return { eventId };
  const shape = buildTrainingEventShape(options);
  const calendar = calendarClient();
  try {
    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId,
      sendUpdates: 'all',
      requestBody: {
        summary: shape.summary,
        description: shape.description,
        start: shape.start,
        end: shape.end,
        recurrence: shape.recurrence,
        attendees: shape.attendees,
        extendedProperties: shape.extendedProperties,
      },
    });
    return { eventId };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

// Per-candidate training day events (Day 1 / Day 2) — single-day, unique Meet.
function buildCandidateTrainingEventShape({ candidate, start, end, dayLabel, trackName, meetLink }) {
  const name = candidate?.name || 'Candidate';
  return {
    summary: cleanTitle([dayLabel, name, trackName]),
    description: '',
    start: { dateTime: start.toISOString(), timeZone: TIME_ZONE },
    end:   { dateTime: end.toISOString(),   timeZone: TIME_ZONE },
    colorId: TRAINING_COLOR_ID,
    extendedProperties: {
      private: {
        app: 'onboarding',
        type: dayLabel.toLowerCase().replace(/\s+/g, '_'),
        candidate_id: String(candidate?.id || ''),
      },
    },
    attendees: [candidate?.email].filter(Boolean).map(email => ({ email })),
    conferenceData: meetLink ? { entryPoints: [{ entryPointType: 'video', uri: meetLink }] } : undefined,
  };
}

async function createCandidateTrainingEvent(options) {
  if (!isReady()) {
    return {
      eventId: `stub_evt_${crypto.randomBytes(8).toString('hex')}`,
      meetLink: null,
      stub: true,
    };
  }
  const shape = buildCandidateTrainingEventShape({ ...options, meetLink: undefined });
  const calendar = calendarClient();
  try {
    const { data } = await calendar.events.insert({
      calendarId: CALENDAR_ID,
      conferenceDataVersion: 1,
      sendUpdates: 'all',
      requestBody: {
        ...shape,
        conferenceData: {
          createRequest: {
            requestId: crypto.randomUUID(),
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
      },
    });
    const meetLink = data.conferenceData?.entryPoints?.find(e => e.entryPointType === 'video')?.uri
      || data.hangoutLink
      || null;
    return { eventId: data.id, meetLink };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

// QC shift events — one calendar block per shift, no Meet link (on-site hours).
function buildQcShiftEventShape({ candidate, start, end, shiftIndex, trackName }) {
  return {
    summary: cleanTitle([`QC Shift ${shiftIndex + 1}`, candidate?.name, trackName]),
    description: `QC shift ${shiftIndex + 1} of 5.`,
    start: { dateTime: start.toISOString(), timeZone: TIME_ZONE },
    end:   { dateTime: end.toISOString(),   timeZone: TIME_ZONE },
    colorId: TRAINING_COLOR_ID,
    extendedProperties: {
      private: {
        app: 'onboarding',
        type: 'qc_shift',
        candidate_id: String(candidate?.id || ''),
        shift_index: String(shiftIndex),
      },
    },
    attendees: [candidate?.email].filter(Boolean).map(email => ({ email })),
  };
}

async function createQcShiftEvent(options) {
  if (!isReady()) {
    return { eventId: `stub_evt_${crypto.randomBytes(8).toString('hex')}`, stub: true };
  }
  const shape = buildQcShiftEventShape(options);
  const calendar = calendarClient();
  try {
    const { data } = await calendar.events.insert({
      calendarId: CALENDAR_ID,
      sendUpdates: 'all',
      requestBody: shape,
    });
    return { eventId: data.id };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

async function cancelEvent(eventId) {
  if (!isReady() || !eventId) return { ok: true };
  const calendar = calendarClient();
  try {
    await calendar.events.delete({ calendarId: CALENDAR_ID, eventId, sendUpdates: 'all' });
    return { ok: true };
  } catch (error) {
    if (error.code === 410 || error.response?.status === 410) return { ok: true, alreadyGone: true };
    throw new Error(describeError(error));
  }
}

async function cancelTrainingEvent(eventId) {
  if (!isReady()) return { ok: true };
  const calendar = calendarClient();
  try {
    await calendar.events.delete({ calendarId: CALENDAR_ID, eventId, sendUpdates: 'all' });
    return { ok: true };
  } catch (error) {
    if (error.code === 410 || error.response?.status === 410) return { ok: true, alreadyGone: true };
    throw new Error(describeError(error));
  }
}

// Fetch current attendees, add/remove the given email, and rewrite the title
// with the new count. Returns the updated attendee list for logging.
async function updateAttendees(eventId, { add = [], remove = [], newTitle }) {
  if (!isReady()) return { attendees: [], stub: true };
  const calendar = calendarClient();
  const { data: current } = await calendar.events.get({ calendarId: CALENDAR_ID, eventId });
  const existing = new Map(
    (current.attendees || []).map(a => [String(a.email).toLowerCase(), a]),
  );
  for (const email of remove) existing.delete(String(email).toLowerCase());
  for (const email of add) {
    const key = String(email).toLowerCase();
    if (!existing.has(key)) existing.set(key, { email });
  }
  const attendees = [...existing.values()];
  const patchBody = { attendees };
  if (newTitle) patchBody.summary = newTitle;
  try {
    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId,
      sendUpdates: 'all',
      requestBody: patchBody,
    });
    return { attendees };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

// sendEmail still uses Gmail API; delegated to gmail service for consistency
async function sendEmail(_options) {
  throw new Error('sendEmail should go through gmail.sendReply/sendCompose. google.sendEmail removed.');
}

async function checkCalendarAccess() {
  if (!CALENDAR_ID) {
    return {
      connected: false,
      calendarId: null,
      writerAccess: null,
      timeZone: TIME_ZONE,
      error: 'ONBOARDING_CALENDAR_ID is not set in the environment',
      stub: false,
    };
  }
  const status = gmail.getConnectionStatus();
  if (!status.connected) {
    return {
      connected: false,
      calendarId: CALENDAR_ID,
      writerAccess: null,
      timeZone: TIME_ZONE,
      error: 'Shared mailbox is not connected. Connect it in the Inbox tab first.',
      stub: false,
    };
  }
  const calendar = calendarClient();
  try {
    const { data } = await calendar.calendarList.get({ calendarId: CALENDAR_ID });
    const writerAccess = ['writer', 'owner'].includes(data.accessRole);
    return {
      connected: true,
      calendarId: CALENDAR_ID,
      calendarName: data.summary,
      accessRole: data.accessRole,
      writerAccess,
      timeZone: TIME_ZONE,
      error: writerAccess
        ? null
        : `Shared mailbox has "${data.accessRole}" access but needs "writer" (Make changes to events) on the onboarding calendar.`,
      stub: false,
    };
  } catch (error) {
    const details = error.response?.data?.error;
    const code = error.code || error.response?.status;
    if (code === 404) {
      return {
        connected: false,
        calendarId: CALENDAR_ID,
        writerAccess: false,
        timeZone: TIME_ZONE,
        error: `Calendar not found or not shared with ${status.email}. Share it from Google Calendar → Settings → Share with specific people, then grant "Make changes to events".`,
        stub: false,
      };
    }
    if (code === 403 || details?.errors?.[0]?.reason === 'insufficientPermissions') {
      return {
        connected: false,
        calendarId: CALENDAR_ID,
        writerAccess: false,
        timeZone: TIME_ZONE,
        error: 'Token is missing the Calendar scope. Click Disconnect in the Inbox tab then Connect again to grant it.',
        stub: false,
      };
    }
    return {
      connected: false,
      calendarId: CALENDAR_ID,
      writerAccess: false,
      timeZone: TIME_ZONE,
      error: describeError(error),
      stub: false,
    };
  }
}

module.exports = {
  createInterviewEvent,
  updateInterviewEvent,
  cancelInterviewEvent,
  createTrainingEvent,
  updateTrainingEvent,
  cancelTrainingEvent,
  createCandidateTrainingEvent,
  createQcShiftEvent,
  cancelEvent,
  updateAttendees,
  sendEmail,
  checkCalendarAccess,
  buildInterviewEventShape,
  buildTrainingEventShape,
  buildCandidateTrainingEventShape,
  buildQcShiftEventShape,
  CALENDAR_ID,
  TIME_ZONE,
  INTERVIEW_COLOR_ID,
  TRAINING_COLOR_ID,
  get isStub() { return !isReady(); },
};
