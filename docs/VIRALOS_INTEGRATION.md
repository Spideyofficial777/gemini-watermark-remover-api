# ViralOS Studio (Flask) Integration Guide

This guide documents how to connect **ViralOS Studio** (Flask) to the standalone **Gemini Watermark Remover REST API** hosted on Render.

> **Scope notice:** This service processes only supported **visible** Gemini AI image watermarks (PNG, JPEG, WebP). It does **not** remove invisible SynthID or other invisible provenance markers. If no supported visible watermark is detected, the original image is returned unchanged.

---

## 1. Environment Variables in ViralOS Studio

Configure these environment variables in your Flask app (`.env` locally, and Render/hosting dashboard in production):

```bash
GEMINI_WATERMARK_API_URL=https://YOUR-RENDER-SERVICE.onrender.com
GEMINI_WATERMARK_API_KEY=gwr_live_YOUR_API_KEY
```

Never hardcode `GEMINI_WATERMARK_API_KEY` in source control or expose it in client-side JavaScript.

---

## 2. Authentication Format

Send the API key on every protected request as an HTTP Bearer token:

```http
Authorization: Bearer gwr_live_YOUR_API_KEY
```

---

## 3. Single Image Upload & Binary Response (Recommended for Flask)

- **Endpoint:** `POST {GEMINI_WATERMARK_API_URL}/api/v1/remove`
- **Content-Type:** `multipart/form-data`
- **Form field:** `image` (PNG, JPEG, or WebP; default limit 15 MB)
- **Response (`200 OK`):** Raw processed image bytes (`Content-Type: image/png`, `image/jpeg`, or `image/webp`)
- **Diagnostic response headers:**
  - `X-GWR-Watermark-Detected`: `true` | `false`
  - `X-GWR-Watermark-Removed`: `true` | `false`
  - `X-GWR-Skip-Reason`: reason string when unchanged (omitted if removed)
  - `X-GWR-Processing-Ms`: server processing time in milliseconds
  - `X-Request-Id`: unique request correlation ID

If you prefer structured JSON metadata plus a short-lived authenticated download URL instead of binary bytes, append `?format=json` to the URL.

---

## 4. Batch Image Upload

- **Endpoint:** `POST {GEMINI_WATERMARK_API_URL}/api/v1/remove/batch`
- **Form field:** `images` (repeated multipart field, up to `MAX_BATCH_FILES`, default 10)
- **Response (`200 OK`):** Structured JSON with `summary` and `results[]`. Each successful item includes a key-bound `resultUrl` (`/api/v1/results/<token>`) valid for `RESULT_TTL_SECONDS` (default 600s) that must be fetched with the same `Authorization: Bearer ...` header.

---

## 5. Error Response Format

All `4xx` and `5xx` responses return a consistent JSON structure:

```json
{
  "error": {
    "code": "INVALID_API_KEY",
    "message": "Invalid API key.",
    "requestId": "9f2c2a2e-..."
  }
}
```

Common HTTP status codes and error codes:

| HTTP Status | Error Code | Meaning / Action |
|---|---|---|
| `400` | `MISSING_IMAGE`, `INVALID_IMAGE_CONTENT`, `TOO_MANY_FILES` | Fix request payload; do not retry. |
| `401` | `MISSING_API_KEY`, `INVALID_API_KEY` | Verify `GEMINI_WATERMARK_API_KEY`. |
| `403` | `API_KEY_REVOKED` | Rotate key and update ViralOS env var. |
| `413` | `FILE_TOO_LARGE`, `IMAGE_TOO_LARGE` | Resize/compress image before upload. |
| `415` | `UNSUPPORTED_MEDIA_TYPE` | Convert image to PNG, JPEG, or WebP. |
| `429` | `RATE_LIMIT_EXCEEDED`, `KEY_RATE_LIMIT_EXCEEDED`, `DAILY_QUOTA_EXCEEDED` | Respect `Retry-After` header with backoff. |
| `503` | `SERVICE_BUSY` | Temporary concurrency saturation; retry with exponential backoff. |

---

## 6. Recommended Timeouts & Retry Behavior

- **Connect timeout:** `10s` (accounts for cold starts if hosted on Render Free tier).
- **Read timeout:** `60s` for single images; `180s` for batch requests.
- **Retry policy:** Retry **only** on network/connection errors, `429` (honoring `Retry-After`), `502`, `503`, and `504`, using exponential backoff (e.g., `1s`, `2s`, `4s`, max 3 attempts). Never retry `400`, `401`, `403`, `413`, or `415`.
- **Fallback rule:** If the API fails after retries, never corrupt or overwrite the original asset in ViralOS Studio.

---

## 7. Example Flask Client Service (Copy Into ViralOS Studio)

```python
import os
import time
from dataclasses import dataclass
from typing import Optional
import requests


@dataclass
class WatermarkResult:
    image_bytes: bytes
    content_type: str
    watermark_detected: bool
    watermark_removed: bool
    skip_reason: Optional[str]
    request_id: Optional[str]


class GeminiWatermarkClientError(RuntimeError):
    def __init__(self, message: str, status_code: Optional[int] = None, code: Optional[str] = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code


class GeminiWatermarkClient:
    RETRYABLE_STATUS = {429, 502, 503, 504}

    def __init__(
        self,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        connect_timeout: float = 10.0,
        read_timeout: float = 60.0,
        max_retries: int = 3,
    ):
        self.base_url = (base_url or os.environ["GEMINI_WATERMARK_API_URL"]).rstrip("/")
        self.api_key = api_key or os.environ["GEMINI_WATERMARK_API_KEY"]
        self.timeout = (connect_timeout, read_timeout)
        self.max_retries = max_retries

    def remove_watermark(
        self,
        image_bytes: bytes,
        filename: str = "input.png",
        mime_type: str = "image/png",
    ) -> WatermarkResult:
        url = f"{self.base_url}/api/v1/remove"
        headers = {"Authorization": f"Bearer {self.api_key}"}

        last_error: Optional[Exception] = None
        for attempt in range(self.max_retries + 1):
            try:
                response = requests.post(
                    url,
                    headers=headers,
                    files={"image": (filename, image_bytes, mime_type)},
                    timeout=self.timeout,
                )
            except requests.RequestException as exc:
                last_error = exc
                if attempt < self.max_retries:
                    time.sleep(2 ** attempt)
                    continue
                raise GeminiWatermarkClientError(f"Network error contacting watermark API: {exc}") from exc

            if response.status_code == 200:
                return WatermarkResult(
                    image_bytes=response.content,
                    content_type=response.headers.get("Content-Type", mime_type),
                    watermark_detected=response.headers.get("X-GWR-Watermark-Detected") == "true",
                    watermark_removed=response.headers.get("X-GWR-Watermark-Removed") == "true",
                    skip_reason=response.headers.get("X-GWR-Skip-Reason"),
                    request_id=response.headers.get("X-Request-Id"),
                )

            if response.status_code in self.RETRYABLE_STATUS and attempt < self.max_retries:
                retry_after = response.headers.get("Retry-After")
                delay = float(retry_after) if retry_after and retry_after.isdigit() else (2 ** attempt)
                time.sleep(min(delay, 30.0))
                continue

            error_code = None
            error_message = f"API returned HTTP {response.status_code}"
            try:
                payload = response.json().get("error", {})
                error_code = payload.get("code")
                error_message = payload.get("message", error_message)
            except ValueError:
                pass

            raise GeminiWatermarkClientError(
                error_message,
                status_code=response.status_code,
                code=error_code,
            )

        raise GeminiWatermarkClientError(f"Watermark API request failed: {last_error}")
```
