import { Router } from 'express';

export function createSystemRoutes({
  packageMeta,
  config,
  watermarkService,
  apiKeyStore,
  resultStore,
  auth
}) {
  const router = Router();
  const startedAtMs = Date.now();

  router.get('/', (_req, res) => {
    res.json({
      service: 'Gemini Watermark Remover REST API',
      package: packageMeta.name,
      version: packageMeta.version,
      license: packageMeta.license,
      scope: {
        supported: 'Supported visible Gemini AI image watermarks (PNG, JPEG, WebP).',
        notSupported: 'Does not remove invisible SynthID or other invisible provenance markers.'
      },
      limits: {
        maxFileSizeMb: config.maxFileSizeMb,
        maxBatchFiles: config.maxBatchFiles,
        maxImagePixels: config.maxImagePixels
      },
      endpoints: {
        info: 'GET /',
        health: 'GET /health',
        status: 'GET /api/v1/status',
        removeSingle: 'POST /api/v1/remove',
        removeBatch: 'POST /api/v1/remove/batch',
        downloadResult: 'GET /api/v1/results/:token'
      },
      authentication: 'Bearer Token (Authorization: Bearer gwr_live_<api_key>)'
    });
  });

  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/v1/status', auth.optionalApiKey, (_req, res) => {
    const processing = watermarkService.getStatus();
    const response = {
      status: processing.activeJobs >= processing.maxConcurrentJobs ? 'busy' : 'operational',
      version: packageMeta.version,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      timestamp: new Date().toISOString(),
      processing,
      limits: {
        maxFileSizeMb: config.maxFileSizeMb,
        maxBatchFiles: config.maxBatchFiles,
        maxImagePixels: config.maxImagePixels,
        rateLimitWindowMs: config.rateLimitWindowMs,
        rateLimitMax: config.rateLimitMax
      },
      results: resultStore.getStats(),
      auth: {
        scheme: 'Bearer',
        keyStats: apiKeyStore.getStats(),
        persistentHashSecretConfigured: config.hasPersistentHashSecret
      }
    };

    if (_req.apiKey) {
      response.authenticatedKey = {
        id: _req.apiKey.id,
        name: _req.apiKey.name,
        keyHint: _req.apiKey.keyHint,
        limits: _req.apiKey.limits,
        usage: _req.apiKey.usage
      };
    }

    res.json(response);
  });

  return router;
}
