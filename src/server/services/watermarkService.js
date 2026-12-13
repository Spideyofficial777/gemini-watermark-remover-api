import crypto from 'node:crypto';
import path from 'node:path';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { removeWatermarkFromBuffer } from '../../sdk/node.js';

const FORMAT_TO_MIME = Object.freeze({
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp'
});

const MIME_TO_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp'
});

function detectMagicBytesMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

export class ImageValidationError extends Error {
  constructor(message, { statusCode = 400, code = 'INVALID_IMAGE' } = {}) {
    super(message);
    this.name = 'ImageValidationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class WatermarkService {
  constructor({ tempDir, maxImagePixels = 40_000_000, maxConcurrentJobs = 4 }) {
    this.tempDir = tempDir;
    this.maxImagePixels = maxImagePixels;
    this.maxConcurrentJobs = maxConcurrentJobs;

    this.activeJobs = 0;
    this.metrics = {
      totalProcessed: 0,
      watermarksRemoved: 0,
      unchangedNoWatermark: 0,
      failed: 0,
      lastProcessedAt: null
    };
  }

  async init() {
    await mkdir(this.tempDir, { recursive: true });
  }

  async validateImageBuffer(inputBuffer) {
    const magicMime = detectMagicBytesMime(inputBuffer);
    if (!magicMime) {
      throw new ImageValidationError(
        'Unsupported or invalid image file. Only valid PNG, JPEG, and WebP images are supported.',
        { statusCode: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }
      );
    }

    let metadata;
    try {
      metadata = await sharp(inputBuffer, {
        failOn: 'error',
        limitInputPixels: this.maxImagePixels
      }).metadata();
    } catch {
      throw new ImageValidationError(
        'Uploaded file could not be decoded as a valid image or exceeds pixel limits.',
        { statusCode: 400, code: 'INVALID_IMAGE_CONTENT' }
      );
    }

    const detectedMime = FORMAT_TO_MIME[metadata.format];
    if (!detectedMime || detectedMime !== magicMime) {
      throw new ImageValidationError(
        'Image content does not match a supported format (PNG, JPEG, or WebP).',
        { statusCode: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }
      );
    }

    if (!metadata.width || !metadata.height || metadata.width * metadata.height > this.maxImagePixels) {
      throw new ImageValidationError(
        `Image dimensions exceed maximum allowed pixel count (${this.maxImagePixels}).`,
        { statusCode: 413, code: 'IMAGE_TOO_LARGE' }
      );
    }

    return {
      mimeType: detectedMime,
      format: metadata.format,
      width: metadata.width,
      height: metadata.height,
      hasAlpha: Boolean(metadata.hasAlpha),
      hasExif: Boolean(metadata.exif),
      hasIcc: Boolean(metadata.icc)
    };
  }

  createSharpCodec({ inputMetadata }) {
    const maxPixels = this.maxImagePixels;
    return {
      async decodeImageData(buffer) {
        const { data, info } = await sharp(buffer, {
          failOn: 'error',
          limitInputPixels: maxPixels
        })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });

        return {
          width: info.width,
          height: info.height,
          data: Uint8ClampedArray.from(data)
        };
      },

      async encodeImageData(imageData, context = {}) {
        const mimeType = context.mimeType || inputMetadata.mimeType;
        let encoder = sharp(Buffer.from(imageData.data), {
          raw: {
            width: imageData.width,
            height: imageData.height,
            channels: 4
          }
        });

        // Preserve non-destructive color/EXIF metadata where supported by Sharp.
        if (typeof encoder.keepMetadata === 'function') {
          encoder = encoder.keepMetadata();
        } else if (typeof encoder.withMetadata === 'function') {
          encoder = encoder.withMetadata();
        }

        if (mimeType === 'image/jpeg') {
          encoder = encoder.jpeg({ quality: 95, mozjpeg: true });
        } else if (mimeType === 'image/webp') {
          encoder = encoder.webp({ quality: 95 });
        } else {
          encoder = encoder.png({ compressionLevel: 6 });
        }

        return encoder.toBuffer();
      }
    };
  }

  summarizeMeta(meta) {
    return {
      applied: Boolean(meta?.applied),
      watermarkDetected: Boolean(meta?.applied),
      skipReason: meta?.skipReason ?? null,
      size: meta?.size ?? null,
      position: meta?.position ?? null,
      source: meta?.source ?? null,
      decisionTier: meta?.decisionTier ?? null,
      qualityStatus: meta?.qualityStatus ?? null,
      passCount: meta?.passCount ?? 0,
      suppressionGain: meta?.detection?.suppressionGain ?? null
    };
  }

  async processUploadedFile({ tempFilePath, originalName }) {
    if (this.activeJobs >= this.maxConcurrentJobs) {
      throw new ImageValidationError(
        'Server is currently at maximum concurrent processing capacity. Please retry shortly.',
        { statusCode: 503, code: 'SERVICE_BUSY' }
      );
    }

    const startedAt = Date.now();
    this.activeJobs += 1;

    // Never overwrite the original uploaded file; write processed output to a separate unique temp file if needed.
    const isolatedOutputPath = path.join(this.tempDir, `out-${crypto.randomUUID()}.bin`);

    try {
      const inputBuffer = await readFile(tempFilePath);
      const inputInfo = await this.validateImageBuffer(inputBuffer);
      const codec = this.createSharpCodec({ inputMetadata: inputInfo });

      const sdkResult = await removeWatermarkFromBuffer(inputBuffer, {
        mimeType: inputInfo.mimeType,
        decodeImageData: codec.decodeImageData,
        encodeImageData: codec.encodeImageData
      });

      const summary = this.summarizeMeta(sdkResult.meta);

      // If no supported visible watermark was detected/applied, return the exact original bytes
      // untouched so quality and metadata are 100% preserved.
      const outputBuffer = summary.applied ? sdkResult.buffer : inputBuffer;

      // Verify output integrity via isolated temp write before returning.
      await writeFile(isolatedOutputPath, outputBuffer, { mode: 0o600 });
      const verifiedBuffer = await readFile(isolatedOutputPath);

      const processingMs = Date.now() - startedAt;
      this.metrics.totalProcessed += 1;
      this.metrics.lastProcessedAt = new Date().toISOString();
      if (summary.applied) {
        this.metrics.watermarksRemoved += 1;
      } else {
        this.metrics.unchangedNoWatermark += 1;
      }

      const safeBaseName = path
        .basename(originalName || 'image', path.extname(originalName || ''))
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 64) || 'image';
      const ext = MIME_TO_EXT[inputInfo.mimeType] || '.png';

      return {
        buffer: verifiedBuffer,
        mimeType: inputInfo.mimeType,
        outputFileName: `${safeBaseName}_processed${ext}`,
        width: inputInfo.width,
        height: inputInfo.height,
        sizeBytes: verifiedBuffer.length,
        processingMs,
        meta: summary
      };
    } catch (error) {
      this.metrics.failed += 1;
      throw error;
    } finally {
      this.activeJobs -= 1;
      await unlink(isolatedOutputPath).catch(() => {});
    }
  }

  getStatus() {
    return {
      codec: 'sharp',
      sharpVersion: sharp.versions?.sharp || 'unknown',
      supportedFormats: ['image/png', 'image/jpeg', 'image/webp'],
      activeJobs: this.activeJobs,
      maxConcurrentJobs: this.maxConcurrentJobs,
      metrics: { ...this.metrics }
    };
  }
}
