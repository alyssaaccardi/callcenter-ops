// Gmail service scaffolding — OAuth flow + connection state.
// Sync engine (initial + history) and actions (reply, archive, etc.) are NOT
// implemented yet and will throw with a specific message so callers can report
// the deferred state cleanly.

const crypto = require('crypto');
const { google } = require('googleapis');
const { db } = require('../db');
const tokenCrypto = require('./crypto');

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.labels',
  'https://www.googleapis.com/auth/userinfo.email',
];

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const CALLBACK_URL = process.env.ONBOARDING_GMAIL_CALLBACK_URL
  || 'http://localhost:3001/api/onboarding/gmail/callback';
const SHARED_MAILBOX = (process.env.ONBOARDING_SHARED_MAILBOX || '').toLowerCase();

function isConfigured() {
  return Boolean(CLIENT_ID && CLIENT_SECRET && SHARED_MAILBOX && tokenCrypto.isConfigured());
}

function configurationGaps() {
  const gaps = [];
  if (!CLIENT_ID) gaps.push('GOOGLE_CLIENT_ID');
  if (!CLIENT_SECRET) gaps.push('GOOGLE_CLIENT_SECRET');
  if (!SHARED_MAILBOX) gaps.push('ONBOARDING_SHARED_MAILBOX');
  if (!tokenCrypto.isConfigured()) gaps.push('ONBOARDING_TOKEN_ENCRYPTION_KEY');
  return gaps;
}

function getOAuth2Client() {
  return new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, CALLBACK_URL);
}

function generateState() {
  return crypto.randomBytes(24).toString('base64url');
}

function generateAuthUrl(state) {
  const oauth = getOAuth2Client();
  return oauth.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
    state,
    include_granted_scopes: true,
    login_hint: SHARED_MAILBOX || undefined,
  });
}

async function handleCallback(code, actorEmail) {
  const oauth = getOAuth2Client();
  const { tokens } = await oauth.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      'Google did not return a refresh token. Revoke prior access at myaccount.google.com/permissions and try again.',
    );
  }
  oauth.setCredentials(tokens);

  const userinfo = await google.oauth2({ version: 'v2', auth: oauth }).userinfo.get();
  const connectedEmail = String(userinfo.data?.email || '').toLowerCase();
  if (!connectedEmail) throw new Error('Could not read account email from Google');
  if (SHARED_MAILBOX && connectedEmail !== SHARED_MAILBOX) {
    throw new Error(
      `Signed in as ${connectedEmail}, expected ${SHARED_MAILBOX}. Sign out of all other Google accounts and retry.`,
    );
  }

  const enc = tokenCrypto.encrypt(tokens.refresh_token);
  db.prepare(`
    INSERT OR REPLACE INTO gmail_connection
      (id, email, refresh_token_cipher, refresh_token_iv, refresh_token_tag,
       last_history_id, last_sync_at, last_sync_error, connected_by, connected_at)
    VALUES (1, ?, ?, ?, ?, NULL, NULL, NULL, ?, datetime('now'))
  `).run(connectedEmail, enc.cipher, enc.iv, enc.tag, actorEmail || 'unknown');

  return { email: connectedEmail };
}

function getConnectionRow() {
  return db.prepare('SELECT * FROM gmail_connection WHERE id = 1').get() || null;
}

function getConnectionStatus() {
  const row = getConnectionRow();
  const gaps = configurationGaps();
  if (!row) {
    return {
      connected: false,
      email: null,
      lastHistoryId: null,
      lastSyncAt: null,
      lastSyncError: null,
      connectedBy: null,
      connectedAt: null,
      expectedMailbox: SHARED_MAILBOX || null,
      callbackUrl: CALLBACK_URL,
      configGaps: gaps,
      ready: gaps.length === 0,
    };
  }
  return {
    connected: true,
    email: row.email,
    lastHistoryId: row.last_history_id,
    lastSyncAt: row.last_sync_at,
    lastSyncError: row.last_sync_error,
    connectedBy: row.connected_by,
    connectedAt: row.connected_at,
    expectedMailbox: SHARED_MAILBOX || row.email,
    callbackUrl: CALLBACK_URL,
    configGaps: gaps,
    ready: gaps.length === 0,
  };
}

function disconnect() {
  const existing = getConnectionRow();
  db.prepare('DELETE FROM gmail_connection WHERE id = 1').run();
  return { previousEmail: existing?.email || null };
}

async function getAuthorizedClient() {
  const row = getConnectionRow();
  if (!row) throw new Error('Shared mailbox is not connected');
  const refreshToken = tokenCrypto.decrypt({
    cipher: row.refresh_token_cipher,
    iv: row.refresh_token_iv,
    tag: row.refresh_token_tag,
  });
  const oauth = getOAuth2Client();
  oauth.setCredentials({ refresh_token: refreshToken });
  return oauth;
}

function notImplemented(fn) {
  return async () => {
    throw Object.assign(
      new Error(`Gmail ${fn} is not yet implemented. Awaiting Phase 2 sync engine.`),
      { code: 'NOT_IMPLEMENTED' },
    );
  };
}

module.exports = {
  isConfigured,
  configurationGaps,
  generateState,
  generateAuthUrl,
  handleCallback,
  getConnectionStatus,
  disconnect,
  getAuthorizedClient,
  // Sync + actions — Phase 2
  initialSync: notImplemented('initialSync'),
  incrementalSync: notImplemented('incrementalSync'),
  listThreads: notImplemented('listThreads'),
  getThread: notImplemented('getThread'),
  sendReply: notImplemented('sendReply'),
  sendCompose: notImplemented('sendCompose'),
  archiveThread: notImplemented('archiveThread'),
  markRead: notImplemented('markRead'),
  markUnread: notImplemented('markUnread'),
  SCOPES,
  CALLBACK_URL,
  SHARED_MAILBOX,
};
