// Resume storage on iDrive e2 (S3-compatible), scoped under a dedicated
// onboarding/resumes/ prefix separate from the call recordings archive.

const crypto = require('crypto');
const path = require('path');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');

const ENDPOINT = process.env.IDRIVE_E2_ENDPOINT || '';
const REGION   = process.env.IDRIVE_E2_REGION || 'us-east-1';
// Onboarding can override just the bucket if the IAM key is scoped to a
// different one from the call-recordings archive.
const BUCKET   = process.env.ONBOARDING_S3_BUCKET || process.env.IDRIVE_E2_BUCKET || '';
const ACCESS   = process.env.IDRIVE_E2_ACCESS_KEY_ID || '';
const SECRET   = process.env.IDRIVE_E2_SECRET_ACCESS_KEY || '';
// Root prefix is configurable so you can point onboarding at any sub-path
// the existing key already has write permission on.
const ROOT     = (process.env.ONBOARDING_S3_ROOT_PREFIX || 'onboarding/').replace(/\/?$/, '/');
const PREFIX   = `${ROOT}resumes/`;

let s3Client = null;

function isConfigured() {
  return Boolean(ENDPOINT && BUCKET && ACCESS && SECRET);
}

function getClient() {
  if (!isConfigured()) {
    throw new Error('iDrive e2 is not configured (set IDRIVE_E2_* env vars).');
  }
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

function safeFilename(name) {
  return String(name || 'resume').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
}

async function uploadResume({ candidateId, filename, buffer, mimeType }) {
  const client = getClient();
  const unique = crypto.randomBytes(4).toString('hex');
  const safe = safeFilename(filename);
  const key = `${PREFIX}${candidateId}/${unique}-${safe}`;
  await client.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: mimeType || 'application/octet-stream',
    Metadata: {
      candidateId: String(candidateId),
      originalFilename: safe,
    },
  }));
  return { key, bucket: BUCKET, filename: safe };
}

async function getResumeObject(key) {
  const client = getClient();
  const { Body, ContentType, ContentLength } = await client.send(new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
  }));
  return { body: Body, mimeType: ContentType || 'application/octet-stream', size: ContentLength };
}

function filenameFromKey(key) {
  const name = path.basename(String(key || ''));
  // Strip our "{hex}-" prefix if present
  const m = name.match(/^[0-9a-f]{8}-(.+)$/);
  return m ? m[1] : name;
}

module.exports = { isConfigured, uploadResume, getResumeObject, filenameFromKey, PREFIX };
