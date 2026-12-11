// Super_admin notifications for onboarding-side alerts (mailbox unhealthy,
// repeated send failures, etc.).
// - Email via gmail.sendCompose when the mailbox is still usable
// - Slack POST to SLACK_ONBOARDING_URL if set (never fails loudly)
// - Always records to activity_log as a durable fallback

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { db } = require('../db');

const USERS_FILE = path.join(__dirname, '..', '..', '..', 'users.json');

function listSuperAdminEmails() {
  try {
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return Object.entries(users)
      .filter(([_, u]) => {
        const roles = [u.role, ...(u.additionalRoles || [])].filter(Boolean);
        return roles.includes('super_admin');
      })
      .map(([email]) => email);
  } catch (_) { return []; }
}

async function postToSlack(message) {
  const url = process.env.SLACK_ONBOARDING_URL;
  if (!url) return { skipped: true, reason: 'SLACK_ONBOARDING_URL not set' };
  try {
    await axios.post(url, { text: message }, { timeout: 10_000 });
    return { ok: true };
  } catch (error) {
    console.error('[notifications] Slack post failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function notifySuperAdmins({ subject, body, slack, gmail }) {
  // Record to activity_log first (never fails even if sends fail)
  try {
    db.prepare(`
      INSERT INTO activity_log (user, action, target_type, target_id, payload_json)
      VALUES ('system', 'super_admin_notified', 'onboarding', 'alert', ?)
    `).run(JSON.stringify({ subject, body }));
  } catch (_) { /* best-effort */ }

  // Slack: fire-and-forget
  if (slack) void postToSlack(slack);

  // Email: only if gmail is still healthy (else we'd just infinite-loop if the
  // alert is "mailbox unhealthy")
  if (gmail) {
    const status = gmail.getConnectionStatus();
    if (status.connected && status.healthy !== false) {
      const emails = listSuperAdminEmails();
      for (const email of emails) {
        try {
          await gmail.sendCompose({
            to: email,
            subject,
            body,
            sentByUser: 'system@onboarding',
          });
        } catch (error) {
          console.error(`[notifications] sendCompose to ${email} failed:`, error.message);
        }
      }
    }
  }
}

module.exports = { notifySuperAdmins, listSuperAdminEmails, postToSlack };
