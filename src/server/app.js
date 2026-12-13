import { readFileSync } from 'node:fs';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';

import { requestContextMiddleware } from './middleware/requestContext.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { createUploadMiddleware } from './middleware/upload.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createSystemRoutes } from './routes/systemRoutes.js';
import { createRemoveRoutes } from './routes/removeRoutes.js';
import { createAdminKeyRoutes } from './routes/adminKeyRoutes.js';

const packageMeta = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
);

export function createApp({ config, apiKeyStore, watermarkService, resultStore }) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
  );

  if (config.corsOrigin) {
    app.use(
      cors({
        origin: config.corsOrigin,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'X-Admin-Secret'],
        exposedHeaders: [
          'X-Request-Id',
          'X-GWR-Watermark-Detected',
          'X-GWR-Watermark-Removed',
          'X-GWR-Skip-Reason',
          'X-GWR-Processing-Ms'
        ]
      })
    );
  }

  app.use(requestContextMiddleware);
  app.use(express.json({ limit: '64kb' }));

  const rateLimiter = createRateLimiter(config);
  app.use('/api/', rateLimiter);

  const auth = createAuthMiddleware({ apiKeyStore, config });
  const upload = createUploadMiddleware(config);

  app.use(
    createSystemRoutes({
      packageMeta,
      config,
      watermarkService,
      apiKeyStore,
      resultStore,
      auth
    })
  );
  app.use(createRemoveRoutes({ config, auth, upload, watermarkService, resultStore }));
  app.use(createAdminKeyRoutes({ apiKeyStore, auth }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(config));

  return app;
}
