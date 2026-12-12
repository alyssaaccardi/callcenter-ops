// Public, unauthenticated routes for the candidate application flow.
// Mounted at /api/public/apply in server.js BEFORE any role middleware.
// All endpoints look up the candidate by application_token and reject
// expired/invalid tokens with 410/404.

const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const { db } = require('./db');
const applicationForm = require('./application-form');
const templates = require('./templates');
const gmail = require('./services/gmail');

const router = express.Router();

// ─── Rate limit: 30 reads/min, 10 writes/min per IP+token ────────────────────
const readLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => `${req.ip}:${req.params.token}:r`,
  message: { error: 'Too many requests, slow down.' },
});
const writeLimiter = rateLimit({
  windowMs: 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => `${req.ip}:${req.params.token}:w`,
  message: { error: 'Too many submissions, slow down.' },
});

// ─── Multer in-memory, 10 MB, PDF/DOC/DOCX/JPG/PNG ────────────────────────────
const ALLOWED_MIME = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
]);
const ALLOWED_EXT = /\.(pdf|doc|docx|jpe?g|png)$/i;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype) || ALLOWED_EXT.test(file.originalname)) cb(null, true);
    else cb(new Error('Only PDF, DOC, DOCX, JPG, PNG files are allowed.'));
  },
});

// ─── S3 client (reuses iDrive e2 creds) ──────────────────────────────────────
const S3_ENDPOINT = process.env.IDRIVE_E2_ENDPOINT || '';
const S3_BUCKET   = process.env.ONBOARDING_S3_BUCKET || process.env.IDRIVE_E2_BUCKET || '';
const S3_REGION   = process.env.IDRIVE_E2_REGION || 'us-east-1';
const S3_KEY      = process.env.IDRIVE_E2_ACCESS_KEY_ID || '';
const S3_SECRET   = process.env.IDRIVE_E2_SECRET_ACCESS_KEY || '';
const S3_ROOT     = (process.env.ONBOARDING_S3_ROOT_PREFIX || 'onboarding/').replace(/\/?$/, '/');
const S3_PREFIX   = `${S3_ROOT}applications/`;
let s3Client = null;
function s3() {
  if (!s3Client) {
    s3Client = new S3Client({
      endpoint: S3_ENDPOINT, region: S3_REGION,
      credentials: { accessKeyId: S3_KEY, secretAccessKey: S3_SECRET },
      forcePathStyle: true,
    });
  }
  return s3Client;
}

// ─── Token resolution + expiry ──────────────────────────────────────────────
const DEFAULT_EXPIRY_DAYS = Number(process.env.ONBOARDING_APPLY_EXPIRY_DAYS) || 14;

function findCandidateByToken(token) {
  if (!token) return null;
  return db.prepare(`
    SELECT c.*, t.name AS track, p.name AS position
    FROM candidates c
    JOIN tracks    t ON t.id = c.track_id
    JOIN positions p ON p.id = c.position_id
    WHERE c.application_token = ?
      AND c.merged_into_candidate_id IS NULL
  `).get(token) || null;
}

function isExpired(candidate) {
  if (candidate.application_status === 'submitted') return false;
  if (candidate.application_expires_at) {
    return new Date(`${candidate.application_expires_at.replace(' ', 'T')}Z`) < new Date();
  }
  // If no explicit expiry, compute from the next interview, else 30 days post-create
  const interview = db.prepare(`
    SELECT start_at FROM interviews WHERE candidate_id = ? AND status = 'scheduled'
    ORDER BY start_at DESC LIMIT 1
  `).get(candidate.id);
  const basis = interview?.start_at || candidate.created_at;
  const basisMs = new Date(`${basis.replace(' ', 'T')}Z`).getTime();
  const ageMs = Date.now() - basisMs;
  return ageMs > DEFAULT_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
}

function prefillValueFor(candidate, path) {
  if (!path) return undefined;
  if (path === 'candidate.name')  return candidate.name;
  if (path === 'candidate.email') return candidate.email;
  if (path === 'candidate.phone') return candidate.phone;
  return undefined;
}

function buildPrefill(form, candidate) {
  const prefill = {};
  const schema = JSON.parse(form.schema_json);
  for (const section of schema.sections || []) {
    if (section.repeatable) continue;
    for (const field of section.fields) {
      if (field.prefill) {
        const v = prefillValueFor(candidate, field.prefill);
        if (v != null) {
          prefill[section.key] = prefill[section.key] || {};
          prefill[section.key][field.key] = v;
        }
      }
    }
  }
  return prefill;
}

function recordActivity(user, action, targetType, targetId, payload) {
  db.prepare(`
    INSERT INTO activity_log (user, action, target_type, target_id, payload_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(user, action, targetType, String(targetId), JSON.stringify(payload || {}));
}

function broadcastFactory(broadcast) {
  return broadcast || (() => {});
}

// ─── Routes ──────────────────────────────────────────────────────────────────

function build({ broadcast }) {
  const notify = broadcastFactory(broadcast);

  router.get('/:token/bootstrap', readLimiter, (req, res) => {
    // Demo mode — the "sample-token" link in test emails lets staff see the
    // applicant experience without a real candidate record. Read-only.
    if (req.params.token === 'sample-token') {
      const form = db.prepare('SELECT * FROM application_forms WHERE active = 1 ORDER BY id LIMIT 1').get();
      if (!form) return res.json({ status: 'demo', demo: true, message: 'No active application form configured.' });
      return res.json({
        status: 'open',
        demo: true,
        form: {
          id: form.id,
          version: form.version,
          schema: JSON.parse(form.schema_json),
        },
        candidate: { id: null, name: 'Sample Candidate', position: 'Call Center Operator', track: 'US' },
        draft: {},
        currentSection: 0,
        lastSavedAt: null,
      });
    }
    const candidate = findCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'not_found', code: 'not_found' });
    if (isExpired(candidate)) {
      return res.status(410).json({ error: 'expired', code: 'expired', sharedInbox: process.env.ONBOARDING_SHARED_MAILBOX || null });
    }
    if (candidate.application_status === 'submitted') {
      return res.json({ status: 'submitted', submittedAt: candidate.updated_at });
    }
    const form = applicationForm.resolveFormForCandidate(candidate);
    if (!form) return res.status(500).json({ error: 'No form configured for this track/position.' });
    const existingDraft = db.prepare('SELECT * FROM application_drafts WHERE token = ?').get(req.params.token);
    const prefill = buildPrefill(form, candidate);
    const draft = existingDraft ? JSON.parse(existingDraft.draft_json) : prefill;
    res.json({
      status: 'open',
      form: {
        id: form.id,
        version: form.version,
        schema: JSON.parse(form.schema_json),
      },
      candidate: { id: candidate.id, name: candidate.name, position: candidate.position, track: candidate.track },
      draft,
      currentSection: existingDraft?.current_section ?? 0,
      lastSavedAt: existingDraft?.last_saved_at || null,
    });
  });

  router.post('/:token/draft', writeLimiter, express.json({ limit: '2mb' }), (req, res) => {
    if (req.params.token === 'sample-token') return res.json({ ok: true, demo: true });
    const candidate = findCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'not_found' });
    if (isExpired(candidate)) return res.status(410).json({ error: 'expired' });
    if (candidate.application_status === 'submitted') return res.status(409).json({ error: 'already_submitted' });
    const form = applicationForm.resolveFormForCandidate(candidate);
    if (!form) return res.status(500).json({ error: 'No form configured.' });
    const { draft, currentSection } = req.body || {};
    db.prepare(`
      INSERT INTO application_drafts (token, candidate_id, form_id, form_version, draft_json, current_section)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET
        draft_json = excluded.draft_json,
        current_section = excluded.current_section,
        last_saved_at = datetime('now')
    `).run(
      req.params.token,
      candidate.id,
      form.id,
      form.version,
      JSON.stringify(draft || {}),
      Number(currentSection) || 0,
    );
    res.json({ ok: true, savedAt: new Date().toISOString() });
  });

  router.post('/:token/upload', writeLimiter, (req, res, next) => {
    if (req.params.token === 'sample-token') return res.status(403).json({ error: 'Uploads disabled in sample preview.' });
    upload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Upload rejected' });
      next();
    });
  }, async (req, res) => {
    const candidate = findCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'not_found' });
    if (isExpired(candidate)) return res.status(410).json({ error: 'expired' });
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    if (!S3_BUCKET || !S3_KEY) {
      return res.status(500).json({ error: 'File storage is not configured. Try again later.' });
    }
    const safeName = String(req.file.originalname).replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    const unique = crypto.randomBytes(4).toString('hex');
    const key = `${S3_PREFIX}${candidate.id}/${unique}-${safeName}`;
    try {
      await s3().send(new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        Body: req.file.buffer,
        ContentType: req.file.mimetype,
        Metadata: { candidateId: String(candidate.id), applicationToken: req.params.token },
      }));
      res.json({ ok: true, key, filename: safeName, size: req.file.size });
    } catch (error) {
      console.error('[apply/upload] S3 put failed:', error.message);
      res.status(500).json({ error: 'File upload failed. Please try again.' });
    }
  });

  router.post('/:token/submit', writeLimiter, express.json({ limit: '2mb' }), async (req, res) => {
    if (req.params.token === 'sample-token') return res.status(403).json({ error: 'Submission disabled in sample preview.' });
    const candidate = findCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'not_found' });
    if (isExpired(candidate)) return res.status(410).json({ error: 'expired' });
    if (candidate.application_status === 'submitted') {
      return res.status(409).json({ error: 'already_submitted', code: 'already_submitted' });
    }
    const form = applicationForm.resolveFormForCandidate(candidate);
    if (!form) return res.status(500).json({ error: 'No form configured.' });
    const { answers, signature, resumeKey } = req.body || {};
    if (!answers || typeof answers !== 'object') return res.status(400).json({ error: 'Answers missing.' });
    if (!signature || !String(signature).trim()) return res.status(400).json({ error: 'Signature required.' });

    // Validate required fields
    const schema = JSON.parse(form.schema_json);
    const errors = [];
    for (const section of schema.sections || []) {
      if (section.repeatable) {
        const entries = answers[section.key] || [];
        if (section.min_entries && entries.length < section.min_entries) {
          errors.push(`${section.title}: at least ${section.min_entries} entries required.`);
        }
        for (let i = 0; i < entries.length; i++) {
          for (const field of section.fields) {
            if (field.required && !entries[i]?.[field.key]) {
              errors.push(`${section.title} #${i + 1}: ${field.label} is required.`);
            }
          }
        }
      } else {
        const bucket = answers[section.key] || {};
        for (const field of section.fields) {
          if (field.required && !bucket[field.key]) {
            errors.push(`${section.title}: ${field.label} is required.`);
          }
        }
      }
    }
    if (errors.length) return res.status(400).json({ error: 'Some required fields are missing.', fields: errors });

    const knockouts = applicationForm.evaluateKnockouts(schema, answers);
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    const ua = req.headers['user-agent'] || '';

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO application_submissions
          (candidate_id, answers_json, form_version, ip_address, user_agent,
           knockout_flags_json, resume_s3_key, signature_text, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(
        candidate.id, JSON.stringify(answers), form.version, ip, ua,
        JSON.stringify(knockouts), resumeKey || null, String(signature).trim(),
      );
      // Reflect contact updates on the candidate (log diffs)
      const contact = answers.contact || {};
      const diffs = {};
      if (contact.name  && contact.name  !== candidate.name)  diffs.name  = { from: candidate.name,  to: contact.name };
      if (contact.email && contact.email.toLowerCase() !== (candidate.email || '').toLowerCase())
        diffs.email = { from: candidate.email, to: contact.email.toLowerCase() };
      if (contact.phone && contact.phone !== candidate.phone) diffs.phone = { from: candidate.phone, to: contact.phone };
      if (Object.keys(diffs).length) {
        db.prepare(`
          UPDATE candidates SET
            name = COALESCE(?, name),
            email = COALESCE(?, email),
            phone = COALESCE(?, phone),
            updated_at = datetime('now')
          WHERE id = ?
        `).run(diffs.name?.to || null, diffs.email?.to || null, diffs.phone?.to || null, candidate.id);
      }
      db.prepare(`
        UPDATE candidates
        SET application_status = 'submitted',
            knockout_flags_json = ?,
            resume_s3_key = COALESCE(?, resume_s3_key),
            updated_at = datetime('now')
        WHERE id = ?
      `).run(JSON.stringify(knockouts), resumeKey || null, candidate.id);
      db.prepare('DELETE FROM application_drafts WHERE token = ?').run(req.params.token);
      recordActivity('candidate', 'application_submitted', 'candidate', candidate.id, {
        name: candidate.name, form_version: form.version,
        knockouts: knockouts.map(k => k.field),
        contact_diffs: Object.keys(diffs).length ? diffs : undefined,
      });
    });

    try {
      tx();
    } catch (error) {
      console.error('[apply/submit] persist failed:', error.message);
      return res.status(500).json({ error: 'Could not save your application. Please try again.' });
    }
    notify({ type: 'refresh' });

    // Confirmation email via application_received trigger (auto by default)
    try {
      const trigger = templates.getTrigger('application_received');
      if (trigger?.send_mode !== 'off' && candidate.email) {
        const template = templates.getTemplate(trigger.template_key);
        const merge = templates.buildMergeContext({
          candidate,
          sender: { name: 'Answering Legal Recruiting', email: 'system@onboarding' },
          applicationBaseUrl: process.env.ONBOARDING_APP_BASE_URL || 'https://ops.answeringlegal.com',
        });
        const { subject, body } = templates.renderByKey(trigger.template_key, merge, { strict: false });
        await gmail.sendCompose({
          to: candidate.email, subject, body,
          sentByUser: 'system@onboarding',
          candidateId: candidate.id,
          templateKey: trigger.template_key,
          templateVersion: template?.version,
        });
      }
    } catch (error) {
      console.error('[apply/submit] confirmation email failed:', error.message);
    }

    res.json({ ok: true, candidateName: candidate.name, knockouts });
  });

  return router;
}

module.exports = { build };
