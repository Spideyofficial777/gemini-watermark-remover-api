import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { startServer } from '../../src/server/index.js';

async function createCleanPngBuffer() {
  return sharp({
    create: {
      width: 256,
      height: 256,
      channels: 4,
      background: { r: 42, g: 110, b: 185, alpha: 1 }
    }
  })
    .png()
    .toBuffer();
}

function getAuthorizedSampleBuffer() {
  // Load authorized sample image directly from the cloned repository HEAD
  return execFileSync('git', ['show', 'HEAD:src/assets/samples/1-1.png'], {
    maxBuffer: 25 * 1024 * 1024
  });
}

test('Gemini Watermark Remover REST API end-to-end suite', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'gwr-api-e2e-'));
  const apiKeysFile = path.join(workDir, 'api-keys.json');
  const tempDir = path.join(workDir, 'tmp');
  const adminSecret = crypto.randomBytes(24).toString('hex');
  const hashSecret = crypto.randomBytes(32).toString('hex');

  const runtime = await startServer({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEYS_FILE: apiKeysFile,
    TEMP_DIR: tempDir,
    API_KEY_HASH_SECRET: hashSecret,
    ADMIN_API_SECRET: adminSecret,
    RATE_LIMIT_MAX: '200',
    DEFAULT_KEY_RATE_LIMIT_PER_MIN: '50',
    DEFAULT_KEY_DAILY_LIMIT: '500',
    RESULT_TTL_SECONDS: '120'
  });

  const { port } = runtime.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await runtime.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  const sampleBuffer = getAuthorizedSampleBuffer();
  const cleanBuffer = await createCleanPngBuffer();

  let primaryKey = '';
  let primaryKeyId = '';
  let secondaryKey = '';

  await t.test('GET /, /health, and /api/v1/status respond with expected metadata', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const rootJson = await rootRes.json();
    assert.equal(rootJson.service, 'Gemini Watermark Remover REST API');
    assert.match(rootJson.scope.notSupported, /SynthID/i);

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');

    const statusRes = await fetch(`${baseUrl}/api/v1/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.status, 'operational');
    assert.equal(statusJson.processing.codec, 'sharp');
  });

  await t.test('Admin key lifecycle: create, list (redacted), regenerate, revoke, and never store raw keys', async () => {
    // Reject unauthorized admin attempt
    const unauth = await fetch(`${baseUrl}/api/v1/admin/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'unauthorized' })
    });
    assert.equal(unauth.status, 401);

    // Create primary key
    const createRes = await fetch(`${baseUrl}/api/v1/admin/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': adminSecret
      },
      body: JSON.stringify({ name: 'viralos-studio', rateLimitPerMinute: 30, dailyLimit: 500 })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.apiKey.startsWith('gwr_live_'));
    primaryKey = created.apiKey;
    primaryKeyId = created.key.id;

    // Create secondary key with tight rate limit for quota/isolation tests
    const createSecRes = await fetch(`${baseUrl}/api/v1/admin/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': adminSecret
      },
      body: JSON.stringify({ name: 'secondary-client', rateLimitPerMinute: 2, dailyLimit: 10 })
    });
    assert.equal(createSecRes.status, 201);
    secondaryKey = (await createSecRes.json()).apiKey;

    // Verify raw API key is NEVER persisted on disk
    const rawStoreFile = await readFile(apiKeysFile, 'utf8');
    assert.equal(rawStoreFile.includes(primaryKey), false);
    assert.equal(rawStoreFile.includes(secondaryKey), false);

    // Verify list endpoint never exposes raw keys or hashes
    const listRes = await fetch(`${baseUrl}/api/v1/admin/keys`, {
      headers: { 'X-Admin-Secret': adminSecret }
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.equal(listText.includes(primaryKey), false);
    assert.equal(listText.includes('keyHash'), false);

    // Test regenerate + revoke on a temporary key
    const tempCreate = await fetch(`${baseUrl}/api/v1/admin/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Secret': adminSecret
      },
      body: JSON.stringify({ name: 'temp-key' })
    });
    const tempCreated = await tempCreate.json();
    const oldTempKey = tempCreated.apiKey;
    const tempKeyId = tempCreated.key.id;

    const regenRes = await fetch(`${baseUrl}/api/v1/admin/keys/${tempKeyId}/regenerate`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': adminSecret }
    });
    assert.equal(regenRes.status, 200);
    const regenJson = await regenRes.json();
    assert.notEqual(regenJson.apiKey, oldTempKey);

    // Old key must now fail with 401
    const oldCheck = await fetch(`${baseUrl}/api/v1/remove`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldTempKey}` }
    });
    assert.equal(oldCheck.status, 401);

    // Revoke regenerated key -> must return 403
    const revokeRes = await fetch(`${baseUrl}/api/v1/admin/keys/${tempKeyId}/revoke`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': adminSecret }
    });
    assert.equal(revokeRes.status, 200);

    const revokedCheck = await fetch(`${baseUrl}/api/v1/remove`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regenJson.apiKey}` }
    });
    assert.equal(revokedCheck.status, 403);
    const revokedJson = await revokedCheck.json();
    assert.equal(revokedJson.error.code, 'API_KEY_REVOKED');
  });

  await t.test('POST /api/v1/remove processes authorized Gemini sample image (binary & JSON modes)', async () => {
    // Binary mode (matches required curl example)
    const form = new FormData();
    form.append('image', new Blob([sampleBuffer], { type: 'image/png' }), 'sample-1-1.png');

    const res = await fetch(`${baseUrl}/api/v1/remove`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${primaryKey}` },
      body: form
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-gwr-watermark-detected'), 'true');
    assert.equal(res.headers.get('x-gwr-watermark-removed'), 'true');

    const outputBuf = Buffer.from(await res.arrayBuffer());
    assert.ok(outputBuf.length > 0);
    assert.equal(Buffer.compare(outputBuf, sampleBuffer) !== 0, true);

    const outMeta = await sharp(outputBuf).metadata();
    const inMeta = await sharp(sampleBuffer).metadata();
    assert.equal(outMeta.width, inMeta.width);
    assert.equal(outMeta.height, inMeta.height);

    // JSON mode + authenticated resultUrl download + cross-key isolation
    const jsonForm = new FormData();
    jsonForm.append('image', new Blob([sampleBuffer], { type: 'image/png' }), 'sample-1-1.png');
    const jsonRes = await fetch(`${baseUrl}/api/v1/remove?format=json`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${primaryKey}` },
      body: jsonForm
    });
    assert.equal(jsonRes.status, 200);
    const jsonBody = await jsonRes.json();
    assert.equal(jsonBody.status, 'watermark_removed');
    assert.ok(jsonBody.resultUrl.includes('/api/v1/results/'));

    // Owner key can download result
    const dlOk = await fetch(jsonBody.resultUrl, {
      headers: { Authorization: `Bearer ${primaryKey}` }
    });
    assert.equal(dlOk.status, 200);
    assert.equal(dlOk.headers.get('content-type'), 'image/png');

    // Different key cannot download another key's result
    const dlForbidden = await fetch(jsonBody.resultUrl, {
      headers: { Authorization: `Bearer ${secondaryKey}` }
    });
    assert.equal(dlForbidden.status, 404);
  });

  await t.test('POST /api/v1/remove returns original image unchanged when no watermark is detected', async () => {
    const form = new FormData();
    form.append('image', new Blob([cleanBuffer], { type: 'image/png' }), 'clean.png');

    const res = await fetch(`${baseUrl}/api/v1/remove`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${primaryKey}` },
      body: form
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-gwr-watermark-removed'), 'false');
    const outBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(Buffer.compare(outBuf, cleanBuffer), 0);
  });

  await t.test('Security: rejects spoofed image content, path traversal, and cleans temp files', async () => {
    const spoofForm = new FormData();
    spoofForm.append(
      'image',
      new Blob([Buffer.from('not-a-real-png-payload')], { type: 'image/png' }),
      '../../etc/passwd.png'
    );

    const spoofRes = await fetch(`${baseUrl}/api/v1/remove`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${primaryKey}` },
      body: spoofForm
    });
    assert.equal(spoofRes.status, 415);
    const spoofJson = await spoofRes.json();
    assert.equal(spoofJson.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    // Path traversal on result endpoint
    const traversalRes = await fetch(`${baseUrl}/api/v1/results/..%2F..%2Fpackage.json`, {
      headers: { Authorization: `Bearer ${primaryKey}` }
    });
    assert.equal(traversalRes.status, 404);

    // Ensure no upload-*.tmp or out-*.bin files remain in tempDir
    const entries = await readdir(tempDir);
    const leftoverTemp = entries.filter((name) => name.startsWith('upload-') || name.startsWith('out-'));
    assert.deepEqual(leftoverTemp, []);
  });

  await t.test('POST /api/v1/remove/batch processes multiple images and returns structured JSON', async () => {
    const form = new FormData();
    form.append('images', new Blob([sampleBuffer], { type: 'image/png' }), 'sample.png');
    form.append('images', new Blob([cleanBuffer], { type: 'image/png' }), 'clean.png');

    const res = await fetch(`${baseUrl}/api/v1/remove/batch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${primaryKey}` },
      body: form
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.summary.total, 2);
    assert.equal(body.summary.succeeded, 2);
    assert.equal(body.summary.watermarksRemoved, 1);
    assert.equal(body.summary.unchanged, 1);
    assert.equal(body.summary.failed, 0);
    assert.equal(body.results.length, 2);
  });

  await t.test('Per-key rate limiting and usage tracking enforce quotas', async () => {
    for (let i = 0; i < 2; i += 1) {
      const form = new FormData();
      form.append('image', new Blob([cleanBuffer], { type: 'image/png' }), 'clean.png');
      const okRes = await fetch(`${baseUrl}/api/v1/remove`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secondaryKey}` },
        body: form
      });
      assert.equal(okRes.status, 200);
    }

    // 3rd request within the same minute must hit per-key rate limit (2/min)
    const form3 = new FormData();
    form3.append('image', new Blob([cleanBuffer], { type: 'image/png' }), 'clean.png');
    const limitedRes = await fetch(`${baseUrl}/api/v1/remove`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secondaryKey}` },
      body: form3
    });
    assert.equal(limitedRes.status, 429);
    const limitedJson = await limitedRes.json();
    assert.equal(limitedJson.error.code, 'KEY_RATE_LIMIT_EXCEEDED');

    // Status with authenticated primary key shows incremented usage
    const statusRes = await fetch(`${baseUrl}/api/v1/status`, {
      headers: { Authorization: `Bearer ${primaryKey}` }
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.authenticatedKey.id, primaryKeyId);
    assert.ok(statusJson.authenticatedKey.usage.totalRequests >= 4);
  });
});
