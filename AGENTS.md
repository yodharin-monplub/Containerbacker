# AGENTS.md — Containerbacker

> Project instructions, architecture guidelines, and feature specifications for AI coding agents working on **Containerbacker**.

## 1. Project Overview

**Containerbacker** is a self-hosted web application that:
1. Detects all containers deployed on the host PC (running and stopped).
2. Periodically backs up container **images** and **deployment manifests** every `N` hours to **Google Drive** and **OneDrive**.
3. Supports **OAuth 2.0 sign-in** for both Google Drive and OneDrive.
4. Guarantees that backed-up images can be **redeployed** from backup (restoring both the image archive and container configuration).
5. Provides granular controls for backup **frequency**, **scheduled start time**, and **retention duration** (kept duration).
6. Sends **Discord notifications** whenever a backup fails.

---

## 2. Architecture & Stack Guidance

- **Current State**: Greenfield repository. Once a stack is initialized (`package.json`, `pyproject.toml`, or `go.mod`), adhere strictly to that stack and its existing patterns.
- **Recommended Default Stack** (if initializing from scratch):
  - **Backend**: TypeScript (Node.js LTS) with Fastify or Express, interacting with the local Docker Engine via `/var/run/docker.sock` (`dockerode`) and/or `docker` CLI via `execFile` (never raw shell string interpolation).
  - **Database**: SQLite (with Drizzle or Prisma) for job schedules, backup history, provider metadata, encrypted OAuth tokens, and notification settings.
  - **Frontend**: React + TypeScript + Vite (or Next.js App Router) with a clean dashboard UI.
  - **Scheduler**: Persistent server-side job scheduler (e.g., interval/cron runner backed by DB state so missed/next runs survive restarts).
- **Streaming & Memory Safety**:
  - Container images can be multiple gigabytes. **Always stream** `docker save` -> compression (`gzip` or `zstd`) -> disk staging / chunked upload. Never buffer entire image archives in memory.

---

## 3. Core Features & Implementation Requirements

### 3.1 Container Detection & Inventory
- Connect to the host container runtime (`/var/run/docker.sock` by default; configurable via `DOCKER_HOST`).
- Detect **all deployed containers** (both `running` and `exited`/`stopped`), displaying:
  - Container ID, name, status/state, created timestamp
  - Image repository, tag, and immutable image ID / digest
  - Ports, volumes/bind mounts, networks, restart policy, and Compose project labels (if present)
- Allow users to select which containers (or all containers / auto-include new containers) are covered by backup policies.

### 3.2 Backup Format & Redeployability Guarantee
Backing up only a raw image or only a tag is insufficient for reliable redeployment. Every backup snapshot MUST produce a self-contained bundle (or paired artifacts under a timestamped snapshot folder) containing:
1. **Image Archive** (`image.tar.gz` or `image.tar.zst`):
   - Created via `docker save` on the exact image ID/repo:tag so `docker load` works offline even if the upstream registry deletes or overwrites the tag.
2. **Deployment Manifest** (`manifest.json`):
   - Schema-versioned JSON capturing everything needed to recreate the container:
     - Image reference, image ID, digest, architecture
     - Container name, hostname, entrypoint, cmd, working dir, user
     - Port bindings, exposed ports, network attachments, restart policy
     - Volume/bind mounts (note: host bind-mount data itself is external unless explicitly supported, so surface mount paths clearly during restore)
     - Environment variables and labels
3. **Integrity Checksum** (`checksums.sha256`):
   - SHA-256 hash computed on the archive and manifest before upload and verified on restore.

#### Redeploy / Restore Workflow
- Users must be able to browse backups stored in Google Drive or OneDrive from the UI and trigger **Restore / Redeploy**:
  1. Download `manifest.json`, `image.tar.gz` (or `.tar.zst`), and `checksums.sha256` from the selected cloud provider.
  2. Verify SHA-256 checksums before touching the local Docker daemon; abort with a clear error if verification fails.
  3. Load the image into Docker (`docker load`).
  4. Show a pre-redeploy preview (container name, ports, env vars, mounts, conflict check if a container with the same name or port already exists).
  5. Allow creating the container with the saved config (or overriding container name / port mappings / conflict handling such as stop-and-replace vs. deploy-as-copy) and optionally starting it immediately.

### 3.3 Cloud Storage Sign-In & Uploads (Google Drive & OneDrive)
- **Authentication (OAuth 2.0)**:
  - **Google Drive**: OAuth 2.0 Authorization Code flow (with PKCE where applicable) using Google Drive API v3 (`drive.file` scope preferred). Store refresh tokens to enable unattended scheduled backups.
  - **OneDrive**: Microsoft Identity Platform OAuth 2.0 Authorization Code flow using Microsoft Graph API (`Files.ReadWrite` + `offline_access` scopes).
  - UI must provide **Sign in with Google Drive** and **Sign in with OneDrive** buttons, display connected account email/name, storage connection status, target backup folder selection, and **Disconnect / Re-authenticate** actions.
- **Large File Uploads**:
  - Use **resumable / chunked upload sessions** for both providers (Google Drive resumable upload URI; OneDrive `createUploadSession` byte-range chunks) with retry and exponential backoff on transient 5xx/429 errors.
- **Target Selection**:
  - Allow backing up to Google Drive only, OneDrive only, or **both** simultaneously (default: both when connected). Track per-provider upload status independently so one provider failing does not mask the other's state.

### 3.4 Schedule, Timing & Retention Controls
Users must be able to configure (globally and/or per backup policy):
- **Frequency**: Run every `N` hours (e.g., `1`, `2`, `4`, `6`, `12`, `24`, or custom `N >= 1` hours).
- **Time Control**:
  - Start time / anchor time (e.g., `HH:MM` in user-configured timezone) so `every N hours` aligns predictably (e.g., every 6 hours anchored at `02:00` -> `02:00, 08:00, 14:00, 20:00`).
  - Manual **Run Backup Now** trigger and schedule **Pause / Resume** toggle.
  - Display last run time, status, and calculated next run time in the UI.
- **Kept Duration (Retention Policy)**:
  - Configurable retention duration (e.g., keep backups for `N` hours / days, such as `7 days`, `30 days`, or custom duration).
  - Optional safety floor (e.g., `minBackupsToKeep >= 1`) so retention pruning never deletes the sole remaining valid backup if recent backups failed.
  - Retention cleanup must delete expired snapshot folders/files from **both Google Drive and OneDrive** (and any local temp/cache files) and log pruning results.
- **Concurrency Locking**:
  - Prevent overlapping backup runs for the same target/policy; queue or skip with a clear log entry if a previous run is still active.

### 3.5 Discord Failure Notifications
- Provide a settings section for **Discord Bot Token** + **Delivery Target** (Server Channel ID or Direct Message User ID), plus enable/disable toggle and **Send Test Notification** button.
- Send a Discord notification via the Discord REST API v10 Bot messaging endpoint whenever any backup fails, including:
  - Container inspection / `docker save` failure
  - Compression or checksum failure
  - OAuth token refresh failure / revoked cloud access
  - Upload failure on Google Drive and/or OneDrive (including partial failure when one provider succeeds and the other fails)
- **Notification Payload**:
  - Use rich Discord embeds (error color, clear title) containing:
    - Container name & image tag/ID
    - Target provider(s) and failed stage
    - Timestamp (UTC + local)
    - Concise, sanitized error reason (never include OAuth tokens, bot tokens, or container env secrets)
- Do **not** spam on healthy scheduled runs unless the user explicitly opts into success summaries; failure alerts are mandatory and enabled by default once the bot token and target ID are configured.

---

## 4. Security & Reliability Rules

1. **Secrets Handling**:
   - Encrypt OAuth refresh tokens, client secrets (if stored in DB), and Discord bot tokens at rest using authenticated encryption (`AES-256-GCM`) keyed from a server environment secret (`APP_ENCRYPTION_KEY`).
   - Never return raw tokens, client secrets, or full bot tokens in API responses or frontend bundles (return masked values and boolean `isConfigured` / `isConnected` flags).
   - Never log OAuth tokens, authorization headers, or sensitive container environment variables.
2. **Command & Path Safety**:
   - Prefer the Docker Engine HTTP/socket API over spawning shell commands.
   - If invoking the `docker` CLI, use `execFile` / argument arrays only—never `exec` or string-interpolated shell commands.
   - Sanitize container names and snapshot timestamps before creating local temporary paths or cloud folder names (prevent path traversal).
3. **Temp File Cleanup**:
   - Always remove temporary staging archives in `try / finally` blocks (even on failure or cancellation) and sweep orphaned temp files on server startup.
4. **Access Control**:
   - Restrict OAuth callback routes against CSRF using a signed/verified `state` parameter.
   - If the web UI is exposed beyond `localhost`, document and enforce authentication/reverse-proxy guidance so strangers cannot trigger restores or read container env vars.

---

## 5. Recommended Directory Structure

```text
.
├── AGENTS.md
├── README.md
├── docker-compose.yml          # Optional self-hosting setup (mounts /var/run/docker.sock)
├── .env.example                # Required env vars (APP_ENCRYPTION_KEY, OAuth client IDs/secrets, etc.)
├── src/
│   ├── server/
│   │   ├── docker/             # Container discovery, image export, manifest capture, redeploy
│   │   ├── storage/            # Google Drive & OneDrive OAuth + resumable upload + prune clients
│   │   ├── scheduler/          # N-hour + anchor-time scheduler, job locking, retention worker
│   │   ├── notifications/      # Discord bot API client & failure embed builder
│   │   ├── db/                 # Schema, migrations, encrypted token/settings store
│   │   └── routes/             # REST API & OAuth callback endpoints
│   └── web/                    # Dashboard UI (containers, backups/restore, schedule, cloud auth, alerts)
└── tests/
    ├── unit/                   # Schedule math, retention pruning, manifest & redaction, Discord payloads
    └── integration/            # Mocked cloud + Docker save/load/redeploy round-trip tests
```

---

## 6. Agent Working Guidelines

- **Before making changes**: Check existing files, dependencies, and test setup before introducing new libraries.
- **Keep logic modular**: Separate container runtime operations, cloud storage providers (behind a shared `CloudStorageProvider` interface), scheduling/retention logic, and notification dispatch.
- **Verify every critical path**:
  - Test schedule anchor-time + `N`-hour next-run calculations (including DST/timezone edge cases).
  - Test retention pruning boundaries (expired vs. active backups, and `minBackupsToKeep` guard).
  - Test manifest serialization and **backup -> checksum -> `docker load` -> redeploy** end-to-end.
  - Test Discord failure notification triggers for both full and single-provider upload failures.
- **Documentation**: Update `.env.example` and `README.md` whenever new environment variables, OAuth redirect URIs, or setup steps are introduced.
