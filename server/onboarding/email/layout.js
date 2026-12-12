// Branded MJML layout for Onboarding emails. Every transactional template
// composes one of these layouts and the render function below compiles to
// bulletproof inline HTML + a plain-text alternative part.

const mjml = require('mjml');

const COLORS = {
  navy:   '#0B2545',
  gold:   '#C9A227',
  mint:   '#E8F7F2',
  cream:  '#FFF8E6',
  goldLight: '#F0DDA4',
  redLight:  '#FDECEC',
  grayPanel: '#F4F5F7',
  grayBorder:'#E3E6EB',
  textMuted: '#55606E',
  white:  '#FFFFFF',
};

const FONT_STACK = 'Arial, Helvetica, sans-serif';

function env(name, fallback) {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : fallback;
}

function logoUrl()        { return env('ONBOARDING_LOGO_URL',        'https://ops.answeringlegal.com/assets/onboarding-logo.png'); }
function companyAddress() { return env('ONBOARDING_COMPANY_ADDRESS', '701 Northpoint Pkwy Ste. 322, West Palm Beach, FL 33407'); }

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ─── Block helpers: compose MJML for each approved design block ─────────────

function header() {
  return `
    <mj-section background-color="${COLORS.white}" padding="22px 24px">
      <mj-column vertical-align="middle">
        <mj-image src="${logoUrl()}" alt="Ring Savvy, Inc. · Answering Legal"
          width="72px" height="72px" align="left" padding="0" />
      </mj-column>
      <mj-column vertical-align="middle">
        <mj-text align="right" font-family="${FONT_STACK}" font-size="11px"
          font-weight="700" letter-spacing="2px" color="${COLORS.gold}"
          text-transform="uppercase" padding="0">
          always on.
        </mj-text>
      </mj-column>
    </mj-section>
  `;
}

function hero(eyebrow, headline) {
  return `
    <mj-section background-color="${COLORS.navy}" padding="36px 32px 32px"
      border-bottom="4px solid ${COLORS.gold}">
      <mj-column>
        <mj-text align="left" font-family="${FONT_STACK}" font-size="12px"
          font-weight="700" letter-spacing="2px" color="${COLORS.gold}"
          text-transform="uppercase" padding="0 0 14px">
          ${esc(eyebrow)}
        </mj-text>
        <mj-text align="left" font-family="${FONT_STACK}" font-size="32px"
          font-weight="800" color="${COLORS.white}" line-height="1.18" padding="0">
          ${esc(headline)}
        </mj-text>
      </mj-column>
    </mj-section>
  `;
}

function greeting(firstName, introHtml) {
  return `
    <mj-section background-color="${COLORS.white}" padding="32px 32px 10px">
      <mj-column>
        <mj-text font-family="${FONT_STACK}" font-size="18px" font-weight="700"
          color="${COLORS.navy}" padding="0 0 10px">
          Hello ${esc(firstName) || 'there'},
        </mj-text>
        <mj-text font-family="${FONT_STACK}" font-size="16px" color="${COLORS.navy}"
          line-height="1.6" padding="0">
          ${introHtml || ''}
        </mj-text>
      </mj-column>
    </mj-section>
  `;
}

function paragraph(html) {
  return `
    <mj-section background-color="${COLORS.white}" padding="6px 32px">
      <mj-column>
        <mj-text font-family="${FONT_STACK}" font-size="16px" color="${COLORS.navy}"
          line-height="1.6" padding="0">
          ${html}
        </mj-text>
      </mj-column>
    </mj-section>
  `;
}

// Details card: array of { icon (unicode/text), label, value } rows
function detailsCard(title, rows) {
  const rowHtml = rows.map((r, i) => `
    <tr>
      <td style="padding:14px 10px;border-top:${i === 0 ? '0' : `1px solid ${COLORS.grayBorder}`};width:52px;vertical-align:middle;">
        <div style="width:40px;height:40px;background:${COLORS.mint};border-radius:6px;display:inline-block;text-align:center;line-height:40px;font:600 18px ${FONT_STACK};color:${COLORS.navy};">${r.icon || '•'}</div>
      </td>
      <td style="padding:14px 10px;border-top:${i === 0 ? '0' : `1px solid ${COLORS.grayBorder}`};vertical-align:middle;">
        <div style="font:700 10px ${FONT_STACK};letter-spacing:1.5px;text-transform:uppercase;color:${COLORS.textMuted};margin-bottom:3px;">${esc(r.label)}</div>
        <div style="font:700 17px ${FONT_STACK};color:${COLORS.navy};line-height:1.3;">${esc(r.value) || '—'}</div>
      </td>
    </tr>
  `).join('');
  return `
    <mj-section background-color="${COLORS.white}" padding="10px 32px">
      <mj-column>
        ${title ? `<mj-text font-family="${FONT_STACK}" font-size="13px" font-weight="700" color="${COLORS.navy}" text-transform="uppercase" letter-spacing="1px" padding="0 0 10px">${esc(title)}</mj-text>` : ''}
        <mj-raw>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
            style="border:1px solid ${COLORS.grayBorder};border-radius:10px;background:${COLORS.white};overflow:hidden;">
            ${rowHtml}
          </table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

// Gold callout box: required actions / important info
function goldCallout(heading, bodyHtml) {
  return `
    <mj-section background-color="${COLORS.white}" padding="14px 32px">
      <mj-column>
        <mj-raw>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
            style="background:${COLORS.cream};border:1px solid ${COLORS.goldLight};border-radius:10px;">
            <tr><td style="padding:16px 18px;">
              ${heading ? `<div style="font:700 12px ${FONT_STACK};letter-spacing:2px;text-transform:uppercase;color:${COLORS.gold};margin-bottom:6px;">${esc(heading)}</div>` : ''}
              <div style="font:400 15px/${1.55} ${FONT_STACK};color:${COLORS.navy};">${bodyHtml}</div>
            </td></tr>
          </table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

function redCallout(heading, bodyHtml) {
  return `
    <mj-section background-color="${COLORS.white}" padding="14px 32px">
      <mj-column>
        <mj-raw>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
            style="background:${COLORS.redLight};border:1px solid #F5BEBE;border-radius:10px;">
            <tr><td style="padding:16px 18px;">
              ${heading ? `<div style="font:700 12px ${FONT_STACK};letter-spacing:2px;text-transform:uppercase;color:#B42318;margin-bottom:6px;">${esc(heading)}</div>` : ''}
              <div style="font:400 15px/${1.55} ${FONT_STACK};color:${COLORS.navy};">${bodyHtml}</div>
            </td></tr>
          </table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

// Primary button (gold full-width, navy bold text)
function primaryButton({ text, href, calendarGoogle, calendarIcs }) {
  return `
    <mj-section background-color="${COLORS.white}" padding="18px 32px 6px">
      <mj-column>
        <mj-button background-color="${COLORS.gold}" color="${COLORS.navy}"
          font-family="${FONT_STACK}" font-size="17px" font-weight="800"
          border-radius="8px" padding="0" inner-padding="16px 20px"
          href="${esc(href)}" width="100%">
          ${esc(text)}
        </mj-button>
        <mj-text font-family="${FONT_STACK}" font-size="11px" color="${COLORS.textMuted}"
          align="center" padding="8px 0 0" line-height="1.5">
          Link: <a href="${esc(href)}" style="color:${COLORS.textMuted};text-decoration:underline;">${esc(href)}</a>
        </mj-text>
        ${(calendarGoogle || calendarIcs) ? `
        <mj-text font-family="${FONT_STACK}" font-size="12px" align="center" padding="10px 0 0">
          ${calendarGoogle ? `<a href="${esc(calendarGoogle)}" style="color:${COLORS.navy};text-decoration:underline;margin:0 8px;">Add to Google Calendar</a>` : ''}
          ${calendarIcs    ? `<a href="${esc(calendarIcs)}"    style="color:${COLORS.navy};text-decoration:underline;margin:0 8px;">Add to Outlook / Apple (.ics)</a>` : ''}
        </mj-text>` : ''}
      </mj-column>
    </mj-section>
  `;
}

function outlineButton({ text, href }) {
  return `
    <mj-section background-color="${COLORS.white}" padding="10px 32px">
      <mj-column>
        <mj-button background-color="${COLORS.white}" color="${COLORS.navy}"
          border="2px solid ${COLORS.navy}" font-family="${FONT_STACK}"
          font-size="15px" font-weight="700" border-radius="8px"
          inner-padding="12px 20px" href="${esc(href)}">
          ${esc(text)}
        </mj-button>
      </mj-column>
    </mj-section>
  `;
}

// Gray checklist panel with mint check icons
function checklist(heading, items) {
  const rows = items.map(i => `
    <tr>
      <td style="width:32px;padding:6px 0;vertical-align:top;">
        <div style="width:22px;height:22px;background:${COLORS.mint};border-radius:50%;text-align:center;line-height:22px;color:${COLORS.navy};font:700 13px ${FONT_STACK};">✓</div>
      </td>
      <td style="padding:6px 0 6px 10px;vertical-align:top;font:400 15px/${1.55} ${FONT_STACK};color:${COLORS.navy};">${i}</td>
    </tr>
  `).join('');
  return `
    <mj-section background-color="${COLORS.white}" padding="16px 32px">
      <mj-column>
        <mj-raw>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
            style="background:${COLORS.grayPanel};border-radius:10px;">
            <tr><td style="padding:16px 18px;">
              ${heading ? `<div style="font:700 13px ${FONT_STACK};color:${COLORS.navy};margin-bottom:8px;">${esc(heading)}</div>` : ''}
              <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rows}</table>
            </td></tr>
          </table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

function numberedSteps(heading, steps) {
  const rows = steps.map((s, i) => `
    <tr>
      <td style="width:36px;padding:8px 0;vertical-align:top;">
        <div style="width:26px;height:26px;background:${COLORS.navy};border-radius:50%;text-align:center;line-height:26px;color:${COLORS.white};font:800 13px ${FONT_STACK};">${i + 1}</div>
      </td>
      <td style="padding:8px 0 8px 10px;vertical-align:top;font:400 15px/${1.55} ${FONT_STACK};color:${COLORS.navy};">${s}</td>
    </tr>
  `).join('');
  return `
    <mj-section background-color="${COLORS.white}" padding="10px 32px">
      <mj-column>
        ${heading ? `<mj-text font-family="${FONT_STACK}" font-size="13px" font-weight="700" color="${COLORS.navy}" text-transform="uppercase" letter-spacing="1px" padding="0 0 6px">${esc(heading)}</mj-text>` : ''}
        <mj-raw>
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rows}</table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

// Info card (bordered, bold title + body) — array for multi-card stacks
function cards(heading, items) {
  const rows = items.map(i => `
    <tr><td style="padding:14px 16px;border:1px solid ${COLORS.grayBorder};border-radius:10px;">
      <div style="font:700 14px ${FONT_STACK};color:${COLORS.navy};margin-bottom:4px;">${esc(i.title)}</div>
      <div style="font:400 14px/${1.55} ${FONT_STACK};color:${COLORS.navy};">${i.body}</div>
    </td></tr>
    <tr><td style="height:10px;line-height:10px;font-size:0;">&nbsp;</td></tr>
  `).join('');
  return `
    <mj-section background-color="${COLORS.white}" padding="10px 32px">
      <mj-column>
        ${heading ? `<mj-text font-family="${FONT_STACK}" font-size="13px" font-weight="700" color="${COLORS.navy}" text-transform="uppercase" letter-spacing="1px" padding="0 0 8px">${esc(heading)}</mj-text>` : ''}
        <mj-raw>
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rows}</table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

// Striped QC-shifts table (navy header row, alternating row backgrounds)
function qcShiftsTable(heading, shifts) {
  const rows = shifts.map((s, i) => `
    <tr style="background:${i % 2 === 0 ? COLORS.white : COLORS.grayPanel};">
      <td style="padding:12px 14px;border-bottom:1px solid ${COLORS.grayBorder};font:700 14px ${FONT_STACK};color:${COLORS.navy};">${esc(s.num || i + 1)}</td>
      <td style="padding:12px 14px;border-bottom:1px solid ${COLORS.grayBorder};font:400 14px ${FONT_STACK};color:${COLORS.navy};">${esc(s.date)}</td>
      <td style="padding:12px 14px;border-bottom:1px solid ${COLORS.grayBorder};font:400 14px ${FONT_STACK};color:${COLORS.navy};">${esc(s.time)}</td>
    </tr>
  `).join('');
  return `
    <mj-section background-color="${COLORS.white}" padding="10px 32px">
      <mj-column>
        ${heading ? `<mj-text font-family="${FONT_STACK}" font-size="13px" font-weight="700" color="${COLORS.navy}" text-transform="uppercase" letter-spacing="1px" padding="0 0 6px">${esc(heading)}</mj-text>` : ''}
        <mj-raw>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
            style="border:1px solid ${COLORS.grayBorder};border-radius:10px;overflow:hidden;">
            <thead>
              <tr style="background:${COLORS.navy};">
                <th align="left" style="padding:10px 14px;font:700 11px ${FONT_STACK};letter-spacing:1.5px;text-transform:uppercase;color:${COLORS.gold};width:60px;">Shift</th>
                <th align="left" style="padding:10px 14px;font:700 11px ${FONT_STACK};letter-spacing:1.5px;text-transform:uppercase;color:${COLORS.gold};">Date</th>
                <th align="left" style="padding:10px 14px;font:700 11px ${FONT_STACK};letter-spacing:1.5px;text-transform:uppercase;color:${COLORS.gold};">Time</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </mj-raw>
      </mj-column>
    </mj-section>
  `;
}

function signature(senderName, senderTitle) {
  return `
    <mj-section background-color="${COLORS.white}" padding="24px 32px 10px">
      <mj-column>
        <mj-text font-family="${FONT_STACK}" font-size="16px" color="${COLORS.navy}" padding="0 0 6px">
          Thank you,
        </mj-text>
        <mj-text font-family="${FONT_STACK}" font-size="16px" font-weight="700" color="${COLORS.navy}" padding="0">
          ${esc(senderName) || 'The Onboarding Team'}
        </mj-text>
        <mj-text font-family="${FONT_STACK}" font-size="13px" color="${COLORS.textMuted}" padding="2px 0 0">
          ${senderTitle ? `${esc(senderTitle)} · ` : ''}Ring Savvy Inc. | Answering Legal
        </mj-text>
      </mj-column>
    </mj-section>
  `;
}

function footer() {
  return `
    <mj-section background-color="${COLORS.grayPanel}" padding="20px 32px">
      <mj-column>
        <mj-text font-family="${FONT_STACK}" font-size="12px" color="${COLORS.textMuted}"
          line-height="1.55" align="center" padding="0">
          Questions? Reply to this email — it reaches our whole onboarding team.
        </mj-text>
        <mj-text font-family="${FONT_STACK}" font-size="11px" color="${COLORS.textMuted}"
          line-height="1.55" align="center" padding="8px 0 0">
          Ring Savvy Inc. | Answering Legal · ${esc(companyAddress())} · always on.
        </mj-text>
      </mj-column>
    </mj-section>
  `;
}

// ─── Compile ────────────────────────────────────────────────────────────────

function wrap(bodySections) {
  return `
    <mjml>
      <mj-head>
        <mj-preview>${''}</mj-preview>
        <mj-attributes>
          <mj-all font-family="${FONT_STACK}" />
          <mj-body background-color="${COLORS.grayPanel}" width="600px" />
        </mj-attributes>
        <mj-style inline="inline">
          a { color: ${COLORS.navy}; }
          @media (prefers-color-scheme: dark) {
            body, .mj-outlook-group-fix, .mj-column-per-100 { background:${COLORS.grayPanel} !important; }
          }
        </mj-style>
      </mj-head>
      <mj-body background-color="${COLORS.grayPanel}">
        ${header()}
        ${bodySections.join('\n')}
        ${footer()}
      </mj-body>
    </mjml>
  `;
}

async function renderEmail(sections) {
  const source = wrap(sections);
  const result = await mjml(source, { validationLevel: 'soft', minify: false });
  return { html: result.html || '', errors: result.errors || [] };
}

// Build a plain-text alternative from a sections manifest
function renderPlainText({ eyebrow, headline, greetingTo, intro, details, lists, buttons, closing, signatureName }) {
  const lines = [];
  if (eyebrow)  lines.push(eyebrow.toUpperCase());
  if (headline) lines.push(headline, '');
  if (greetingTo) lines.push(`Hello ${greetingTo},`, '');
  if (intro) lines.push(intro, '');
  if (details && details.length) {
    for (const d of details) lines.push(`${d.label}: ${d.value}`);
    lines.push('');
  }
  for (const { heading, items } of (lists || [])) {
    if (heading) lines.push(heading);
    for (const it of items) lines.push(`• ${String(it).replace(/<[^>]+>/g, '')}`);
    lines.push('');
  }
  for (const b of (buttons || [])) lines.push(`${b.text}: ${b.href}`);
  if (closing) lines.push('', closing);
  lines.push('', 'Thank you,', signatureName || 'The Onboarding Team', 'Ring Savvy Inc. | Answering Legal');
  return lines.join('\n');
}

module.exports = {
  COLORS, FONT_STACK, esc,
  logoUrl, companyAddress,
  // Blocks
  header, hero, greeting, paragraph,
  detailsCard, goldCallout, redCallout,
  primaryButton, outlineButton,
  checklist, numberedSteps, cards, qcShiftsTable,
  signature, footer,
  // Render
  renderEmail, renderPlainText,
};
