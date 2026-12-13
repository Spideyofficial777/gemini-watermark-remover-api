import crypto from 'node:crypto';
import path from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';

export const API_KEY_PREFIX = 'gwr_live_';

function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function generateRawApiKey() {
  const secret = crypto.randomBytes(32).toString('base64url');
  return `${API_KEY_PREFIX}${secret}`;
}

function buildKeyHint(rawKey) {
  return `${rawKey.slice(0, API_KEY_PREFIX.length + 4)}...${rawKey.slice(-4)}`;
}

function timingSafeHexEqual(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class ApiKeyStore {
  constructor({ filePath, hashSecret, defaultRateLimitPerMin = 30, defaultDailyLimit = 1000 }) {
    if (!filePath) throw new Error('ApiKeyStore requires filePath');
    if (!hashSecret) throw new Error('ApiKeyStore requires hashSecret');

    this.filePath = filePath;
    this.hashSecret = hashSecret;
    this.defaultRateLimitPerMin = defaultRateLimitPerMin;
    this.defaultDailyLimit = defaultDailyLimit;

    this.records = [];
    this.minuteWindows = new Map(); // keyId -> { windowStartMs, count }
    this.writeQueue = Promise.resolve();
    this.initialized = false;
  }

  hashKey(rawKey) {
    return crypto
      .createHmac('sha256', this.hashSecret)
      .update(rawKey)
      .digest('hex');
  }

  async init() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const content = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(content);
      this.records = Array.isArray(parsed.keys) ? parsed.keys : [];
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        this.records = [];
        await this.persist();
      } else {
        throw new Error(`Failed to load API key store: ${error.message}`);
      }
    }
    this.initialized = true;
  }

  async persist() {
    const payload = JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        keys: this.records
      },
      null,
      2
    );

    const doWrite = async () => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const tempPath = `${this.filePath}.${crypto.randomUUID()}.tmp`;
      await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPath, this.filePath);
    };

    this.writeQueue = this.writeQueue.then(doWrite, doWrite);
    await this.writeQueue;
  }

  sanitizeRecord(record) {
    return {
      id: record.id,
      name: record.name,
      keyHint: record.keyHint,
      status: record.status,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      revokedAt: record.revokedAt,
      lastUsedAt: record.lastUsedAt,
      limits: {
        rateLimitPerMinute: record.limits.rateLimitPerMinute,
        dailyLimit: record.limits.dailyLimit
      },
      usage: {
        totalRequests: record.usage.totalRequests,
        dailyDate: record.usage.dailyDate,
        dailyRequests: record.usage.dailyRequests
      }
    };
  }

  async createKey({ name, rateLimitPerMinute, dailyLimit } = {}) {
    const cleanName = String(name || 'default-client').trim().slice(0, 80);
    if (!cleanName) {
      throw new Error('API key name is required');
    }

    const rawKey = generateRawApiKey();
    const now = new Date().toISOString();
    const record = {
      id: `key_${crypto.randomBytes(12).toString('hex')}`,
      name: cleanName,
      keyHash: this.hashKey(rawKey),
      keyHint: buildKeyHint(rawKey),
      status: 'active',
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
      lastUsedAt: null,
      limits: {
        rateLimitPerMinute: Number.isInteger(rateLimitPerMinute) && rateLimitPerMinute > 0
          ? rateLimitPerMinute
          : this.defaultRateLimitPerMin,
        dailyLimit: Number.isInteger(dailyLimit) && dailyLimit > 0
          ? dailyLimit
          : this.defaultDailyLimit
      },
      usage: {
        totalRequests: 0,
        dailyDate: utcDayKey(),
        dailyRequests: 0
      }
    };

    this.records.push(record);
    await this.persist();

    // Raw key is returned once and never stored.
    return {
      apiKey: rawKey,
      record: this.sanitizeRecord(record)
    };
  }

  listKeys() {
    return this.records.map((record) => this.sanitizeRecord(record));
  }

  getKeyById(id) {
    const record = this.records.find((item) => item.id === id);
    return record ? this.sanitizeRecord(record) : null;
  }

  async revokeKey(id) {
    const record = this.records.find((item) => item.id === id);
    if (!record) return null;

    const now = new Date().toISOString();
    record.status = 'revoked';
    record.revokedAt = now;
    record.updatedAt = now;
    this.minuteWindows.delete(record.id);
    await this.persist();
    return this.sanitizeRecord(record);
  }

  async regenerateKey(id) {
    const record = this.records.find((item) => item.id === id);
    if (!record) return null;

    const rawKey = generateRawApiKey();
    const now = new Date().toISOString();
    record.keyHash = this.hashKey(rawKey);
    record.keyHint = buildKeyHint(rawKey);
    record.status = 'active';
    record.revokedAt = null;
    record.updatedAt = now;
    this.minuteWindows.delete(record.id);
    await this.persist();

    return {
      apiKey: rawKey,
      record: this.sanitizeRecord(record)
    };
  }

  async authenticate(rawKey, { consumeQuota = true } = {}) {
    if (typeof rawKey !== 'string' || !rawKey.startsWith(API_KEY_PREFIX) || rawKey.length < 32) {
      return { ok: false, statusCode: 401, code: 'INVALID_API_KEY', message: 'Invalid API key.' };
    }

    const candidateHash = this.hashKey(rawKey);
    let matched = null;
    for (const record of this.records) {
      if (timingSafeHexEqual(candidateHash, record.keyHash)) {
        matched = record;
      }
    }

    if (!matched) {
      return { ok: false, statusCode: 401, code: 'INVALID_API_KEY', message: 'Invalid API key.' };
    }

    if (matched.status !== 'active') {
      return {
        ok: false,
        statusCode: 403,
        code: 'API_KEY_REVOKED',
        message: 'This API key has been revoked.'
      };
    }

    if (consumeQuota) {
      const nowMs = Date.now();
      const today = utcDayKey(new Date(nowMs));

      if (matched.usage.dailyDate !== today) {
        matched.usage.dailyDate = today;
        matched.usage.dailyRequests = 0;
      }

      if (matched.usage.dailyRequests >= matched.limits.dailyLimit) {
        return {
          ok: false,
          statusCode: 429,
          code: 'DAILY_QUOTA_EXCEEDED',
          message: 'Daily request limit exceeded for this API key.'
        };
      }

      const windowEntry = this.minuteWindows.get(matched.id);
      if (!windowEntry || nowMs - windowEntry.windowStartMs >= 60_000) {
        this.minuteWindows.set(matched.id, { windowStartMs: nowMs, count: 1 });
      } else {
        if (windowEntry.count >= matched.limits.rateLimitPerMinute) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((60_000 - (nowMs - windowEntry.windowStartMs)) / 1000)
          );
          return {
            ok: false,
            statusCode: 429,
            code: 'KEY_RATE_LIMIT_EXCEEDED',
            message: 'Per-minute request limit exceeded for this API key.',
            retryAfterSeconds
          };
        }
        windowEntry.count += 1;
      }

      matched.usage.totalRequests += 1;
      matched.usage.dailyRequests += 1;
      matched.lastUsedAt = new Date(nowMs).toISOString();
      matched.updatedAt = matched.lastUsedAt;
      await this.persist();
    }

    return {
      ok: true,
      key: this.sanitizeRecord(matched)
    };
  }

  getStats() {
    const activeCount = this.records.filter((k) => k.status === 'active').length;
    const revokedCount = this.records.filter((k) => k.status === 'revoked').length;
    return {
      totalKeys: this.records.length,
      activeKeys: activeCount,
      revokedKeys: revokedCount
    };
  }
}
