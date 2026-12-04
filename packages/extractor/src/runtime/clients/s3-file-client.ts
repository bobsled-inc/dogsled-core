import { assertDeclaredEnvironmentReferences } from '@bobsled-inc/protocol';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';

import type {
  ChecksumAlgorithm,
  DownloadedFile,
  DownloadFileOptions,
  FileStorageClient,
  ListedFile,
  ListFilesOptions,
  SourceChecksum,
} from '../../framework/core/index.js';
import {
  isNonPublicHost,
  resolveAndValidateHost as validateRemoteHost,
} from '../../framework/core/index.js';
import {
  ContentMismatchError,
  ExtractorConfigError,
  ExtractorDataError,
  SourceChangedError,
} from '../errors.js';
import { globToRegExp } from './path-glob.js';

/** An ETag that can go back in `If-Match` as it was listed: visible ASCII with no quote. */
const SENDABLE_ETAG = /^[\x21\x23-\x7e]+$/;

interface S3GetObjectResponse {
  Body?: NodeJS.ReadableStream;
  ContentLength?: number;
  ETag?: string;
  ChecksumCRC32?: string;
  ChecksumCRC32C?: string;
  ChecksumCRC64NVME?: string;
  ChecksumSHA1?: string;
  ChecksumSHA256?: string;
  ChecksumType?: string;
  ServerSideEncryption?: string;
  SSECustomerAlgorithm?: string;
}

const STORED_CHECKSUMS: ReadonlyArray<[ChecksumAlgorithm, keyof S3GetObjectResponse]> = [
  ['sha256', 'ChecksumSHA256'],
  ['sha1', 'ChecksumSHA1'],
  ['crc64nvme', 'ChecksumCRC64NVME'],
  ['crc32c', 'ChecksumCRC32C'],
  ['crc32', 'ChecksumCRC32'],
];

/**
 * The checksum S3 stores for the whole object, if any. A multipart upload can store a
 * `COMPOSITE` checksum instead: a checksum of the parts' checksums, with `-<parts>` after the
 * base64. No digest of the downloaded bytes can match it, so it counts as none.
 */
function storedChecksum(response: S3GetObjectResponse): SourceChecksum | undefined {
  if (response.ChecksumType === 'COMPOSITE') return undefined;
  for (const [algorithm, field] of STORED_CHECKSUMS) {
    const value = response[field];
    if (typeof value !== 'string' || value === '') continue;
    if (value.includes('-')) return undefined;
    return { algorithm, value, check: 'checksum' };
  }
  return undefined;
}

/**
 * The object's MD5, read from its ETag, where S3 says the ETag is one: 32 hex digits with no
 * `-<parts>` (a single PUT, POST or copy, not a multipart upload), on AWS rather than a custom
 * endpoint, in a general purpose bucket (a directory bucket ends in `--x-s3` or `--xa-s3`), and
 * stored without SSE-KMS, DSSE-KMS or SSE-C. Those encryptions give an ETag that is not the MD5.
 */
function etagMd5(
  response: S3GetObjectResponse,
  listedEtag: string | undefined,
  bucket: string,
  customEndpoint: boolean
): SourceChecksum | undefined {
  if (customEndpoint || /--xa?-s3$/.test(bucket)) return undefined;
  const etag = (response.ETag?.replace(/^"|"$/g, '') ?? listedEtag)?.toLowerCase();
  if (etag === undefined || !/^[0-9a-f]{32}$/.test(etag)) return undefined;
  if (response.SSECustomerAlgorithm) return undefined;
  if (response.ServerSideEncryption?.startsWith('aws:kms')) return undefined;
  return { algorithm: 'md5', value: Buffer.from(etag, 'hex').toString('base64'), check: 'md5' };
}

async function importModule(specifier: string): Promise<Record<string, unknown>> {
  // The caller supplies only the literal optional dependency name below.
  // Function-based import keeps that dependency optional during bundling; never
  // pass a specifier derived from project config, environment, or record data.
  return (await new Function('s', 'return import(s)')(specifier)) as Record<string, unknown>;
}

function readRequiredEnv(name: string | undefined, field: string): string {
  if (!name) {
    throw new ExtractorConfigError(`S3 auth ${field} is required`);
  }
  const value = process.env[name];
  if (!value) {
    throw new ExtractorConfigError(`S3 auth ${field} references missing env var ${name}`);
  }
  return value;
}

async function validateS3Endpoint(endpoint: string | undefined): Promise<void> {
  if (!endpoint) return;

  let endpointUrl: URL;
  try {
    endpointUrl = new URL(endpoint);
  } catch (error) {
    throw new ExtractorConfigError(
      `Invalid S3 endpoint URL: ${endpoint}`,
      error instanceof Error ? error : undefined
    );
  }
  if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
    throw new ExtractorConfigError(`S3 endpoint must use HTTP or HTTPS: ${endpoint}`);
  }
  if (
    endpointUrl.protocol === 'http:' &&
    (process.env['DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS'] !== '1' ||
      !isNonPublicHost(endpointUrl.hostname))
  ) {
    throw new ExtractorConfigError(
      'S3 endpoints must use HTTPS. Cleartext HTTP is allowed only for an explicit private IP or localhost when DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1.'
    );
  }
  await validateRemoteHost(endpointUrl.hostname, 'S3 endpoint');
}

export class S3FileStorageClient implements FileStorageClient {
  private readonly bucket: string;
  /** A store behind a custom endpoint sets its own ETags, so none is read as an MD5. */
  private readonly customEndpoint: boolean;
  private readonly client: { send(command: unknown): Promise<unknown>; destroy?: () => void };
  private readonly constructors: {
    ListObjectsV2Command: new (input: unknown) => unknown;
    GetObjectCommand: new (input: unknown) => unknown;
  };

  constructor(
    connection: { bucket: string; region: string; endpoint?: string; force_path_style?: boolean },
    auth: {
      type: string;
      access_key_id_env?: string;
      secret_access_key_env?: string;
      session_token_env?: string;
    },
    injected?: {
      client?: { send(command: unknown): Promise<unknown>; destroy?: () => void };
      ListObjectsV2Command?: new (input: unknown) => unknown;
      GetObjectCommand?: new (input: unknown) => unknown;
    }
  ) {
    this.bucket = connection.bucket;
    this.customEndpoint = Boolean(connection.endpoint);
    if (injected?.client && injected.ListObjectsV2Command && injected.GetObjectCommand) {
      this.client = injected.client;
      this.constructors = {
        ListObjectsV2Command: injected.ListObjectsV2Command,
        GetObjectCommand: injected.GetObjectCommand,
      };
      return;
    }
    throw new Error(
      'S3FileStorageClient.create() must be used unless SDK constructors are injected'
    );
  }

  static async create(
    connection: { bucket: string; region: string; endpoint?: string; force_path_style?: boolean },
    auth: {
      type: string;
      access_key_id_env?: string;
      secret_access_key_env?: string;
      session_token_env?: string;
    },
    injected?: ConstructorParameters<typeof S3FileStorageClient>[2],
    authEnvVars: readonly string[] = []
  ): Promise<S3FileStorageClient> {
    assertDeclaredEnvironmentReferences(auth, authEnvVars);
    if (connection.endpoint && auth.type !== 'static_env') {
      throw new ExtractorConfigError(
        'Custom S3 endpoints require static_env credentials with every name declared in auth_env_vars.'
      );
    }
    await validateS3Endpoint(connection.endpoint);
    if (injected?.client && injected.ListObjectsV2Command && injected.GetObjectCommand) {
      return new S3FileStorageClient(connection, auth, injected);
    }
    const sdk = await importModule('@aws-sdk/client-s3');
    const S3Client = sdk['S3Client'] as new (input: unknown) => {
      send(command: unknown): Promise<unknown>;
      destroy?: () => void;
    };
    const ListObjectsV2Command = sdk['ListObjectsV2Command'] as new (input: unknown) => unknown;
    const GetObjectCommand = sdk['GetObjectCommand'] as new (input: unknown) => unknown;
    const credentials =
      auth.type === 'static_env'
        ? {
            accessKeyId: readRequiredEnv(auth.access_key_id_env, 'access_key_id_env'),
            secretAccessKey: readRequiredEnv(auth.secret_access_key_env, 'secret_access_key_env'),
            sessionToken: auth.session_token_env
              ? readRequiredEnv(auth.session_token_env, 'session_token_env')
              : undefined,
          }
        : undefined;
    const client = new S3Client({
      region: connection.region,
      endpoint: connection.endpoint,
      forcePathStyle: connection.force_path_style,
      credentials,
    });
    return new S3FileStorageClient(connection, auth, {
      client,
      ListObjectsV2Command,
      GetObjectCommand,
    });
  }

  async *list(options: ListFilesOptions): AsyncGenerator<ListedFile> {
    let continuationToken: string | undefined;
    let emitted = 0;
    const prefix = options.path.replace(/[*?].*$/, '');
    const matcher = globToRegExp(options.path, 'S3');
    do {
      const response = (await this.client.send(
        new this.constructors.ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      )) as {
        Contents?: Array<{ Key?: string; LastModified?: Date; ETag?: string; Size?: number }>;
        NextContinuationToken?: string;
      };
      for (const object of response.Contents ?? []) {
        if (options.maxFiles && emitted >= options.maxFiles) {
          return;
        }
        if (!object.Key) {
          continue;
        }
        if (!matcher.test(object.Key)) {
          continue;
        }
        const etag = object.ETag?.replace(/^"|"$/g, '');
        yield {
          path: object.Key,
          uri: `s3://${this.bucket}/${object.Key}`,
          last_modified: object.LastModified?.toISOString(),
          etag: etag?.toLowerCase(),
          ...(etag !== undefined ? { etagAsListed: etag } : {}),
          size: object.Size,
        };
        emitted += 1;
      }
      continuationToken = response.NextContinuationToken;
    } while (continuationToken);
  }

  async download(
    file: ListedFile,
    targetPath: string,
    options?: DownloadFileOptions
  ): Promise<DownloadedFile> {
    await mkdir(path.dirname(targetPath), { recursive: true });
    const pin = options?.pinVersion === true;
    // The ETag goes back exactly as S3 listed it; `etag` is lowercased for file-state tokens.
    const listedEtag = file.etagAsListed ?? file.etag;
    const ifMatch =
      pin && listedEtag && SENDABLE_ETAG.test(listedEtag) ? `"${listedEtag}"` : undefined;
    let response: S3GetObjectResponse;
    try {
      response = (await this.client.send(
        new this.constructors.GetObjectCommand({
          Bucket: this.bucket,
          Key: file.path,
          ...(ifMatch ? { IfMatch: ifMatch } : {}),
          ...(pin ? { ChecksumMode: 'ENABLED' } : {}),
        })
      )) as S3GetObjectResponse;
    } catch (error) {
      const failure = error as { $metadata?: { httpStatusCode?: number }; name?: unknown };
      const cause = error instanceof Error ? error : undefined;
      if (ifMatch && failure?.$metadata?.httpStatusCode === 412) {
        throw new SourceChangedError('S3 has another version of the object (HTTP 412)', cause);
      }
      // Only a missing key is a change at the source. A missing bucket, or a 404 that names no
      // key, fails the run.
      if (pin && failure?.name === 'NoSuchKey') {
        throw new SourceChangedError('S3 no longer has the object (NoSuchKey)', cause);
      }
      throw error;
    }
    if (!response.Body) {
      throw new ExtractorDataError(`S3 object ${file.uri} returned no body`);
    }
    try {
      await pipeline(response.Body, createWriteStream(targetPath));
    } catch (error) {
      // The SDK checks a stored full-object checksum as the body streams, and fails the read when
      // it does not match. That is a mismatch to download again, as one the extractor finds.
      if (pin && error instanceof Error && error.message.startsWith('Checksum mismatch')) {
        throw new ContentMismatchError('the S3 SDK found that its checksum does not match', error);
      }
      throw error;
    }
    const checksum = pin
      ? (storedChecksum(response) ?? etagMd5(response, file.etag, this.bucket, this.customEndpoint))
      : undefined;
    return {
      file,
      path: targetPath,
      bytes_downloaded: response.ContentLength ?? file.size ?? 0,
      ...(checksum ? { checksum } : {}),
    };
  }

  async close(): Promise<void> {
    this.client.destroy?.();
  }
}
