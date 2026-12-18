// Ornament Contest — code email sender.
//
// Mode is controlled by ORNAMENT_CONTEST_REQUIRE_CODE:
//   "1" / "true" / "gmail"  → try to send via existing onboarding Gmail connection
//   anything else (default) → fallback mode, no code required, ballots auto-confirmed
//
// The onboarding Gmail connection is tied to recruiting@answeringlegal.com; if
// it isn't configured we silently fall back so the contest still works.

const gmailService = require('../onboarding/services/gmail');

function codeModeEnabled() {
  const raw = String(process.env.ORNAMENT_CONTEST_REQUIRE_CODE || '').toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'gmail' || raw === 'yes';
}

function mailerAvailable() {
  if (!codeModeEnabled()) return false;
  try { return gmailService.isConfigured(); } catch { return false; }
}

async function sendVerificationCode({ to, name, code }) {
  if (!mailerAvailable()) throw new Error('mailer-not-available');
  const subject = `Your Ornament Contest code: ${code}`;
  const greeting = name ? `Hi ${name.split(/\s+/)[0]},` : 'Hi there,';
  const plain = [
    greeting,
    '',
    `Your Ornament Contest verification code is: ${code}`,
    '',
    'Enter it on the voting page to confirm your ballot. The code expires in 15 minutes.',
    '',
    `If you didn't request this, you can ignore this email.`,
    '',
    '— A Savvy Winter Luncheon',
  ].join('\n');
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;background:#13305C;padding:32px;color:#FFF8EC">
      <div style="max-width:480px;margin:0 auto;background:#FFF8EC;color:#13305C;border-radius:22px;padding:28px;box-shadow:0 10px 0 #0A1C38">
        <div style="text-align:center;font-size:12px;letter-spacing:.14em;color:#C2353A;font-weight:700">A SAVVY WINTER LUNCHEON</div>
        <h1 style="text-align:center;margin:12px 0 4px;font-size:28px;color:#13305C">Your voting code</h1>
        <p style="text-align:center;margin:0 0 20px;color:#13305C;opacity:.8">${greeting}</p>
        <div style="text-align:center;margin:16px 0 20px">
          <span style="display:inline-block;font-family:'Courier New',monospace;font-size:34px;letter-spacing:.3em;background:#FFC83D;color:#13305C;padding:14px 22px;border-radius:14px;font-weight:700">${code}</span>
        </div>
        <p style="margin:0 0 6px;text-align:center">Enter this on the voting page to confirm your ballot.</p>
        <p style="margin:0;text-align:center;font-size:12px;opacity:.7">The code expires in 15 minutes. If you didn't request this, ignore this email.</p>
      </div>
    </div>`.trim();

  await gmailService.sendCompose({
    to,
    subject,
    body: plain,
    html,
    plainBody: plain,
    sentByUser: null,
  });
}

module.exports = { codeModeEnabled, mailerAvailable, sendVerificationCode };
