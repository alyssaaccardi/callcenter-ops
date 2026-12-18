// Ornament Contest — admin API. Mounted at /api/ornament-contest behind
// requireRole('super_admin','call_center_ops').

const express = require('express');
const { db } = require('./db');
const mailer = require('./mailer');

const router = express.Router();

function getSettings() {
  const row = db.prepare('SELECT voting_open, closes_at FROM contest_settings WHERE id = 1').get();
  return {
    votingOpen: !!row?.voting_open,
    closesAt: row?.closes_at || null,
  };
}

function counts() {
  const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM ballots GROUP BY status`).all();
  const base = { confirmed: 0, pending: 0, disqualified: 0 };
  for (const r of rows) base[r.status] = r.n;
  return base;
}

function results() {
  const rows = db.prepare(`
    SELECT
      o.id, o.slug, o.name, o.photo_url,
      SUM(CASE WHEN b.first_pick_id  = o.id THEN 1 ELSE 0 END) AS v1,
      SUM(CASE WHEN b.second_pick_id = o.id THEN 1 ELSE 0 END) AS v2,
      SUM(CASE WHEN b.third_pick_id  = o.id THEN 1 ELSE 0 END) AS v3
    FROM ornaments o
    LEFT JOIN ballots b ON b.status = 'confirmed'
      AND (b.first_pick_id = o.id OR b.second_pick_id = o.id OR b.third_pick_id = o.id)
    WHERE o.active = 1
    GROUP BY o.id
  `).all();
  const scored = rows.map(r => ({
    id: r.id, slug: r.slug, name: r.name, photoUrl: r.photo_url,
    v1: r.v1 || 0, v2: r.v2 || 0, v3: r.v3 || 0,
    points: (r.v1 || 0) * 3 + (r.v2 || 0) * 2 + (r.v3 || 0) * 1,
  }));
  scored.sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    if (b.v1 !== a.v1) return b.v1 - a.v1;
    if (b.v2 !== a.v2) return b.v2 - a.v2;
    return a.name.localeCompare(b.name);
  });
  // Assign rank with shared-place ties on full tiebreak equality.
  let lastKey = null;
  let lastRank = 0;
  scored.forEach((row, idx) => {
    const key = `${row.points}:${row.v1}:${row.v2}`;
    if (key === lastKey) row.rank = lastRank;
    else { row.rank = idx + 1; lastRank = row.rank; lastKey = key; }
  });
  return scored;
}

function ballotsList() {
  return db.prepare(`
    SELECT
      b.id, b.voter_name, b.voter_email, b.status, b.created_at, b.confirmed_at,
      b.ip, b.user_agent,
      b.first_pick_id, b.second_pick_id, b.third_pick_id,
      o1.name AS first_name, o2.name AS second_name, o3.name AS third_name
    FROM ballots b
    LEFT JOIN ornaments o1 ON o1.id = b.first_pick_id
    LEFT JOIN ornaments o2 ON o2.id = b.second_pick_id
    LEFT JOIN ornaments o3 ON o3.id = b.third_pick_id
    ORDER BY b.created_at DESC
  `).all().map(b => ({
    id: b.id,
    voterName: b.voter_name,
    voterEmail: b.voter_email,
    status: b.status,
    createdAt: b.created_at,
    confirmedAt: b.confirmed_at,
    ip: b.ip,
    userAgent: b.user_agent,
    firstPick: { id: b.first_pick_id, name: b.first_name },
    secondPick: { id: b.second_pick_id, name: b.second_name },
    thirdPick: { id: b.third_pick_id, name: b.third_name },
  }));
}

function flagsSummary(allBallots) {
  const flags = [];
  // Same name, different emails.
  const byName = new Map();
  for (const b of allBallots) {
    const key = b.voterName.trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, new Set());
    byName.get(key).add(b.voterEmail.trim().toLowerCase());
  }
  for (const [name, emails] of byName) {
    if (emails.size > 1) flags.push({ kind: 'same-name-diff-emails', detail: `"${name}" → ${emails.size} emails` });
  }
  // Same IP ≥ 3 ballots.
  const byIp = new Map();
  for (const b of allBallots) {
    if (!b.ip) continue;
    byIp.set(b.ip, (byIp.get(b.ip) || 0) + 1);
  }
  for (const [ip, n] of byIp) {
    if (n >= 3) flags.push({ kind: 'same-ip', detail: `${ip} → ${n} ballots` });
  }
  // Ballots submitted <10s apart.
  const sorted = [...allBallots].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (let i = 1; i < sorted.length; i++) {
    const dt = new Date(sorted[i].createdAt).getTime() - new Date(sorted[i - 1].createdAt).getTime();
    if (dt < 10 * 1000) {
      flags.push({
        kind: 'rapid-submit',
        detail: `#${sorted[i - 1].id} → #${sorted[i].id} within ${(dt / 1000).toFixed(1)}s`,
      });
    }
  }
  // Pending never confirmed (pending > 30 min).
  const stale = allBallots.filter(b =>
    b.status === 'pending' &&
    (Date.now() - new Date(b.createdAt).getTime()) > 30 * 60 * 1000
  );
  if (stale.length) flags.push({ kind: 'stale-pending', detail: `${stale.length} pending > 30 min` });
  return flags;
}

router.get('/overview', (req, res) => {
  res.json({
    settings: getSettings(),
    counts: counts(),
    results: results(),
    emailMode: mailer.mailerAvailable() ? 'gmail' : 'fallback-no-code',
  });
});

router.get('/ballots', (req, res) => {
  const list = ballotsList();
  res.json({ ballots: list, flags: flagsSummary(list) });
});

router.post('/ballots/:id/disqualify', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT id, status FROM ballots WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'not-found' });
  db.prepare(`UPDATE ballots SET status = 'disqualified' WHERE id = ?`).run(id);
  res.json({ ok: true });
});

router.post('/ballots/:id/restore', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT id FROM ballots WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'not-found' });
  db.prepare(`
    UPDATE ballots
    SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, datetime('now'))
    WHERE id = ?
  `).run(id);
  res.json({ ok: true });
});

router.post('/settings', (req, res) => {
  const { votingOpen, closesAt } = req.body || {};
  const updates = [];
  const params = [];
  if (typeof votingOpen === 'boolean') { updates.push('voting_open = ?'); params.push(votingOpen ? 1 : 0); }
  if (closesAt === null)               { updates.push('closes_at = NULL'); }
  else if (typeof closesAt === 'string' && closesAt) {
    const t = new Date(closesAt).getTime();
    if (!Number.isFinite(t)) return res.status(400).json({ error: 'invalid-closes-at' });
    updates.push('closes_at = ?');
    params.push(new Date(t).toISOString());
  }
  if (!updates.length) return res.status(400).json({ error: 'no-changes' });
  db.prepare(`UPDATE contest_settings SET ${updates.join(', ')} WHERE id = 1`).run(...params);
  res.json({ settings: getSettings() });
});

router.get('/export.csv', (req, res) => {
  const rows = ballotsList();
  const header = ['id', 'voter_name', 'voter_email', 'status', 'created_at', 'confirmed_at', 'ip', 'first_pick', 'second_pick', 'third_pick'];
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.join(',')];
  for (const b of rows) {
    lines.push([
      b.id, b.voterName, b.voterEmail, b.status, b.createdAt, b.confirmedAt || '', b.ip || '',
      b.firstPick?.name || '', b.secondPick?.name || '', b.thirdPick?.name || '',
    ].map(esc).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="ornament-contest-ballots.csv"');
  res.send(lines.join('\n'));
});

// Danger: wipe all ballots (test-data cleanup). Requires explicit ?confirm=yes.
router.post('/ballots/wipe', (req, res) => {
  if (req.query.confirm !== 'yes') return res.status(400).json({ error: 'confirm-required' });
  const info = db.prepare('DELETE FROM ballots').run();
  db.prepare('DELETE FROM code_send_log').run();
  res.json({ deleted: info.changes });
});

module.exports = router;
