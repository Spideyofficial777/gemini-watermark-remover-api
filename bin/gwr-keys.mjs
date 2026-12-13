#!/usr/bin/env node
import { loadConfig } from '../src/server/config.js';
import { ApiKeyStore } from '../src/server/services/apiKeyStore.js';

const USAGE = `Usage:
  npm run keys -- create --name <client-name> [--rate-limit <per-min>] [--daily-limit <per-day>]
  npm run keys -- list
  npm run keys -- revoke <key-id>
  npm run keys -- regenerate <key-id>
`;

function parseFlag(args, flag) {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

async function main() {
  const [, , command, ...args] = process.argv;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const config = loadConfig(process.env);
  if (!config.hasPersistentHashSecret) {
    process.stderr.write(
      'Error: API_KEY_HASH_SECRET must be set in your environment (or .env) before managing persistent API keys.\n'
    );
    process.exit(1);
  }

  const store = new ApiKeyStore({
    filePath: config.apiKeysFile,
    hashSecret: config.apiKeyHashSecret,
    defaultRateLimitPerMin: config.defaultKeyRateLimitPerMin,
    defaultDailyLimit: config.defaultKeyDailyLimit
  });
  await store.init();

  if (command === 'create') {
    const name = parseFlag(args, '--name');
    if (!name) {
      process.stderr.write('Error: --name <client-name> is required.\n');
      process.exit(2);
    }
    const rateLimitRaw = parseFlag(args, '--rate-limit');
    const dailyLimitRaw = parseFlag(args, '--daily-limit');
    const created = await store.createKey({
      name,
      rateLimitPerMinute: rateLimitRaw ? Number.parseInt(rateLimitRaw, 10) : undefined,
      dailyLimit: dailyLimitRaw ? Number.parseInt(dailyLimitRaw, 10) : undefined
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          warning: 'Copy this API key now. Only its cryptographic hash is stored.',
          apiKey: created.apiKey,
          key: created.record
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (command === 'list') {
    process.stdout.write(`${JSON.stringify({ keys: store.listKeys() }, null, 2)}\n`);
    return;
  }

  if (command === 'revoke') {
    const keyId = args[0];
    if (!keyId) {
      process.stderr.write('Error: <key-id> is required.\n');
      process.exit(2);
    }
    const revoked = await store.revokeKey(keyId);
    if (!revoked) {
      process.stderr.write(`Error: Key not found: ${keyId}\n`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify({ revoked }, null, 2)}\n`);
    return;
  }

  if (command === 'regenerate') {
    const keyId = args[0];
    if (!keyId) {
      process.stderr.write('Error: <key-id> is required.\n');
      process.exit(2);
    }
    const regenerated = await store.regenerateKey(keyId);
    if (!regenerated) {
      process.stderr.write(`Error: Key not found: ${keyId}\n`);
      process.exit(1);
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          warning: 'Previous key is now invalid. Copy this new API key now.',
          apiKey: regenerated.apiKey,
          key: regenerated.record
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stderr.write(`Unknown command: ${command}\n${USAGE}`);
  process.exit(2);
}

main().catch((error) => {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exit(1);
});
