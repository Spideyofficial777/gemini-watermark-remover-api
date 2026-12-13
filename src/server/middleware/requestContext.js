import crypto from 'node:crypto';

export function requestContextMiddleware(req, res, next) {
  const requestId = crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    // Structured log: intentionally omits Authorization, X-Admin-Secret, and raw API keys.
    const logEntry = {
      level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      requestId,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs,
      keyId: req.apiKey?.id || null
    };
    if (process.env.NODE_ENV !== 'test') {
      process.stdout.write(`${JSON.stringify(logEntry)}\n`);
    }
  });

  next();
}
