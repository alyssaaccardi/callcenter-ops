// Group training sessions. A session is the Day 1 or Day 2 slot that any
// number of candidates can be enrolled into. Each session owns one
// Google Calendar event with a unique Meet link; candidates become
// attendees on that event when they enroll.

const { db } = require('../db');
const google = require('./google');

function listSessions({ track = 'US', day = null, from = null, through = null, status = 'scheduled' } = {}) {
  const conditions = ['1=1'];
  const params = [];
  if (track)   { conditions.push('track = ?');     params.push(track); }
  if (day)     { conditions.push('day = ?');       params.push(Number(day)); }
  if (status)  { conditions.push('status = ?');    params.push(status); }
  if (from)    { conditions.push('start_at >= ?'); params.push(from); }
  if (through) { conditions.push('start_at <= ?'); params.push(through); }

  const rows = db.prepare(`
    SELECT s.id, s.track, s.day, s.title, s.meet_link, s.calendar_event_id,
           s.start_at, s.end_at, s.capacity, s.trainer_name, s.trainer_email,
           s.notes, s.status, s.updated_at, s.created_at,
           (SELECT COUNT(*) FROM candidate_training ct
             WHERE ct.training_session_id = s.id AND ct.status != 'moved') AS enrolled_count
    FROM training_sessions s
    WHERE ${conditions.join(' AND ')}
    ORDER BY s.start_at ASC
  `).all(...params);
  return rows;
}

function getSession(id) {
  const row = db.prepare(`
    SELECT s.*, (
      SELECT COUNT(*) FROM candidate_training ct
      WHERE ct.training_session_id = s.id AND ct.status != 'moved'
    ) AS enrolled_count
    FROM training_sessions s WHERE s.id = ?
  `).get(id);
  return row || null;
}

function getRoster(sessionId) {
  return db.prepare(`
    SELECT ct.candidate_id, ct.training_session_id, ct.enrolled_at,
           ct.status AS enrollment_status, ct.attendance, ct.trainee_notes,
           ct.outcome_at, ct.moved_from_session_id,
           c.name, c.email, c.phone, c.stage, c.position_id, c.track_id,
           t.name AS track_name, p.name AS position_name
    FROM candidate_training ct
    JOIN candidates c ON c.id = ct.candidate_id
    LEFT JOIN tracks t   ON t.id   = c.track_id
    LEFT JOIN positions p ON p.id = c.position_id
    WHERE ct.training_session_id = ?
    ORDER BY ct.enrolled_at ASC
  `).all(sessionId);
}

async function createSession({ track, day, start, end, trainerName, trainerEmail, capacity, notes }, user) {
  if (![1, 2].includes(Number(day))) throw new Error('day must be 1 or 2');
  if (!(start instanceof Date) || !(end instanceof Date)) throw new Error('start/end must be Date');
  if (end <= start) throw new Error('end must be after start');

  const title = `Training Day ${day}${trainerName ? ` – ${trainerName}` : ''}`;

  // Create the calendar event with a unique Google Meet link (candidate list
  // added as they enroll).
  let eventId = null;
  let meetLink = null;
  try {
    const event = await google.createCandidateTrainingEvent({
      candidate: { name: title, email: trainerEmail, id: null },
      start, end,
      dayLabel: `Training Day ${day}`,
      trackName: track || 'US',
    });
    eventId = event.eventId;
    meetLink = event.meetLink;
  } catch (error) {
    const e = new Error(`Calendar event create failed: ${error.message}`);
    e.code = 'calendar_create_failed';
    throw e;
  }

  const result = db.prepare(`
    INSERT INTO training_sessions
      (track, day, title, meet_link, start_at, end_at, capacity,
       trainer_name, trainer_email, notes, status,
       calendar_event_id, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)
  `).run(
    track || 'US', Number(day),
    title, meetLink,
    toSqlDate(start), toSqlDate(end),
    capacity == null ? null : Number(capacity),
    trainerName || null, trainerEmail || null,
    notes || null, eventId, user,
  );
  return getSession(result.lastInsertRowid);
}

async function enroll(sessionId, candidateId, user) {
  const session = getSession(sessionId);
  if (!session) { const e = new Error('Session not found'); e.code = 'not_found'; throw e; }
  const candidate = db.prepare('SELECT id, name, email FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) { const e = new Error('Candidate not found'); e.code = 'not_found'; throw e; }

  if (session.capacity != null && Number(session.enrolled_count) >= Number(session.capacity)) {
    const e = new Error(`Session is at capacity (${session.capacity})`);
    e.code = 'capacity_reached';
    throw e;
  }

  // Idempotent: if already enrolled in this session, no-op.
  const existing = db.prepare(`
    SELECT status FROM candidate_training
    WHERE candidate_id = ? AND training_session_id = ?
  `).get(candidateId, sessionId);
  if (existing && existing.status !== 'moved') return { session, already: true };

  const tx = db.transaction(() => {
    if (existing && existing.status === 'moved') {
      db.prepare(`
        UPDATE candidate_training
        SET status = 'enrolled', enrolled_at = datetime('now'),
            moved_from_session_id = NULL, attendance = NULL, outcome_at = NULL
        WHERE candidate_id = ? AND training_session_id = ?
      `).run(candidateId, sessionId);
    } else {
      db.prepare(`
        INSERT INTO candidate_training (candidate_id, training_session_id, status)
        VALUES (?, ?, 'enrolled')
      `).run(candidateId, sessionId);
    }
    const col = session.day === 1 ? 'training_day1_session_id' : 'training_day2_session_id';
    db.prepare(`UPDATE candidates SET ${col} = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(sessionId, candidateId);
  });
  tx();

  // Best-effort: add the candidate as a calendar attendee
  if (candidate.email && session.calendar_event_id) {
    try {
      await google.updateAttendees(session.calendar_event_id, { add: [candidate.email] });
    } catch (error) {
      console.error('[training-sessions] updateAttendees failed:', error.message);
    }
  }
  return { session: getSession(sessionId), already: false };
}

async function moveCandidate(fromSessionId, toSessionId, candidateId) {
  const fromSession = getSession(fromSessionId);
  const toSession   = getSession(toSessionId);
  if (!fromSession || !toSession) { const e = new Error('Session not found'); e.code = 'not_found'; throw e; }
  if (fromSession.day !== toSession.day) {
    const e = new Error('Can only move a candidate between sessions of the same day');
    e.code = 'day_mismatch'; throw e;
  }

  const candidate = db.prepare('SELECT id, email FROM candidates WHERE id = ?').get(candidateId);
  if (!candidate) { const e = new Error('Candidate not found'); e.code = 'not_found'; throw e; }

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE candidate_training SET status = 'moved', outcome_at = datetime('now')
      WHERE candidate_id = ? AND training_session_id = ?
    `).run(candidateId, fromSessionId);
    db.prepare(`
      INSERT INTO candidate_training
        (candidate_id, training_session_id, status, moved_from_session_id)
      VALUES (?, ?, 'enrolled', ?)
    `).run(candidateId, toSessionId, fromSessionId);
    const col = fromSession.day === 1 ? 'training_day1_session_id' : 'training_day2_session_id';
    db.prepare(`UPDATE candidates SET ${col} = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(toSessionId, candidateId);
  });
  tx();

  // Update calendar attendees on both sides
  if (candidate.email) {
    try {
      if (fromSession.calendar_event_id) {
        await google.updateAttendees(fromSession.calendar_event_id, { remove: [candidate.email] });
      }
      if (toSession.calendar_event_id) {
        await google.updateAttendees(toSession.calendar_event_id, { add: [candidate.email] });
      }
    } catch (error) {
      console.error('[training-sessions] move updateAttendees failed:', error.message);
    }
  }
  return { fromSession: getSession(fromSessionId), toSession: getSession(toSessionId) };
}

function updateAttendance(sessionId, candidateId, attendance, notes) {
  const allowed = new Set(['present', 'absent', 'late', null]);
  if (!allowed.has(attendance)) throw new Error('attendance must be present/absent/late/null');
  db.prepare(`
    UPDATE candidate_training
    SET attendance = ?, trainee_notes = COALESCE(?, trainee_notes)
    WHERE training_session_id = ? AND candidate_id = ?
  `).run(attendance || null, notes || null, sessionId, candidateId);
}

function toSqlDate(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

module.exports = {
  listSessions, getSession, getRoster,
  createSession, enroll, moveCandidate, updateAttendance,
};
