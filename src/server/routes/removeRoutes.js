import { readFile } from 'node:fs/promises';
import { Router } from 'express';
import { cleanupUploadedFiles } from '../middleware/upload.js';
import { ImageValidationError } from '../services/watermarkService.js';

function buildResultUrl(req, config, token) {
  const relativePath = `/api/v1/results/${token}`;
  if (config.publicBaseUrl) {
    return `${config.publicBaseUrl}${relativePath}`;
  }
  const protocol = req.protocol || 'http';
  const host = req.get('host');
  return host ? `${protocol}://${host}${relativePath}` : relativePath;
}

function wantsJsonResponse(req) {
  if (String(req.query.format || '').toLowerCase() === 'json') {
    return true;
  }
  const accept = String(req.headers.accept || '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('*/*') && !accept.includes('image/');
}

export function createRemoveRoutes({ config, auth, upload, watermarkService, resultStore }) {
  const router = Router();

  router.post('/api/v1/remove', auth.requireApiKey, upload.singleUpload, async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          error: {
            code: 'MISSING_IMAGE',
            message: 'No image uploaded. Send multipart/form-data with field name "image".',
            requestId: req.requestId
          }
        });
      }

      const processed = await watermarkService.processUploadedFile({
        tempFilePath: req.file.path,
        originalName: req.file.originalname
      });

      res.setHeader('X-GWR-Watermark-Detected', String(processed.meta.watermarkDetected));
      res.setHeader('X-GWR-Watermark-Removed', String(processed.meta.applied));
      if (processed.meta.skipReason) {
        res.setHeader('X-GWR-Skip-Reason', String(processed.meta.skipReason));
      }
      res.setHeader('X-GWR-Processing-Ms', String(processed.processingMs));
      res.setHeader('Cache-Control', 'private, no-store');

      if (wantsJsonResponse(req)) {
        const stored = await resultStore.save({
          buffer: processed.buffer,
          mimeType: processed.mimeType,
          fileName: processed.outputFileName,
          ownerKeyId: req.apiKey.id,
          meta: processed.meta
        });

        return res.status(200).json({
          requestId: req.requestId,
          status: processed.meta.applied ? 'watermark_removed' : 'no_supported_watermark_detected',
          message: processed.meta.applied
            ? 'Supported visible Gemini watermark removed.'
            : 'No supported visible Gemini watermark detected; original image returned unchanged.',
          image: {
            mimeType: processed.mimeType,
            fileName: processed.outputFileName,
            width: processed.width,
            height: processed.height,
            sizeBytes: processed.sizeBytes
          },
          processingMs: processed.processingMs,
          meta: processed.meta,
          resultUrl: buildResultUrl(req, config, stored.token),
          expiresAt: stored.expiresAt
        });
      }

      res.setHeader('Content-Type', processed.mimeType);
      res.setHeader('Content-Length', String(processed.buffer.length));
      res.setHeader('Content-Disposition', `inline; filename="${processed.outputFileName}"`);
      return res.status(200).send(processed.buffer);
    } catch (error) {
      return next(error);
    } finally {
      await cleanupUploadedFiles(req.file);
    }
  });

  router.post('/api/v1/remove/batch', auth.requireApiKey, upload.batchUpload, async (req, res, next) => {
    try {
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        return res.status(400).json({
          error: {
            code: 'MISSING_IMAGES',
            message: 'No images uploaded. Send multipart/form-data with field name "images".',
            requestId: req.requestId
          }
        });
      }

      const includeBase64 = String(req.query.include_base64 || '').toLowerCase() === 'true';
      const results = [];
      let succeeded = 0;
      let watermarksRemoved = 0;
      let unchanged = 0;
      let failed = 0;

      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        try {
          const processed = await watermarkService.processUploadedFile({
            tempFilePath: file.path,
            originalName: file.originalname
          });

          const stored = await resultStore.save({
            buffer: processed.buffer,
            mimeType: processed.mimeType,
            fileName: processed.outputFileName,
            ownerKeyId: req.apiKey.id,
            meta: processed.meta
          });

          succeeded += 1;
          if (processed.meta.applied) {
            watermarksRemoved += 1;
          } else {
            unchanged += 1;
          }

          const itemResult = {
            index,
            originalName: file.originalname,
            ok: true,
            status: processed.meta.applied ? 'watermark_removed' : 'no_supported_watermark_detected',
            image: {
              mimeType: processed.mimeType,
              fileName: processed.outputFileName,
              width: processed.width,
              height: processed.height,
              sizeBytes: processed.sizeBytes
            },
            processingMs: processed.processingMs,
            meta: processed.meta,
            resultUrl: buildResultUrl(req, config, stored.token),
            expiresAt: stored.expiresAt
          };

          if (includeBase64) {
            itemResult.base64 = processed.buffer.toString('base64');
          }

          results.push(itemResult);
        } catch (error) {
          failed += 1;
          const isValidation = error instanceof ImageValidationError;
          results.push({
            index,
            originalName: file.originalname,
            ok: false,
            error: {
              code: isValidation ? error.code : 'PROCESSING_FAILED',
              message: isValidation
                ? error.message
                : 'Failed to process image.'
            }
          });
        }
      }

      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        requestId: req.requestId,
        summary: {
          total: files.length,
          succeeded,
          watermarksRemoved,
          unchanged,
          failed
        },
        results
      });
    } catch (error) {
      return next(error);
    } finally {
      await cleanupUploadedFiles(req.files);
    }
  });

  router.get('/api/v1/results/:token', auth.requireApiKeyReadOnly, async (req, res, next) => {
    try {
      const entry = resultStore.get(req.params.token, req.apiKey.id);
      if (!entry) {
        return res.status(404).json({
          error: {
            code: 'RESULT_NOT_FOUND',
            message: 'Result not found, expired, or not accessible by this API key.',
            requestId: req.requestId
          }
        });
      }

      const buffer = await readFile(entry.filePath);
      res.setHeader('Content-Type', entry.mimeType);
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', `inline; filename="${entry.fileName}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).send(buffer);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
