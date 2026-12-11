const express = require('express');
const crypto = require('crypto');
const { db } = require('./db');

const router = express.Router();
const STAGES = ['New', 'Rejected', 'Call for Interview', 'Interview Set', 'Training Scheduled'];
const clients = new Set();

function actor(req) {
  return req.user?.email || req.user?.name || 'Unknown user';
}

function recordActivity(user, action, targetType, targetId, payload = {}) {
  db.prepare(`
    INSERT INTO activity_log (user, action, target_type, target_id, payload_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(user, action, targetType, String(targetId), JSON.stringify(payload));
}

function broadcast(payload) {
  const message = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) {
    try {
      client.write(message);
    } catch (error) {
      clients.delete(client);
    }
  }
}

function getBoard() {
  const candidates = db.prepare(`
    SELECT c.*, t.name AS track, t.key AS track_key,
           p.name AS position, p.key AS position_key
    FROM candidates c
    JOIN tracks t ON t.id = c.track_id
    JOIN positions p ON p.id = c.position_id
    ORDER BY c.created_at DESC, c.id DESC
  `).all();
  const tracks = db.prepare('SELECT id, key, name FROM tracks WHERE active = 1 ORDER BY name').all();
  const positions = db.prepare(`
    SELECT id, track_id, key, name FROM positions WHERE active = 1 ORDER BY name
  `).all();
  const activity = db.prepare(`
    SELECT id, user, action, target_type, target_id, payload_json, created_at
    FROM activity_log ORDER BY id DESC LIMIT 30
  `).all().map(row => ({ ...row, payload: JSON.parse(row.payload_json) }));

  return { candidates, tracks, positions, stages: STAGES, activity };
}

router.get('/', (req, res) => {
  res.json(getBoard());
});

router.get('/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`);
  clients.add(res);

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(':heartbeat\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
});

router.post('/candidates', (req, res) => {
  const { name, email = '', phone = '', trackId, positionId } = req.body || {};
  const candidateName = typeof name === 'string' ? name.trim() : '';
  if (!candidateName) return res.status(400).json({ error: 'Candidate name is required' });

  const parsedTrackId = Number(trackId);
  const parsedPositionId = Number(positionId);
  if (!Number.isInteger(parsedTrackId) || !Number.isInteger(parsedPositionId)) {
    return res.status(400).json({ error: 'Select a valid track and position' });
  }
  const track = db.prepare('SELECT id FROM tracks WHERE id = ? AND active = 1').get(parsedTrackId);
  const position = db.prepare('SELECT id FROM positions WHERE id = ? AND track_id = ? AND active = 1')
    .get(parsedPositionId, parsedTrackId);
  if (!track || !position) return res.status(400).json({ error: 'Select a valid track and position' });
  if (typeof email !== 'string' || typeof phone !== 'string') {
    return res.status(400).json({ error: 'Email and phone must be text values' });
  }

  const user = actor(req);
  const create = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO candidates
        (track_id, position_id, name, email, phone, application_token)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(track.id, position.id, candidateName, email.trim(), phone.trim(), crypto.randomUUID());

    db.prepare(`
      INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
      VALUES (?, NULL, 'New', ?)
    `).run(result.lastInsertRowid, user);
    recordActivity(user, 'candidate_created', 'candidate', result.lastInsertRowid, {
      name: candidateName,
      email: email.trim(),
    });
    return result.lastInsertRowid;
  });

  try {
    const id = create();
    const board = getBoard();
    broadcast({ type: 'refresh' });
    res.status(201).json({ candidate: board.candidates.find(candidate => candidate.id === id) });
  } catch (error) {
    console.error('[onboarding] Failed to create candidate:', error.message);
    res.status(500).json({ error: 'Could not create candidate' });
  }
});

router.patch('/candidates/:id/stage', (req, res) => {
  const candidateId = Number(req.params.id);
  const { stage } = req.body || {};
  if (!Number.isInteger(candidateId) || candidateId < 1) {
    return res.status(400).json({ error: 'Invalid candidate id' });
  }
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Invalid candidate stage' });

  const user = actor(req);
  const update = db.transaction(() => {
    const candidate = db.prepare('SELECT id, name, stage FROM candidates WHERE id = ?').get(candidateId);
    if (!candidate) return false;
    if (candidate.stage === stage) return true;

    db.prepare("UPDATE candidates SET stage = ?, updated_at = datetime('now') WHERE id = ?")
      .run(stage, candidateId);
    db.prepare(`
      INSERT INTO stage_history (candidate_id, from_stage, to_stage, changed_by)
      VALUES (?, ?, ?, ?)
    `).run(candidateId, candidate.stage, stage, user);
    recordActivity(user, 'stage_changed', 'candidate', candidateId, {
      name: candidate.name,
      from: candidate.stage,
      to: stage,
    });
    return true;
  });

  try {
    if (!update()) return res.status(404).json({ error: 'Candidate not found' });
    broadcast({ type: 'refresh' });
    res.json({ ok: true });
  } catch (error) {
    console.error('[onboarding] Failed to update candidate stage:', error.message);
    res.status(500).json({ error: 'Could not update candidate stage' });
  }
});

module.exports = router;
