// Nightly onboarding DB backup to iDrive e2. Uses SQLite's online .backup()
// API (not a file copy) so it's crash-safe even while the server is writing.
// Keeps the most recent 30 backups under onboarding/backups/, logs every
// attempt to backups_log, and notifies super_admins on failure.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { db, DB_PATH } = require('../db');
const { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const notifications = require('./notifications');
let gmailModule = null;

const BUCKET   = process.env.ONBOARDING_S3_BUCKET || process.env.IDRIVE_E2_BUCKET || '';
const ENDPOINT = process.env.IDRIVE_E2_ENDPOINT || '';
const REGION   = process.env.IDRIVE_E2_REGION || 'us-east-1';
const ACCESS   = process.env.IDRIVE_E2_ACCESS_KEY_ID || '';
const SECRET   = process.env.IDRIVE_E2_SECRET_ACCESS_KEY || '';
const ROOT     = (process.env.ONBOARDING_S3_ROOT_PREFIX || 'onboarding/').replace(/\/?$/, '/');
const PREFIX   = `${ROOT}backups/`;
const RETAIN   = 30;
const INTERVAL_MS = 24 * 60 * 60 * 1000;

let s3Client = null;
let timer = null;

function isConfigured() {
  return Boolean(ENDPOINT && BUCKET && ACCESS && SECRET);
}

function getClient() {
  if (!s3Client) {
    s3Client = new S3Client({
      endpoint: ENDPOINT,
      region: REGION,
      credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
      forcePathStyle: true,
    });
  }
  return s3Client;
}

async function pruneOld() {
  const client = getClient();
  const list = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX }));
  const items = (list.Contents || [])
    .filter(obj => obj.Key && obj.Key.endsWith('.db'))
    .sort((a, b) => (b.LastModified?.getTime() || 0) - (a.LastModified?.getTime() || 0));
  const toDelete = items.slice(RETAIN);
  for (const obj of toDelete) {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: obj.Key }));
    } catch (error) {
      console.error('[backup] prune delete failed:', obj.Key, error.message);
    }
  }
  return { kept: Math.min(items.length, RETAIN), deleted: toDelete.length };
}

async function runOnce() {
  if (!isConfigured()) {
    const insertRow = db.prepare(`INSERT INTO backups_log (status, error) VALUES ('skipped', 'iDrive e2 not configured') RETURNING id`).get();
    return { skipped: true, reason: 'iDrive e2 not configured', id: insertRow?.id };
  }
  const row = db.prepare(`INSERT INTO backups_log (status) VALUES ('running') RETURNING id`).get();
  const logId = row.id;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpPath = path.join(os.tmpdir(), `onboarding-${stamp}.db`);
  const key = `${PREFIX}onboarding-${stamp}.db`;

  try {
    // SQLite online .backup() — safe during writes
    await db.backup(tmpPath);
    const buffer = fs.readFileSync(tmpPath);
    const client = getClient();
    await client.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buffer,
      ContentType: 'application/x-sqlite3',
    }));
    fs.unlinkSync(tmpPath);
    const pruneResult = await pruneOld();
    db.prepare(`
      UPDATE backups_log
      SET finished_at = datetime('now'), status = 'ok', s3_key = ?, size_bytes = ?, error = NULL
      WHERE id = ?
    `).run(key, buffer.length, logId);
    console.log(`[backup] ok: ${key} (${buffer.length} bytes, kept ${pruneResult.kept} total, pruned ${pruneResult.deleted})`);
    return { ok: true, key, size: buffer.length, ...pruneResult };
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    const message = error.message || String(error);
    try {
      db.prepare(`
        UPDATE backups_log SET finished_at = datetime('now'), status = 'failed', error = ?
        WHERE id = ?
      `).run(message.slice(0, 500), logId);
    } catch (_) {}
    console.error('[backup] failed:', message);
    // Only email super admins after N consecutive failures, so transient S3
    // outages don't flood the inbox. Env var ONBOARDING_BACKUP_SUPPRESS_EMAILS=1
    // silences them entirely (useful while IAM is being fixed).
    if (process.env.ONBOARDING_BACKUP_SUPPRESS_EMAILS !== '1') {
      const recentFailures = db.prepare(`
        SELECT COUNT(*) AS n FROM backups_log
        WHERE status = 'failed' AND started_at >= datetime('now', '-72 hours')
      `).get().n;
      // First failure of a ≥72h healthy streak: alert.
      // After that: only alert every 10 failures, so we're not spamming.
      if (recentFailures === 1 || recentFailures % 10 === 0) {
        void notifications.notifySuperAdmins({
          subject: 'Onboarding: nightly backup failed',
          body: `The nightly backup of onboarding.db to iDrive e2 failed.\n\nError: ${message}\n\nLog id: ${logId}\n\nConsecutive 72h failures: ${recentFailures}`,
          slack: `:rotating_light: Onboarding nightly backup failed (${recentFailures} in last 72h): ${message}`,
          gmail: gmailModule,
        });
      }
    }
    return { ok: false, error: message };
  }
}

function start({ gmail } = {}) {
  gmailModule = gmail || null;
  if (timer) return;
  if (process.env.ONBOARDING_BACKUP_DISABLED === '1') {
    console.log('[backup] scheduler DISABLED via ONBOARDING_BACKUP_DISABLED=1');
    return;
  }
  // Kick off ~2 minutes after process start so we don't collide with startup work
  setTimeout(() => { void runOnce(); }, 2 * 60 * 1000).unref?.();
  timer = setInterval(() => { void runOnce(); }, INTERVAL_MS);
  if (timer.unref) timer.unref();
  console.log('[backup] scheduler started; interval 24h');
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

function recent(limit = 10) {
  return db.prepare('SELECT * FROM backups_log ORDER BY id DESC LIMIT ?').all(limit);
}

module.exports = { start, stop, runOnce, recent, isConfigured };
