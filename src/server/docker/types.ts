export interface PortBindingEntry {
  hostIp: string;
  hostPort: string;
}

export interface MountSpec {
  type: 'bind' | 'volume' | 'tmpfs' | 'npipe' | 'cluster' | 'image';
  name?: string;
  source: string;
  destination: string;
  mode?: string;
  rw: boolean;
  propagation?: string;
}

export interface NetworkAttachmentSpec {
  name: string;
  aliases?: string[];
  ipv4Address?: string;
  ipv6Address?: string;
  links?: string[];
}

export interface RestartPolicySpec {
  name: string;
  maximumRetryCount: number;
}

export interface DeploymentManifest {
  schemaVersion: 1;
  capturedAt: string;
  containerId: string;
  containerName: string;
  image: {
    ref: string;
    id: string;
    repoTags: string[];
    repoDigests: string[];
    architecture: string;
    os: string;
  };
  hostname: string;
  domainname: string;
  user: string;
  workingDir: string;
  entrypoint: string[] | null;
  cmd: string[] | null;
  env: string[];
  labels: Record<string, string>;
  exposedPorts: string[];
  portBindings: Record<string, PortBindingEntry[]>;
  binds: string[];
  mounts: MountSpec[];
  networks: NetworkAttachmentSpec[];
  networkMode: string;
  restartPolicy: RestartPolicySpec;
  privileged: boolean;
  capAdd: string[] | null;
  capDrop: string[] | null;
  extraHosts: string[] | null;
  stopSignal?: string;
  stopTimeout?: number;
  tty: boolean;
  openStdin: boolean;
}

export interface ContainerSummary {
  id: string;
  shortId: string;
  name: string;
  state: string;
  status: string;
  createdAt: string;
  imageRef: string;
  imageId: string;
  imageTags: string[];
  imageDigests: string[];
  ports: Array<{
    containerPort: string;
    hostIp: string;
    hostPort: string;
  }>;
  mounts: MountSpec[];
  networks: string[];
  restartPolicy: RestartPolicySpec;
  composeProject: string | null;
  composeService: string | null;
  labels: Record<string, string>;
}

export interface ExportedBundle {
  bundleDir: string;
  snapshotName: string;
  containerFolderName: string;
  backupFolderName: string;
  manifest: DeploymentManifest;
  archivePath: string;
  manifestPath: string;
  checksumsPath: string;
  archiveSizeBytes: number;
  sha256Archive: string;
  sha256Manifest: string;
}

export interface RestoreConflict {
  type: 'name' | 'port';
  message: string;
  existingContainerId?: string;
  existingContainerName?: string;
  port?: string;
}

export interface RestoreWarning {
  type: 'bind_mount_missing' | 'bind_mount_external' | 'network_missing' | 'image_untagged';
  message: string;
  path?: string;
  network?: string;
}

export interface RestorePreview {
  containerName: string;
  imageRef: string;
  imageId: string;
  portBindings: Record<string, PortBindingEntry[]>;
  mounts: MountSpec[];
  networks: NetworkAttachmentSpec[];
  restartPolicy: RestartPolicySpec;
  env: Array<{ key: string; value: string; sensitive: boolean }>;
  entrypoint: string[] | null;
  cmd: string[] | null;
  workingDir: string;
  conflicts: RestoreConflict[];
  warnings: RestoreWarning[];
}

export interface RedeployOptions {
  conflictStrategy: 'abort' | 'replace' | 'copy';
  containerNameOverride?: string;
  portOverrides?: Record<string, PortBindingEntry[]>;
  startAfterCreate: boolean;
}

export interface RedeployResult {
  containerId: string;
  containerName: string;
  imageRef: string;
  started: boolean;
  replacedContainerId: string | null;
  createdNetworks: string[];
  warnings: string[];
}
