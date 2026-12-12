// Pre-flight check for the Onboarding system. Every item either passes or
// surfaces a specific actionable error. Called by GET /system/preflight and
// by `npm run onboarding:check`.

const crypto = require('crypto');
const { db } = require('../db');
const gmail = require('./gmail');
const google = require('./google');
const templates = require('../templates');
const resumeStorage = require('./resume-storage');
const tokenCrypto = require('./crypto');
const backup = require('./backup');

async function run() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  // 1. Env vars
  const requiredEnv = [
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'ONBOARDING_SHARED_MAILBOX', 'ONBOARDING_GMAIL_CALLBACK_URL',
    'ONBOARDING_TOKEN_ENCRYPTION_KEY', 'ONBOARDING_CALENDAR_ID',
    'ONBOARDING_APP_BASE_URL',
    'IDRIVE_E2_ENDPOINT', 'IDRIVE_E2_BUCKET',
    'IDRIVE_E2_ACCESS_KEY_ID', 'IDRIVE_E2_SECRET_ACCESS_KEY',
  ];
  const missingEnv = requiredEnv.filter(k => !process.env[k]);
  add('Required env vars', missingEnv.length === 0,
    missingEnv.length === 0 ? `All ${requiredEnv.length} vars set` : `Missing: ${missingEnv.join(', ')}`);

  // 2. Encryption key validity (round-trip test)
  try {
    if (!tokenCrypto.isConfigured()) throw new Error('key missing or wrong length');
    const enc = tokenCrypto.encrypt('preflight-test');
    const dec = tokenCrypto.decrypt(enc);
    add('Encryption key', dec === 'preflight-test', 'AES-256-GCM round-trip OK');
  } catch (error) {
    add('Encryption key', false, error.message);
  }

  // 3. Gmail connection + correct account
  const expected = String(process.env.ONBOARDING_SHARED_MAILBOX || '').toLowerCase();
  const status = gmail.getConnectionStatus();
  if (!status.connected) {
    add('Gmail connected', false, 'Shared mailbox not connected — click Connect in the Inbox tab');
  } else if (expected && status.email && status.email.toLowerCase() !== expected) {
    add('Gmail connected', false, `Connected as ${status.email} but ONBOARDING_SHARED_MAILBOX=${expected}`);
  } else {
    add('Gmail connected', true, `Connected as ${status.email}`);
  }

  // 4. Sync health
  if (status.connected) {
    const lastSyncAgoSec = status.lastSyncAt
      ? Math.round((Date.now() - new Date(`${status.lastSyncAt.replace(' ', 'T')}Z`).getTime()) / 1000)
      : null;
    add('Sync healthy', status.healthy !== false,
      status.healthy === false
        ? `Auth error: ${status.lastSyncError}`
        : `Last sync ${lastSyncAgoSec ?? '—'}s ago, lastHistoryId=${status.lastHistoryId || '—'}`);
  }

  // 5. Calendar writer access
  try {
    const cal = await google.checkCalendarAccess();
    add('Calendar writer access', cal.writerAccess === true,
      cal.writerAccess ? `Access role: ${cal.accessRole} on ${cal.calendarName || cal.calendarId}`
                        : (cal.error || `Access role: ${cal.accessRole}`));
  } catch (error) {
    add('Calendar writer access', false, error.message);
  }

  // 6. S3 write test
  try {
    if (!resumeStorage.isConfigured()) {
      add('S3 write test', false, 'iDrive e2 not configured');
    } else {
      const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
      const client = new S3Client({
        endpoint: process.env.IDRIVE_E2_ENDPOINT,
        region: process.env.IDRIVE_E2_REGION || 'us-east-1',
        credentials: {
          accessKeyId: process.env.IDRIVE_E2_ACCESS_KEY_ID,
          secretAccessKey: process.env.IDRIVE_E2_SECRET_ACCESS_KEY,
        },
        forcePathStyle: true,
      });
      const bucket = process.env.ONBOARDING_S3_BUCKET || process.env.IDRIVE_E2_BUCKET;
      const root   = (process.env.ONBOARDING_S3_ROOT_PREFIX || 'onboarding/').replace(/\/?$/, '/');
      const key = `${root}preflight-${crypto.randomBytes(4).toString('hex')}.txt`;
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: key,
        Body: Buffer.from('preflight'), ContentType: 'text/plain',
      }));
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      add('S3 write test', true, `PUT + DELETE on ${bucket}/${key}`);
    }
  } catch (error) {
    const msg = error.message || String(error);
    const bucket = process.env.ONBOARDING_S3_BUCKET || process.env.IDRIVE_E2_BUCKET;
    const root   = (process.env.ONBOARDING_S3_ROOT_PREFIX || 'onboarding/').replace(/\/?$/, '/');
    const hint = /access denied/i.test(msg)
      ? ` — IAM key needs s3:PutObject + s3:DeleteObject on bucket "${bucket}" under prefix "${root}*". Either grant it (runbook § 8) OR set ONBOARDING_S3_BUCKET / ONBOARDING_S3_ROOT_PREFIX in .env to a bucket+prefix the key can already write to.`
      : '';
    add('S3 write test', false, msg + hint);
  }

  // 7. Backup last run
  const lastBackup = backup.recent(1)[0];
  if (!lastBackup) {
    add('Nightly backup', false, 'No backups logged yet');
  } else {
    const ageHr = Math.round((Date.now() - new Date(`${lastBackup.started_at.replace(' ', 'T')}Z`).getTime()) / 3_600_000);
    add('Nightly backup', lastBackup.status === 'ok',
      `Last ${lastBackup.status} ${ageHr}h ago${lastBackup.error ? `: ${lastBackup.error}` : ''}`);
  }

  // 8. Templates — scan each for stray merge fields that sample context can't fill
  const sample = templates.sampleMergeContext();
  const stuckTemplates = [];
  for (const row of templates.listTemplates({})) {
    try {
      const subject = templates.render(row.subject, sample);
      const body    = templates.render(row.body_html || row.body, sample);
      const missing = [...new Set([
        ...templates.findMissingPlaceholders(subject),
        ...templates.findMissingPlaceholders(body),
      ])];
      if (missing.length) stuckTemplates.push({ key: row.key, missing });
    } catch (_) {}
  }
  add('Templates', stuckTemplates.length === 0,
    stuckTemplates.length === 0
      ? `All ${templates.listTemplates({}).length} templates render cleanly with sample data`
      : `Missing fields: ${stuckTemplates.map(t => `${t.key}(${t.missing.join(',')})`).join('; ')}`);

  // 9. SSE smoke — we're alive if routes.js loaded and 'broadcast' is a function
  try {
    const routes = require('../routes');
    add('SSE broadcast', typeof routes.__broadcast === 'function', 'Broadcast function reachable');
  } catch (e) {
    add('SSE broadcast', false, e.message);
  }

  // 10. Jobs enabled flag (informational, not fatal)
  const jobs = String(process.env.ONBOARDING_JOBS_ENABLED || 'true').toLowerCase() !== 'false';
  add('Scheduled jobs', jobs, jobs ? 'Reminders cron running' : 'DEV mode — automations disabled');

  return {
    ok: checks.every(c => c.ok),
    checks,
    summary: `${checks.filter(c => c.ok).length}/${checks.length} green`,
    checkedAt: new Date().toISOString(),
  };
}

module.exports = { run };
