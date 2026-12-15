// Parse an inbox thread into a draft candidate record. Direct senders are
// used as-is; job-board forwards (Indeed, LinkedIn, ZipRecruiter, etc.) go
// through Anthropic to extract the real applicant details from the body.

const Anthropic = require('@anthropic-ai/sdk');
let PDFParse = null;
try { ({ PDFParse } = require('pdf-parse')); } catch (_) { /* optional dep */ }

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

function isIndeedAddress(email) {
  if (!email) return false;
  return /@(?:[\w-]+\.)*indeed(?:email)?\.com$/i.test(String(email).trim().toLowerCase());
}

// Indeed emails use a predictable layout: candidate name near the top of the
// body, followed by the position they applied for, then "applied with their
// resume attached". We parse this deterministically so the admin doesn't
// depend on Claude for a trivially structured email.
//
// Example body shape:
//   Talesia Berry
//   Remote Customer Solutions Specialist
//   applied with their resume attached
function parseIndeedBody(body) {
  const text = String(body || '').replace(/ /g, ' ');
  // Collapse runs of whitespace within lines but keep newlines for structure.
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  // A name is 2-4 capitalized tokens; the last token may be a suffix like II,
  // III, Jr, Sr. The suffix is optional and only valid as the final token.
  const NAME_TOKEN = `[A-Z][\\p{L}'\`\\-]+`;
  const SUFFIX_TOKEN = `(?:I{1,4}|IV|VI{0,3}|Jr\\.?|Sr\\.?|Ph\\.?D\\.?|M\\.?D\\.?)`;
  const NAME_RE_SRC = `${NAME_TOKEN}(?:\\s+${NAME_TOKEN}){1,3}(?:\\s+${SUFFIX_TOKEN})?`;

  const inlineRe = new RegExp(`^(${NAME_RE_SRC})\\s+(?:has\\s+)?applied\\b`, 'u');
  const inlineWithPositionRe = new RegExp(
    `^(${NAME_RE_SRC})\\s+(?:has\\s+)?applied\\s+(?:for|to)\\s+(?:your\\s+|the\\s+|a\\s+)?([A-Z][^.\\n]{2,80}?)\\s*(?:\\s+position\\b|\\s+job\\b|\\s+role\\b|\\.|$)`,
    'u',
  );
  const nameAloneRe = new RegExp(`^(${NAME_RE_SRC})$`, 'u');

  let name = '';
  let position = '';
  let nameIdx = -1;

  // Inline with position wins — one shot for both fields.
  for (let i = 0; i < lines.length; i++) {
    const m = inlineWithPositionRe.exec(lines[i]);
    if (m) { name = m[1]; position = m[2].trim(); nameIdx = i; break; }
  }
  if (!name) {
    for (let i = 0; i < lines.length; i++) {
      const m = inlineRe.exec(lines[i]);
      if (m) { name = m[1]; nameIdx = i; break; }
    }
  }
  if (!name) {
    for (let i = 0; i < Math.min(lines.length, 12); i++) {
      if (!nameAloneRe.test(lines[i])) continue;
      const next = lines.slice(i + 1, i + 6).join(' ');
      if (/\bapplied\b/i.test(next)) { name = lines[i]; nameIdx = i; break; }
    }
  }

  if (name && !position && nameIdx >= 0) {
    // Scan forward from the name (then backward as fallback) and pick the
    // first line that looks like a job title. Strip trailing bullet-separated
    // noise like "Remote Customer Solutions Specialist · Full Time · $18/hr".
    const forward = lines.slice(nameIdx + 1, nameIdx + 8);
    const backward = lines.slice(Math.max(0, nameIdx - 3), nameIdx);
    for (const raw of [...forward, ...backward]) {
      const l = String(raw || '').trim();
      if (!l) continue;
      if (/\bapplied\b/i.test(l)) continue;
      if (/^(hi|hello|dear|view resume|view profile|unsubscribe|forwarded|reply)\b/i.test(l)) continue;
      if (/http|www\.|@/i.test(l)) continue;
      if (l === name) continue;
      const trimmed = l.split(/\s*[·|•|–|—|\|]\s*/)[0].trim();
      if (trimmed.length < 3 || trimmed.length > 90) continue;
      if (!/[A-Za-z]/.test(trimmed)) continue;
      const words = trimmed.split(/\s+/);
      if (words.length < 2) continue;
      if (!/[A-Z]/.test(trimmed)) continue;
      position = trimmed;
      break;
    }
  }

  return { name, position };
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
  // Answering-service relay — a TEXT message (not a transcript). The body
  // has a structured section with the caller's name, phone, and email all
  // explicitly stated, plus a message. Extract them exactly.
  const prompt = `You are extracting caller details from a text message relayed by an answering service.

IMPORTANT CONTEXT: The caller is almost always an EXISTING JOB CANDIDATE calling back about their application — NOT a new applicant. We will use the extracted fields to match them to an existing candidate record (by phone last-10, then email, then name).

The body is a structured text message — NOT a voicemail transcript. Expect the name, phone number, and email to be explicitly stated as separate fields.

Email source: ${source}
Subject: ${subject || '(none)'}

Body:
---
${trimmedBody}
---

Return ONLY a JSON object with:
- name: the CALLER's full name (empty string if not found)
- phone: the CALLER's callback phone number as a plain string (empty string if not found)
- email: the CALLER's email address, lowercased (empty string if not found)
- position_hint: role they mentioned, if any
- message_summary: one short sentence summarizing why they called
- confidence: "high" / "medium" / "low" — high if all three of name, phone, email were clearly stated as structured fields

Do NOT include the answering service's own info (the sender of the email). Return JSON only, no prose.`;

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
  const isIndeed = isIndeedAddress(senderAddr);
  if (isVoicemail) {
    const body = pickBody(thread.messages);
    draft = await parseVoicemailCallback({ fromRaw, subject, body, source: sourceLabel });
  } else if (isJobBoard) {
    const body = pickBody(thread.messages);
    // Indeed: try the deterministic parser first. Claude is still a fallback
    // when the body format changes, but the common case works without AI.
    if (isIndeed) {
      const regexParse = parseIndeedBody(body);
      if (regexParse.name) {
        draft = {
          name: regexParse.name,
          email: '', // Indeed never puts the applicant's email in the body.
          phone: '',
          position_hint: regexParse.position || '',
          confidence: 'high',
          parser: 'indeed_regex',
        };
      } else {
        draft = await parseWithAnthropic({ fromRaw, subject, body, source: sourceLabel });
        draft.parser = 'anthropic';
      }
    } else {
      draft = await parseWithAnthropic({ fromRaw, subject, body, source: sourceLabel });
      draft.parser = 'anthropic';
    }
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
    senderAddress: senderAddr,
    isIndeed,
    // The admin must supply the real applicant email for any job-board
    // relay — the From address is the relay, not the applicant.
    requiresEmailFromAdmin: isJobBoard,
  };
}

// Read a resume attachment (PDF/plain text — DOCX intentionally skipped for
// now) and pluck out the first email + phone we can find. Returns {} when
// nothing useful is parseable. Never throws — resume parsing is best-effort.
async function extractContactFromResume({ buffer, mimeType, filename }) {
  if (!buffer || !buffer.length) return {};
  const mime = String(mimeType || '').toLowerCase();
  const name = String(filename || '').toLowerCase();
  const isPdf = mime.includes('pdf') || /\.pdf$/.test(name);
  const isText = mime.startsWith('text/') || /\.(txt|md)$/.test(name);

  let text = '';
  try {
    if (isPdf && PDFParse) {
      const parser = new PDFParse({ data: buffer });
      const result = await parser.getText();
      text = String(result?.text || '');
      try { await parser.destroy?.(); } catch (_) { /* ignore */ }
    } else if (isText) {
      text = buffer.toString('utf8');
    } else {
      return {}; // DOCX / RTF / images — out of scope for now
    }
  } catch (err) {
    console.warn('[resume-parse] failed:', err.message);
    return {};
  }

  if (!text) return {};

  // Trim obvious noise before matching so we don't pick up "Sent from my
  // iPhone" footer artifacts from PDF→text conversion.
  const normalized = text.replace(/\s+/g, ' ').trim();

  // First plausible email. Skip common noreply / relay senders in case a
  // signature line snuck into the resume text.
  const emailRe = /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g;
  let email = '';
  for (const m of normalized.match(emailRe) || []) {
    const lower = m.toLowerCase();
    if (/^(noreply|no-reply|donotreply|do-not-reply)@/i.test(lower)) continue;
    if (/@(indeed|indeedemail|linkedin|ziprecruiter|glassdoor|monster|careerbuilder)\.com$/i.test(lower)) continue;
    email = lower;
    break;
  }

  // Phone — try a few common US-ish shapes. Keep the original formatting.
  const phoneRes = [
    /\+?1?[\s\-.]?\(?\d{3}\)?[\s\-.]?\d{3}[\s\-.]?\d{4}\b/,
    /\b\d{3}[\s\-.]\d{3}[\s\-.]\d{4}\b/,
  ];
  let phone = '';
  for (const re of phoneRes) {
    const m = normalized.match(re);
    if (m) { phone = m[0].trim(); break; }
  }

  return { email, phone };
}

module.exports = {
  parseThreadForCandidate,
  isJobBoardAddress,
  isIndeedAddress,
  isVoicemailAddress,
  extractEmailAddress,
  extractDisplayName,
  parseIndeedBody,
  extractContactFromResume,
};
