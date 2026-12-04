import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checksumOf, fileChecksum } from '../../src/runtime/checksums.js';

const hex = (base64: string): string => Buffer.from(base64, 'base64').toString('hex');

/** Bit-at-a-time reflected CRC-32C, written apart from the table-driven code under test. */
function referenceCrc32c(bytes: Buffer): string {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

/** Bit-at-a-time reflected CRC-64/NVME on a BigInt. */
function referenceCrc64nvme(bytes: Buffer): string {
  const poly = 0x9a6c9329ac4bc9b5n;
  const mask = (1n << 64n) - 1n;
  let crc = mask;
  for (const byte of bytes) {
    crc ^= BigInt(byte);
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1n ? (crc >> 1n) ^ poly : crc >> 1n;
  }
  return (crc ^ mask).toString(16).padStart(16, '0');
}

describe('checksums', () => {
  it('gives the published check values for "123456789"', () => {
    const check = Buffer.from('123456789');
    expect(hex(checksumOf('crc32', check))).toBe('cbf43926');
    expect(hex(checksumOf('crc32c', check))).toBe('e3069283');
    expect(hex(checksumOf('crc64nvme', check))).toBe('ae8b14860a799888');
    for (const algorithm of ['md5', 'sha1', 'sha256'] as const) {
      expect(checksumOf(algorithm, check)).toBe(
        createHash(algorithm).update(check).digest('base64')
      );
    }
  });

  it('gives the empty input its check value', () => {
    expect(hex(checksumOf('crc32c', Buffer.alloc(0)))).toBe('00000000');
    expect(hex(checksumOf('crc64nvme', Buffer.alloc(0)))).toBe('0000000000000000');
  });

  describe('over a long input in many pieces', () => {
    // Not a multiple of 8, and longer than one 64 KiB read, so both the eight-byte loop and the
    // byte loop run, and a file is read in several chunks.
    const bytes = randomBytes(150_007);
    let dir: string;
    let file: string;

    beforeAll(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'checksums-'));
      file = path.join(dir, 'long.bin');
      await writeFile(file, bytes);
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('matches a bit-at-a-time reference, however the input is split', async () => {
      const crc32c = referenceCrc32c(bytes);
      const crc64 = referenceCrc64nvme(bytes);
      // Pieces that end mid-word, so the state crosses pieces at every offset mod 8.
      const pieces = [1, 3, 5, 7, 9, 4096 + 3, 65_536 + 5].reduce<Buffer[]>((out, size) => {
        const used = out.reduce((sum, piece) => sum + piece.length, 0);
        return [...out, bytes.subarray(used, used + size)];
      }, []);
      const used = pieces.reduce((sum, piece) => sum + piece.length, 0);
      pieces.push(bytes.subarray(used));

      expect(hex(checksumOf('crc32c', bytes))).toBe(crc32c);
      expect(hex(checksumOf('crc64nvme', bytes))).toBe(crc64);
      expect(hex(checksumOf('crc32c', ...pieces))).toBe(crc32c);
      expect(hex(checksumOf('crc64nvme', ...pieces))).toBe(crc64);
      expect(hex(await fileChecksum(file, 'crc32c'))).toBe(crc32c);
      expect(hex(await fileChecksum(file, 'crc64nvme'))).toBe(crc64);
      expect(await fileChecksum(file, 'sha256')).toBe(
        createHash('sha256').update(bytes).digest('base64')
      );
    });
  });
});
