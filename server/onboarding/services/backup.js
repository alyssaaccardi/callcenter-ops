// Nightly onboarding DB backup. Primary target is a local rotation under
// /opt/ccops/backups/onboarding/ — SQLite is small so 30 days of snapshots
// cost almost nothing. Off-droplet copy to iDrive e2 is best-effort: if the
// IAM key can't write, we log the attempt and still report the run as "ok"
// because the local file is safe. Uses SQLite's online .backup() so it's
// crash-safe during writes.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { db, DB_PATH } = require('../db');
const { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const notifications = require('./notifications');
let gmailModule = null;

// Local destination — survives app restarts, lives alongside /opt/ccops.
// Override with ONBOARDING_LOCAL_BACKUP_DIR if the droplet filesystem layout
// changes.
const LOCAL_DIR = process.env.ONBOARDING_LOCAL_BACKUP_DIR
  || path.join(path.dirname(DB_PATH), 'backups', 'onboarding');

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

// Local rotation is always configured — the only prerequisite is a writable
// LOCAL_DIR, created on demand in runOnce().
function isConfigured() { return true; }

function isS3Configured() {
  return Boolean(ENDPOINT && BUCKET && ACCESS && SECRET);
}

function pruneLocal() {
  try {
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const files = fs.readdirSync(LOCAL_DIR)
      .filter(f => f.endsWith('.db'))
      .map(f => ({ f, mtime: fs.statSync(path.join(LOCAL_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const toDelete = files.slice(RETAIN);
    for (const { f } of toDelete) {
      try { fs.unlinkSync(path.join(LOCAL_DIR, f)); }
      catch (error) { console.error('[backup] local prune failed:', f, error.message); }
    }
    return { kept: Math.min(files.length, RETAIN), deleted: toDelete.length };
  } catch (error) {
    console.error('[backup] local prune swept error:', error.message);
    return { kept: 0, deleted: 0 };
  }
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
  const row = db.prepare(`INSERT INTO backups_log (status) VALUES ('running') RETURNING id`).get();
  const logId = row.id;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `onboarding-${stamp}.db`;
  const tmpPath = path.join(os.tmpdir(), filename);

  // Step 1: Local snapshot — must succeed. If this fails we're in trouble.
  let buffer;
  try {
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    await db.backup(tmpPath);
    buffer = fs.readFileSync(tmpPath);
    const localPath = path.join(LOCAL_DIR, filename);
    fs.copyFileSync(tmpPath, localPath);
    fs.unlinkSync(tmpPath);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    const message = error.message || String(error);
    db.prepare(`UPDATE backups_log SET finished_at = datetime('now'), status = 'failed', error = ? WHERE id = ?`)
      .run(message.slice(0, 500), logId);
    console.error('[backup] local snapshot failed:', message);
    if (process.env.ONBOARDING_BACKUP_SUPPRESS_EMAILS !== '1') {
      void notifications.notifySuperAdmins({
        subject: 'Onboarding: nightly LOCAL backup failed',
        body: `The nightly local snapshot of onboarding.db failed.\n\nError: ${message}\n\nLog id: ${logId}`,
        slack: `:rotating_light: Onboarding LOCAL backup failed: ${message}`,
        gmail: gmailModule,
      });
    }
    return { ok: false, error: message };
  }

  const localPrune = pruneLocal();

  // Step 2: Best-effort S3 upload. If the IAM key can't write, we still
  // report the overall run as OK because the local copy is safe.
  let s3Result = { attempted: false };
  if (isS3Configured()) {
    s3Result.attempted = true;
    try {
      const client = getClient();
      const key = `${PREFIX}${filename}`;
      await client.send(new PutObjectCommand({
        Bucket: BUCKET, Key: key, Body: buffer,
        ContentType: 'application/x-sqlite3',
      }));
      s3Result.ok = true;
      s3Result.key = key;
      try { await pruneOld(); } catch (_) {}
    } catch (error) {
      s3Result.ok = false;
      s3Result.error = error.message || String(error);
      console.warn(`[backup] S3 upload skipped (${s3Result.error}); local copy OK`);
    }
  }

  db.prepare(`
    UPDATE backups_log
    SET finished_at = datetime('now'), status = 'ok', s3_key = ?, size_bytes = ?,
        error = ?
    WHERE id = ?
  `).run(
    s3Result.key || null,
    buffer.length,
    s3Result.attempted && !s3Result.ok ? `S3 upload failed (local OK): ${s3Result.error}` : null,
    logId,
  );
  console.log(`[backup] ok: local=${LOCAL_DIR}/${filename} (${buffer.length} bytes, local-kept ${localPrune.kept}, local-pruned ${localPrune.deleted}, s3=${s3Result.ok ? 'ok' : s3Result.attempted ? 'denied' : 'disabled'})`);
  return {
    ok: true,
    size: buffer.length,
    local: { kept: localPrune.kept, pruned: localPrune.deleted, dir: LOCAL_DIR, filename },
    s3: s3Result,
  };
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
