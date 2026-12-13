import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

function parsePositiveInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

function parseTrustProxy(value) {
  if (value === undefined || value === null || value === '') return 1;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true') return true;
  const numeric = Number.parseInt(normalized, 10);
  if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  return value;
}

function parseCorsOrigin(value) {
  if (!value || value.trim() === '') return false;
  const trimmed = value.trim();
  if (trimmed === '*') return '*';
  return trimmed.split(',').map((origin) => origin.trim()).filter(Boolean);
}

export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const port = parsePositiveInt(env.PORT, 3000, { min: 1, max: 65535 });
  const host = env.HOST || '0.0.0.0';

  // HMAC pepper used to hash API keys. In production, set API_KEY_HASH_SECRET
  // to a stable 32+ byte secret so stored key hashes remain valid across restarts.
  const apiKeyHashSecret = env.API_KEY_HASH_SECRET || '';
  const ephemeralHashSecret = apiKeyHashSecret || crypto.randomBytes(32).toString('hex');

  const maxFileSizeMb = parsePositiveInt(env.MAX_FILE_SIZE_MB, 15, { min: 1, max: 50 });
  const maxBatchFiles = parsePositiveInt(env.MAX_BATCH_FILES, 10, { min: 1, max: 25 });
  const maxImagePixels = parsePositiveInt(env.MAX_IMAGE_PIXELS, 40_000_000, {
    min: 1_000_000,
    max: 100_000_000
  });

  const tempDir = env.TEMP_DIR
    ? path.resolve(env.TEMP_DIR)
    : path.join(os.tmpdir(), 'gwr-api-tmp');

  const apiKeysFile = env.API_KEYS_FILE
    ? path.resolve(env.API_KEYS_FILE)
    : path.resolve(process.cwd(), 'data', 'api-keys.json');

  return Object.freeze({
    nodeEnv,
    isProduction: nodeEnv === 'production',
    port,
    host,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    corsOrigin: parseCorsOrigin(env.CORS_ORIGIN),
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),

    // Secrets (never hardcoded)
    apiKeyHashSecret: ephemeralHashSecret,
    hasPersistentHashSecret: Boolean(apiKeyHashSecret),
    adminApiSecret: env.ADMIN_API_SECRET || '',

    // Storage & temp
    apiKeysFile,
    tempDir,

    // Upload & processing limits
    maxFileSizeMb,
    maxFileSizeBytes: maxFileSizeMb * 1024 * 1024,
    maxBatchFiles,
    maxImagePixels,
    maxConcurrentJobs: parsePositiveInt(env.MAX_CONCURRENT_JOBS, 4, { min: 1, max: 32 }),

    // Rate limiting & per-key quotas
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, { min: 1_000 }),
    rateLimitMax: parsePositiveInt(env.RATE_LIMIT_MAX, 60, { min: 1 }),
    defaultKeyRateLimitPerMin: parsePositiveInt(env.DEFAULT_KEY_RATE_LIMIT_PER_MIN, 30, { min: 1 }),
    defaultKeyDailyLimit: parsePositiveInt(env.DEFAULT_KEY_DAILY_LIMIT, 1000, { min: 1 }),

    // Result download links (for JSON & batch endpoints)
    resultTtlSeconds: parsePositiveInt(env.RESULT_TTL_SECONDS, 600, { min: 30, max: 3600 }),
    maxStoredResults: parsePositiveInt(env.MAX_STORED_RESULTS, 200, { min: 10, max: 5000 }),

    // Supported formats
    supportedMimeTypes: Object.freeze(['image/png', 'image/jpeg', 'image/webp'])
  });
}
