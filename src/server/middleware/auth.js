import crypto from 'node:crypto';

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1].trim() : null;
}

function timingSafeSecretEqual(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(candidate).digest();
  const digestB = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function createAuthMiddleware({ apiKeyStore, config }) {
  async function requireApiKey(req, res, next) {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        return res.status(401).json({
          error: {
            code: 'MISSING_API_KEY',
            message: 'Missing Authorization header. Use: Authorization: Bearer gwr_live_<api_key>',
            requestId: req.requestId
          }
        });
      }

      const result = await apiKeyStore.authenticate(token, { consumeQuota: true });
      if (!result.ok) {
        if (result.retryAfterSeconds) {
          res.setHeader('Retry-After', String(result.retryAfterSeconds));
        }
        return res.status(result.statusCode).json({
          error: {
            code: result.code,
            message: result.message,
            requestId: req.requestId
          }
        });
      }

      req.apiKey = result.key;
      return next();
    } catch (error) {
      return next(error);
    }
  }

  async function requireApiKeyReadOnly(req, res, next) {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        return res.status(401).json({
          error: {
            code: 'MISSING_API_KEY',
            message: 'Missing Authorization header. Use: Authorization: Bearer gwr_live_<api_key>',
            requestId: req.requestId
          }
        });
      }

      const result = await apiKeyStore.authenticate(token, { consumeQuota: false });
      if (!result.ok) {
        return res.status(result.statusCode).json({
          error: {
            code: result.code,
            message: result.message,
            requestId: req.requestId
          }
        });
      }

      req.apiKey = result.key;
      return next();
    } catch (error) {
      return next(error);
    }
  }

  async function optionalApiKey(req, res, next) {
    try {
      const token = extractBearerToken(req);
      if (!token) return next();
      const result = await apiKeyStore.authenticate(token, { consumeQuota: false });
      if (result.ok) {
        req.apiKey = result.key;
      }
      return next();
    } catch {
      return next();
    }
  }

  function requireAdmin(req, res, next) {
    if (!config.adminApiSecret || config.adminApiSecret.length < 16) {
      return res.status(503).json({
        error: {
          code: 'ADMIN_API_DISABLED',
          message: 'Admin key management HTTP endpoints are disabled. Set a strong ADMIN_API_SECRET or use the gwr-keys CLI.',
          requestId: req.requestId
        }
      });
    }

    const headerSecret = typeof req.headers['x-admin-secret'] === 'string'
      ? req.headers['x-admin-secret'].trim()
      : null;
    const bearerSecret = extractBearerToken(req);
    const candidate = headerSecret || bearerSecret;

    if (!candidate || !timingSafeSecretEqual(candidate, config.adminApiSecret)) {
      return res.status(401).json({
        error: {
          code: 'INVALID_ADMIN_CREDENTIALS',
          message: 'Valid admin credentials are required for this endpoint.',
          requestId: req.requestId
        }
      });
    }

    return next();
  }

  return {
    requireApiKey,
    requireApiKeyReadOnly,
    optionalApiKey,
    requireAdmin
  };
}
