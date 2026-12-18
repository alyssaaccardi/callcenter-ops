// Ornament Contest — public (unauthenticated) voting API.
// Mounted at /api/public/ornament-contest in server.js BEFORE requireRole.

const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { db } = require('./db');
const mailer = require('./mailer');

const router = express.Router();

// Rate limits — keep ballot spam and code-send abuse manageable.
// Uses the library's default IP keying (IPv6-aware).
const submitLimiter = rateLimit({
  windowMs: 60 * 1000, max: 15,
  standardHeaders: true, legacyHeaders: false,
});
const verifyLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
});

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isEmail(raw) {
  // Permissive — the code-send step is the real check in code mode; in
  // fallback mode this is the only guard, so keep it strict enough.
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(raw || '').trim());
}

function getSettings() {
  const row = db.prepare('SELECT voting_open, closes_at FROM contest_settings WHERE id = 1').get();
  const closesAt = row?.closes_at || null;
  const autoClosed = closesAt && new Date(closesAt).getTime() <= Date.now();
  return {
    votingOpen: !!row?.voting_open && !autoClosed,
    closesAt,
  };
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function generateCode() {
  // 6-digit, zero-padded.
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function clientIp(req) {
  return req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || '';
}

// ─── Public: config + ornaments ──────────────────────────────────────────────
router.get('/config', (req, res) => {
  const settings = getSettings();
  const confirmedCount = db.prepare(`SELECT COUNT(*) AS n FROM ballots WHERE status = 'confirmed'`).get().n;
  res.json({
    votingOpen: settings.votingOpen,
    closesAt: settings.closesAt,
    requireCode: mailer.mailerAvailable(),
    confirmedCount,
  });
});

router.get('/ornaments', (req, res) => {
  const rows = db.prepare(`
    SELECT id, slug, name, photo_url, video_url, has_sound, sort_order
    FROM ornaments WHERE active = 1 ORDER BY sort_order, id
  `).all();
  res.json(rows.map(r => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    photoUrl: r.photo_url,
    videoUrl: r.video_url,
    hasSound: !!r.has_sound,
  })));
});

// ─── Public: submit ballot ──────────────────────────────────────────────────
router.post('/ballot', submitLimiter, async (req, res) => {
  try {
    const settings = getSettings();
    if (!settings.votingOpen) {
      return res.status(403).json({ error: 'voting-closed' });
    }

    const { voterName, voterEmail, firstPickId, secondPickId, thirdPickId } = req.body || {};
    const name = String(voterName || '').trim();
    const email = String(voterEmail || '').trim();
    if (!name) return res.status(400).json({ error: 'name-required' });
    if (!isEmail(email)) return res.status(400).json({ error: 'invalid-email' });

    const picks = [firstPickId, secondPickId, thirdPickId].map(x => Number(x));
    if (picks.some(x => !Number.isFinite(x) || x <= 0)) {
      return res.status(400).json({ error: 'picks-required' });
    }
    if (new Set(picks).size !== 3) {
      return res.status(400).json({ error: 'picks-must-be-distinct' });
    }

    // Validate all three picks exist and are active.
    const placeholders = picks.map(() => '?').join(',');
    const validRows = db.prepare(
      `SELECT id FROM ornaments WHERE active = 1 AND id IN (${placeholders})`
    ).all(...picks);
    if (validRows.length !== 3) {
      return res.status(400).json({ error: 'unknown-ornament' });
    }

    const emailNorm = normalizeEmail(email);
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 500);

    // Rate limit code sends: 3 per email per 15 min, 10 per IP per hour.
    if (mailer.mailerAvailable()) {
      const sends15 = db.prepare(`
        SELECT COUNT(*) AS n FROM code_send_log
        WHERE email_normalized = ? AND sent_at > datetime('now', '-15 minutes')
      `).get(emailNorm).n;
      if (sends15 >= 3) return res.status(429).json({ error: 'too-many-codes-email' });
      const sendsIp60 = db.prepare(`
        SELECT COUNT(*) AS n FROM code_send_log
        WHERE ip = ? AND sent_at > datetime('now', '-1 hour')
      `).get(ip).n;
      if (sendsIp60 >= 10) return res.status(429).json({ error: 'too-many-codes-ip' });
    }

    // Detect re-vote so we can tell the client to warn the voter.
    const existing = db.prepare('SELECT id, status FROM ballots WHERE email_normalized = ?').get(emailNorm);
    const isRevote = !!existing;

    if (mailer.mailerAvailable()) {
      // Code mode — upsert pending ballot with a fresh code.
      const code = generateCode();
      const codeHash = hashCode(code);
      const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

      const upsert = db.prepare(`
        INSERT INTO ballots
          (voter_name, voter_email, email_normalized, first_pick_id, second_pick_id, third_pick_id,
           status, verify_code_hash, verify_expires_at, verify_attempts, ip, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?)
        ON CONFLICT(email_normalized) DO UPDATE SET
          voter_name = excluded.voter_name,
          voter_email = excluded.voter_email,
          first_pick_id = excluded.first_pick_id,
          second_pick_id = excluded.second_pick_id,
          third_pick_id = excluded.third_pick_id,
          status = 'pending',
          verify_code_hash = excluded.verify_code_hash,
          verify_expires_at = excluded.verify_expires_at,
          verify_attempts = 0,
          ip = excluded.ip,
          user_agent = excluded.user_agent,
          created_at = datetime('now'),
          confirmed_at = NULL
      `);
      upsert.run(name, email, emailNorm, picks[0], picks[1], picks[2], codeHash, expires, ip, ua);
      db.prepare('INSERT INTO code_send_log (email_normalized, ip) VALUES (?, ?)').run(emailNorm, ip);

      try {
        await mailer.sendVerificationCode({ to: email, name, code });
      } catch (err) {
        console.error('[ornament-contest] code send failed:', err.message);
        return res.status(502).json({ error: 'email-send-failed' });
      }
      return res.json({ needsCode: true, isRevote });
    }

    // Fallback mode — confirm immediately, one ballot per email.
    db.prepare(`
      INSERT INTO ballots
        (voter_name, voter_email, email_normalized, first_pick_id, second_pick_id, third_pick_id,
         status, ip, user_agent, confirmed_at)
      VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, datetime('now'))
      ON CONFLICT(email_normalized) DO UPDATE SET
        voter_name = excluded.voter_name,
        voter_email = excluded.voter_email,
        first_pick_id = excluded.first_pick_id,
        second_pick_id = excluded.second_pick_id,
        third_pick_id = excluded.third_pick_id,
        status = 'confirmed',
        verify_code_hash = NULL,
        verify_expires_at = NULL,
        verify_attempts = 0,
        ip = excluded.ip,
        user_agent = excluded.user_agent,
        created_at = datetime('now'),
        confirmed_at = datetime('now')
    `).run(name, email, emailNorm, picks[0], picks[1], picks[2], ip, ua);

    return res.json({ needsCode: false, isRevote, confirmed: true });
  } catch (err) {
    console.error('[ornament-contest] ballot error:', err);
    res.status(500).json({ error: 'server-error' });
  }
});

// ─── Public: verify code ────────────────────────────────────────────────────
router.post('/verify', verifyLimiter, (req, res) => {
  try {
    const email = normalizeEmail(req.body?.voterEmail);
    const code = String(req.body?.code || '').trim();
    if (!email) return res.status(400).json({ error: 'invalid-email' });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'invalid-code' });

    const row = db.prepare(`
      SELECT id, verify_code_hash, verify_expires_at, verify_attempts, status
      FROM ballots WHERE email_normalized = ?
    `).get(email);
    if (!row) return res.status(404).json({ error: 'no-ballot' });
    if (row.status === 'disqualified') return res.status(403).json({ error: 'disqualified' });
    if (row.status === 'confirmed') return res.json({ confirmed: true });
    if (!row.verify_code_hash) return res.status(400).json({ error: 'no-code-pending' });
    if (row.verify_attempts >= 5) return res.status(429).json({ error: 'too-many-attempts' });
    if (new Date(row.verify_expires_at).getTime() < Date.now()) {
      return res.status(410).json({ error: 'code-expired' });
    }
    const ok = hashCode(code) === row.verify_code_hash;
    db.prepare('UPDATE ballots SET verify_attempts = verify_attempts + 1 WHERE id = ?').run(row.id);
    if (!ok) {
      return res.status(400).json({ error: 'wrong-code', attemptsRemaining: Math.max(0, 5 - (row.verify_attempts + 1)) });
    }
    db.prepare(`
      UPDATE ballots
      SET status = 'confirmed',
          confirmed_at = datetime('now'),
          verify_code_hash = NULL,
          verify_expires_at = NULL
      WHERE id = ?
    `).run(row.id);
    res.json({ confirmed: true });
  } catch (err) {
    console.error('[ornament-contest] verify error:', err);
    res.status(500).json({ error: 'server-error' });
  }
});

// ─── Public: resend code (60s cooldown on the same email) ────────────────────
router.post('/resend', verifyLimiter, async (req, res) => {
  if (!mailer.mailerAvailable()) return res.status(400).json({ error: 'code-mode-disabled' });
  try {
    const email = normalizeEmail(req.body?.voterEmail);
    if (!email) return res.status(400).json({ error: 'invalid-email' });

    const row = db.prepare(`
      SELECT id, voter_name, voter_email, status, verify_expires_at
      FROM ballots WHERE email_normalized = ?
    `).get(email);
    if (!row) return res.status(404).json({ error: 'no-ballot' });
    if (row.status === 'confirmed') return res.json({ alreadyConfirmed: true });

    const lastSend = db.prepare(`
      SELECT sent_at FROM code_send_log
      WHERE email_normalized = ?
      ORDER BY sent_at DESC LIMIT 1
    `).get(email);
    if (lastSend && (Date.now() - new Date(lastSend.sent_at).getTime()) < 60 * 1000) {
      return res.status(429).json({ error: 'cooldown' });
    }

    const ip = clientIp(req);
    const sends15 = db.prepare(`
      SELECT COUNT(*) AS n FROM code_send_log
      WHERE email_normalized = ? AND sent_at > datetime('now', '-15 minutes')
    `).get(email).n;
    if (sends15 >= 3) return res.status(429).json({ error: 'too-many-codes-email' });

    const code = generateCode();
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    db.prepare(`
      UPDATE ballots
      SET verify_code_hash = ?, verify_expires_at = ?, verify_attempts = 0
      WHERE id = ?
    `).run(hashCode(code), expires, row.id);
    db.prepare('INSERT INTO code_send_log (email_normalized, ip) VALUES (?, ?)').run(email, ip);

    try {
      await mailer.sendVerificationCode({ to: row.voter_email, name: row.voter_name, code });
    } catch (err) {
      console.error('[ornament-contest] resend failed:', err.message);
      return res.status(502).json({ error: 'email-send-failed' });
    }
    res.json({ sent: true });
  } catch (err) {
    console.error('[ornament-contest] resend error:', err);
    res.status(500).json({ error: 'server-error' });
  }
});

module.exports = router;
