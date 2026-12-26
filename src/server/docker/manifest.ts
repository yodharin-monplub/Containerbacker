import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DeploymentManifest } from './types.js';

export const ARCHIVE_FILENAME = 'image.tar.gz';
export const MANIFEST_FILENAME = 'manifest.json';
export const CHECKSUMS_FILENAME = 'checksums.sha256';

export class ChecksumMismatchError extends Error {
  constructor(
    message: string,
    public readonly file: string,
    public readonly expected: string,
    public readonly actual: string,
  ) {
    super(message);
    this.name = 'ChecksumMismatchError';
  }
}

export interface ChecksumEntry {
  filename: string;
  sha256: string;
}

export function formatChecksumsFile(entries: ChecksumEntry[]): string {
  return entries.map((e) => `${e.sha256.toLowerCase()}  ${e.filename}`).join('\n') + '\n';
}

export function parseChecksumsFile(content: string): ChecksumEntry[] {
  const entries: ChecksumEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) {
      throw new Error(`Malformed checksum line: ${line}`);
    }
    const filename = path.basename(match[2].trim());
    if (filename !== match[2].trim() || filename === '.' || filename === '..') {
      throw new Error(`Unsafe filename in checksum file: ${match[2]}`);
    }
    entries.push({
      sha256: match[1].toLowerCase(),
      filename,
    });
  }
  return entries;
}

export function computeBufferSha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function verifyBundleChecksums(bundleDir: string): Promise<{
  verifiedFiles: string[];
}> {
  const checksumsPath = path.join(bundleDir, CHECKSUMS_FILENAME);
  if (!fs.existsSync(checksumsPath)) {
    throw new Error(`Missing ${CHECKSUMS_FILENAME} in backup bundle.`);
  }
  const content = await fs.promises.readFile(checksumsPath, 'utf8');
  const entries = parseChecksumsFile(content);
  if (entries.length === 0) {
    throw new Error(`${CHECKSUMS_FILENAME} is empty.`);
  }

  const requiredFiles = new Set([ARCHIVE_FILENAME, MANIFEST_FILENAME]);
  const presentInChecksum = new Set(entries.map((e) => e.filename));
  for (const req of requiredFiles) {
    if (!presentInChecksum.has(req)) {
      throw new Error(`${CHECKSUMS_FILENAME} is missing required entry for ${req}.`);
    }
  }

  const verifiedFiles: string[] = [];
  for (const entry of entries) {
    const targetPath = path.join(bundleDir, entry.filename);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Backup file missing for checksum verification: ${entry.filename}`);
    }
    const actual = await computeFileSha256(targetPath);
    if (actual !== entry.sha256) {
      throw new ChecksumMismatchError(
        `SHA-256 verification failed for ${entry.filename}: expected ${entry.sha256}, got ${actual}. Restore aborted before touching Docker.`,
        entry.filename,
        entry.sha256,
        actual,
      );
    }
    verifiedFiles.push(entry.filename);
  }

  return { verifiedFiles };
}

export function validateManifest(raw: unknown): DeploymentManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Deployment manifest is not a valid JSON object.');
  }
  const m = raw as Partial<DeploymentManifest>;
  if (m.schemaVersion !== 1) {
    throw new Error(`Unsupported manifest schemaVersion: ${String(m.schemaVersion)}`);
  }
  if (!m.containerName || typeof m.containerName !== 'string') {
    throw new Error('Manifest missing containerName.');
  }
  if (!m.image || typeof m.image !== 'object' || !m.image.id) {
    throw new Error('Manifest missing image metadata.');
  }
  return m as DeploymentManifest;
}

export function isRawImageIdRef(ref: string): boolean {
  const trimmed = ref.trim();
  return (
    trimmed.startsWith('sha256:') ||
    /^[0-9a-f]{12,64}$/i.test(trimmed)
  );
}
