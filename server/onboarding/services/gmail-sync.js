// Gmail sync engine — initial + history-based incremental sync.
// All Gmail API calls go through a passed-in OAuth2 client (from gmail.js).

const { google } = require('googleapis');
const { db } = require('../db');
const { parseMessage, summarizeThread } = require('./gmail-parse');

const INITIAL_DAYS = 30;
const BATCH_SIZE = 25;

function findCandidateByEmail(email) {
  if (!email) return null;
  return db.prepare(
    'SELECT id, name FROM candidates WHERE LOWER(email) = LOWER(?) LIMIT 1',
  ).get(email) || null;
}

// Pull a 10-digit (or longer with country code) phone number out of a text
// body. Returns an array of unique last-10-digit strings, most-common first.
function extractPhonesFromBody(body) {
  if (!body) return [];
  const text = String(body);
  const found = new Set();
  // Match formats: 555-555-5555, (555) 555-5555, 555.555.5555, 5555555555,
  // +1-555-555-5555, etc. Capture 10+ digits with optional separators.
  const regex = /(?:\+?1[-.\s]?)?\(?([0-9]{3})\)?[-.\s]?([0-9]{3})[-.\s]?([0-9]{4})/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const digits = `${m[1]}${m[2]}${m[3]}`;
    if (digits.length === 10) found.add(digits);
  }
  return [...found];
}

function extractEmailsFromBody(body) {
  if (!body) return [];
  const text = String(body);
  const found = new Set();
  const regex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const addr = m[0].toLowerCase();
    // Skip the relay sender + anything from answeringlegal (our domain)
    if (/urphonemessages|answeringlegal\.com$/i.test(addr)) continue;
    found.add(addr);
  }
  return [...found];
}

// Look up a single, unambiguous candidate by phone last-10 digits.
// Returns the candidate id iff exactly one matches.
function findCandidateByPhoneLast10(last10) {
  if (!last10 || last10.length !== 10) return null;
  const matches = db.prepare(`
    SELECT id FROM candidates
    WHERE phone IS NOT NULL
      AND merged_into_candidate_id IS NULL
      AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '-', ''), ' ', ''), '(', ''), ')', ''), '+', '') LIKE ?
    LIMIT 2
  `).all(`%${last10}`);
  return matches.length === 1 ? matches[0].id : null;
}

// Auto-match for answering-service relay threads. Pulls phone + email from the
// earliest inbound message body, looks up candidates, and returns a confident
// match if exactly one candidate lines up. Zero AI dependency.
function autoMatchVoicemailThread(parsedMessages) {
  const firstInbound = (parsedMessages || []).find(m => !m.isOutbound);
  if (!firstInbound) return null;
  const from = String(firstInbound.fromAddress || '').toLowerCase();
  if (!/urphonemessages\.com/i.test(from)) return null;
  const body = firstInbound.bodyText || String(firstInbound.bodyHtml || '').replace(/<[^>]+>/g, ' ');

  // Try phone first (strongest signal). Single clear match → done.
  const phones = extractPhonesFromBody(body);
  for (const last10 of phones) {
    const id = findCandidateByPhoneLast10(last10);
    if (id) return { id, reason: 'voicemail_phone', last10 };
  }
  // Fall back to email.
  const emails = extractEmailsFromBody(body);
  for (const email of emails) {
    const hit = findCandidateByEmail(email);
    if (hit) return { id: hit.id, reason: 'voicemail_email', email };
  }
  return null;
}

function upsertThread({ summary, candidateId }) {
  const existing = db.prepare('SELECT thread_id FROM email_threads WHERE thread_id = ?')
    .get(summary.thread_id);
  if (existing) {
    db.prepare(`
      UPDATE email_threads
      SET from_address = ?, subject = ?, snippet = ?, last_message_at = ?,
          labels_json = ?, unread = ?, message_count = ?, needs_reply = ?,
          candidate_id = COALESCE(candidate_id, ?),
          updated_at = datetime('now')
      WHERE thread_id = ?
    `).run(
      summary.from_address, summary.subject, summary.snippet, summary.last_message_at,
      summary.labels_json, summary.unread, summary.message_count, summary.needs_reply,
      candidateId, summary.thread_id,
    );
  } else {
    db.prepare(`
      INSERT INTO email_threads
        (thread_id, candidate_id, from_address, subject, snippet, last_message_at,
         labels_json, unread, message_count, needs_reply, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
    `).run(
      summary.thread_id, candidateId, summary.from_address, summary.subject,
      summary.snippet, summary.last_message_at, summary.labels_json,
      summary.unread, summary.message_count, summary.needs_reply,
    );
  }
}

function upsertMessage(parsed) {
  db.prepare(`
    INSERT OR REPLACE INTO email_messages
      (message_id, thread_id, from_address, to_address, cc_address, bcc_address,
       subject, snippet, body_text, body_html, sent_at, is_outbound,
       label_ids_json, headers_json, in_reply_to, message_header_id,
       attachments_json, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
  `).run(
    parsed.messageId, parsed.threadId, parsed.fromAddress, parsed.toAddress,
    parsed.ccAddress, parsed.bccAddress, parsed.subject, parsed.snippet,
    parsed.bodyText, parsed.bodyHtml, parsed.sentAt, parsed.isOutbound ? 1 : 0,
    JSON.stringify(parsed.labelIds), JSON.stringify(parsed.headers),
    parsed.inReplyTo || null, parsed.messageHeaderId || null,
    JSON.stringify(parsed.attachments || []),
  );
}

function matchCandidateForThread(parsedMessages) {
  // Strongest signal first: look for a +c{id} tag on any To address of any
  // message in the thread. This is set by our own outbound mail's Reply-To,
  // so when the candidate replies, their reply's To contains +c{id}.
  for (const m of parsedMessages) {
    for (const addr of (m.to || []).concat(m.cc || []).concat(m.bcc || [])) {
      const match = String(addr.email || '').match(/\+c(\d+)@/i);
      if (match) {
        const id = Number(match[1]);
        const row = db.prepare('SELECT id FROM candidates WHERE id = ? AND merged_into_candidate_id IS NULL').get(id);
        if (row) return { candidateId: row.id, reason: 'reply_to_tag' };
      }
    }
  }
  // Fallback: fuzzy email matching on inbound From, then any To address.
  for (const m of parsedMessages) {
    if (!m.isOutbound && m.fromAddress) {
      const hit = findCandidateByEmail(m.fromAddress);
      if (hit) return { candidateId: hit.id, reason: 'from_address' };
    }
  }
  for (const m of parsedMessages) {
    for (const addr of (m.to || [])) {
      const hit = findCandidateByEmail(addr.email);
      if (hit) return { candidateId: hit.id, reason: 'to_address' };
    }
  }
  // Last resort for answering-service relays: pull name/phone/email from the
  // message body (candidates calling back through urphonemessages.com).
  const voicemail = autoMatchVoicemailThread(parsedMessages);
  if (voicemail) return { candidateId: voicemail.id, reason: voicemail.reason };
  return null;
}

async function fetchThread(gmail, threadId) {
  const { data } = await gmail.users.threads.get({
    userId: 'me',
    id: threadId,
    format: 'full',
  });
  return data;
}

async function processThread(gmail, threadId, sharedMailbox) {
  const thread = await fetchThread(gmail, threadId);
  const messages = (thread.messages || []).map(m => parseMessage(m, sharedMailbox));
  if (!messages.length) return { threadId, processed: 0 };
  const summary = summarizeThread(messages, sharedMailbox);
  const existingLink = db.prepare('SELECT candidate_id FROM email_threads WHERE thread_id = ?').get(threadId);
  const alreadyLinked = existingLink?.candidate_id;
  const match = matchCandidateForThread(messages);
  const candidateId = alreadyLinked || match?.candidateId || null;
  const tx = db.transaction(() => {
    upsertThread({ summary, candidateId });
    for (const msg of messages) upsertMessage(msg);
    // Record auto-link activity the first time a thread lights up via one of
    // the voicemail body-match paths. Only logs on first attach; re-processing
    // an already-linked thread is a no-op.
    if (!alreadyLinked && match && ['voicemail_phone', 'voicemail_email'].includes(match.reason)) {
      db.prepare(`
        INSERT INTO activity_log (user, action, target_type, target_id, payload_json)
        VALUES ('system_voicemail_match', 'thread_auto_linked', 'candidate', ?, ?)
      `).run(candidateId, JSON.stringify({ thread_id: threadId, reason: match.reason }));
    }
  });
  tx();
  return { threadId, processed: messages.length, candidateId };
}

async function listThreadIdsByQuery(gmail, query) {
  const ids = new Set();
  let pageToken;
  do {
    const { data } = await gmail.users.messages.list({
      userId: 'me',
      q: query,
      maxResults: 100,
      pageToken,
    });
    for (const m of data.messages || []) ids.add(m.threadId);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return [...ids];
}

async function initialSync({ gmail, sharedMailbox, days = INITIAL_DAYS, log = () => {} }) {
  const query = `(in:inbox OR in:sent) newer_than:${days}d`;
  log(`[gmail] initialSync: listing threads with q="${query}"`);
  const threadIds = await listThreadIdsByQuery(gmail, query);
  log(`[gmail] initialSync: found ${threadIds.length} unique threads`);

  let latestHistoryId = null;
  let processed = 0;
  for (let i = 0; i < threadIds.length; i += BATCH_SIZE) {
    const batch = threadIds.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async tid => {
      try {
        const result = await processThread(gmail, tid, sharedMailbox);
        processed += result.processed;
      } catch (error) {
        console.error(`[gmail] initialSync failed for thread ${tid}:`, error.message);
      }
    }));
    log(`[gmail] initialSync: ${Math.min(i + BATCH_SIZE, threadIds.length)}/${threadIds.length}`);
  }

  // Grab the latest historyId so incremental sync can start from here
  try {
    const { data } = await gmail.users.getProfile({ userId: 'me' });
    latestHistoryId = data.historyId || null;
  } catch (error) {
    console.error('[gmail] getProfile for historyId failed:', error.message);
  }
  return { threadsSeen: threadIds.length, messagesProcessed: processed, historyId: latestHistoryId };
}

async function incrementalSync({ gmail, sharedMailbox, startHistoryId, log = () => {} }) {
  if (!startHistoryId) {
    log('[gmail] incrementalSync: no startHistoryId, skipping (initialSync must run first)');
    return { skipped: true, reason: 'no_start_history_id' };
  }
  const affectedThreads = new Set();
  let newHistoryId = startHistoryId;
  let pageToken;
  try {
    do {
      const { data } = await gmail.users.history.list({
        userId: 'me',
        startHistoryId: String(startHistoryId),
        historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
        pageToken,
      });
      for (const h of data.history || []) {
        if (h.id) newHistoryId = h.id;
        for (const item of h.messagesAdded || [])    affectedThreads.add(item.message.threadId);
        for (const item of h.messagesDeleted || [])  affectedThreads.add(item.message.threadId);
        for (const item of h.labelsAdded || [])      affectedThreads.add(item.message.threadId);
        for (const item of h.labelsRemoved || [])    affectedThreads.add(item.message.threadId);
      }
      pageToken = data.nextPageToken;
      if (data.historyId) newHistoryId = data.historyId;
    } while (pageToken);
  } catch (error) {
    // 404 = historyId too old; need full resync
    if (error.code === 404 || error.response?.status === 404) {
      log('[gmail] incrementalSync: historyId expired (404), full resync required');
      return { expiredHistory: true };
    }
    throw error;
  }

  log(`[gmail] incrementalSync: ${affectedThreads.size} threads affected, new historyId ${newHistoryId}`);
  for (const tid of affectedThreads) {
    try {
      await processThread(gmail, tid, sharedMailbox);
    } catch (error) {
      if (error.code === 404 || error.response?.status === 404) {
        // Thread deleted — drop from cache
        db.prepare('DELETE FROM email_threads WHERE thread_id = ?').run(tid);
      } else {
        console.error(`[gmail] incrementalSync failed for thread ${tid}:`, error.message);
      }
    }
  }

  return {
    threadsUpdated: affectedThreads.size,
    historyId: newHistoryId,
  };
}

function makeGmailClient(oauth2Client) {
  return google.gmail({ version: 'v1', auth: oauth2Client });
}

module.exports = {
  initialSync,
  incrementalSync,
  processThread,
  makeGmailClient,
};
