# Containerbacker

Self-hosted Ubuntu Linux web application that detects all Docker containers deployed on your PC (running and stopped), backs up their **images and deployment manifests** every `N` hours to **Google Drive** and **OneDrive**, verifies integrity on **redeploy**, enforces configurable **schedule, time, and retention controls**, and sends **Discord alerts** whenever a backup fails.

---

## Features

- **Container Detection**: Inspects all running and stopped containers via `/var/run/docker.sock` (image tag & immutable ID, ports, mounts, networks, restart policy, Compose labels).
- **Redeployable Backup Bundles**: Every snapshot is uploaded to `/containerbacker/{container_name}/{YYYY-MM-DD_HH-mm-ssZ}/` (or your selected root folder) and contains:
  - `image.tar.gz` — streamed `docker save` compressed with gzip (works offline even if the upstream registry deletes or overwrites the tag).
  - `manifest.json` — schema-versioned deployment manifest (env, ports, mounts, networks, entrypoint, cmd, restart policy, labels).
  - `checksums.sha256` — verified with SHA-256 **before** loading into Docker on restore.
- **Google Drive & OneDrive OAuth 2.0**: Authorization Code + PKCE sign-in, encrypted refresh tokens (`AES-256-GCM`), folder picker, and resumable/chunked large-file uploads (8 MiB Google Drive chunks; 10 MiB 320 KiB-aligned OneDrive upload sessions) with retry/backoff.
- **Schedule, Time & Retention**: Every `N` hours anchored to `HH:MM` in any IANA timezone (DST-aware), Pause/Resume, Run Now, kept duration (`hours`/`days`), and `minBackupsToKeep` safety floor across both providers.
- **Discord Failure Notifications**: Encrypted bot token, channel or DM delivery, test notification button, and sanitized failure embeds for export, checksum, OAuth refresh, and full/partial cloud upload failures.

---

## Ubuntu Linux Quick Start

### 1. Prerequisites
- Ubuntu Linux with Docker Engine installed and running (`/var/run/docker.sock`)
- Ensure your user can access Docker:
  ```bash
  sudo usermod -aG docker "$USER"
  # Log out and back in (or run `newgrp docker`)
  ```
- Node.js `>= 20` LTS (verified on Node `22.x`)

### 2. Configure `.env`
```bash
cp .env.example .env
openssl rand -hex 32   # Paste into APP_ENCRYPTION_KEY in .env
```

> **Important (Ubuntu tmpfs note):** Keep `BACKUP_TEMP_DIR=./data/tmp` (disk-backed) instead of `/tmp` if `/tmp` is mounted as RAM-backed `tmpfs`. Large container images can be multiple gigabytes.

### 3. Run Directly with Node.js
```bash
npm install
npm run build
npm start
```
Open `http://127.0.0.1:3080`.

#### Optional: Run as a `systemd` Service
Create `/etc/systemd/system/containerbacker.service`:
```ini
[Unit]
Description=Containerbacker Docker Backup Web App
After=network.target docker.service
Requires=docker.service

[Service]
Type=simple
User=YOUR_UBUNTU_USER
WorkingDirectory=/path/to/Containerbacker
EnvironmentFile=/path/to/Containerbacker/.env
ExecStart=/usr/bin/env node dist/server/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```
Enable and start:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now containerbacker
```

### 4. Or Run with Docker Compose
```bash
docker compose up -d --build
```
Note: `docker-compose.yml` binds `127.0.0.1:3080:3080` by default for security.

---

## Cloud OAuth 2.0 Setup

### Google Drive
1. Go to [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials).
2. Enable the **Google Drive API**.
3. Configure the OAuth consent screen and create an **OAuth 2.0 Client ID** (`Web application`).
4. Add Authorized Redirect URI:
   ```text
   http://localhost:3080/api/auth/google/callback
   ```
5. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, restart, and click **Sign in with Google Drive** under **Cloud Storage**.

### Microsoft OneDrive
1. Go to [Azure Portal → App registrations](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade).
2. Create a new registration (select personal Microsoft accounts and/or organizational accounts as needed).
3. Under **Authentication**, add a **Web** redirect URI:
   ```text
   http://localhost:3080/api/auth/onedrive/callback
   ```
4. Under **Certificates & secrets**, create a client secret.
5. Under **API permissions**, add delegated Microsoft Graph permissions: `Files.ReadWrite`, `offline_access`, and `User.Read`.
6. Put `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_CLIENT_SECRET`, and `ONEDRIVE_TENANT_ID` (`common` or `consumers`) in `.env`, restart, and click **Sign in with OneDrive**.

---

## Discord Failure Bot Setup
1. Go to the [Discord Developer Portal → Applications](https://discord.com/developers/applications) and create a new application.
2. Under **Bot**, create a bot and click **Reset Token** / **Copy** to get your `DISCORD_BOT_TOKEN`.
3. Under **OAuth2 → URL Generator**, select scope `bot` and permissions **View Channels**, **Send Messages**, and **Embed Links**, then invite the bot to your Discord server.
4. Enable **Developer Mode** in Discord (**User Settings → Advanced**), right-click your target channel (or user for DMs), and click **Copy ID**.
5. Enter the Bot Token and Channel/User ID in **Alerts & Logs** in the Containerbacker UI (or set `DISCORD_BOT_TOKEN` and `DISCORD_CHANNEL_ID` / `DISCORD_USER_ID` in `.env` before first start).
6. Click **Save Settings**, then **Send Test Notification**.

---

## Security Notes
- **Secrets at rest**: OAuth tokens and Discord bot tokens are encrypted with `AES-256-GCM` using `APP_ENCRYPTION_KEY`. API responses only return masked tokens and connection status flags.
- **Exposing beyond `localhost`**: Containerbacker inspects container env vars and can redeploy containers via `/var/run/docker.sock`. Keep `HOST=127.0.0.1` behind a reverse proxy (Caddy/Nginx/Cloudflare Access/Tailscale) with TLS, and optionally set `APP_ACCESS_TOKEN` in `.env`.
- **Bind mounts**: `image.tar.gz` and `manifest.json` capture the image and container configuration. Data stored in host bind-mount folders stays on host disk; the pre-redeploy preview highlights all bind mounts clearly.

---

## Restore / Redeploy

Open the **Backups** tab to browse snapshots from Google Drive or OneDrive, review the pre-redeploy preview (container name, ports, environment variables, bind mounts, and conflict checks), and trigger a restore. Containerbacker downloads the bundle, verifies `checksums.sha256` before touching Docker, runs `docker load`, and recreates the container with your chosen conflict policy (`abort`, `replace`, or `copy`).

---

## Project Structure

```text
src/
├── server/
│   ├── docker/          # Container discovery, image export, manifest capture, redeploy
│   ├── storage/         # Google Drive & OneDrive OAuth + resumable upload + prune clients
│   ├── scheduler/       # N-hour + anchor-time scheduler, job locking, retention worker
│   ├── notifications/   # Discord Bot API v10 failure embed client
│   ├── db/              # SQLite schema, repositories, encrypted token/settings store
│   ├── app.ts           # Fastify v5 REST API, OAuth routes, static SPA serving
│   └── index.ts         # Server entrypoint
└── web/                 # React + TypeScript + Vite dashboard UI
tests/
├── unit/                # Crypto, schedule math, retention, manifest, Discord, storage
└── integration/         # API & Docker save/verify/redeploy round-trip tests
```

For a plain-text overview and step-by-step setup guide, see [`readme.txt`](readme.txt).

---

## Development & Tests
```bash
npm run dev         # Run API (tsx watch) + Vite UI dev server
npm run typecheck   # Type-check server and web
npm test            # Run unit & integration tests (incl. Docker round-trip)
npm run build       # Build server (dist/server) and web (dist/web)
```

---

## License

MIT — see [`LICENSE`](LICENSE).
