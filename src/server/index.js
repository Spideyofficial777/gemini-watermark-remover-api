import { loadConfig } from './config.js';
import { ApiKeyStore } from './services/apiKeyStore.js';
import { WatermarkService } from './services/watermarkService.js';
import { ResultStore } from './services/resultStore.js';
import { createApp } from './app.js';

export async function startServer(customEnv = process.env) {
  const config = loadConfig(customEnv);

  if (config.isProduction && !config.hasPersistentHashSecret) {
    process.stderr.write(
      '[gwr-api] WARNING: API_KEY_HASH_SECRET is not set. Generated an ephemeral hash secret; persisted API keys will not verify across restarts.\n'
    );
  }

  const apiKeyStore = new ApiKeyStore({
    filePath: config.apiKeysFile,
    hashSecret: config.apiKeyHashSecret,
    defaultRateLimitPerMin: config.defaultKeyRateLimitPerMin,
    defaultDailyLimit: config.defaultKeyDailyLimit
  });
  await apiKeyStore.init();

  const watermarkService = new WatermarkService({
    tempDir: config.tempDir,
    maxImagePixels: config.maxImagePixels,
    maxConcurrentJobs: config.maxConcurrentJobs
  });
  await watermarkService.init();

  const resultStore = new ResultStore({
    baseDir: config.tempDir,
    ttlSeconds: config.resultTtlSeconds,
    maxEntries: config.maxStoredResults
  });
  await resultStore.init();

  const app = createApp({ config, apiKeyStore, watermarkService, resultStore });

  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(config.port, config.host, () => resolve(instance));
    instance.on('error', reject);
  });

  if (process.env.NODE_ENV !== 'test') {
    process.stdout.write(
      `${JSON.stringify({
        level: 'info',
        event: 'server_started',
        host: config.host,
        port: config.port,
        nodeEnv: config.nodeEnv
      })}\n`
    );
  }

  const shutdown = async () => {
    await resultStore.close();
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  };

  return { server, app, config, apiKeyStore, watermarkService, resultStore, shutdown };
}

const isDirectExecution =
  process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1]}`).pathname;

if (isDirectExecution) {
  startServer()
    .then(({ shutdown }) => {
      const handleSignal = async (signal) => {
        process.stdout.write(`${JSON.stringify({ level: 'info', event: 'shutdown', signal })}\n`);
        await shutdown();
        process.exit(0);
      };
      process.on('SIGINT', () => handleSignal('SIGINT'));
      process.on('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((error) => {
      process.stderr.write(`[gwr-api] Fatal startup error: ${error.message}\n`);
      process.exit(1);
    });
}
