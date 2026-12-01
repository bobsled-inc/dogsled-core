import { ExtractorConfigError } from '../errors.js';

/**
 * The folder a glob starts in: the part before its first wildcard, up to its last `/`.
 * `incoming/2026/*.csv` gives `incoming/2026/`; a path without a wildcard gives its folder.
 */
export function fixedFolder(pattern: string): string {
  const literal = pattern.replace(/[*?].*$/, '');
  return literal.slice(0, literal.lastIndexOf('/') + 1);
}

/** Match a provider-relative key against a resource glob. The GCS dialect covers simple globs. */
export function globToRegExp(
  pattern: string,
  provider: string,
  dialect: 'dogsled' | 'gcs' = 'dogsled'
): RegExp {
  if (pattern.length > 240) {
    throw new ExtractorConfigError(`${provider} path glob exceeds 240 characters`);
  }
  if (dialect === 'gcs' && /[[\]{}\\]|\*{3}/u.test(pattern)) {
    throw new ExtractorConfigError(`${provider} path glob uses unsupported GCS syntax`);
  }
  const wildcardRuns = pattern.match(/[*?]{4,}/g);
  if (wildcardRuns) {
    throw new ExtractorConfigError(`${provider} path glob contains too many consecutive wildcards`);
  }
  const wildcardCount = [...pattern].filter((char) => char === '*' || char === '?').length;
  if (wildcardCount > 40) {
    throw new ExtractorConfigError(`${provider} path glob contains too many wildcards`);
  }
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    const next = pattern[i + 1];
    if (char === '*' && next === '*' && pattern[i + 2] === '/') {
      // GCS allows zero folders only at a directory boundary.
      const needsSlash = dialect === 'gcs' && i !== 0 && pattern[i - 1] !== '/';
      out += needsSlash ? '.*/' : '(?:.*/)?';
      i += 2;
    } else if (char === '*' && next === '*') {
      out += '.*';
      i += 1;
    } else if (char === '*') {
      out += '[^/]*';
    } else if (char === '?') {
      out += '[^/]';
    } else {
      out += char ? char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&') : '';
    }
  }
  out += '$';
  return new RegExp(out, dialect === 'gcs' ? 'u' : '');
}
