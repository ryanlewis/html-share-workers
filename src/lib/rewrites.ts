/**
 * Rewrites from the REWRITES config: a JSON object of exact path -> folder
 * path on this host. A request for the key is served as if it were for the
 * target, with the URL left as it is. The target then goes through the usual
 * routing, so a gated or missing target is refused or 404s as it would be
 * when requested directly.
 */
import { configEntries } from './config';
import { memoByText } from './memo';
import { decodedPath, targetPath } from './redirects';

/** Exact-path keys, decoded and without trailing slashes ("/lhv"), to targets. */
export type Rewrites = ReadonlyMap<string, string>;

const NONE: Rewrites = new Map();

/** "/..." ending in "/", without "//", a query or a fragment. */
function isFolderPath(target: unknown): target is string {
  return typeof target === 'string' && /^\/[^?#]*\/$/.test(target) && !target.includes('//');
}

/** Why an entry is dropped (the first reason that applies), or null to keep it. path is the key's decoded path. */
function entryProblem(key: string, path: string | null, target: unknown): string | null {
  if (!key.startsWith('/')) return 'is not a path starting with "/"';
  if (path === null) return 'does not percent-decode';
  if (path === '') return 'cannot be rewritten';
  if (key.endsWith('//')) return 'ends in more than one slash';
  const to = isFolderPath(target) ? targetPath(target) : null;
  if (!to) return 'has a target that is not a folder path like "/gate/slug/"';
  if (to === '/_' || to.startsWith('/_/')) return 'has a secured target';
  return to === path ? 'rewrites to itself' : null;
}

/**
 * Parses REWRITES. Unset, invalid JSON or a non-object gives no rewrites.
 * Entries are dropped when the key does not start with "/", is "/", ends in
 * more than one slash or does not percent-decode, or the target is not a
 * folder path on this host: "/..." ending in "/", without "//", a query or a
 * fragment, not "/", not under the secured "/_/" prefix (its login form posts
 * back to the URL as requested), and not the key's own path. The last three are
 * checked with "." and ".." segments resolved, as serving does. Rewrites do
 * not chain: a target is served as it is, even if it is another key. Problems
 * are logged.
 */
export function parseRewrites(text: string | undefined): Rewrites {
  const entries = configEntries('REWRITES', text, 'ignoring it');
  if (!entries) return NONE;
  const rewrites = new Map<string, string>();
  const errors: string[] = [];
  for (const [key, target] of entries) {
    const path = decodedPath(key);
    const problem = entryProblem(key, path, target);
    if (problem === null) rewrites.set(path!, target as string);
    else errors.push(`"${key}" ${problem}`);
  }
  if (errors.length > 0) console.error(`REWRITES has bad entries, which are ignored: ${errors.join('; ')}`);
  return rewrites;
}

/** parseRewrites, run once per distinct REWRITES value per isolate. */
export const rewritesFor = memoByText(parseRewrites);
