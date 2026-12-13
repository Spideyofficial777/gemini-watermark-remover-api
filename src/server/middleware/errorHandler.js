import multer from 'multer';
import { ImageValidationError } from '../services/watermarkService.js';
import { cleanupUploadedFiles } from './upload.js';

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found.`,
      requestId: req.requestId
    }
  });
}

export function createErrorHandler(config) {
  return async function errorHandler(err, req, res, _next) {
    // Always clean up any uploaded temporary files on error.
    await cleanupUploadedFiles(req.file ? [req.file] : req.files);

    if (res.headersSent) {
      return;
    }

    if (err instanceof multer.MulterError) {
      let statusCode = 400;
      let code = 'UPLOAD_ERROR';
      let message = 'File upload error.';

      if (err.code === 'LIMIT_FILE_SIZE') {
        statusCode = 413;
        code = 'FILE_TOO_LARGE';
        message = `File exceeds maximum allowed size of ${config.maxFileSizeMb} MB.`;
      } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        statusCode = 400;
        code = 'TOO_MANY_FILES';
        message = `Upload field invalid or exceeded maximum batch limit of ${config.maxBatchFiles} files.`;
      }

      return res.status(statusCode).json({
        error: {
          code,
          message,
          requestId: req.requestId
        }
      });
    }

    if (err instanceof ImageValidationError) {
      return res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          requestId: req.requestId
        }
      });
    }

    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body contains invalid JSON.',
          requestId: req.requestId
        }
      });
    }

    // Never expose internal stack traces, file paths, or secrets in responses.
    if (process.env.NODE_ENV !== 'test') {
      process.stderr.write(
        `${JSON.stringify({
          level: 'error',
          requestId: req.requestId,
          message: err?.message || 'Unhandled server error'
        })}\n`
      );
    }

    return res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred while processing your request.',
        requestId: req.requestId
      }
    });
  };
}
