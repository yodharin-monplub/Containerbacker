================================================================================
                                CONTAINERBACKER
================================================================================

Self-hosted Ubuntu/Linux web application that automatically detects all Docker
containers on your machine (running and stopped), backs up their images and
deployment configurations to Google Drive and/or OneDrive on a schedule, lets
you verify and redeploy containers from backup, and notifies you via a Discord
Bot whenever a backup fails.

Note: A formatted Markdown version of this guide is also available in README.md.


--------------------------------------------------------------------------------
1. WHAT CONTAINERBACKER IS
--------------------------------------------------------------------------------

If a container's upstream image disappears, gets overwritten, or a host needs
to be rebuilt, having only an image tag is not enough to get your service back
running. Containerbacker solves this by creating complete, self-contained
snapshot bundles of each container on a recurring schedule and uploading them
to your own cloud storage accounts (Google Drive and/or Microsoft OneDrive).

You manage everything from a local web dashboard:
  - View all detected Docker containers (running and stopped)
  - Choose which containers are backed up and where they are stored
  - Sign in to Google Drive and OneDrive via OAuth 2.0
  - Control backup frequency, anchor start time, timezone, and retention
  - Trigger manual backups or pause/resume schedules
  - Browse cloud snapshots, verify checksums, and redeploy containers
  - Configure Discord Bot alerts for any backup failure


--------------------------------------------------------------------------------
2. HOW IT WORKS (BACKUP BUNDLE STRUCTURE)
--------------------------------------------------------------------------------

Each scheduled or manual backup uploads a self-contained snapshot folder to:

  /containerbacker/{container_name}/{YYYY-MM-DD_HH-mm-ssZ}/
    (or under the custom root folder you select in Cloud Storage)

containing three files:

  image.tar.gz
      Streamed export of the exact Docker image (`docker save` -> gzip).
      Because the archive contains the immutable image itself, `docker load`
      works offline even if the upstream registry deletes or overwrites the tag.

  manifest.json
      Schema-versioned JSON recording the container's deployment configuration:
      image reference, image ID, digest, architecture, container name, hostname,
      entrypoint, command, working directory, user, port bindings, exposed
      ports, networks, restart policy, volume/bind mount definitions,
      environment variables, and labels.

  checksums.sha256
      SHA-256 checksums calculated for image.tar.gz and manifest.json before
      upload and verified before touching Docker during a restore.

IMPORTANT ABOUT BIND MOUNTS:
  Containerbacker backs up the container IMAGE and its CONFIGURATION (including
  mount paths). Data living inside host bind-mount folders stays on your host
  disk and is NOT archived by Containerbacker. During restore/redeploy, the UI
  highlights all bind mounts so you can verify host paths before starting.

STREAMING & DISK SAFETY:
  Container images can be several gigabytes. Containerbacker always streams
  exports, compression, hashing, and chunked cloud uploads rather than loading
  entire images into RAM. Temporary staging files are deleted automatically in
  cleanup blocks after each run (and orphaned temp files are swept on startup).


--------------------------------------------------------------------------------
3. KEY FEATURES
--------------------------------------------------------------------------------

  - Container Inventory
    Connects to /var/run/docker.sock (or DOCKER_HOST) and detects both running
    and stopped containers with IDs, names, status, image tags/IDs, ports,
    mounts, networks, restart policies, and Compose project labels.

  - Cloud Storage (Google Drive & OneDrive)
    Uses OAuth 2.0 Authorization Code flow with PKCE and encrypted refresh
    tokens for unattended scheduled backups. Uploads large archives reliably
    using resumable/chunked upload sessions (8 MiB chunks on Google Drive;
    10 MiB 320 KiB-aligned sessions on OneDrive) with retry and backoff.
    Supports backing up to Google Drive, OneDrive, or both independently.

  - Schedule, Timing & Retention
    Run every N hours (e.g., 1, 2, 4, 6, 12, 24, or custom N >= 1) anchored to
    an HH:MM start time in any IANA timezone (DST-aware). Includes Pause/Resume,
    manual "Run Backup Now", concurrency locking to prevent overlapping runs,
    configurable retention duration (hours/days), and a minBackupsToKeep safety
    floor so pruning never deletes the last valid backup after failed runs.

  - Verified Restore / Redeploy
    Downloads the snapshot from Google Drive or OneDrive, checks SHA-256 hashes
    before touching Docker, loads the image, previews configuration and
    name/port conflicts, and lets you choose conflict handling:
      * abort   - cancel if a conflicting container exists
      * replace - stop and replace the existing container
      * copy    - deploy alongside under a new name / port mapping

  - Discord Bot Failure Notifications
    Uses Discord REST API v10 with a Bot Token and either a Server Channel ID
    or a User ID (for Direct Messages). Sends rich embeds whenever export,
    compression, checksum, OAuth refresh, or cloud upload fails (including
    single-provider partial failures). Secrets and container environment
    variables are never included in alerts.


--------------------------------------------------------------------------------
4. PREREQUISITES
--------------------------------------------------------------------------------

  - Linux / Ubuntu host with Docker Engine installed and running
    (default socket: /var/run/docker.sock)
  - Permission for your user to access Docker:
      sudo usermod -aG docker "$USER"
      (Log out and back in, or run `newgrp docker`.)
  - Node.js >= 20 LTS (or Docker + Docker Compose)
  - Optional: Google Cloud project, Azure/Entra App Registration, and/or
    Discord Bot depending on which integrations you enable.


--------------------------------------------------------------------------------
5. QUICK START (STEP-BY-STEP)
--------------------------------------------------------------------------------

Step 1: Clone the repository and install dependencies
  git clone https://github.com/yodharin-monplub/Containerbacker.git
  cd Containerbacker
  npm install

Step 2: Create your .env configuration file
  cp .env.example .env

  Generate a 32-byte encryption key (required for encrypting tokens at rest):
    openssl rand -hex 32
  Paste it into APP_ENCRYPTION_KEY in .env.

  (Recommended for remote/headless access) Generate an API access token:
    openssl rand -hex 24
  Paste it into APP_ACCESS_TOKEN in .env.

Step 3: Keep temporary staging on disk (important!)
  In .env, leave:
    BACKUP_TEMP_DIR=./data/tmp
  Avoid pointing BACKUP_TEMP_DIR to /tmp on Ubuntu if /tmp is a RAM-backed
  tmpfs, because large container images can be multiple gigabytes.

Step 4: Build and start Containerbacker
  Option A - Run directly with Node.js:
    npm run build
    npm start

  Option B - Run with Docker Compose:
    docker compose up -d --build
    (Binds 127.0.0.1:3080:3080 by default for safety.)

Step 5: Open the dashboard
  Local machine:
    http://127.0.0.1:3080

  Headless server / remote access:
    Keep HOST=127.0.0.1 and expose it securely through a reverse proxy with
    TLS (e.g., Tailscale Serve, Caddy, Nginx, or Cloudflare Access). When
    exposing beyond localhost, set APP_ACCESS_TOKEN in .env and update
    APP_BASE_URL, GOOGLE_REDIRECT_URI, and ONEDRIVE_REDIRECT_URI to match your
    HTTPS URL.


--------------------------------------------------------------------------------
6. CONNECTING CLOUD STORAGE & DISCORD BOT
--------------------------------------------------------------------------------

Google Drive (OAuth 2.0):
  1. Open Google Cloud Console -> Credentials:
     https://console.cloud.google.com/apis/credentials
  2. Enable the "Google Drive API".
  3. Configure the OAuth consent screen and create an OAuth 2.0 Client ID
     of type "Web application".
  4. Add the Authorized Redirect URI matching your .env:
     http://localhost:3080/api/auth/google/callback
     (or https://your-host/api/auth/google/callback when behind TLS)
  5. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env, restart the app,
     then open Cloud Storage in the UI and click "Sign in with Google Drive".

Microsoft OneDrive (OAuth 2.0):
  1. Open Azure Portal -> App registrations:
     https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade
  2. Register a new app (personal and/or organizational accounts as needed).
  3. Under Authentication, add a "Web" redirect URI matching your .env:
     http://localhost:3080/api/auth/onedrive/callback
     (or https://your-host/api/auth/onedrive/callback when behind TLS)
  4. Under Certificates & secrets, create a client secret.
  5. Under API permissions, add delegated Microsoft Graph permissions:
     Files.ReadWrite, offline_access, and User.Read.
  6. Set ONEDRIVE_CLIENT_ID, ONEDRIVE_CLIENT_SECRET, and ONEDRIVE_TENANT_ID
     ("common", "consumers", or your tenant ID) in .env, restart, then click
     "Sign in with OneDrive" in the UI.

Discord Failure Bot:
  1. Open Discord Developer Portal -> Applications:
     https://discord.com/developers/applications
  2. Create an application, go to Bot, and generate/copy your Bot Token.
  3. Under OAuth2 -> URL Generator, select scope `bot` and permissions:
     View Channels, Send Messages, and Embed Links. Invite the bot to a server.
  4. In Discord, enable Developer Mode (User Settings -> Advanced), right-click
     your target channel (or your user for DMs), and click Copy ID.
  5. Configure DISCORD_BOT_TOKEN plus either DISCORD_CHANNEL_ID or
     DISCORD_USER_ID in the Alerts & Logs UI tab (or in .env before first
     startup), save, and click "Send Test Notification".


--------------------------------------------------------------------------------
7. RESTORING / REDEPLOYING A CONTAINER
--------------------------------------------------------------------------------

  1. Open the Backups tab in the web dashboard.
  2. Browse snapshots stored on Google Drive or OneDrive and select a backup.
  3. Click Restore / Redeploy to review the pre-redeploy preview (container
     name, ports, environment variables, bind mounts, and conflict checks).
  4. Choose conflict handling (abort, replace, or copy) and optional name or
     port overrides.
  5. Containerbacker downloads the bundle, verifies checksums.sha256 before
     touching Docker, runs `docker load`, recreates the container from
     manifest.json, and optionally starts it immediately.

If checksum verification fails, the restore aborts immediately with a clear
error before any change is made to your local Docker daemon.


--------------------------------------------------------------------------------
8. SECURITY & PRIVACY
--------------------------------------------------------------------------------

  - Encrypted at rest: OAuth refresh tokens and Discord bot tokens are stored
    in SQLite encrypted with AES-256-GCM using APP_ENCRYPTION_KEY.
  - No secret leaks in API/UI: Raw tokens, secrets, and authorization headers
    are masked in API responses and redacted from logs and Discord alerts.
  - Localhost-first default: Listens on 127.0.0.1 by default because Docker
    socket access can inspect container env vars and recreate containers.
  - Access token guard: Set APP_ACCESS_TOKEN in .env whenever accessing the
    dashboard over a network.
  - Safe execution: Uses the Docker socket API (and argument-array execution
    only where needed), sanitized path names, and CSRF-protected OAuth state.


--------------------------------------------------------------------------------
9. PROJECT STRUCTURE & COMMANDS
--------------------------------------------------------------------------------

  Containerbacker/
  |-- src/
  |   |-- server/
  |   |   |-- docker/          Container discovery, export, manifest, redeploy
  |   |   |-- storage/         Google Drive & OneDrive OAuth + chunked uploads
  |   |   |-- scheduler/       N-hour anchor scheduling, locks, retention pruning
  |   |   |-- notifications/   Discord Bot API v10 failure embed alerts
  |   |   |-- db/              SQLite schema, repositories, encrypted store
  |   |   |-- app.ts           Fastify v5 REST API, OAuth routes, static SPA
  |   |   `-- index.ts         Server entrypoint
  |   `-- web/                 React + TypeScript + Vite dashboard UI
  |-- tests/
  |   |-- unit/                Crypto, schedule math, retention, manifest, alerts
  |   `-- integration/         API & Docker backup/verify/redeploy round-trip
  |-- Dockerfile               Production container image (node:22-slim)
  |-- docker-compose.yml       Self-hosted Docker Compose setup
  |-- .env.example             Environment variable template
  |-- README.md                Markdown documentation
  |-- readme.txt               This plain-text overview & setup guide
  `-- LICENSE                  MIT License

Useful npm scripts:
  npm run dev         Start API (tsx watch) and Vite UI dev server
  npm run typecheck   Type-check both server and web TypeScript projects
  npm test            Run unit and integration test suites (Vitest)
  npm run build       Build dist/server and dist/web for production
  npm start           Run the compiled production server


--------------------------------------------------------------------------------
10. LICENSE
--------------------------------------------------------------------------------

Released under the MIT License. See LICENSE for details.
