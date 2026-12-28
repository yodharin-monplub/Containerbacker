import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import Docker from 'dockerode';
import { isSensitiveEnvKey, sanitizePathSegment } from '../crypto.js';
import {
  ARCHIVE_FILENAME,
  CHECKSUMS_FILENAME,
  MANIFEST_FILENAME,
  computeBufferSha256,
  formatChecksumsFile,
  isRawImageIdRef,
  validateManifest,
  verifyBundleChecksums,
} from './manifest.js';
import type {
  ContainerSummary,
  DeploymentManifest,
  ExportedBundle,
  MountSpec,
  NetworkAttachmentSpec,
  PortBindingEntry,
  RedeployOptions,
  RedeployResult,
  RestoreConflict,
  RestorePreview,
  RestoreWarning,
} from './types.js';

const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none']);

function buildDockerClient(dockerHost: string): Docker {
  if (dockerHost.startsWith('unix://')) {
    return new Docker({ socketPath: dockerHost.slice('unix://'.length) });
  }
  if (dockerHost.startsWith('/')) {
    return new Docker({ socketPath: dockerHost });
  }
  if (dockerHost.startsWith('tcp://') || dockerHost.startsWith('http://') || dockerHost.startsWith('https://')) {
    const normalized = dockerHost.startsWith('tcp://') ? `http://${dockerHost.slice(6)}` : dockerHost;
    const url = new URL(normalized);
    return new Docker({
      protocol: url.protocol === 'https:' ? 'https' : 'http',
      host: url.hostname,
      port: url.port ? Number(url.port) : url.protocol === 'https:' ? 2376 : 2375,
    });
  }
  return new Docker({ socketPath: dockerHost });
}

function normalizeContainerName(raw: string): string {
  return raw.replace(/^\/+/, '');
}

export function formatBackupFolderTimestamp(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replace(/:/g, '-')}Z`;
}

function formatSnapshotTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function mapMounts(rawMounts: Docker.ContainerInspectInfo['Mounts'] | undefined): MountSpec[] {
  if (!Array.isArray(rawMounts)) return [];
  return rawMounts.map((m) => ({
    type: (m.Type as MountSpec['type']) || 'volume',
    name: m.Name || undefined,
    source: m.Source || '',
    destination: m.Destination || '',
    mode: m.Mode || undefined,
    rw: Boolean(m.RW),
    propagation: m.Propagation || undefined,
  }));
}

function mapPortBindings(
  rawBindings: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | undefined,
): Record<string, PortBindingEntry[]> {
  const result: Record<string, PortBindingEntry[]> = {};
  if (!rawBindings) return result;
  for (const [containerPort, entries] of Object.entries(rawBindings)) {
    if (!entries || entries.length === 0) continue;
    result[containerPort] = entries.map((e) => ({
      hostIp: e.HostIp ?? '',
      hostPort: e.HostPort ?? '',
    }));
  }
  return result;
}

function mapNetworks(
  networks: Record<string, Docker.NetworkInfo> | undefined,
): NetworkAttachmentSpec[] {
  if (!networks) return [];
  return Object.entries(networks).map(([name, info]) => ({
    name,
    aliases: Array.isArray(info.Aliases) ? info.Aliases : undefined,
    ipv4Address: info.IPAMConfig?.IPv4Address || undefined,
    ipv6Address: info.IPAMConfig?.IPv6Address || undefined,
    links: Array.isArray(info.Links) ? info.Links : undefined,
  }));
}

export class DockerService {
  private readonly docker: Docker;

  constructor(private readonly dockerHost: string) {
    this.docker = buildDockerClient(dockerHost);
  }

  getClient(): Docker {
    return this.docker;
  }

  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async getEngineInfo(): Promise<{
    reachable: boolean;
    version: string | null;
    osType: string | null;
    architecture: string | null;
    containersTotal: number;
    containersRunning: number;
    containersStopped: number;
    error: string | null;
  }> {
    try {
      const [version, info] = await Promise.all([this.docker.version(), this.docker.info()]);
      return {
        reachable: true,
        version: version.Version ?? null,
        osType: info.OSType ?? null,
        architecture: info.Architecture ?? null,
        containersTotal: info.Containers ?? 0,
        containersRunning: info.ContainersRunning ?? 0,
        containersStopped: (info.ContainersPaused ?? 0) + (info.ContainersStopped ?? 0),
        error: null,
      };
    } catch (err) {
      return {
        reachable: false,
        version: null,
        osType: null,
        architecture: null,
        containersTotal: 0,
        containersRunning: 0,
        containersStopped: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listContainers(): Promise<ContainerSummary[]> {
    const list = await this.docker.listContainers({ all: true });
    const results: ContainerSummary[] = [];
    const imageCache = new Map<string, { repoTags: string[]; repoDigests: string[] }>();

    for (const item of list) {
      const name = normalizeContainerName(item.Names?.[0] ?? item.Id.slice(0, 12));
      const labels = item.Labels ?? {};
      let imageTags: string[] = [];
      let imageDigests: string[] = [];
      let restartPolicy = { name: 'no', maximumRetryCount: 0 };
      let mounts: MountSpec[] = [];
      let networks = Object.keys(item.NetworkSettings?.Networks ?? {});
      let portEntries: ContainerSummary['ports'] = [];

      try {
        const inspect = await this.docker.getContainer(item.Id).inspect();
        restartPolicy = {
          name: inspect.HostConfig?.RestartPolicy?.Name || 'no',
          maximumRetryCount: inspect.HostConfig?.RestartPolicy?.MaximumRetryCount ?? 0,
        };
        mounts = mapMounts(inspect.Mounts);
        networks = Object.keys(inspect.NetworkSettings?.Networks ?? {});

        const bindings = mapPortBindings(inspect.HostConfig?.PortBindings);
        for (const [containerPort, bList] of Object.entries(bindings)) {
          for (const b of bList) {
            portEntries.push({
              containerPort,
              hostIp: b.hostIp,
              hostPort: b.hostPort,
            });
          }
        }

        const cached = imageCache.get(inspect.Image);
        if (cached) {
          imageTags = cached.repoTags;
          imageDigests = cached.repoDigests;
        } else {
          try {
            const imgInfo = await this.docker.getImage(inspect.Image).inspect();
            imageTags = imgInfo.RepoTags ?? [];
            imageDigests = imgInfo.RepoDigests ?? [];
            imageCache.set(inspect.Image, { repoTags: imageTags, repoDigests: imageDigests });
          } catch {
            // Image metadata unavailable
          }
        }
      } catch {
        // Container may have vanished mid-scan; fall back to summary info
        portEntries = (item.Ports ?? [])
          .filter((p) => p.PublicPort)
          .map((p) => ({
            containerPort: `${p.PrivatePort}/${p.Type}`,
            hostIp: p.IP ?? '',
            hostPort: String(p.PublicPort),
          }));
      }

      results.push({
        id: item.Id,
        shortId: item.Id.slice(0, 12),
        name,
        state: item.State,
        status: item.Status,
        createdAt: new Date(item.Created * 1000).toISOString(),
        imageRef: item.Image,
        imageId: item.ImageID,
        imageTags,
        imageDigests,
        ports: portEntries,
        mounts,
        networks,
        restartPolicy,
        composeProject: labels['com.docker.compose.project'] ?? null,
        composeService: labels['com.docker.compose.service'] ?? null,
        labels,
      });
    }

    return results.sort((a, b) => a.name.localeCompare(b.name));
  }

  async captureManifest(containerId: string): Promise<DeploymentManifest> {
    const inspect = await this.docker.getContainer(containerId).inspect();
    const imgInspect = await this.docker.getImage(inspect.Image).inspect();
    const repoTags = imgInspect.RepoTags ?? [];
    const repoDigests = imgInspect.RepoDigests ?? [];

    const configuredImage = inspect.Config?.Image ?? '';
    let preferredRef = configuredImage;
    if (!preferredRef || isRawImageIdRef(preferredRef)) {
      preferredRef = repoTags.find((t) => !t.includes('<none>')) || inspect.Image;
    }

    const hostCfg = inspect.HostConfig;
    const rawRestart = hostCfg?.RestartPolicy;

    const rawConfig = inspect.Config as (typeof inspect.Config & {
      StopSignal?: string;
      StopTimeout?: number;
    });

    return {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      containerId: inspect.Id,
      containerName: normalizeContainerName(inspect.Name),
      image: {
        ref: preferredRef,
        id: inspect.Image,
        repoTags,
        repoDigests,
        architecture: imgInspect.Architecture || 'amd64',
        os: imgInspect.Os || 'linux',
      },
      hostname: inspect.Config?.Hostname ?? '',
      domainname: inspect.Config?.Domainname ?? '',
      user: inspect.Config?.User ?? '',
      workingDir: inspect.Config?.WorkingDir ?? '',
      entrypoint: inspect.Config?.Entrypoint
        ? Array.isArray(inspect.Config.Entrypoint)
          ? inspect.Config.Entrypoint
          : [inspect.Config.Entrypoint]
        : null,
      cmd: inspect.Config?.Cmd ?? null,
      env: inspect.Config?.Env ?? [],
      labels: inspect.Config?.Labels ?? {},
      exposedPorts: Object.keys(inspect.Config?.ExposedPorts ?? {}),
      portBindings: mapPortBindings(hostCfg?.PortBindings),
      binds: hostCfg?.Binds ?? [],
      mounts: mapMounts(inspect.Mounts),
      networks: mapNetworks(inspect.NetworkSettings?.Networks),
      networkMode: hostCfg?.NetworkMode ?? 'default',
      restartPolicy: {
        name: rawRestart?.Name || 'no',
        maximumRetryCount: rawRestart?.MaximumRetryCount ?? 0,
      },
      privileged: Boolean(hostCfg?.Privileged),
      capAdd: hostCfg?.CapAdd ?? null,
      capDrop: hostCfg?.CapDrop ?? null,
      extraHosts: hostCfg?.ExtraHosts ?? null,
      stopSignal: rawConfig?.StopSignal || undefined,
      stopTimeout: rawConfig?.StopTimeout ?? undefined,
      tty: Boolean(inspect.Config?.Tty),
      openStdin: Boolean(inspect.Config?.OpenStdin),
    };
  }

  async exportSnapshotBundle(
    containerId: string,
    stagingRootDir: string,
    now = new Date(),
  ): Promise<ExportedBundle> {
    await fs.promises.mkdir(stagingRootDir, { recursive: true });
    const manifest = await this.captureManifest(containerId);

    const containerFolderName = sanitizePathSegment(manifest.containerName, 80);
    const backupFolderName = formatBackupFolderTimestamp(now);
    const snapshotName = `${containerFolderName}/${backupFolderName}`;
    const rand = crypto.randomBytes(3).toString('hex');
    const stagingDirName = `${containerFolderName}_${backupFolderName}_${rand}`;
    const bundleDir = path.join(stagingRootDir, stagingDirName);
    await fs.promises.mkdir(bundleDir, { recursive: true });

    const archivePath = path.join(bundleDir, ARCHIVE_FILENAME);
    const manifestPath = path.join(bundleDir, MANIFEST_FILENAME);
    const checksumsPath = path.join(bundleDir, CHECKSUMS_FILENAME);

    try {
      // Save by repo:tag if available and non-ID so `docker load` preserves the tag;
      // otherwise fall back to the immutable image ID (sha256:...).
      const validTag =
        !isRawImageIdRef(manifest.image.ref) && manifest.image.repoTags.includes(manifest.image.ref)
          ? manifest.image.ref
          : manifest.image.repoTags.find((t) => !t.includes('<none>')) ?? manifest.image.id;

      const exportStream = await this.docker.getImage(validTag).get();
      const gzip = zlib.createGzip({ level: 6 });

      const hasher = crypto.createHash('sha256');
      let archiveSizeBytes = 0;
      const hashTap = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hasher.update(chunk);
          archiveSizeBytes += chunk.length;
          callback(null, chunk);
        },
      });

      const outStream = fs.createWriteStream(archivePath);
      await pipeline(exportStream, gzip, hashTap, outStream);

      const sha256Archive = hasher.digest('hex');
      const manifestContent = JSON.stringify(manifest, null, 2) + '\n';
      const sha256Manifest = computeBufferSha256(manifestContent);
      await fs.promises.writeFile(manifestPath, manifestContent, 'utf8');

      const checksumsContent = formatChecksumsFile([
        { filename: ARCHIVE_FILENAME, sha256: sha256Archive },
        { filename: MANIFEST_FILENAME, sha256: sha256Manifest },
      ]);
      await fs.promises.writeFile(checksumsPath, checksumsContent, 'utf8');

      return {
        bundleDir,
        snapshotName,
        containerFolderName,
        backupFolderName,
        manifest,
        archivePath,
        manifestPath,
        checksumsPath,
        archiveSizeBytes,
        sha256Archive,
        sha256Manifest,
      };
    } catch (err) {
      await fs.promises.rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  async previewRestore(manifest: DeploymentManifest): Promise<RestorePreview> {
    const conflicts: RestoreConflict[] = [];
    const warnings: RestoreWarning[] = [];

    const existingContainers = await this.docker.listContainers({ all: true });
    for (const c of existingContainers) {
      const cName = normalizeContainerName(c.Names?.[0] ?? '');
      if (cName === manifest.containerName) {
        conflicts.push({
          type: 'name',
          message: `Container "${cName}" already exists (${c.State}).`,
          existingContainerId: c.Id,
          existingContainerName: cName,
        });
      }

      if (c.State === 'running' && c.Ports) {
        for (const p of c.Ports) {
          if (!p.PublicPort) continue;
          const existingHostPort = String(p.PublicPort);
          for (const [containerPort, bindings] of Object.entries(manifest.portBindings)) {
            for (const b of bindings) {
              if (b.hostPort && b.hostPort === existingHostPort) {
                conflicts.push({
                  type: 'port',
                  message: `Host port ${b.hostPort} (for ${containerPort}) is currently used by running container "${cName}".`,
                  existingContainerId: c.Id,
                  existingContainerName: cName,
                  port: b.hostPort,
                });
              }
            }
          }
        }
      }
    }

    // Check bind mounts on host disk
    for (const mount of manifest.mounts) {
      if (mount.type === 'bind') {
        warnings.push({
          type: 'bind_mount_external',
          message: `Bind mount ${mount.source} -> ${mount.destination}: host data is NOT inside the image archive.`,
          path: mount.source,
        });
        if (mount.source && !fs.existsSync(mount.source)) {
          warnings.push({
            type: 'bind_mount_missing',
            message: `Host path "${mount.source}" does not currently exist.`,
            path: mount.source,
          });
        }
      }
    }

    // Check custom networks
    const existingNets = await this.docker.listNetworks();
    const netNames = new Set(existingNets.map((n) => n.Name));
    for (const net of manifest.networks) {
      if (!BUILTIN_NETWORKS.has(net.name) && !netNames.has(net.name)) {
        warnings.push({
          type: 'network_missing',
          message: `Docker network "${net.name}" does not exist and will be created as a bridge network on redeploy.`,
          network: net.name,
        });
      }
    }

    if (isRawImageIdRef(manifest.image.ref)) {
      warnings.push({
        type: 'image_untagged',
        message: `Original container used an untagged image ID (${manifest.image.id.slice(0, 19)}). Restore will reference the immutable image ID.`,
      });
    }

    const envPreview = manifest.env.map((entry) => {
      const eqIdx = entry.indexOf('=');
      if (eqIdx === -1) {
        return { key: entry, value: '', sensitive: false };
      }
      const key = entry.slice(0, eqIdx);
      const value = entry.slice(eqIdx + 1);
      return { key, value, sensitive: isSensitiveEnvKey(key) };
    });

    return {
      containerName: manifest.containerName,
      imageRef: manifest.image.ref,
      imageId: manifest.image.id,
      portBindings: manifest.portBindings,
      mounts: manifest.mounts,
      networks: manifest.networks,
      restartPolicy: manifest.restartPolicy,
      env: envPreview,
      entrypoint: manifest.entrypoint,
      cmd: manifest.cmd,
      workingDir: manifest.workingDir,
      conflicts,
      warnings,
    };
  }

  async redeployFromBundle(bundleDir: string, options: RedeployOptions): Promise<RedeployResult> {
    // 1. Verify SHA-256 checksums before touching Docker daemon
    await verifyBundleChecksums(bundleDir);

    // 2. Parse & validate manifest
    const manifestRaw = await fs.promises.readFile(path.join(bundleDir, MANIFEST_FILENAME), 'utf8');
    const manifest = validateManifest(JSON.parse(manifestRaw));

    // 3. Stream gunzip -> docker load
    const archivePath = path.join(bundleDir, ARCHIVE_FILENAME);
    const readStream = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const tarStream = readStream.pipe(gunzip);
    readStream.on('error', (err) => gunzip.destroy(err));

    const loadResStream = await this.docker.loadImage(tarStream);
    const loadedFrames = await new Promise<Array<{ stream?: string; error?: string; errorDetail?: { message?: string } }>>(
      (resolve, reject) => {
        this.docker.modem.followProgress(loadResStream, (err, res) => {
          if (err) reject(err);
          else resolve((res ?? []) as Array<{ stream?: string; error?: string; errorDetail?: { message?: string } }>);
        });
      },
    );

    for (const frame of loadedFrames) {
      if (frame.error || frame.errorDetail?.message) {
        throw new Error(`docker load failed: ${frame.errorDetail?.message || frame.error}`);
      }
    }

    // 4. Confirm which image reference exists locally
    let imageToUse = manifest.image.ref;
    const candidates = [
      manifest.image.ref,
      ...(manifest.image.repoTags ?? []).filter((t) => !t.includes('<none>')),
      manifest.image.id,
    ];
    let resolvedImage = false;
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        await this.docker.getImage(candidate).inspect();
        imageToUse = candidate;
        resolvedImage = true;
        break;
      } catch {
        // try next candidate
      }
    }
    if (!resolvedImage) {
      throw new Error(
        `Image loaded, but could not locate ${manifest.image.ref} or ${manifest.image.id} in local Docker daemon.`,
      );
    }

    // 5. Resolve target container name & conflicts (ONLY after image loaded!)
    const warnings: string[] = [];
    let targetName = options.containerNameOverride?.trim()
      ? normalizeContainerName(options.containerNameOverride.trim())
      : manifest.containerName;

    const existingList = await this.docker.listContainers({ all: true });
    const existingMatch = existingList.find(
      (c) => normalizeContainerName(c.Names?.[0] ?? '') === targetName,
    );

    let replacedContainerId: string | null = null;
    if (existingMatch) {
      if (options.conflictStrategy === 'abort') {
        throw new Error(
          `Container "${targetName}" already exists. Choose "replace", "copy", or provide a different container name.`,
        );
      } else if (options.conflictStrategy === 'replace') {
        const oldContainer = this.docker.getContainer(existingMatch.Id);
        if (existingMatch.State === 'running' || existingMatch.State === 'restarting') {
          await oldContainer.stop({ t: 10 }).catch(() => undefined);
        }
        await oldContainer.remove({ force: false });
        replacedContainerId = existingMatch.Id;
      } else if (options.conflictStrategy === 'copy') {
        const suffix = formatSnapshotTimestamp(new Date()).toLowerCase();
        targetName = `${targetName}-restored-${suffix.slice(-6)}`;
        warnings.push(`Name conflict detected; deploying as "${targetName}".`);
      }
    }

    // 6. Ensure non-builtin Docker networks exist
    const createdNetworks: string[] = [];
    const existingNets = await this.docker.listNetworks();
    const netNames = new Set(existingNets.map((n) => n.Name));

    for (const net of manifest.networks) {
      if (!BUILTIN_NETWORKS.has(net.name) && !netNames.has(net.name)) {
        await this.docker.createNetwork({ Name: net.name, Driver: 'bridge', CheckDuplicate: true });
        netNames.add(net.name);
        createdNetworks.push(net.name);
      }
    }

    // 7. Build Docker CreateOptions from manifest
    const effectiveBindings = options.portOverrides ?? manifest.portBindings;
    const dockerPortBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    const exposedPorts: Record<string, Record<string, never>> = {};

    for (const p of manifest.exposedPorts) {
      exposedPorts[p] = {};
    }
    for (const [containerPort, entries] of Object.entries(effectiveBindings)) {
      exposedPorts[containerPort] = {};
      dockerPortBindings[containerPort] = entries.map((e) => ({
        HostIp: e.hostIp ?? '',
        HostPort: e.hostPort ?? '',
      }));
    }

    // Reconstruct binds safely (skip empty entries)
    const binds = manifest.binds.filter(Boolean);

    const primaryNetwork = manifest.networks[0];
    const effectiveNetworkMode =
      manifest.networkMode === 'default' && primaryNetwork?.name
        ? primaryNetwork.name
        : manifest.networkMode.startsWith('container:')
          ? 'default'
          : manifest.networkMode || 'default';

    if (manifest.networkMode.startsWith('container:')) {
      warnings.push(
        `Original container used networkMode "${manifest.networkMode}"; defaulted to "${effectiveNetworkMode}".`,
      );
    }

    const createOpts: Docker.ContainerCreateOptions = {
      name: targetName,
      Image: imageToUse,
      Hostname: options.conflictStrategy === 'copy' ? undefined : manifest.hostname || undefined,
      Domainname: manifest.domainname || undefined,
      User: manifest.user || undefined,
      WorkingDir: manifest.workingDir || undefined,
      Entrypoint: manifest.entrypoint ?? undefined,
      Cmd: manifest.cmd ?? undefined,
      Env: manifest.env.length > 0 ? manifest.env : undefined,
      Labels: Object.keys(manifest.labels).length > 0 ? manifest.labels : undefined,
      ExposedPorts: Object.keys(exposedPorts).length > 0 ? exposedPorts : undefined,
      Tty: manifest.tty,
      OpenStdin: manifest.openStdin,
      StopSignal: manifest.stopSignal,
      StopTimeout: manifest.stopTimeout,
      HostConfig: {
        PortBindings: Object.keys(dockerPortBindings).length > 0 ? dockerPortBindings : undefined,
        Binds: binds.length > 0 ? binds : undefined,
        RestartPolicy:
          manifest.restartPolicy.name && manifest.restartPolicy.name !== 'no'
            ? {
                Name: manifest.restartPolicy.name,
                MaximumRetryCount: manifest.restartPolicy.maximumRetryCount || 0,
              }
            : { Name: '' },
        NetworkMode: effectiveNetworkMode,
        Privileged: manifest.privileged || undefined,
        CapAdd: manifest.capAdd ?? undefined,
        CapDrop: manifest.capDrop ?? undefined,
        ExtraHosts: manifest.extraHosts ?? undefined,
      },
    };

    const created = await this.docker.createContainer(createOpts);

    // Attach secondary networks if any
    for (let i = 0; i < manifest.networks.length; i++) {
      const net = manifest.networks[i];
      if (net.name === effectiveNetworkMode || BUILTIN_NETWORKS.has(net.name)) continue;
      if (i === 0 && effectiveNetworkMode === 'default' && net.name === 'bridge') continue;
      try {
        await this.docker.getNetwork(net.name).connect({
          Container: created.id,
          EndpointConfig: {
            Aliases: net.aliases,
          },
        });
      } catch (err) {
        warnings.push(
          `Could not attach secondary network "${net.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    let started = false;
    if (options.startAfterCreate) {
      await created.start();
      started = true;
    }

    return {
      containerId: created.id,
      containerName: targetName,
      imageRef: imageToUse,
      started,
      replacedContainerId,
      createdNetworks,
      warnings,
    };
  }
}
