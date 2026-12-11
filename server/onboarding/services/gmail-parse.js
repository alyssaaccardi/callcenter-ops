// Gmail MIME parsing + HTML sanitization helpers.

const sanitizeHtmlLib = require('sanitize-html');

function decodeBase64Url(data) {
  if (!data) return '';
  const base64 = String(data).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(base64, 'base64');
}

function headerValue(headers, name) {
  const target = String(name).toLowerCase();
  for (const h of headers || []) {
    if (String(h.name || '').toLowerCase() === target) return h.value || '';
  }
  return '';
}

function parseAddress(headerStr) {
  if (!headerStr) return { name: '', email: '' };
  // Formats: "Name" <email@x.com>, Name <email@x.com>, email@x.com
  const match = String(headerStr).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim(), email: match[2].trim().toLowerCase() };
  return { name: '', email: String(headerStr).trim().toLowerCase() };
}

function parseAddressList(headerStr) {
  if (!headerStr) return [];
  // Split on commas that aren't inside quotes
  const parts = [];
  let current = '';
  let inQuote = false;
  for (const ch of String(headerStr)) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === ',' && !inQuote) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts.map(parseAddress);
}

function walkParts(part, out) {
  if (!part) return;
  const mimeType = part.mimeType || '';
  if (part.body && part.body.data) {
    if (mimeType === 'text/plain' && !out.text) {
      out.text = decodeBase64Url(part.body.data).toString('utf8');
    } else if (mimeType === 'text/html' && !out.html) {
      out.html = decodeBase64Url(part.body.data).toString('utf8');
    }
  }
  if (part.filename && part.body && part.body.attachmentId) {
    out.attachments.push({
      filename: part.filename,
      mimeType,
      size: part.body.size || 0,
      attachmentId: part.body.attachmentId,
      inline: (headerValue(part.headers, 'Content-Disposition') || '').toLowerCase().includes('inline'),
      contentId: (headerValue(part.headers, 'Content-ID') || '').replace(/[<>]/g, ''),
    });
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) walkParts(child, out);
  }
}

function extractBodies(message) {
  const out = { text: '', html: '', attachments: [] };
  walkParts(message.payload, out);
  if (!out.text && !out.html && message.snippet) out.text = message.snippet;
  return out;
}

const SANITIZE_OPTIONS = {
  allowedTags: sanitizeHtmlLib.defaults.allowedTags.concat([
    'img', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'div',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  ]).filter(t => t !== 'script' && t !== 'iframe'),
  allowedAttributes: {
    '*':   ['style', 'class', 'align', 'valign', 'bgcolor', 'border', 'cellpadding', 'cellspacing'],
    a:     ['href', 'target', 'rel', 'name'],
    img:   ['src', 'alt', 'title', 'width', 'height', 'style'],
    table: ['width', 'height'],
    td:    ['colspan', 'rowspan', 'width', 'height'],
    th:    ['colspan', 'rowspan', 'width', 'height'],
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid', 'data'],
  allowedSchemesByTag: { img: ['http', 'https', 'cid', 'data'] },
  disallowedTagsMode: 'discard',
  transformTags: {
    a: (tagName, attribs) => ({
      tagName: 'a',
      attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' },
    }),
  },
};

function sanitizeHtml(html) {
  if (!html) return '';
  return sanitizeHtmlLib(String(html), SANITIZE_OPTIONS);
}

function parseMessage(message, sharedMailboxEmail) {
  const headers = message.payload?.headers || [];
  const fromHeader = headerValue(headers, 'From');
  const toHeader = headerValue(headers, 'To');
  const ccHeader = headerValue(headers, 'Cc');
  const bccHeader = headerValue(headers, 'Bcc');
  const subject = headerValue(headers, 'Subject') || '';
  const dateHeader = headerValue(headers, 'Date');
  const inReplyTo = (headerValue(headers, 'In-Reply-To') || '').trim();
  const references = (headerValue(headers, 'References') || '').trim();
  const messageHeaderId = (headerValue(headers, 'Message-ID') || headerValue(headers, 'Message-Id') || '').trim();

  const from = parseAddress(fromHeader);
  const to = parseAddressList(toHeader);
  const cc = parseAddressList(ccHeader);
  const bcc = parseAddressList(bccHeader);

  const bodies = extractBodies(message);
  const sanitizedHtml = sanitizeHtml(bodies.html);

  const internalDate = message.internalDate ? Number(message.internalDate) : null;
  const sentAt = internalDate
    ? new Date(internalDate).toISOString().slice(0, 19).replace('T', ' ')
    : null;

  const labelIds = Array.isArray(message.labelIds) ? message.labelIds : [];
  const isOutbound = Boolean(
    sharedMailboxEmail && from.email === String(sharedMailboxEmail).toLowerCase(),
  ) || labelIds.includes('SENT');

  return {
    messageId: message.id,
    threadId: message.threadId,
    historyId: message.historyId,
    from, to, cc, bcc,
    fromAddress: from.email,
    toAddress: to.map(t => t.email).join(', '),
    ccAddress: cc.map(t => t.email).join(', '),
    bccAddress: bcc.map(t => t.email).join(', '),
    subject,
    snippet: message.snippet || '',
    bodyText: bodies.text || '',
    bodyHtml: sanitizedHtml,
    bodyHtmlRaw: bodies.html || '',
    attachments: bodies.attachments,
    sentAt,
    dateHeader,
    labelIds,
    inReplyTo,
    references,
    messageHeaderId,
    isOutbound,
    headers: headers.reduce((acc, h) => {
      acc[h.name] = h.value;
      return acc;
    }, {}),
  };
}

function summarizeThread(messages, sharedMailboxEmail) {
  if (!messages.length) return null;
  const sorted = [...messages].sort((a, b) => (a.sentAt || '').localeCompare(b.sentAt || ''));
  const last = sorted[sorted.length - 1];
  const inboundMessages = sorted.filter(m => !m.isOutbound);
  const lastInbound = inboundMessages[inboundMessages.length - 1];
  const last_message_at = last.sentAt || null;
  const labels = new Set();
  for (const m of sorted) for (const l of m.labelIds) labels.add(l);
  const unread = sorted.some(m => (m.labelIds || []).includes('UNREAD')) ? 1 : 0;
  const needs_reply = (lastInbound && lastInbound.messageId === last.messageId) ? 1 : 0;
  const from_address = (lastInbound?.fromAddress) || last.fromAddress || '';
  const subject = sorted[0].subject || last.subject || '';
  return {
    thread_id: last.threadId,
    from_address,
    subject,
    snippet: last.snippet || '',
    last_message_at,
    labels_json: JSON.stringify([...labels]),
    unread,
    message_count: sorted.length,
    needs_reply,
  };
}

module.exports = {
  decodeBase64Url,
  headerValue,
  parseAddress,
  parseAddressList,
  extractBodies,
  sanitizeHtml,
  parseMessage,
  summarizeThread,
};
