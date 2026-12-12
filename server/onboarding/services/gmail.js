// Gmail service — OAuth flow, sync wrappers, actions, and cache reads.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const { db } = require('../db');
const tokenCrypto = require('./crypto');
const sync = require('./gmail-sync');
const { parseMessage } = require('./gmail-parse');
const templates = require('../templates');

const USERS_FILE = path.join(__dirname, '..', '..', '..', 'users.json');

function loadUsersFile() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (_) { return {}; }
}

function getUserByEmail(email) {
  if (!email) return null;
  const users = loadUsersFile();
  return users[email] || users[String(email).toLowerCase()] || null;
}

function buildSignature(userEmail) {
  const user = getUserByEmail(userEmail);
  const name = user?.signature || user?.name || userEmail || 'Recruiting';
  // If the user set a custom signature, use it verbatim. Else build the default.
  if (user?.signature) return `\n\n--\n${user.signature}`;
  return `\n\n--\n${name} | Answering Legal Recruiting`;
}

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.labels',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/userinfo.email',
];

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const _CALLBACK_FALLBACK = 'http://localhost:3001/api/onboarding/gmail/callback';
const CALLBACK_URL = process.env.ONBOARDING_GMAIL_CALLBACK_URL || _CALLBACK_FALLBACK;
if (!process.env.ONBOARDING_GMAIL_CALLBACK_URL && process.env.NODE_ENV === 'production') {
  console.error('[onboarding/gmail] FATAL: ONBOARDING_GMAIL_CALLBACK_URL is not set in production. Falling back to localhost will break OAuth. Set the env var and restart.');
}
const SHARED_MAILBOX = (process.env.ONBOARDING_SHARED_MAILBOX || '').toLowerCase();
const DEV_EMAIL_OVERRIDE = (process.env.ONBOARDING_DEV_EMAIL_OVERRIDE || '').trim();

function applyDevRedirect(to, subject) {
  if (!DEV_EMAIL_OVERRIDE) return { to, subject };
  const prefixed = subject?.startsWith(`[DEV → ${to}]`)
    ? subject
    : `[DEV → ${to}] ${subject || ''}`;
  return { to: DEV_EMAIL_OVERRIDE, subject: prefixed };
}

const SYNC_INTERVAL_MS = 45_000;
let syncTimer = null;
let syncInFlight = false;
let onChangeCallback = null;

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
       last_history_id, last_sync_at, last_sync_error, connected_by, connected_at, healthy)
    VALUES (1, ?, ?, ?, ?, NULL, NULL, NULL, ?, datetime('now'), 1)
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
      healthy: null,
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
      syncInFlight,
    };
  }
  return {
    connected: true,
    healthy: row.healthy !== 0,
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
    syncInFlight,
  };
}

function isAuthFailure(error) {
  const msg = String(error?.message || '').toLowerCase();
  const code = error?.code || error?.response?.status;
  if (code === 401) return true;
  if (msg.includes('invalid_grant')) return true;
  if (msg.includes('invalid_token')) return true;
  if (msg.includes('token has been expired or revoked')) return true;
  return false;
}

function markUnhealthy(reason) {
  try {
    const previouslyHealthy = db.prepare('SELECT healthy FROM gmail_connection WHERE id = 1').get()?.healthy;
    db.prepare(`
      UPDATE gmail_connection SET healthy = 0, last_sync_error = ?, last_sync_at = datetime('now')
      WHERE id = 1
    `).run(String(reason).slice(0, 500));
    // Only notify once per failure (not every subsequent tick)
    if (previouslyHealthy === 1) {
      try {
        const { notifySuperAdmins } = require('./notifications');
        // Fire-and-forget; we cannot email via Gmail (that's broken), so Slack + activity_log only
        void notifySuperAdmins({
          subject: `Onboarding inbox: sync paused — authentication failed`,
          body: `The shared mailbox (${SHARED_MAILBOX}) returned an auth error and the sync loop was paused.\n\nReason: ${reason}\n\nReconnect at /dashboard → Onboarding → Inbox (super_admin only).`,
          slack: `:warning: *Onboarding inbox sync paused* — auth failure on ${SHARED_MAILBOX}. Reconnect: https://ops.answeringlegal.com/dashboard`,
          gmail: null,
        });
      } catch (_) { /* best-effort */ }
    }
  } catch (_) { /* ignore */ }
}

function disconnect() {
  const existing = getConnectionRow();
  db.prepare('DELETE FROM gmail_connection WHERE id = 1').run();
  return { previousEmail: existing?.email || null };
}

function getAuthorizedClient() {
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

function setSyncMetadata({ historyId, errorMessage }) {
  if (historyId) {
    db.prepare(`
      UPDATE gmail_connection
      SET last_history_id = ?, last_sync_at = datetime('now'), last_sync_error = NULL
      WHERE id = 1
    `).run(String(historyId));
  } else if (errorMessage) {
    db.prepare(`
      UPDATE gmail_connection
      SET last_sync_at = datetime('now'), last_sync_error = ?
      WHERE id = 1
    `).run(String(errorMessage).slice(0, 500));
  } else {
    db.prepare(`
      UPDATE gmail_connection SET last_sync_at = datetime('now'), last_sync_error = NULL
      WHERE id = 1
    `).run();
  }
}

async function runInitialSync({ days = 30, log = console.log } = {}) {
  const oauth = getAuthorizedClient();
  const gmail = sync.makeGmailClient(oauth);
  const result = await sync.initialSync({ gmail, sharedMailbox: SHARED_MAILBOX, days, log });
  if (result.historyId) setSyncMetadata({ historyId: result.historyId });
  else setSyncMetadata({});
  return result;
}

async function runIncrementalSync({ log = () => {} } = {}) {
  const row = getConnectionRow();
  if (!row) return { skipped: true, reason: 'not_connected' };
  if (!row.last_history_id) {
    log('[gmail] incrementalSync: no history yet, running initialSync first');
    return runInitialSync({ log });
  }
  const oauth = getAuthorizedClient();
  const gmail = sync.makeGmailClient(oauth);
  const result = await sync.incrementalSync({
    gmail,
    sharedMailbox: SHARED_MAILBOX,
    startHistoryId: row.last_history_id,
    log,
  });
  if (result.expiredHistory) {
    log('[gmail] incrementalSync: history expired, resetting to initial');
    return runInitialSync({ log });
  }
  if (result.historyId) setSyncMetadata({ historyId: result.historyId });
  else setSyncMetadata({});
  return result;
}

async function doSyncTick() {
  if (syncInFlight) return;
  const row = getConnectionRow();
  if (!row) return;
  if (row.healthy === 0) return; // paused until reconnect
  if (configurationGaps().length) return;
  syncInFlight = true;
  try {
    const result = await runIncrementalSync();
    if (result && (result.threadsUpdated > 0 || result.messagesProcessed > 0)) {
      if (onChangeCallback) onChangeCallback(result);
    }
  } catch (error) {
    const msg = error.message || String(error);
    console.error('[gmail] sync tick failed:', msg);
    if (isAuthFailure(error)) {
      markUnhealthy(`Authentication failure: ${msg}`);
      if (onChangeCallback) onChangeCallback({ unhealthy: true, reason: msg });
    } else {
      setSyncMetadata({ errorMessage: msg });
    }
  } finally {
    syncInFlight = false;
  }
}

function startSyncLoop({ onChange } = {}) {
  if (onChange) onChangeCallback = onChange;
  if (syncTimer) return;
  // Kick off immediately, then every SYNC_INTERVAL_MS
  setImmediate(() => { void doSyncTick(); });
  syncTimer = setInterval(() => { void doSyncTick(); }, SYNC_INTERVAL_MS);
  if (syncTimer.unref) syncTimer.unref();
  console.log('[gmail] sync loop started, interval', SYNC_INTERVAL_MS, 'ms');
}

function stopSyncLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

// ─── Cache readers ──────────────────────────────────────────────────────────

function listThreadsFromCache({ tab = 'inbox', limit = 100 } = {}) {
  let where = '1 = 1';
  if (tab === 'inbox') where = "labels_json LIKE '%INBOX%'";
  else if (tab === 'sent') where = "labels_json LIKE '%SENT%'";
  else if (tab === 'unmatched') where = "candidate_id IS NULL AND labels_json LIKE '%INBOX%'";
  else if (tab === 'awaiting_response') where = "needs_reply = 1";
  // 'all_mail' falls through

  const rows = db.prepare(`
    SELECT t.thread_id, t.candidate_id, t.from_address, t.subject, t.snippet,
           t.last_message_at, t.labels_json, t.unread, t.message_count, t.needs_reply,
           c.name AS candidate_name
    FROM email_threads t
    LEFT JOIN candidates c ON c.id = t.candidate_id
    WHERE ${where}
    ORDER BY t.last_message_at DESC NULLS LAST, t.updated_at DESC
    LIMIT ?
  `).all(limit);

  return rows.map(row => ({
    id: row.thread_id,
    candidateId: row.candidate_id,
    candidateName: row.candidate_name,
    from: row.from_address,
    subject: row.subject,
    snippet: row.snippet,
    time: row.last_message_at,
    labels: safeJsonArray(row.labels_json),
    unread: Boolean(row.unread),
    messageCount: row.message_count,
    needsReply: Boolean(row.needs_reply),
  }));
}

function getThreadFromCache(threadId) {
  const thread = db.prepare(`
    SELECT t.*, c.name AS candidate_name
    FROM email_threads t
    LEFT JOIN candidates c ON c.id = t.candidate_id
    WHERE t.thread_id = ?
  `).get(threadId);
  if (!thread) return null;
  const messages = db.prepare(`
    SELECT * FROM email_messages
    WHERE thread_id = ?
    ORDER BY sent_at ASC, message_id ASC
  `).all(threadId);
  return {
    id: thread.thread_id,
    candidateId: thread.candidate_id,
    candidateName: thread.candidate_name,
    subject: thread.subject,
    labels: safeJsonArray(thread.labels_json),
    unread: Boolean(thread.unread),
    needsReply: Boolean(thread.needs_reply),
    messages: messages.map(m => ({
      id: m.message_id,
      from: m.from_address,
      to: m.to_address,
      cc: m.cc_address,
      subject: m.subject,
      snippet: m.snippet,
      bodyText: m.body_text,
      bodyHtml: m.body_html,
      sentAt: m.sent_at,
      isOutbound: Boolean(m.is_outbound),
      sentByUser: m.sent_by_user,
      labelIds: safeJsonArray(m.label_ids_json),
      inReplyTo: m.in_reply_to,
      messageHeaderId: m.message_header_id,
      headers: safeJsonObject(m.headers_json),
      attachments: safeJsonArray(m.attachments_json),
    })),
  };
}

async function getAttachment({ messageId, attachmentId }) {
  const oauth = getAuthorizedClient();
  const gmailClient = sync.makeGmailClient(oauth);
  const { data } = await gmailClient.users.messages.attachments.get({
    userId: 'me',
    messageId,
    id: attachmentId,
  });
  const buffer = Buffer.from(
    String(data.data).replace(/-/g, '+').replace(/_/g, '/'),
    'base64',
  );
  return { buffer, size: data.size || buffer.length };
}

function safeJsonArray(str) {
  try { const v = JSON.parse(str); return Array.isArray(v) ? v : []; }
  catch (_) { return []; }
}
function safeJsonObject(str) {
  try { const v = JSON.parse(str); return (v && typeof v === 'object') ? v : {}; }
  catch (_) { return {}; }
}

// ─── Actions ────────────────────────────────────────────────────────────────

function tagReplyTo(baseAddress, candidateId) {
  if (!candidateId || !baseAddress) return null;
  const [local, domain] = String(baseAddress).split('@');
  if (!domain) return null;
  return `${local}+c${candidateId}@${domain}`;
}

function buildRawMime({ to, from, subject, body, html, plainBody, inReplyTo, references, replyTo }) {
  const boundary = '----=_Part_' + crypto.randomBytes(8).toString('hex');
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  if (replyTo)    headers.push(`Reply-To: ${replyTo}`);
  if (inReplyTo)  headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);

  // Two paths:
  //   - Explicit {html, plainBody} — composed templates pass both parts
  //   - Legacy {body} — strip tags for plain, wrap in <pre> for html when body has no tags
  const source = body == null ? '' : String(body);
  const effectiveHtml = html != null && html !== ''
    ? html
    : source.includes('<')
      ? source
      : `<pre style="font-family: inherit; white-space: pre-wrap; margin:0">${
          source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        }</pre>`;
  const plainText = plainBody != null && plainBody !== ''
    ? String(plainBody)
    : source.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ');
  const htmlEscaped = effectiveHtml;

  const mime = [
    ...headers,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    plainText,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    htmlEscaped,
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');

  return Buffer.from(mime).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function enforceCredentialGuard(subject, body) {
  const violations = [
    ...templates.findCredentialViolations(subject),
    ...templates.findCredentialViolations(body),
  ];
  if (violations.length) {
    const error = new Error(
      `Message contains credential-like content (${violations.join(', ')}). ` +
      'Credentials are never emailed from the Onboarding app — they must be shared another way.',
    );
    error.code = 'credential_pattern';
    throw error;
  }
}

async function sendReply({ threadId, to, subject, body, sentByUser, candidateId, templateKey, templateVersion }) {
  enforceCredentialGuard(subject, body);
  const oauth = getAuthorizedClient();
  const gmail = sync.makeGmailClient(oauth);

  // Find the last message in the thread to get In-Reply-To / References headers.
  const lastMessage = db.prepare(`
    SELECT message_header_id, headers_json
    FROM email_messages
    WHERE thread_id = ?
    ORDER BY sent_at DESC, message_id DESC
    LIMIT 1
  `).get(threadId);

  const inReplyTo = lastMessage?.message_header_id || '';
  const existingRefs = safeJsonObject(lastMessage?.headers_json).References
    || safeJsonObject(lastMessage?.headers_json).references
    || '';
  const references = [existingRefs, inReplyTo].filter(Boolean).join(' ');

  // Infer candidateId from the thread if not supplied
  let resolvedCandidateId = candidateId;
  if (!resolvedCandidateId) {
    const threadRow = db.prepare('SELECT candidate_id FROM email_threads WHERE thread_id = ?').get(threadId);
    resolvedCandidateId = threadRow?.candidate_id || null;
  }
  const replyTo = tagReplyTo(SHARED_MAILBOX, resolvedCandidateId);

  const bodyWithSignature = String(body) + buildSignature(sentByUser);
  const { to: actualTo, subject: actualSubject } = applyDevRedirect(to, subject);

  const raw = buildRawMime({
    to: actualTo,
    from: SHARED_MAILBOX,
    subject: actualSubject,
    body: bodyWithSignature,
    inReplyTo,
    references,
    replyTo,
  });

  const { data } = await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw, threadId },
  });

  try {
    const { data: fullMessage } = await gmail.users.messages.get({
      userId: 'me', id: data.id, format: 'full',
    });
    await sync.processThread(gmail, fullMessage.threadId, SHARED_MAILBOX);
    db.prepare(`
      UPDATE email_messages
      SET sent_by_user = COALESCE(?, sent_by_user),
          template_key = COALESCE(?, template_key),
          template_version = COALESCE(?, template_version),
          reply_to_tag = COALESCE(?, reply_to_tag)
      WHERE message_id = ?
    `).run(sentByUser || null, templateKey || null, templateVersion || null, replyTo || null, data.id);
  } catch (error) {
    console.error('[gmail] sendReply: failed to re-sync thread:', error.message);
  }

  return { messageId: data.id, threadId: data.threadId, replyTo };
}

async function sendCompose({ to, subject, body, html, plainBody, sentByUser, candidateId, templateKey, templateVersion }) {
  // When composed templates pass html+plainBody, use those as-is. Otherwise fall back
  // to the legacy "body" path which auto-splits plain/html inside buildRawMime.
  const hasRichPayload = Boolean(html);
  enforceCredentialGuard(subject, hasRichPayload ? `${html}\n${plainBody || ''}` : body);
  const oauth = getAuthorizedClient();
  const gmailClient = sync.makeGmailClient(oauth);
  const bodyWithSig = hasRichPayload ? null : (String(body) + buildSignature(sentByUser));
  const replyTo = tagReplyTo(SHARED_MAILBOX, candidateId);
  const { to: actualTo, subject: actualSubject } = applyDevRedirect(to, subject);
  const raw = buildRawMime({
    to: actualTo, from: SHARED_MAILBOX, subject: actualSubject,
    body: bodyWithSig, html, plainBody,
    replyTo,
  });
  const { data } = await gmailClient.users.messages.send({
    userId: 'me',
    requestBody: { raw },
  });
  try {
    const { data: fullMessage } = await gmailClient.users.messages.get({
      userId: 'me', id: data.id, format: 'full',
    });
    await sync.processThread(gmailClient, fullMessage.threadId, SHARED_MAILBOX);
    db.prepare(`
      UPDATE email_messages
      SET sent_by_user = COALESCE(?, sent_by_user),
          template_key = COALESCE(?, template_key),
          template_version = COALESCE(?, template_version),
          reply_to_tag = COALESCE(?, reply_to_tag)
      WHERE message_id = ?
    `).run(sentByUser || null, templateKey || null, templateVersion || null, replyTo || null, data.id);
    // If the candidate matched via +c{id} tagging, bind the thread to them too
    if (candidateId && fullMessage.threadId) {
      db.prepare(`
        UPDATE email_threads SET candidate_id = COALESCE(candidate_id, ?)
        WHERE thread_id = ?
      `).run(candidateId, fullMessage.threadId);
    }
  } catch (_) { /* best-effort */ }
  return { messageId: data.id, threadId: data.threadId, replyTo };
}

// Minimal multipart/mixed sender used by the nightly backup flow. Attaches
// an arbitrary binary buffer under a stable filename; recipients' Gmail
// filters can route it into a Backups label out of the inbox.
async function sendWithAttachment({ to, subject, text, attachment }) {
  if (!to) throw new Error('to required');
  if (!attachment?.filename || !attachment?.buffer) throw new Error('attachment.filename + buffer required');
  const oauth = getAuthorizedClient();
  const gmailClient = sync.makeGmailClient(oauth);
  const boundary = '----=_Part_' + crypto.randomBytes(8).toString('hex');
  const mime = [
    `From: ${SHARED_MAILBOX}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    text || '',
    '',
    `--${boundary}`,
    `Content-Type: ${attachment.contentType || 'application/octet-stream'}; name="${attachment.filename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${attachment.filename}"`,
    '',
    attachment.buffer.toString('base64').replace(/(.{76})/g, '$1\r\n'),
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
  const raw = Buffer.from(mime).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const { data } = await gmailClient.users.messages.send({ userId: 'me', requestBody: { raw } });
  return { messageId: data.id };
}

async function archiveThread(threadId) {
  const oauth = getAuthorizedClient();
  const gmail = sync.makeGmailClient(oauth);
  await gmail.users.threads.modify({
    userId: 'me', id: threadId,
    requestBody: { removeLabelIds: ['INBOX'] },
  });
  await sync.processThread(gmail, threadId, SHARED_MAILBOX);
  return { ok: true };
}

async function markRead(threadId) {
  const oauth = getAuthorizedClient();
  const gmail = sync.makeGmailClient(oauth);
  await gmail.users.threads.modify({
    userId: 'me', id: threadId,
    requestBody: { removeLabelIds: ['UNREAD'] },
  });
  await sync.processThread(gmail, threadId, SHARED_MAILBOX);
  return { ok: true };
}

async function markUnread(threadId) {
  const oauth = getAuthorizedClient();
  const gmail = sync.makeGmailClient(oauth);
  await gmail.users.threads.modify({
    userId: 'me', id: threadId,
    requestBody: { addLabelIds: ['UNREAD'] },
  });
  await sync.processThread(gmail, threadId, SHARED_MAILBOX);
  return { ok: true };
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
  runInitialSync,
  runIncrementalSync,
  startSyncLoop,
  stopSyncLoop,
  listThreadsFromCache,
  getThreadFromCache,
  getAttachment,
  sendReply,
  sendCompose,
  sendWithAttachment,
  archiveThread,
  markRead,
  markUnread,
  SCOPES,
  CALLBACK_URL,
  SHARED_MAILBOX,
};
