# REST API & Render Deployment Guide

## 1. Local Setup

```bash
npm install
cp .env.example .env
```

Generate a strong `API_KEY_HASH_SECRET` and `ADMIN_API_SECRET` and place them in `.env`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Create your first API key via the admin CLI:

```bash
npm run keys -- create --name "viralos-studio-local"
```

Start the API server:

```bash
npm start
```

Run automated end-to-end API tests:

```bash
npm run test:api
```

---

## 2. Render Deployment

1. Push this repository to GitHub.
2. In Render, click **New → Blueprint** (uses `render.yaml`) or **New → Web Service**.
3. Configure build & start commands:
   - **Build Command:** `npm install --omit=dev`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
4. Attach a **Persistent Disk** mounted at `/var/data` and set `API_KEYS_FILE=/var/data/api-keys.json` so hashed API keys persist across redeploys.
5. Set environment variables in Render Dashboard:
   - `NODE_ENV=production`
   - `API_KEY_HASH_SECRET=<64-char random hex>`
   - `ADMIN_API_SECRET=<strong secret, optional if using Render Shell>`
6. Create an API key for ViralOS Studio either via **Render Shell**:
   ```bash
   npm run keys -- create --name "viralos-studio-prod"
   ```
   or via the admin-only HTTP endpoint:
   ```bash
   curl -X POST "https://YOUR-RENDER-SERVICE.onrender.com/api/v1/admin/keys" \
     -H "X-Admin-Secret: YOUR_ADMIN_API_SECRET" \
     -H "Content-Type: application/json" \
     -d '{"name":"viralos-studio-prod","rateLimitPerMinute":60,"dailyLimit":5000}'
   ```

---

## 3. Example Requests

### Single Image (Binary Output)

```bash
curl -X POST "https://YOUR-RENDER-SERVICE.onrender.com/api/v1/remove" \
  -H "Authorization: Bearer gwr_live_YOUR_API_KEY" \
  -F "image=@input.png" \
  --output processed.png
```

### Single Image (JSON + Secure Result URL)

```bash
curl -X POST "https://YOUR-RENDER-SERVICE.onrender.com/api/v1/remove?format=json" \
  -H "Authorization: Bearer gwr_live_YOUR_API_KEY" \
  -F "image=@input.png"
```

### Batch Processing

```bash
curl -X POST "https://YOUR-RENDER-SERVICE.onrender.com/api/v1/remove/batch" \
  -H "Authorization: Bearer gwr_live_YOUR_API_KEY" \
  -F "images=@image1.png" \
  -F "images=@image2.jpg"
```
