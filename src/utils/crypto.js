const crypto = require('node:crypto');
const config = require('../config/env');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

/**
 * Derive a deterministic 32-byte AES key from ENCRYPTION_KEY.
 */
function getDerivedKey() {
  return crypto.scryptSync(config.encryptionKey, 'zalo-bot-manager-salt', 32);
}

/**
 * Encrypts a plaintext bot token using AES-256-GCM.
 * Returns empty string if plaintext is empty.
 */
function encryptToken(plaintext) {
  if (!plaintext) return '';
  const key = getDerivedKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted token.
 */
function decryptToken(payload) {
  if (!payload) return '';
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted token format');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const key = getDerivedKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Masks a token for safe display in SSR templates (never exposes full secret).
 */
function maskToken(plaintext) {
  if (!plaintext) return '(chưa cấu hình)';
  if (plaintext.length <= 10) return '••••••••••';
  return `${plaintext.slice(0, 4)}••••••••${plaintext.slice(-4)}`;
}

/**
 * Constant-time string comparison for admin credentials and webhook secrets.
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare against self to avoid leaking length via timing
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

module.exports = {
  encryptToken,
  decryptToken,
  maskToken,
  safeEqual,
};
