import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARCHIVE_FILENAME,
  CHECKSUMS_FILENAME,
  ChecksumMismatchError,
  MANIFEST_FILENAME,
  computeBufferSha256,
  formatChecksumsFile,
  isRawImageIdRef,
  parseChecksumsFile,
  verifyBundleChecksums,
} from '../../src/server/docker/manifest.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

describe('manifest & checksum utilities', () => {
  it('formats and parses sha256sum entries and blocks path traversal', () => {
    const hash = 'a'.repeat(64);
    const formatted = formatChecksumsFile([{ filename: ARCHIVE_FILENAME, sha256: hash }]);
    expect(parseChecksumsFile(formatted)).toEqual([{ filename: ARCHIVE_FILENAME, sha256: hash }]);
    expect(() => parseChecksumsFile(`${hash}  ../evil.tar.gz\n`)).toThrow(/Unsafe filename/);
  });

  it('verifies intact bundles and throws ChecksumMismatchError on corruption', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cb-manifest-'));
    tempDirs.push(dir);

    const archiveData = Buffer.from('fake-gzip-bytes');
    const manifestData = JSON.stringify({ schemaVersion: 1, containerName: 'test' });
    await fs.promises.writeFile(path.join(dir, ARCHIVE_FILENAME), archiveData);
    await fs.promises.writeFile(path.join(dir, MANIFEST_FILENAME), manifestData);
    await fs.promises.writeFile(
      path.join(dir, CHECKSUMS_FILENAME),
      formatChecksumsFile([
        { filename: ARCHIVE_FILENAME, sha256: computeBufferSha256(archiveData) },
        { filename: MANIFEST_FILENAME, sha256: computeBufferSha256(manifestData) },
      ]),
    );

    const ok = await verifyBundleChecksums(dir);
    expect(ok.verifiedFiles).toEqual([ARCHIVE_FILENAME, MANIFEST_FILENAME]);

    // Corrupt archive
    await fs.promises.writeFile(path.join(dir, ARCHIVE_FILENAME), Buffer.from('corrupted!'));
    await expect(verifyBundleChecksums(dir)).rejects.toBeInstanceOf(ChecksumMismatchError);
  });

  it('detects raw untagged image IDs accurately', () => {
    expect(isRawImageIdRef('sha256:abbdc459dc02')).toBe(true);
    expect(isRawImageIdRef('e0b443c69aa3')).toBe(true);
    expect(isRawImageIdRef('nginx:alpine')).toBe(false);
    expect(isRawImageIdRef('ghcr.io/org/app:v1.2.3')).toBe(false);
  });
});
