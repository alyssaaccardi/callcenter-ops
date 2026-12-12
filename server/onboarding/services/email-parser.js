// Parse an inbox thread into a draft candidate record. Direct senders are
// used as-is; job-board forwards (Indeed, LinkedIn, ZipRecruiter, etc.) go
// through Anthropic to extract the real applicant details from the body.

const Anthropic = require('@anthropic-ai/sdk');

const JOB_BOARD_PATTERNS = [
  /(?:^|@|\.)indeed\.com$/i,
  /(?:^|@|\.)indeedemail\.com$/i,
  /(?:^|@|\.)linkedin\.com$/i,
  /(?:^|@|\.)ziprecruiter\.com$/i,
  /(?:^|@|\.)glassdoor\.com$/i,
  /(?:^|@|\.)monster\.com$/i,
  /(?:^|@|\.)careerbuilder\.com$/i,
];

const VOICEMAIL_PATTERNS = [
  /(?:^|@|\.)urphonemessages\.com$/i,
];

function isJobBoardAddress(email) {
  if (!email) return false;
  const addr = String(email).toLowerCase();
  return JOB_BOARD_PATTERNS.some(re => re.test(addr));
}

function isVoicemailAddress(email) {
  if (!email) return false;
  const addr = String(email).toLowerCase();
  return VOICEMAIL_PATTERNS.some(re => re.test(addr));
}

function extractEmailAddress(fromRaw) {
  const match = String(fromRaw || '').match(/<([^>]+)>/);
  return (match ? match[1] : fromRaw || '').trim().toLowerCase();
}

function extractDisplayName(fromRaw) {
  const match = String(fromRaw || '').match(/^\s*"?([^"<]*?)"?\s*</);
  if (match && match[1].trim()) return match[1].trim();
  const email = extractEmailAddress(fromRaw);
  return email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function pickBody(messages) {
  // Prefer the earliest inbound message for applicant extraction
  const inbound = (messages || []).filter(m => !m.isOutbound);
  const chosen = inbound[0] || messages?.[0];
  if (!chosen) return '';
  // Prefer plain text; else strip tags from HTML for the LLM
  if (chosen.bodyText) return chosen.bodyText;
  if (chosen.bodyHtml) return String(chosen.bodyHtml).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return chosen.snippet || '';
}

async function parseWithAnthropic({ fromRaw, subject, body, source }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return {
      name: extractDisplayName(fromRaw),
      email: '',
      phone: '',
      position_hint: '',
      confidence: 'low',
      reason: 'No Anthropic API key — falling back to sender display name only.',
    };
  }
  const client = new Anthropic({ apiKey });
  const trimmedBody = String(body || '').slice(0, 8000);
  const prompt = `You are extracting a job applicant's contact info from a forwarded job-board email.

Email source: ${source}
Original subject: ${subject || '(none)'}
Original sender: ${fromRaw}

Email body:
---
${trimmedBody}
---

Extract the APPLICANT's real info (NOT the forwarding service's). Return ONLY a JSON object with these keys:
- name: the applicant's full name (e.g. "Jane Smith"), empty string if not found
- email: the applicant's own email address, empty string if not found
- phone: the applicant's phone number as a plain string, empty string if not found
- position_hint: the position they applied for if mentioned, else empty string
- confidence: "high" / "medium" / "low" — your confidence that these fields belong to the real applicant and not the forwarder

Return JSON only, no prose.`;

  const response = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 400,
    messages: [{ role: 'user', content: prompt }],
  });
  const text = response?.content?.[0]?.text || '';
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    return {
      name: extractDisplayName(fromRaw),
      email: '',
      phone: '',
      position_hint: '',
      confidence: 'low',
      reason: 'AI returned no JSON',
    };
  }
  try {
    const parsed = JSON.parse(match[0]);
    return {
      name: String(parsed.name || '').trim(),
      email: String(parsed.email || '').trim().toLowerCase(),
      phone: String(parsed.phone || '').trim(),
      position_hint: String(parsed.position_hint || '').trim(),
      confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'medium',
    };
  } catch (_) {
    return {
      name: extractDisplayName(fromRaw),
      email: '',
      phone: '',
      position_hint: '',
      confidence: 'low',
      reason: 'AI returned invalid JSON',
    };
  }
}

async function parseVoicemailCallback({ fromRaw, subject, body, source }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return {
      name: '',
      email: '',
      phone: '',
      position_hint: '',
      message_summary: '',
      confidence: 'low',
      reason: 'No Anthropic API key — voicemail body not parsed.',
    };
  }
  const client = new Anthropic({ apiKey });
  const trimmedBody = String(body || '').slice(0, 8000);
  const prompt = `You are extracting caller details from a voicemail transcript forwarded by an answering service.

IMPORTANT CONTEXT: The caller is almost always an EXISTING JOB CANDIDATE calling back about their application — not a new applicant. Extract whatever identifying information you can find so we can match them to an existing candidate record.

Email source: ${source}
Subject: ${subject || '(none)'}

Transcript body:
---
${trimmedBody}
---

Extract CALLER info (not the answering service's info). Return ONLY a JSON object with:
- name: caller's full name if stated (empty string if not)
- phone: caller's callback number as a plain string (empty string if not found) — this is the most important field
- email: caller's email if they spelled it out (usually empty for voicemails)
- position_hint: role they mentioned, if any
- message_summary: one short sentence summarizing why they called (e.g. "returning a call about interview", "has questions about training")
- confidence: "high" / "medium" / "low" — your confidence in the phone number specifically

Return JSON only, no prose.`;

  const response = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 400,
    messages: [{ role: 'user', content: prompt }],
  });
  const text = response?.content?.[0]?.text || '';
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    return {
      name: '', email: '', phone: '', position_hint: '', message_summary: '',
      confidence: 'low', reason: 'AI returned no JSON',
    };
  }
  try {
    const parsed = JSON.parse(match[0]);
    return {
      name: String(parsed.name || '').trim(),
      email: String(parsed.email || '').trim().toLowerCase(),
      phone: String(parsed.phone || '').trim(),
      position_hint: String(parsed.position_hint || '').trim(),
      message_summary: String(parsed.message_summary || '').trim(),
      confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'medium',
    };
  } catch (_) {
    return {
      name: '', email: '', phone: '', position_hint: '', message_summary: '',
      confidence: 'low', reason: 'AI returned invalid JSON',
    };
  }
}

async function parseThreadForCandidate(thread) {
  const inboundMsgs = (thread.messages || []).filter(m => !m.isOutbound);
  const firstInbound = inboundMsgs[0] || thread.messages?.[0];
  const fromRaw = firstInbound?.from || '';
  const senderAddr = extractEmailAddress(fromRaw);
  const subject = thread.subject || firstInbound?.subject || '';

  const isVoicemail = isVoicemailAddress(senderAddr);
  const isJobBoard = isJobBoardAddress(senderAddr);
  const kind = isVoicemail ? 'voicemail_callback' : isJobBoard ? 'job_board' : 'direct';
  const sourceLabel = (isVoicemail || isJobBoard) ? senderAddr.split('@')[1] : 'direct';
  const needsAi = isVoicemail || isJobBoard;

  let draft;
  if (isVoicemail) {
    const body = pickBody(thread.messages);
    draft = await parseVoicemailCallback({ fromRaw, subject, body, source: sourceLabel });
  } else if (isJobBoard) {
    const body = pickBody(thread.messages);
    draft = await parseWithAnthropic({ fromRaw, subject, body, source: sourceLabel });
  } else {
    draft = {
      name: extractDisplayName(fromRaw),
      email: senderAddr,
      phone: '',
      position_hint: '',
      confidence: 'high',
    };
  }

  // Collect attachments across all messages in the thread
  const attachments = [];
  for (const m of thread.messages || []) {
    for (const att of m.attachments || []) {
      attachments.push({
        messageId: m.id,
        ...att,
      });
    }
  }

  return {
    source: sourceLabel,
    kind,
    needsAi,
    draft,
    attachments,
    subject,
  };
}

module.exports = {
  parseThreadForCandidate,
  isJobBoardAddress,
  isVoicemailAddress,
  extractEmailAddress,
  extractDisplayName,
};
