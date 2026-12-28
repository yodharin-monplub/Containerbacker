import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { redactSecrets } from '../crypto.js';
import type {
  BackupPolicy,
  CloudProviderId,
  Repository,
} from '../db/repositories.js';
import {
  ARCHIVE_FILENAME,
  CHECKSUMS_FILENAME,
  MANIFEST_FILENAME,
} from '../docker/manifest.js';
import type { DockerService } from '../docker/service.js';
import type { ContainerSummary, ExportedBundle } from '../docker/types.js';
import type { DiscordNotifier } from '../notifications/discord.js';
import type { TokenManager } from '../storage/token-manager.js';
import { ProviderAuthError } from '../storage/types.js';
import { computeNextRunAt, selectSnapshotsToPrune } from './schedule-math.js';

export class RunConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunConflictError';
  }
}

export interface RunBackupResult {
  runId: number;
  status: 'success' | 'partial' | 'failed' | 'skipped';
  totalContainers: number;
  succeededContainers: number;
  failedContainers: number;
  message?: string;
}

export interface PruneResult {
  checkedSnapshots: number;
  prunedSnapshots: number;
  remoteDeletesAttempted: number;
  remoteDeletesSucceeded: number;
  errors: string[];
}

export async function cleanupOrphanedStaging(tempDir: string): Promise<number> {
  if (!fs.existsSync(tempDir)) {
    await fs.promises.mkdir(tempDir, { recursive: true });
    return 0;
  }
  const entries = await fs.promises.readdir(tempDir, { withFileTypes: true });
  let removed = 0;
  for (const entry of entries) {
    const full = path.join(tempDir, entry.name);
    await fs.promises.rm(full, { recursive: true, force: true }).catch(() => undefined);
    removed++;
  }
  return removed;
}

export class BackupOrchestrator {
  private readonly activePolicyLocks = new Set<number>();
  private pruneLock = false;

  constructor(
    private readonly repo: Repository,
    private readonly config: AppConfig,
    private readonly docker: DockerService,
    private readonly tokens: TokenManager,
    private readonly notifier: DiscordNotifier,
  ) {}

  isPolicyRunning(policyId: number): boolean {
    return this.activePolicyLocks.has(policyId);
  }

  getActivePolicyIds(): number[] {
    return Array.from(this.activePolicyLocks);
  }

  async startupCleanup(): Promise<void> {
    const recovered = this.repo.recoverStaleRuns();
    const removedDirs = await cleanupOrphanedStaging(this.config.backupTempDir);
    if (recovered > 0 || removedDirs > 0) {
      this.repo.log(
        'info',
        'system',
        `Startup cleanup completed (recovered ${recovered} stale run(s), removed ${removedDirs} orphaned temp item(s)).`,
      );
    }
  }

  private resolveTargetContainers(
    policy: BackupPolicy,
    allContainers: ContainerSummary[],
    overrideContainerIds?: string[],
  ): ContainerSummary[] {
    if (overrideContainerIds && overrideContainerIds.length > 0) {
      const idSet = new Set(overrideContainerIds);
      return allContainers.filter((c) => idSet.has(c.id) || idSet.has(c.name) || idSet.has(c.shortId));
    }

    let list = allContainers;
    if (!policy.includeStopped) {
      list = list.filter((c) => c.state === 'running');
    }
    if (policy.selectionMode === 'selected') {
      const allowed = new Set(policy.containerNames);
      list = list.filter((c) => allowed.has(c.name) || allowed.has(c.id) || allowed.has(c.shortId));
    }
    return list;
  }

  private resolveActiveProviders(policy: BackupPolicy): CloudProviderId[] {
    const desired = policy.targets.length > 0 ? policy.targets : (['google_drive', 'onedrive'] as CloudProviderId[]);
    const connected = desired.filter((p) => this.repo.getCloudConnection(p) !== null);
    return connected.length > 0 ? connected : desired;
  }

  async runBackupForPolicy(
    policyId: number,
    trigger: 'scheduled' | 'manual' | 'single_container',
    overrideContainerIds?: string[],
  ): Promise<RunBackupResult> {
    const policy = this.repo.getPolicy(policyId);
    if (!policy) {
      throw new Error(`Backup policy ${policyId} not found.`);
    }

    if (this.activePolicyLocks.has(policyId)) {
      const msg = `Skipped ${trigger} backup for "${policy.name}": previous run is still active.`;
      this.repo.log('warn', 'backup', msg, { policyId });
      if (trigger === 'scheduled') {
        const runId = this.repo.createRun({
          policyId,
          trigger,
          totalContainers: 0,
          status: 'skipped',
          summary: { reason: msg },
        });
        return {
          runId,
          status: 'skipped',
          totalContainers: 0,
          succeededContainers: 0,
          failedContainers: 0,
          message: msg,
        };
      }
      throw new RunConflictError(msg);
    }

    this.activePolicyLocks.add(policyId);
    let runId = 0;

    try {
      const activeTargets = this.resolveActiveProviders(policy);
      const connectedTargets = activeTargets.filter((p) => this.repo.getCloudConnection(p) !== null);

      let allContainers: ContainerSummary[];
      try {
        allContainers = await this.docker.listContainers();
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        runId = this.repo.createRun({ policyId, trigger, totalContainers: 0 });
        this.repo.finishRun(runId, {
          status: 'failed',
          succeededContainers: 0,
          failedContainers: 0,
          summary: { error: msg },
        });
        this.repo.log('error', 'backup', `Failed to list containers: ${msg}`, { policyId, runId });
        await this.notifier.notifyFailure({
          containerName: policy.name,
          imageRef: 'N/A',
          imageId: 'N/A',
          providers: activeTargets,
          stage: 'inspect',
          errorMessage: msg,
          timezone: policy.timezone,
        });
        return { runId, status: 'failed', totalContainers: 0, succeededContainers: 0, failedContainers: 0, message: msg };
      }

      const selectedContainers = this.resolveTargetContainers(policy, allContainers, overrideContainerIds);
      runId = this.repo.createRun({
        policyId,
        trigger,
        totalContainers: selectedContainers.length,
      });

      if (connectedTargets.length === 0) {
        const msg =
          'No target cloud storage provider is connected. Sign in with Google Drive and/or OneDrive first.';
        this.repo.finishRun(runId, {
          status: 'failed',
          totalContainers: selectedContainers.length,
          succeededContainers: 0,
          failedContainers: selectedContainers.length,
          summary: { error: msg },
        });
        this.repo.log('error', 'backup', msg, { policyId, runId });
        await this.notifier.notifyFailure({
          containerName: policy.name,
          imageRef: 'N/A',
          imageId: 'N/A',
          providers: activeTargets,
          stage: 'auth',
          errorMessage: msg,
          timezone: policy.timezone,
        });
        return {
          runId,
          status: 'failed',
          totalContainers: selectedContainers.length,
          succeededContainers: 0,
          failedContainers: selectedContainers.length,
          message: msg,
        };
      }

      let succeededContainers = 0;
      let partialContainers = 0;
      let failedContainers = 0;
      let totalBytes = 0;
      const expiresAtIso = new Date(
        Date.now() + Math.max(policy.retentionHours, 1) * 3600_000,
      ).toISOString();

      this.repo.log(
        'info',
        'backup',
        `Starting ${trigger} backup run #${runId} for "${policy.name}" (${selectedContainers.length} container(s) -> ${connectedTargets.join(', ')}).`,
      );

      for (const container of selectedContainers) {
        let bundle: ExportedBundle | null = null;
        let snapshotId: number | null = null;

        try {
          try {
            bundle = await this.docker.exportSnapshotBundle(container.id, this.config.backupTempDir);
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            failedContainers++;
            this.repo.log('error', 'backup', `Export failed for ${container.name}: ${msg}`, {
              runId,
              container: container.name,
            });
            await this.notifier.notifyFailure({
              containerName: container.name,
              imageRef: container.imageRef,
              imageId: container.imageId,
              providers: connectedTargets,
              stage: 'export',
              errorMessage: msg,
              timezone: policy.timezone,
            });
            continue;
          }

          totalBytes += bundle.archiveSizeBytes;
          let backupFolderName = bundle.backupFolderName;
          let snapshotName = bundle.snapshotName;
          if (this.repo.getSnapshotByName(snapshotName)) {
            const suffix = crypto.randomBytes(3).toString('hex');
            backupFolderName = `${bundle.backupFolderName}_${suffix}`;
            snapshotName = `${bundle.containerFolderName}/${backupFolderName}`;
          }

          snapshotId = this.repo.createSnapshot({
            runId,
            policyId,
            containerId: container.id,
            containerName: container.name,
            imageRef: bundle.manifest.image.ref,
            imageId: bundle.manifest.image.id,
            snapshotName,
            expiresAt: expiresAtIso,
          });
          this.repo.updateSnapshot(snapshotId, {
            archiveSizeBytes: bundle.archiveSizeBytes,
            sha256Archive: bundle.sha256Archive,
            sha256Manifest: bundle.sha256Manifest,
            manifestJson: JSON.stringify(bundle.manifest),
          });

          const uploadFiles = [
            { name: ARCHIVE_FILENAME, localPath: bundle.archivePath, mimeType: 'application/gzip' },
            { name: MANIFEST_FILENAME, localPath: bundle.manifestPath, mimeType: 'application/json' },
            { name: CHECKSUMS_FILENAME, localPath: bundle.checksumsPath, mimeType: 'text/plain' },
          ];

          const succeededProviders: CloudProviderId[] = [];
          const failedProviders: CloudProviderId[] = [];
          const providerErrors: string[] = [];

          for (const providerId of connectedTargets) {
            const uploadId = this.repo.createUpload(snapshotId, providerId);
            let currentStage: 'auth' | 'upload' = 'auth';
            try {
              const accessToken = await this.tokens.getValidAccessToken(providerId);
              const targetFolder = await this.tokens.ensureTargetFolder(providerId, accessToken);
              currentStage = 'upload';
              const provider = this.tokens.getProvider(providerId);

              const uploadResult = await provider.uploadSnapshot({
                accessToken,
                parentFolderId: targetFolder.id,
                parentFolderPath: targetFolder.path,
                containerFolderName: bundle.containerFolderName,
                snapshotName: backupFolderName,
                files: uploadFiles,
              });

              this.repo.finishUpload(uploadId, {
                status: 'success',
                remoteFolderId: uploadResult.remoteFolderId,
                remoteFolderPath: uploadResult.remoteFolderPath,
                remoteFiles: uploadResult.files,
                bytesUploaded: uploadResult.totalBytesUploaded,
              });
              succeededProviders.push(providerId);
            } catch (err) {
              const msg = redactSecrets(err instanceof Error ? err.message : String(err));
              const stage = err instanceof ProviderAuthError ? 'auth' : currentStage;
              this.repo.finishUpload(uploadId, {
                status: 'failed',
                errorStage: stage,
                errorMessage: msg,
              });
              failedProviders.push(providerId);
              providerErrors.push(`${providerId} (${stage}): ${msg}`);
            }
          }

          if (failedProviders.length === 0) {
            succeededContainers++;
            this.repo.updateSnapshot(snapshotId, { status: 'success' });
          } else if (succeededProviders.length > 0) {
            partialContainers++;
            const errSummary = providerErrors.join(' | ');
            this.repo.updateSnapshot(snapshotId, {
              status: 'partial',
              errorMessage: errSummary,
            });
            await this.notifier.notifyFailure({
              containerName: container.name,
              imageRef: bundle.manifest.image.ref,
              imageId: bundle.manifest.image.id,
              providers: connectedTargets,
              failedProviders,
              succeededProviders,
              partialSuccess: true,
              stage: errSummary.includes('(auth)') ? 'auth' : 'upload',
              errorMessage: errSummary,
              timezone: policy.timezone,
            });
          } else {
            failedContainers++;
            const errSummary = providerErrors.join(' | ');
            this.repo.updateSnapshot(snapshotId, {
              status: 'failed',
              errorMessage: errSummary,
            });
            await this.notifier.notifyFailure({
              containerName: container.name,
              imageRef: bundle.manifest.image.ref,
              imageId: bundle.manifest.image.id,
              providers: connectedTargets,
              failedProviders,
              stage: errSummary.includes('(auth)') ? 'auth' : 'upload',
              errorMessage: errSummary,
              timezone: policy.timezone,
            });
          }
        } finally {
          // ALWAYS delete temporary staging archive even on failure
          if (bundle?.bundleDir) {
            await fs.promises.rm(bundle.bundleDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }

      const finalStatus: 'success' | 'partial' | 'failed' =
        failedContainers === 0 && partialContainers === 0
          ? 'success'
          : succeededContainers > 0 || partialContainers > 0
            ? 'partial'
            : 'failed';

      this.repo.finishRun(runId, {
        status: finalStatus,
        totalContainers: selectedContainers.length,
        succeededContainers,
        failedContainers: failedContainers + partialContainers,
        summary: {
          targets: connectedTargets,
          totalBytes,
          partialContainers,
        },
      });

      const now = new Date();
      if (trigger !== 'single_container') {
        const nextRunAt = computeNextRunAt({
          intervalHours: policy.intervalHours,
          anchorTime: policy.anchorTime,
          timezone: policy.timezone,
          now,
        });
        this.repo.updatePolicy(policyId, {
          lastRunAt: now.toISOString(),
          nextRunAt: nextRunAt.toISOString(),
        });
      }

      this.repo.log(
        finalStatus === 'success' ? 'info' : finalStatus === 'partial' ? 'warn' : 'error',
        'backup',
        `Backup run #${runId} finished with status "${finalStatus}" (${succeededContainers}/${selectedContainers.length} succeeded, ${partialContainers} partial, ${failedContainers} failed).`,
      );

      if (finalStatus === 'success' && selectedContainers.length > 0) {
        await this.notifier.notifySuccess({
          runId,
          policyName: policy.name,
          totalContainers: selectedContainers.length,
          succeededContainers,
          totalBytes,
          targets: connectedTargets,
          timezone: policy.timezone,
        });
      }

      // Run retention cleanup after backup run
      await this.runRetentionPrune(policyId).catch((err) => {
        this.repo.log(
          'warn',
          'retention',
          `Post-backup retention prune failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
        );
      });

      return {
        runId,
        status: finalStatus,
        totalContainers: selectedContainers.length,
        succeededContainers,
        failedContainers: failedContainers + partialContainers,
      };
    } finally {
      this.activePolicyLocks.delete(policyId);
    }
  }

  async runRetentionPrune(policyId?: number): Promise<PruneResult> {
    if (this.pruneLock) {
      return {
        checkedSnapshots: 0,
        prunedSnapshots: 0,
        remoteDeletesAttempted: 0,
        remoteDeletesSucceeded: 0,
        errors: ['Retention prune is already running.'],
      };
    }
    this.pruneLock = true;
    const errors: string[] = [];
    let checkedSnapshots = 0;
    let prunedSnapshots = 0;
    let remoteDeletesAttempted = 0;
    let remoteDeletesSucceeded = 0;

    try {
      const policies = policyId
        ? [this.repo.getPolicy(policyId)].filter((p): p is BackupPolicy => p !== null)
        : this.repo.listPolicies();
      const allSnapshots = this.repo.listSnapshots({ limit: 500, includePruned: false });

      for (const policy of policies) {
        const policySnaps = allSnapshots.filter(
          (s) => s.policyId === policy.id || (policies.length === 1 && s.policyId === null),
        );
        checkedSnapshots += policySnaps.length;

        const expired = selectSnapshotsToPrune(policySnaps, {
          retentionHours: policy.retentionHours,
          minBackupsToKeep: policy.minBackupsToKeep,
        });

        for (const snap of expired) {
          let allDeletesOk = true;
          for (const upload of snap.uploads) {
            if (upload.status !== 'success' || !upload.remoteFolderId) continue;
            remoteDeletesAttempted++;
            try {
              const accessToken = await this.tokens.getValidAccessToken(upload.provider);
              await this.tokens.getProvider(upload.provider).deleteSnapshot(accessToken, upload.remoteFolderId);
              this.repo.markUploadPruned(upload.id);
              remoteDeletesSucceeded++;
            } catch (err) {
              allDeletesOk = false;
              const msg = redactSecrets(err instanceof Error ? err.message : String(err));
              errors.push(`${snap.snapshotName} on ${upload.provider}: ${msg}`);
            }
          }

          if (allDeletesOk) {
            this.repo.updateSnapshot(snap.id, {
              status: 'pruned',
              prunedAt: new Date().toISOString(),
            });
            prunedSnapshots++;
          }
        }
      }

      if (prunedSnapshots > 0 || errors.length > 0) {
        this.repo.log(
          errors.length > 0 ? 'warn' : 'info',
          'retention',
          `Retention prune completed: pruned ${prunedSnapshots}/${checkedSnapshots} snapshot(s), deleted ${remoteDeletesSucceeded}/${remoteDeletesAttempted} remote folder(s).`,
          errors.length > 0 ? { errors } : undefined,
        );
      }

      return {
        checkedSnapshots,
        prunedSnapshots,
        remoteDeletesAttempted,
        remoteDeletesSucceeded,
        errors,
      };
    } finally {
      this.pruneLock = false;
    }
  }
}

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly repo: Repository,
    private readonly orchestrator: BackupOrchestrator,
    private readonly tickIntervalMs = 30_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref?.();
    this.repo.log('info', 'scheduler', `Scheduler started (poll interval ${Math.round(this.tickIntervalMs / 1000)}s).`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const policies = this.repo.listPolicies();
      for (const policy of policies) {
        if (!policy.enabled || policy.paused) continue;
        if (!policy.nextRunAt) {
          const next = computeNextRunAt({
            intervalHours: policy.intervalHours,
            anchorTime: policy.anchorTime,
            timezone: policy.timezone,
            now,
          });
          this.repo.updatePolicy(policy.id, { nextRunAt: next.toISOString() });
          continue;
        }
        const dueMs = Date.parse(policy.nextRunAt);
        if (Number.isFinite(dueMs) && dueMs <= now.getTime()) {
          // Immediately advance next_run_at so overlapping ticks don't re-fire
          const next = computeNextRunAt({
            intervalHours: policy.intervalHours,
            anchorTime: policy.anchorTime,
            timezone: policy.timezone,
            now,
          });
          this.repo.updatePolicy(policy.id, { nextRunAt: next.toISOString() });
          await this.orchestrator.runBackupForPolicy(policy.id, 'scheduled');
        }
      }
    } catch (err) {
      this.repo.log(
        'error',
        'scheduler',
        `Scheduler tick error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
      );
    } finally {
      this.ticking = false;
    }
  }
}
