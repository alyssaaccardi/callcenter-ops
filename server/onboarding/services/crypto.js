// AES-256-GCM encryption for refresh tokens at rest.
// Key comes from ONBOARDING_TOKEN_ENCRYPTION_KEY (64 hex chars = 32 bytes).
// Fails loud at module load if misconfigured, so we never silently store tokens
// in plaintext.

const crypto = require('crypto');

const ALGO = 'aes-256-gcm';
const KEY_HEX = process.env.ONBOARDING_TOKEN_ENCRYPTION_KEY || '';
let key = null;

function getKey() {
  if (key) return key;
  if (!/^[0-9a-fA-F]{64}$/.test(KEY_HEX)) {
    throw new Error(
      'ONBOARDING_TOKEN_ENCRYPTION_KEY must be 64 hex chars. Generate one with: openssl rand -hex 32',
    );
  }
  key = Buffer.from(KEY_HEX, 'hex');
  return key;
}

function isConfigured() {
  return /^[0-9a-fA-F]{64}$/.test(KEY_HEX);
}

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    cipher: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  };
}

function decrypt({ cipher: cipherB64, iv: ivB64, tag: tagB64 }) {
  const decipher = crypto.createDecipheriv(ALGO, getKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(cipherB64, 'base64')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

module.exports = { encrypt, decrypt, isConfigured };
