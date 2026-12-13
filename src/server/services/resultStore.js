import crypto from 'node:crypto';
import path from 'node:path';
import { mkdir, unlink, writeFile } from 'node:fs/promises';

const TOKEN_REGEX = /^[a-f0-9]{48}$/;

export class ResultStore {
  constructor({ baseDir, ttlSeconds = 600, maxEntries = 200 }) {
    this.resultsDir = path.join(baseDir, 'results');
    this.ttlMs = ttlSeconds * 1000;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.cleanupTimer = null;
  }

  async init() {
    await mkdir(this.resultsDir, { recursive: true });
    this.cleanupTimer = setInterval(() => {
      this.sweepExpired().catch(() => {});
    }, Math.min(60_000, Math.max(10_000, Math.floor(this.ttlMs / 2))));
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  async save({ buffer, mimeType, fileName, ownerKeyId, meta }) {
    if (this.entries.size >= this.maxEntries) {
      await this.sweepExpired();
      if (this.entries.size >= this.maxEntries) {
        const oldestToken = this.entries.keys().next().value;
        if (oldestToken) {
          await this.remove(oldestToken);
        }
      }
    }

    const token = crypto.randomBytes(24).toString('hex');
    const ext = mimeType === 'image/jpeg' ? '.jpg' : mimeType === 'image/webp' ? '.webp' : '.png';
    const filePath = path.join(this.resultsDir, `${token}${ext}`);
    const expiresAtMs = Date.now() + this.ttlMs;

    await writeFile(filePath, buffer, { mode: 0o600 });

    const entry = {
      token,
      filePath,
      mimeType,
      fileName: fileName || `processed${ext}`,
      ownerKeyId,
      sizeBytes: buffer.length,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      meta
    };

    this.entries.set(token, entry);
    return entry;
  }

  get(token, ownerKeyId) {
    if (typeof token !== 'string' || !TOKEN_REGEX.test(token)) {
      return null;
    }
    const entry = this.entries.get(token);
    if (!entry) return null;

    if (Date.now() > entry.expiresAtMs) {
      this.remove(token).catch(() => {});
      return null;
    }

    if (entry.ownerKeyId !== ownerKeyId) {
      return null;
    }

    return entry;
  }

  async remove(token) {
    const entry = this.entries.get(token);
    if (!entry) return;
    this.entries.delete(token);
    await unlink(entry.filePath).catch(() => {});
  }

  async sweepExpired() {
    const now = Date.now();
    const expired = [];
    for (const [token, entry] of this.entries.entries()) {
      if (now > entry.expiresAtMs) {
        expired.push(token);
      }
    }
    await Promise.all(expired.map((token) => this.remove(token)));
  }

  async close() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    const tokens = Array.from(this.entries.keys());
    await Promise.all(tokens.map((token) => this.remove(token)));
  }

  getStats() {
    return {
      storedResults: this.entries.size,
      ttlSeconds: Math.round(this.ttlMs / 1000)
    };
  }
}
