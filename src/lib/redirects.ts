/**
 * Redirects from the REDIRECTS config: a JSON object of key -> target. A key
 * starting with "/" is an exact path; any other key is a top-level slug,
 * which keeps its sub-path when redirected.
 */
import { configEntries } from './config';
import { memoByText } from './memo';

export interface Redirects {
  /** Exact-path keys, decoded and without trailing slashes ("/lhv"). */
  exact: ReadonlyMap<string, string>;
  /** Slug keys. */
  slugs: ReadonlyMap<string, string>;
}

const NONE: Redirects = { exact: new Map(), slugs: new Map() };

/** Base for resolving targets when the serving host is not known. */
const NO_HOST = 'https://no-host.invalid';

/** Scans from the end: /\/+$/ is quadratic on a long run of slashes elsewhere, and request paths come through here. */
export function trimSlashes(path: string): string {
  let end = path.length;
  while (path[end - 1] === '/') end--;
  return path.slice(0, end);
}

/**
 * True when target, resolved against base, has base's origin and the given
 * decoded path, ignoring trailing slashes, the query and the fragment. Such
 * a target would redirect back to where it came from.
 */
export function pointsAt(target: string, base: string | URL, path: string): boolean {
  try {
    const resolved = new URL(target, base);
    return resolved.origin === new URL(base).origin && trimSlashes(decodeURIComponent(resolved.pathname)) === trimSlashes(path);
  } catch {
    return false;
  }
}

/**
 * True when target, resolved against base, has base's origin and slug as its
 * first segment, at any depth. The slug's redirect would match its own target
 * again, adding to the path each time: "/old/new/x", "/old/new/new/x".
 */
export function pointsInsideSlug(target: string, base: string | URL, slug: string): boolean {
  try {
    const resolved = new URL(target, base);
    return resolved.origin === new URL(base).origin && decodeURIComponent(resolved.pathname.split('/')[1]!) === slug;
  } catch {
    return false;
  }
}

/**
 * The Location for a redirect to target. For a slug key, subPath is the rest
 * of the request path after the slug and replaces the target's trailing
 * slash; for an exact key it is null. The request query is merged after the
 * target's own query with "&", and the target's fragment stays last:
 * "/acme/old/?ref=x#top" with sub-path "/page" and "?a=1" gives
 * "/acme/old/page?ref=x&a=1#top".
 */
export function redirectLocation(target: string, subPath: string | null, search: string): string {
  const hash = target.indexOf('#');
  const fragment = hash === -1 ? '' : target.slice(hash);
  const beforeHash = hash === -1 ? target : target.slice(0, hash);
  const mark = beforeHash.indexOf('?');
  let path = mark === -1 ? beforeHash : beforeHash.slice(0, mark);
  const query = [mark === -1 ? '' : beforeHash.slice(mark + 1), search.slice(1)].filter((q) => q !== '').join('&');
  if (subPath !== null) {
    // A target of "/" plus a sub-path starting "//" would make a
    // scheme-relative URL to another host.
    path = `${trimSlashes(path)}${subPath === '' ? '/' : subPath}`.replace(/^\/{2,}/, '/');
  }
  return `${path}${query === '' ? '' : `?${query}`}${fragment}`;
}

/**
 * True for "/path" or a URL with a scheme, such as "https://host/path". Not
 * "//host" or "/\host", which browsers read as a link to another host, or
 * "https:/host" or "https:host", which they read as a path on this one.
 */
function isAbsoluteTarget(target: string): boolean {
  if (target.startsWith('/')) return !/^\/[/\\]/.test(target);
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) return false;
  if (/^https:(?![/\\]{2})/i.test(target)) return false;
  return URL.canParse(target);
}

/**
 * The decoded path without trailing slashes, or null for one that serving
 * would not match: a segment does not decode, or decodes to contain "/".
 */
export function decodedPath(path: string): string | null {
  try {
    const segments = path.split('/').map(decodeURIComponent);
    return segments.some((segment) => segment.includes('/')) ? null : trimSlashes(segments.join('/'));
  } catch {
    return null;
  }
}

/** decodedPath of a target, with dot segments resolved. Null for a URL with a host. */
export function targetPath(target: string): string | null {
  if (!target.startsWith('/') || !URL.canParse(target, NO_HOST)) return null;
  return decodedPath(new URL(target, NO_HOST).pathname);
}

/** Exact keys whose redirects form a loop through other exact keys (A -> B -> A). */
function exactKeysInLoops(exact: ReadonlyMap<string, string>): Set<string> {
  const inLoop = new Set<string>();
  for (const start of exact.keys()) {
    let at: string | null | undefined = start;
    for (let steps = 0; steps < exact.size; steps++) {
      const target = exact.get(at!);
      at = target === undefined ? undefined : targetPath(target);
      if (at === start) inLoop.add(start);
      if (!at || at === start || !exact.has(at)) break;
    }
  }
  return inLoop;
}

/** The path an exact key matches, or null if it does not percent-decode. Unlike decodedPath, it may have an encoded "/". */
function exactKeyPath(key: string): string | null {
  try {
    return trimSlashes(decodeURIComponent(key));
  } catch {
    return null;
  }
}

const NOT_ABSOLUTE = 'has a target that is not "/..." or a full URL';

function exactKeyProblem(key: string, path: string | null, target: string): string | null {
  if (path === null) return 'does not percent-decode';
  if (path === '') return 'cannot be redirected';
  if (key.endsWith('//')) return 'ends in more than one slash';
  if (pointsAt(target, `${NO_HOST}${path}/`, path)) return 'redirects to itself';
  return isAbsoluteTarget(target) ? null : NOT_ABSOLUTE;
}

function slugKeyProblem(key: string, target: string): string | null {
  if (key.includes('/')) return 'is a slug key with a "/"';
  if (!isAbsoluteTarget(target)) return NOT_ABSOLUTE;
  return pointsInsideSlug(target, NO_HOST, key) ? 'redirects to itself' : null;
}

/** Why an entry is dropped (the first reason that applies), or null to keep it. path is null for a slug key. */
function entryProblem(key: string, path: string | null, target: unknown): string | null {
  if (typeof target !== 'string' || target === '') return 'has no target';
  // A Location cannot carry a newline, and browsers drop a tab: "/<tab>/host" is another host.
  if (/[\u0000-\u001f\u007f]/.test(target)) return 'has a control character in its target';
  return key.startsWith('/') ? exactKeyProblem(key, path, target) : slugKeyProblem(key, target);
}

/**
 * Parses REDIRECTS. Unset, invalid JSON or a non-object gives no redirects.
 * Entries are dropped when the target is not a non-empty string, has a
 * control character or is neither an absolute path nor a URL with a scheme, a
 * slug key contains "/", an exact key is "/", ends in more than one slash or
 * does not percent-decode, the target is the key's own path or, for a slug
 * key, anywhere under it, or exact keys redirect in a loop (A -> B -> A).
 * Problems are logged.
 */
export function parseRedirects(text: string | undefined): Redirects {
  const entries = configEntries('REDIRECTS', text, 'ignoring it');
  if (!entries) return NONE;
  const exact = new Map<string, string>();
  const slugs = new Map<string, string>();
  const errors: string[] = [];
  // The original key of each exact path, for log messages.
  const exactKeys = new Map<string, string>();
  for (const [key, target] of entries) {
    const path = key.startsWith('/') ? exactKeyPath(key) : null;
    const problem = entryProblem(key, path, target);
    if (problem !== null) errors.push(`"${key}" ${problem}`);
    else if (path !== null) {
      exact.set(path, target as string);
      exactKeys.set(path, key);
    } else slugs.set(key, target as string);
  }
  for (const path of exactKeysInLoops(exact)) {
    exact.delete(path);
    errors.push(`"${exactKeys.get(path)}" is in a redirect loop`);
  }
  if (errors.length > 0) console.error(`REDIRECTS has bad entries, which are ignored: ${errors.join('; ')}`);
  return { exact, slugs };
}

/** parseRedirects, run once per distinct REDIRECTS value per isolate. */
export const redirectsFor = memoByText(parseRedirects);
