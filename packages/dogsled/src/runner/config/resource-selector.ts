/**
 * Grammar for resource selectors in an extract pipeline's `resources:` list.
 *
 * A selector is a string entry that contains `*`. Three forms are supported:
 *
 * - `*` selects every resource file below `resources/<source>/`.
 * - `<folder>/*` selects the resource files directly in `resources/<source>/<folder>/`.
 * - `<folder>/**` selects the resource files in that folder and every folder below it.
 *
 * `<folder>` is a literal path: it can name nested folders with `/`, and no other
 * glob character has a meaning. This module has no dependencies so both the
 * configuration schema and the validation step can share one definition.
 */

export type ResourceSelector =
  | { readonly kind: 'all' }
  | { readonly kind: 'folder'; readonly folder: string; readonly recursive: boolean };

export type ResourceSelectorParse =
  | { readonly status: 'not_selector' }
  | { readonly status: 'selector'; readonly selector: ResourceSelector }
  | { readonly status: 'invalid'; readonly message: string };

/** Whether an authored resource name is meant as a selector rather than a name. */
export function isResourceSelectorText(value: string): boolean {
  return value.includes('*');
}

/**
 * Whether a path-like resource name leaves `resources/<source>/`: a `..` or
 * empty segment, or a leading separator. Both `/` and `\` count as separators
 * so a backslash cannot slip past the check.
 */
export function escapesSourceFolder(name: string): boolean {
  return (
    name.split(/[\\/]/).some((segment) => segment === '..' || segment === '') || /^[\\/]/.test(name)
  );
}

export function parseResourceSelector(value: string): ResourceSelectorParse {
  if (!isResourceSelectorText(value)) return { status: 'not_selector' };
  if (value === '*') return { status: 'selector', selector: { kind: 'all' } };

  const recursive = value.endsWith('/**');
  const folder = recursive
    ? value.slice(0, -3)
    : value.endsWith('/*')
      ? value.slice(0, -2)
      : undefined;
  if (folder === undefined || folder.includes('*')) {
    return {
      status: 'invalid',
      message:
        `Resource selector "${value}" is not supported. ` +
        'Use "*", "<folder>/*" (files directly in the folder), or "<folder>/**" (the folder and below). ' +
        'No other glob characters are supported.',
    };
  }
  if (folder.includes('\\') || escapesSourceFolder(folder) || folder.split('/').includes('.')) {
    return {
      status: 'invalid',
      message:
        `Resource selector "${value}" escapes resources/<source>/ via path traversal or names an empty folder. ` +
        'Use a folder name relative to the source\'s resource directory, with "/" between nested folders.',
    };
  }
  return { status: 'selector', selector: { kind: 'folder', folder, recursive } };
}

/** The message for a selector the grammar refuses, or `undefined` when it is valid or not a selector. */
export function resourceSelectorProblem(value: string): string | undefined {
  const parsed = parseResourceSelector(value);
  return parsed.status === 'invalid' ? parsed.message : undefined;
}
