import { Router } from 'express';

export function createAdminKeyRoutes({ apiKeyStore, auth }) {
  const router = Router();

  router.use('/api/v1/admin/keys', auth.requireAdmin);

  router.get('/api/v1/admin/keys', (req, res) => {
    res.json({
      requestId: req.requestId,
      keys: apiKeyStore.listKeys()
    });
  });

  router.post('/api/v1/admin/keys', async (req, res, next) => {
    try {
      const { name, rateLimitPerMinute, dailyLimit } = req.body || {};
      if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: 'Field "name" (non-empty string) is required.',
            requestId: req.requestId
          }
        });
      }

      const created = await apiKeyStore.createKey({
        name: name.trim(),
        rateLimitPerMinute: rateLimitPerMinute !== undefined ? Number(rateLimitPerMinute) : undefined,
        dailyLimit: dailyLimit !== undefined ? Number(dailyLimit) : undefined
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json({
        requestId: req.requestId,
        warning: 'Store this API key securely now. It is hashed on the server and cannot be retrieved again.',
        apiKey: created.apiKey,
        key: created.record
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/api/v1/admin/keys/:id/revoke', async (req, res, next) => {
    try {
      const revoked = await apiKeyStore.revokeKey(req.params.id);
      if (!revoked) {
        return res.status(404).json({
          error: {
            code: 'KEY_NOT_FOUND',
            message: 'API key not found.',
            requestId: req.requestId
          }
        });
      }

      return res.status(200).json({
        requestId: req.requestId,
        key: revoked
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/api/v1/admin/keys/:id/regenerate', async (req, res, next) => {
    try {
      const regenerated = await apiKeyStore.regenerateKey(req.params.id);
      if (!regenerated) {
        return res.status(404).json({
          error: {
            code: 'KEY_NOT_FOUND',
            message: 'API key not found.',
            requestId: req.requestId
          }
        });
      }

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        requestId: req.requestId,
        warning: 'The previous API key is now invalid. Store this new key securely now.',
        apiKey: regenerated.apiKey,
        key: regenerated.record
      });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
