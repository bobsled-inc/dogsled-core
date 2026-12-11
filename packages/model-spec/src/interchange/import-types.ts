import type { SupportedDialect } from '../compiler/dialect.js';

export interface OssieConnectionContext {
  defaultConnection?: string;
  datasetBindings?: Array<{
    documentPath: string;
    dataset: string;
    connection: string;
  }>;
  connectionAliases?: Record<string, string>;
}

export interface OssiePhysicalSchema {
  documentPath: string;
  dataset: string;
  connection: string;
  source: string;
  dialect: SupportedDialect;
  columns: Array<{ name: string; sqlType: string }>;
}

export interface ImportOssieDocumentsRequest {
  documents: Array<{ path: string; content: string }>;
  context?: {
    connections?: OssieConnectionContext;
    physicalSchemas?: OssiePhysicalSchema[];
  };
  options?: {
    strict?: boolean;
    /**
     * The importer's own extension key. A `COMMON` entry is read as Dogsled metadata when
     * its key is this one or `BOBSLED`. Any other entry is kept as foreign data.
     */
    extensionKey?: string;
  };
}

export interface ImportOssieOptions {
  /** Compatibility wrapper origin. New callers should use importOssieDocuments. */
  sourcePath: string;
  /** Legacy connection aliases. */
  connections?: Record<string, string>;
  /** See `ImportOssieDocumentsRequest.options.extensionKey`. */
  extensionKey?: string;
}
