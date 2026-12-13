import crypto from 'node:crypto';
import fs from 'node:fs';
import { unlink } from 'node:fs/promises';
import multer from 'multer';
import { ImageValidationError } from '../services/watermarkService.js';

export function createUploadMiddleware(config) {
  fs.mkdirSync(config.tempDir, { recursive: true });

  const storage = multer.diskStorage({
    destination(_req, _file, cb) {
      cb(null, config.tempDir);
    },
    filename(_req, _file, cb) {
      // Unique random filename — never trusts user-provided filenames or paths.
      cb(null, `upload-${crypto.randomUUID()}.tmp`);
    }
  });

  function fileFilter(_req, file, cb) {
    if (!config.supportedMimeTypes.includes(file.mimetype)) {
      return cb(
        new ImageValidationError(
          `Unsupported file type "${file.mimetype}". Allowed types: ${config.supportedMimeTypes.join(', ')}.`,
          { statusCode: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }
        )
      );
    }
    return cb(null, true);
  }

  const singleUpload = multer({
    storage,
    fileFilter,
    limits: {
      fileSize: config.maxFileSizeBytes,
      files: 1,
      fields: 10
    }
  }).single('image');

  const batchUpload = multer({
    storage,
    fileFilter,
    limits: {
      fileSize: config.maxFileSizeBytes,
      files: config.maxBatchFiles,
      fields: 10
    }
  }).array('images', config.maxBatchFiles);

  return {
    singleUpload,
    batchUpload
  };
}

export async function cleanupUploadedFiles(files) {
  if (!files) return;
  const list = Array.isArray(files) ? files : [files];
  await Promise.all(
    list
      .filter((file) => file && typeof file.path === 'string')
      .map((file) => unlink(file.path).catch(() => {}))
  );
}
