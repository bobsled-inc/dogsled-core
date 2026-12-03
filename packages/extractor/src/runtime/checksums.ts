import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { crc32 } from 'node:zlib';

import type { ChecksumAlgorithm } from '../framework/core/index.js';

/** Reflected CRC-32C (Castagnoli) polynomial, as S3 and GCS use it. */
const CRC32C_POLY = 0x82f63b78;
/** Reflected CRC-64/NVME polynomial, as S3 uses it, in two 32-bit halves. */
const CRC64_POLY_HI = 0x9a6c9329;
const CRC64_POLY_LO = 0xac4bc9b5;

/**
 * Slicing-by-8 tables: `tables[k][n]` is the CRC of byte `n` followed by `k` zero bytes, so a loop
 * folds in eight bytes at a time. Signed 32-bit values keep V8 on small integers.
 */
function crc32Tables(poly: number): Int32Array[] {
  const tables = Array.from({ length: 8 }, () => new Int32Array(256));
  for (let n = 0; n < 256; n += 1) {
    let crc = n;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ poly : crc >>> 1;
    tables[0]![n] = crc;
  }
  for (let k = 1; k < 8; k += 1) {
    for (let n = 0; n < 256; n += 1) {
      const previous = tables[k - 1]![n]!;
      tables[k]![n] = (previous >>> 8) ^ tables[0]![previous & 0xff]!;
    }
  }
  return tables;
}

/** The same tables for a 64-bit CRC, each entry split into a high and a low half. */
function crc64Tables(polyHi: number, polyLo: number): { hi: Int32Array[]; lo: Int32Array[] } {
  const hi = Array.from({ length: 8 }, () => new Int32Array(256));
  const lo = Array.from({ length: 8 }, () => new Int32Array(256));
  for (let n = 0; n < 256; n += 1) {
    let h = 0;
    let l = n;
    for (let bit = 0; bit < 8; bit += 1) {
      const carry = l & 1;
      l = (l >>> 1) | (h << 31);
      h >>>= 1;
      if (carry) {
        h ^= polyHi;
        l ^= polyLo;
      }
    }
    hi[0]![n] = h;
    lo[0]![n] = l;
  }
  for (let k = 1; k < 8; k += 1) {
    for (let n = 0; n < 256; n += 1) {
      const h = hi[k - 1]![n]!;
      const l = lo[k - 1]![n]!;
      const index = l & 0xff;
      lo[k]![n] = ((l >>> 8) | (h << 24)) ^ lo[0]![index]!;
      hi[k]![n] = (h >>> 8) ^ hi[0]![index]!;
    }
  }
  return { hi, lo };
}

const CRC32C_TABLES = crc32Tables(CRC32C_POLY);
const CRC64_TABLES = crc64Tables(CRC64_POLY_HI, CRC64_POLY_LO);

interface Digest {
  update(chunk: Buffer): void;
  /** The digest's bytes, big-endian for a CRC. */
  digest(): Buffer;
}

function crc32cDigest(): Digest {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = CRC32C_TABLES as [
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
  ];
  let crc = -1;
  return {
    update(chunk) {
      let i = 0;
      const end8 = chunk.length - (chunk.length % 8);
      for (; i < end8; i += 8) {
        const a =
          crc ^ (chunk[i]! | (chunk[i + 1]! << 8) | (chunk[i + 2]! << 16) | (chunk[i + 3]! << 24));
        crc =
          t7[a & 0xff]! ^
          t6[(a >>> 8) & 0xff]! ^
          t5[(a >>> 16) & 0xff]! ^
          t4[a >>> 24]! ^
          t3[chunk[i + 4]!]! ^
          t2[chunk[i + 5]!]! ^
          t1[chunk[i + 6]!]! ^
          t0[chunk[i + 7]!]!;
      }
      for (; i < chunk.length; i += 1) crc = t0[(crc ^ chunk[i]!) & 0xff]! ^ (crc >>> 8);
    },
    digest() {
      const out = Buffer.alloc(4);
      out.writeInt32BE(~crc);
      return out;
    },
  };
}

function crc64nvmeDigest(): Digest {
  const { hi: th, lo: tl } = CRC64_TABLES;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = th as [
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
  ];
  const [l0, l1, l2, l3, l4, l5, l6, l7] = tl as [
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
    Int32Array,
  ];
  let hi = -1;
  let lo = -1;
  return {
    update(chunk) {
      let i = 0;
      const end8 = chunk.length - (chunk.length % 8);
      for (; i < end8; i += 8) {
        const a =
          lo ^ (chunk[i]! | (chunk[i + 1]! << 8) | (chunk[i + 2]! << 16) | (chunk[i + 3]! << 24));
        const b =
          hi ^
          (chunk[i + 4]! | (chunk[i + 5]! << 8) | (chunk[i + 6]! << 16) | (chunk[i + 7]! << 24));
        const a0 = a & 0xff;
        const a1 = (a >>> 8) & 0xff;
        const a2 = (a >>> 16) & 0xff;
        const a3 = a >>> 24;
        const b0 = b & 0xff;
        const b1 = (b >>> 8) & 0xff;
        const b2 = (b >>> 16) & 0xff;
        const b3 = b >>> 24;
        lo = l7[a0]! ^ l6[a1]! ^ l5[a2]! ^ l4[a3]! ^ l3[b0]! ^ l2[b1]! ^ l1[b2]! ^ l0[b3]!;
        hi = h7[a0]! ^ h6[a1]! ^ h5[a2]! ^ h4[a3]! ^ h3[b0]! ^ h2[b1]! ^ h1[b2]! ^ h0[b3]!;
      }
      for (; i < chunk.length; i += 1) {
        const index = (lo ^ chunk[i]!) & 0xff;
        lo = ((lo >>> 8) | (hi << 24)) ^ l0[index]!;
        hi = (hi >>> 8) ^ h0[index]!;
      }
    },
    digest() {
      const out = Buffer.alloc(8);
      out.writeInt32BE(~hi, 0);
      out.writeInt32BE(~lo, 4);
      return out;
    },
  };
}

function crc32Digest(): Digest {
  let crc = 0;
  return {
    update(chunk) {
      crc = crc32(chunk, crc);
    },
    digest() {
      const out = Buffer.alloc(4);
      out.writeUInt32BE(crc >>> 0);
      return out;
    },
  };
}

function createDigest(algorithm: ChecksumAlgorithm): Digest {
  switch (algorithm) {
    case 'crc32':
      return crc32Digest();
    case 'crc32c':
      return crc32cDigest();
    case 'crc64nvme':
      return crc64nvmeDigest();
    case 'md5':
    case 'sha1':
    case 'sha256': {
      const hash = createHash(algorithm);
      return { update: (chunk) => hash.update(chunk), digest: () => hash.digest() };
    }
  }
}

/** The checksum of bytes given in one or more pieces, in base64 as S3 and GCS give it. */
export function checksumOf(algorithm: ChecksumAlgorithm, ...pieces: Buffer[]): string {
  const digest = createDigest(algorithm);
  for (const piece of pieces) digest.update(piece);
  return digest.digest().toString('base64');
}

/** The checksum of a file's bytes, in base64 as S3 and GCS give it. */
export async function fileChecksum(
  file: string,
  algorithm: ChecksumAlgorithm,
  signal?: AbortSignal
): Promise<string> {
  const digest = createDigest(algorithm);
  for await (const chunk of createReadStream(file, { signal })) digest.update(chunk as Buffer);
  return digest.digest().toString('base64');
}
