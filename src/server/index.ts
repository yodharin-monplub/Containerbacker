import path from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { initializeDatabase, openDatabase } from './db/index.js';
import { Repository } from './db/repositories.js';
import { DockerService } from './docker/service.js';
import { DiscordNotifier } from './notifications/discord.js';
import { BackupOrchestrator, SchedulerService } from './scheduler/orchestrator.js';
import { computeNextRunAt } from './scheduler/schedule-math.js';
import { GoogleDriveProvider } from './storage/google-drive.js';
import { OneDriveProvider } from './storage/onedrive.js';
import { TokenManager } from './storage/token-manager.js';

async function main() {
  const config = loadConfig();
  const dbPath = path.join(config.dataDir, 'containerbacker.db');
  const db = openDatabase(dbPath);
  initializeDatabase(db, config, computeNextRunAt);

  const repo = new Repository(db);
  const docker = new DockerService(config.dockerHost);
  const providers = {
    google_drive: new GoogleDriveProvider(config.google),
    onedrive: new OneDriveProvider(config.onedrive),
  };
  const tokens = new TokenManager(repo, config, providers);
  const notifier = new DiscordNotifier(repo, config);
  const orchestrator = new BackupOrchestrator(repo, config, docker, tokens, notifier);
  await orchestrator.startupCleanup();

  const scheduler = new SchedulerService(repo, orchestrator, 30_000);
  const app = await createApp({
    config,
    repo,
    docker,
    tokens,
    orchestrator,
    notifier,
  });

  await app.listen({ port: config.port, host: config.host });
  scheduler.start();

  console.log(`[Containerbacker] Listening on http://${config.host}:${config.port}`);
  console.log(`[Containerbacker] Docker host: ${config.dockerHost}`);
  console.log(`[Containerbacker] Temp staging dir: ${config.backupTempDir}`);
  if (!config.encryptionKeyConfigured) {
    console.warn(
      '[Containerbacker] WARNING: APP_ENCRYPTION_KEY is not configured. Cloud sign-in and secret storage will remain disabled until set in .env.',
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Containerbacker] Received ${signal}, shutting down gracefully...`);
    scheduler.stop();
    await app.close().catch(() => undefined);
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Containerbacker] Fatal startup error:', err);
  process.exit(1);
});
