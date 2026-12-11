// SMS wrapper for Onboarding reminders + follow-ups.
// Uses the same EZTexting API that the main app's /api/eztexting/send route
// uses — same credentials, no new vendor setup.

const axios = require('axios');

function isConfigured() {
  return Boolean(process.env.EZTEXTING_USERNAME && process.env.EZTEXTING_PASSWORD);
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

async function sendSms({ phone, message }) {
  if (!isConfigured()) throw new Error('EZTexting not configured');
  const digits = normalizePhone(phone);
  if (!digits) throw new Error(`Invalid phone number: ${phone}`);

  const form = new URLSearchParams();
  form.append('User', process.env.EZTEXTING_USERNAME);
  form.append('Password', process.env.EZTEXTING_PASSWORD);
  form.append('Message', String(message).slice(0, 160));
  form.append('SendingTime', 'now');
  form.append('PhoneNumbers[]', digits);

  const response = await axios.post(
    'https://app.eztexting.com/sending/messages',
    form,
    {
      params: { format: 'json' },
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15_000,
    },
  );
  return { ok: true, result: response.data };
}

module.exports = { isConfigured, normalizePhone, sendSms };
