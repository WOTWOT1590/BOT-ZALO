require('dotenv').config();

const isProd = process.env.NODE_ENV === 'production';

function getEnv(name, fallback = '') {
  const val = process.env[name];
  return val !== undefined && val !== '' ? val : fallback;
}

const config = {
  port: parseInt(getEnv('PORT', '3000'), 10),
  nodeEnv: getEnv('NODE_ENV', 'development'),
  isProd,
  baseUrl: getEnv('BASE_URL', ''),
  databaseUrl: getEnv('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/zalo_bot_manager'),
  databaseSsl: getEnv('DATABASE_SSL', isProd ? 'true' : 'false') === 'true',
  sessionSecret: getEnv('SESSION_SECRET', 'dev-insecure-session-secret-change-me'),
  encryptionKey: getEnv('ENCRYPTION_KEY', 'dev-insecure-encryption-key-32ch'),
  adminUsername: getEnv('ADMIN_USERNAME', 'admin'),
  adminPassword: getEnv('ADMIN_PASSWORD', 'admin123'),
  vmDefaultTimeoutMs: parseInt(getEnv('VM_DEFAULT_TIMEOUT_MS', '3000'), 10),
  vmMaxTimeoutMs: parseInt(getEnv('VM_MAX_TIMEOUT_MS', '10000'), 10),
};

module.exports = config;
