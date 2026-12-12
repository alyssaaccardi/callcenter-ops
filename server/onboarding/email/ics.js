// Minimal RFC-5545 .ics generator for single-event calendar attachments.
// Returns a text/calendar body and provides a Google Calendar URL helper.

function pad2(n) { return String(n).padStart(2, '0'); }

function toUtcStamp(d) {
  const dt = d instanceof Date ? d : new Date(d);
  return [
    dt.getUTCFullYear(),
    pad2(dt.getUTCMonth() + 1),
    pad2(dt.getUTCDate()),
    'T',
    pad2(dt.getUTCHours()),
    pad2(dt.getUTCMinutes()),
    pad2(dt.getUTCSeconds()),
    'Z',
  ].join('');
}

function escapeIcsText(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
}

function foldLine(line) {
  // RFC 5545 line folding at 75 octets
  if (line.length <= 75) return line;
  const out = [];
  let i = 0;
  while (i < line.length) {
    out.push((out.length ? ' ' : '') + line.slice(i, i + (out.length ? 74 : 75)));
    i += out.length === 0 ? 75 : 74;
  }
  return out.join('\r\n');
}

function buildIcs({ uid, summary, description, location, start, end, organizerEmail, attendeeEmail }) {
  const now = new Date();
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Ring Savvy Onboarding//EN',
    'VERSION:2.0',
    'METHOD:PUBLISH',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${uid || `${Date.now()}@onboarding.ringsavvy`}`,
    `DTSTAMP:${toUtcStamp(now)}`,
    `DTSTART:${toUtcStamp(start)}`,
    `DTEND:${toUtcStamp(end)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    description ? `DESCRIPTION:${escapeIcsText(description)}` : null,
    location ? `LOCATION:${escapeIcsText(location)}` : null,
    organizerEmail ? `ORGANIZER:mailto:${organizerEmail}` : null,
    attendeeEmail ? `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${attendeeEmail}` : null,
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean).map(foldLine);
  return lines.join('\r\n');
}

function googleCalendarUrl({ title, details, location, start, end }) {
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: title || '',
    details: details || '',
    location: location || '',
    dates: `${toUtcStamp(start)}/${toUtcStamp(end)}`,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

module.exports = { buildIcs, googleCalendarUrl };
