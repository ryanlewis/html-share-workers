import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import app from '../../src/index';
import { type ArtifactMeta, putArtifactIndex, type Visibility } from '../../src/lib/artifacts';
import type { LoginLimiter } from '../../src/lib/login-limiter';
import { hashPassword } from '../../src/lib/password';
import { COOKIE_TTL_SECONDS, signCookie } from '../../src/serve/cookie';

const NOW = '2026-10-24T12:00:00.000Z';
const SNIPPET = '<script defer src="https://analytics.test/script.js"></script>';
// Two gates with separate documentation ranges.
const GATES = JSON.stringify({ acme: ['192.0.2.0/24', '2001:db8::/32'], example: ['198.51.100.0/24', '3fff::/20'] });
const PASSWORD = 'correct horse';

function meta(visibility: Visibility, overrides: Partial<ArtifactMeta> = {}): ArtifactMeta {
  return { visibility, created: NOW, updated: NOW, listed: false, ...overrides };
}

function gated(gate: string, overrides: Partial<ArtifactMeta> = {}): ArtifactMeta {
  return meta('gated', { gate, ...overrides });
}

function fetchPath(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}): Promise<Response> {
  const bindings = { ...env, IP_GATES: GATES, ANALYTICS_SNIPPET: '', REDIRECTS: '{}', ...overrides } as Env;
  return Promise.resolve(app.fetch(new Request(`https://share.test${path}`, init), bindings));
}

async function clearBucket(): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ cursor });
    if (page.objects.length) await env.BUCKET.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/** Cookie header value from a Set-Cookie response header. */
function cookieFrom(res: Response): string {
  const setCookie = res.headers.get('Set-Cookie');
  expect(setCookie).toBeTruthy();
  return setCookie!.split(';')[0]!;
}

let loginClient = 0;

/** A fresh client IP for each call, so tests stay under the login rate limit. */
function nextClientIp(): string {
  loginClient++;
  return `203.0.113.${loginClient % 256}`;
}

/** Posts a login form body as it is. `headers` can replace the client IP and content type. */
function postLogin(path: string, body: BodyInit, headers: Record<string, string> = {}, overrides: Partial<Env> = {}): Promise<Response> {
  return fetchPath(
    path,
    {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': nextClientIp(), ...headers },
      redirect: 'manual',
    },
    overrides,
  );
}

function login(slug: string, password: string, path = `/_/${slug}/`, ip = nextClientIp(), overrides: Partial<Env> = {}): Promise<Response> {
  return postLogin(path, new URLSearchParams({ password }), { 'CF-Connecting-IP': ip }, overrides);
}

const limiterFor = (key: string) => env.LOGIN_LIMIT!.getByName(key);

/** The count in a client key's current window, or undefined if it holds none. */
function countFor(key: string): Promise<number | undefined> {
  return runInDurableObject(limiterFor(key), (_limiter: LoginLimiter, state) => state.storage.kv.get<{ count: number }>('window')?.count);
}

/** Sets a client key's window, opened `ageMs` ago. */
function setWindow(key: string, count: number, ageMs = 0): Promise<void> {
  return runInDurableObject(limiterFor(key), (_limiter: LoginLimiter, state) => {
    state.storage.kv.put('window', { start: Date.now() - ageMs, count });
  });
}

beforeEach(clearBucket);

describe('public artifacts', () => {
  beforeEach(async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<html><head><title>Deck</title></head><body>deck</body></html>', meta('public'));
    await env.BUCKET.put('deck/app.js', 'console.log(1)');
    await env.BUCKET.put('deck/logo.png', new Uint8Array([1, 2, 3]));
    await env.BUCKET.put('deck/data.bin', 'x', { httpMetadata: { contentType: 'application/x-custom' } });
    await env.BUCKET.put('deck/sub/index.html', '<p>sub</p>');
  });

  it('serves index.html for the artifact root', async () => {
    const res = await fetchPath('/deck/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('deck');
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(res.headers.get('Cache-Control')).toMatch(/^public, max-age=\d+$/);
  });

  it('308s the bare slug to the trailing-slash form, keeping the query', async () => {
    const res = await fetchPath('/deck?x=1', { redirect: 'manual' });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe('/deck/?x=1');
  });

  it('serves a sub-folder index.html and redirects the folder without a slash', async () => {
    expect(await (await fetchPath('/deck/sub/')).text()).toBe('<p>sub</p>');
    const res = await fetchPath('/deck/sub?x=1', { redirect: 'manual' });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe('/deck/sub/?x=1');
  });

  it('takes the content type from httpMetadata, then the extension', async () => {
    expect((await fetchPath('/deck/app.js')).headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect((await fetchPath('/deck/logo.png')).headers.get('Content-Type')).toBe('image/png');
    expect((await fetchPath('/deck/data.bin')).headers.get('Content-Type')).toBe('application/x-custom');
  });

  it.each([
    ['app.mjs', 'application/x-custom', 'application/x-custom'],
    ['data.raw', undefined, 'application/octet-stream'],
    ['x.constructor', undefined, 'application/octet-stream'],
  ])('serves %s stored with type %s as %s', async (name, contentType, served) => {
    await env.BUCKET.put(`deck/${name}`, 'x', { httpMetadata: { contentType } });
    const res = await fetchPath(`/deck/${name}`);
    expect(res.headers.get('Content-Type')).toBe(served);
    await res.body?.cancel();
  });

  it('answers If-None-Match with 304', async () => {
    const first = await fetchPath('/deck/app.js');
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();
    await first.body?.cancel();
    const res = await fetchPath('/deck/app.js', { headers: { 'If-None-Match': etag! } });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    const weak = await fetchPath('/deck/app.js', { headers: { 'If-None-Match': `"nope", W/${etag}` } });
    expect(weak.status).toBe(304);
    expect((await fetchPath('/deck/app.js', { headers: { 'If-None-Match': '*' } })).status).toBe(304);
    const other = await fetchPath('/deck/app.js', { headers: { 'If-None-Match': '"nope"' } });
    expect(other.status).toBe(200);
    await other.body?.cancel();
  });

  it('supports HEAD', async () => {
    const res = await fetchPath('/deck/app.js', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe('14');
    expect(res.headers.get('ETag')).toBeTruthy();
    expect(await res.text()).toBe('');
  });

  it('serves a 404 page for misses', async () => {
    const paths = ['/nope/', '/deck/missing.js', '/Deck/', '/deck/sub%2Findex.html', '/deck/%ZZ', '/deck/a%5Cb', '/assets/style.css'];
    // A valid key on its own, but over R2's limit in its folder form.
    paths.push(`/deck/${'a'.repeat(1015)}`);
    for (const path of paths) {
      const res = await fetchPath(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('Content-Type'), path).toContain('text/html');
      expect(await res.text(), path).toContain('Not found');
    }
  });

  it('decodes percent-encoded file names', async () => {
    await env.BUCKET.put('deck/my file.txt', 'spaced');
    expect(await (await fetchPath('/deck/my%20file.txt')).text()).toBe('spaced');
  });

  it('refuses other methods', async () => {
    for (const method of ['PUT', 'POST']) {
      const res = await fetchPath('/deck/', { method, body: 'x' });
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET, HEAD');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
  });
});

describe('response headers', () => {
  let headers: Record<string, string>;

  /** GET and HEAD, from inside the acme gate and logged in to "locked". */
  async function getAndHead(path: string, extra: Record<string, string> = {}): Promise<Response[]> {
    const overrides = { REDIRECTS: '{"old":"/deck/"}' };
    const responses = [];
    for (const method of ['GET', 'HEAD']) {
      const res = await fetchPath(path, { method, headers: { ...headers, ...extra }, redirect: 'manual' }, overrides);
      await res.body?.cancel();
      responses.push(res);
    }
    return responses;
  }

  beforeEach(async () => {
    const pwhash = await hashPassword(PASSWORD, 1);
    await putArtifactIndex(env.BUCKET, 'deck', '<p>deck</p>', meta('public'));
    await putArtifactIndex(env.BUCKET, 'report', '<p>report</p>', gated('acme'));
    await putArtifactIndex(env.BUCKET, 'locked', '<p>locked</p>', meta('secured', { pwhash }));
    await putArtifactIndex(env.BUCKET, 'other', '<p>other</p>', meta('secured', { pwhash }));
    for (const key of ['deck', 'gated/acme/report', '_/locked']) await env.BUCKET.put(`${key}/app.js`, 'js');
    const cookie = await signCookie(env.COOKIE_SECRET, 'locked', pwhash);
    headers = { 'CF-Connecting-IP': '192.0.2.10', Cookie: `share_auth=${cookie}` };
  });

  it.each([
    ['/deck/', 'public, max-age=300'],
    ['/deck/app.js', 'public, max-age=300'],
    ['/acme/report/', 'private, no-store'],
    ['/acme/report/app.js', 'private, no-store'],
    ['/_/locked/', 'private, no-store'],
    ['/_/locked/app.js', 'private, no-store'],
  ])('serves the file at %s with Cache-Control "%s", nosniff and noindex, and 304s it', async (path, cacheControl) => {
    for (const res of await getAndHead(path)) {
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe(cacheControl);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
      const modified = res.headers.get('Last-Modified')!;
      expect(modified).toBe(new Date(modified).toUTCString());
      for (const same of await getAndHead(path, { 'If-None-Match': res.headers.get('ETag')! })) {
        expect(same.status).toBe(304);
        expect(same.headers.get('Cache-Control')).toBe(cacheControl);
        expect(same.headers.get('X-Robots-Tag')).toBe('noindex');
      }
    }
  });

  it.each([
    ['the index', '/', 200, 'public, max-age=60'],
    ['robots.txt', '/robots.txt', 200, 'public, max-age=60'],
    ['a miss', '/nope/', 404, 'no-store'],
    ['a refused gate', '/example/report/', 403, 'no-store'],
    ['a login form', '/_/other/', 401, 'no-store'],
    ['a bare slug', '/deck', 308, 'no-store'],
    ['a configured redirect', '/old/', 308, 'no-store'],
  ])('answers %s with noindex and the right Cache-Control', async (_name, path, status, cacheControl) => {
    for (const res of await getAndHead(path)) {
      expect(res.status).toBe(status);
      expect(res.headers.get('Cache-Control')).toBe(cacheControl);
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    }
  });
});

describe('robots.txt', () => {
  it('disallows everything', async () => {
    const res = await fetchPath('/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('User-agent: *\nDisallow: /\n');
  });
});

describe('generated index', () => {
  it('lists only listed artifacts, linking secured and gated without content', async () => {
    await putArtifactIndex(env.BUCKET, 'shown', '<p>PUBLIC-BODY</p>', meta('public', { listed: true, title: `Shown <b>"deck"</b> & 'co'` }));
    await putArtifactIndex(env.BUCKET, 'hidden', '<p>x</p>', meta('public', { listed: false, title: 'Hidden deck' }));
    const pwhash = await hashPassword(PASSWORD, 1);
    await putArtifactIndex(env.BUCKET, 'locked', '<p>SECRET-BODY</p>', meta('secured', { listed: true, pwhash, title: 'Locked' }));
    await putArtifactIndex(env.BUCKET, 'pr/thing/1', '<p>GATED-BODY</p>', gated('acme', { listed: true }));
    await putArtifactIndex(env.BUCKET, 'ex', '<p>GATED-BODY</p>', gated('example', { listed: true }));
    // Its gate is not configured, so a link would not reach it.
    await putArtifactIndex(env.BUCKET, 'gone', '<p>x</p>', gated('removed', { listed: true, title: 'Removed gate' }));
    // Only a public artifact is shadowed by the acme gate.
    await putArtifactIndex(env.BUCKET, 'acme', '<p>SECRET-BODY</p>', meta('secured', { listed: true, pwhash }));
    await env.BUCKET.put('acme/index.html', 'x', { customMetadata: { visibility: 'public', created: NOW, updated: NOW, listed: 'true' } });

    const res = await fetchPath('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('href="/shown/"');
    expect(html).toContain('Shown &lt;b&gt;&quot;deck&quot;&lt;/b&gt; &amp; &#39;co&#39;');
    expect(html).toContain('href="/_/locked/"');
    expect(html).toContain('href="/acme/pr/thing/1/"');
    expect(html).toContain('href="/_/acme/"');
    // With no title, the slug is the link text.
    expect(html).toContain('href="/example/ex/">ex</a>');
    expect(html).not.toContain('Removed gate');
    expect(html).not.toContain('href="/acme/"');
    expect(html).not.toContain('acme only');
    expect(html).not.toContain('hidden');
    expect(html).not.toContain('Hidden deck');
    expect(html).not.toContain('BODY');
    expect(html).not.toContain(pwhash);
    expect(html).not.toContain('pbkdf2');
  });

  it('lists the most recently updated first, with that date, then by key', async () => {
    const at = (created: string, updated: string) => ({ listed: true, created: `${created}T12:00:00Z`, updated: `${updated}T12:00:00Z` });
    await putArtifactIndex(env.BUCKET, 'a-oldest', 'x', meta('public', at('2026-03-01', '2026-03-02')));
    await putArtifactIndex(env.BUCKET, 'c-newest', 'x', meta('public', at('2026-01-01', '2026-05-02')));
    await putArtifactIndex(env.BUCKET, 'b-tie', 'x', meta('public', at('2026-02-02', '2026-04-02')));
    await putArtifactIndex(env.BUCKET, 'd-tie', 'x', meta('public', at('2026-02-01', '2026-04-02')));
    const html = await (await fetchPath('/')).text();
    expect([...html.matchAll(/href="\/([^/"]+)\/"/g)].map((m) => m[1])).toEqual(['c-newest', 'b-tie', 'd-tie', 'a-oldest']);
    expect(html).toContain('2026-05-02');
    expect(html).not.toContain('2026-01-01');
  });

  it('links back to rlew.io in the footer', async () => {
    const html = await (await fetchPath('/')).text();
    expect(html).toContain('<footer class="meta"><a href="https://rlew.io/">rlew.io</a></footer>');
  });
});

describe('redirects', () => {
  const REDIRECTS = JSON.stringify({ 'old-overview': '/acme/old-overview/' });

  it.each([
    ['/old-overview', '/acme/old-overview/'],
    ['/old-overview/', '/acme/old-overview/'],
    ['/old-overview/x.png', '/acme/old-overview/x.png'],
    ['/old-overview/a/b.css?v=2', '/acme/old-overview/a/b.css?v=2'],
    ['/%6Fld-overview/x.png', '/acme/old-overview/x.png'],
  ])('308s %s to %s', async (from, to) => {
    const res = await fetchPath(from, { redirect: 'manual' }, { REDIRECTS });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe(to);
  });

  it('puts the sub-path before the target query', async () => {
    const res = await fetchPath('/old/page?a=1', { redirect: 'manual' }, { REDIRECTS: '{"old":"/acme/old/?ref=x"}' });
    expect(res.headers.get('Location')).toBe('/acme/old/page?ref=x&a=1');
  });

  it('never produces a scheme-relative Location', async () => {
    const res = await fetchPath('/old//evil.example/x', { redirect: 'manual' }, { REDIRECTS: '{"old":"/"}' });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe('/evil.example/x');
  });

  it('does not answer 500 when a target has a newline', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await fetchPath('/old/page', { redirect: 'manual' }, { REDIRECTS: '{"old":"/acme/old/\\n"}' });
    expect(res.status).toBe(404);
  });

  it('wins over a public artifact with the same slug', async () => {
    await putArtifactIndex(env.BUCKET, 'old-overview', '<p>old</p>', meta('public'));
    const res = await fetchPath('/old-overview/', { redirect: 'manual' }, { REDIRECTS });
    expect(res.status).toBe(308);
  });

  it('loses to a gate with the same name', async () => {
    const res = await fetchPath('/acme/', { redirect: 'manual' }, { REDIRECTS: '{"acme":"/elsewhere/"}' });
    expect(res.status).toBe(403);
  });

  it('serves normally when REDIRECTS is unset', async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>deck</p>', meta('public'));
    expect((await fetchPath('/deck/', {}, { REDIRECTS: undefined })).status).toBe(200);
  });

  it('ignores invalid JSON and non-string targets', async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>deck</p>', meta('public'));
    expect((await fetchPath('/deck/', {}, { REDIRECTS: 'not json' })).status).toBe(200);
    expect((await fetchPath('/deck/', {}, { REDIRECTS: '{"deck":5}' })).status).toBe(200);
    expect((await fetchPath('/constructor/', {}, { REDIRECTS: '{}' })).status).toBe(404);
  });
});

describe('exact-path redirects', () => {
  const REDIRECTS = JSON.stringify({ '/acme/': '/acme/index/' });
  const headers = { 'CF-Connecting-IP': '192.0.2.10' };

  it.each([
    ['/acme/', '/acme/index/'],
    ['/acme', '/acme/index/'],
    ['/acme/?a=1', '/acme/index/?a=1'],
  ])('308s %s to %s before the gate check', async (from, to) => {
    const res = await fetchPath(from, { redirect: 'manual' }, { REDIRECTS });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe(to);
  });

  it('leaves the target to the gate', async () => {
    await putArtifactIndex(env.BUCKET, 'index', '<p>listing</p>', gated('acme'));
    const allowed = await fetchPath('/acme/index/', { headers }, { REDIRECTS });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toBe('<p>listing</p>');
    expect((await fetchPath('/acme/index/', { headers: { 'CF-Connecting-IP': '203.0.113.5' } }, { REDIRECTS })).status).toBe(403);
  });

  it('matches only the exact path', async () => {
    await putArtifactIndex(env.BUCKET, 'report', '<p>report</p>', gated('acme'));
    expect((await fetchPath('/acme/report/', { headers }, { REDIRECTS })).status).toBe(200);
  });

  it('works for nested paths and keeps single-segment keys apart', async () => {
    const res = await fetchPath(
      '/a/b/',
      { redirect: 'manual' },
      { REDIRECTS: JSON.stringify({ '/a/b': '/c/', a: '/d/' }) },
    );
    expect(res.headers.get('Location')).toBe('/c/');
    const sub = await fetchPath('/a/x', { redirect: 'manual' }, { REDIRECTS: JSON.stringify({ '/a/b': '/c/', a: '/d/' }) });
    expect(sub.headers.get('Location')).toBe('/d/x');
  });

  it('merges the request query into a target query', async () => {
    const res = await fetchPath('/acme/?a=1', { redirect: 'manual' }, { REDIRECTS: '{"/acme/":"/acme/index/?view=list"}' });
    expect(res.headers.get('Location')).toBe('/acme/index/?view=list&a=1');
  });

  it('matches keys against the decoded path', async () => {
    const res = await fetchPath('/caf%C3%A9/', { redirect: 'manual' }, { REDIRECTS: '{"/café/":"/x/"}' });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe('/x/');
  });

  it('puts the request query before the target fragment', async () => {
    const res = await fetchPath('/acme/?utm=x', { redirect: 'manual' }, { REDIRECTS: '{"/acme/":"/acme/index/#latest"}' });
    expect(res.headers.get('Location')).toBe('/acme/index/?utm=x#latest');
  });

  it('skips an entry that points at itself', async () => {
    const res = await fetchPath('/acme/', { headers }, { REDIRECTS: '{"/acme/":"/acme"}' });
    expect(res.status).toBe(404);
  });
});

describe('rewrites', () => {
  const REWRITES = JSON.stringify({ '/acme/': '/acme/index/' });
  const headers = { 'CF-Connecting-IP': '192.0.2.10' };

  beforeEach(async () => {
    await putArtifactIndex(env.BUCKET, 'index', '<p>listing</p>', gated('acme'));
  });

  it.each(['/acme/', '/acme', '/acme/?a=1'])('serves the target at %s without a redirect', async (from) => {
    const res = await fetchPath(from, { headers, redirect: 'manual' }, { REWRITES });
    expect(res.status).toBe(200);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.text()).toBe('<p>listing</p>');
  });

  it('keeps the target behind its gate', async () => {
    const res = await fetchPath('/acme/', { headers: { 'CF-Connecting-IP': '203.0.113.5' } }, { REWRITES });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('listing');
  });

  it('serves a public target', async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>deck</p>', meta('public'));
    const res = await fetchPath('/talk/', {}, { REWRITES: '{"/talk/":"/deck/"}' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<p>deck</p>');
  });

  it('404s a missing target', async () => {
    expect((await fetchPath('/talk/', {}, { REWRITES: '{"/talk/":"/missing/"}' })).status).toBe(404);
  });

  it('follows a slug redirect at the target, keeping the query', async () => {
    const res = await fetchPath('/talk/?a=1', { redirect: 'manual' }, { REWRITES: '{"/talk/":"/old/"}', REDIRECTS: '{"old":"/deck/"}' });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe('/deck/?a=1');
  });

  it('loses to an exact redirect on the same path', async () => {
    const res = await fetchPath('/acme/', { headers, redirect: 'manual' }, { REWRITES, REDIRECTS: '{"/acme/":"/elsewhere/"}' });
    expect(res.status).toBe(308);
    expect(res.headers.get('Location')).toBe('/elsewhere/');
  });

  it('leaves other paths under the key alone', async () => {
    await putArtifactIndex(env.BUCKET, 'report', '<p>report</p>', gated('acme'));
    const res = await fetchPath('/acme/report/', { headers }, { REWRITES });
    expect(await res.text()).toBe('<p>report</p>');
  });

  it('ignores a target that reaches a secured page through dot segments', async () => {
    await putArtifactIndex(env.BUCKET, 'plan', '<p>plan</p>', meta('secured', { pwhash: await hashPassword(PASSWORD, 1) }));
    expect((await fetchPath('/talk/', {}, { REWRITES: '{"/talk/":"/a/../_/plan/"}' })).status).toBe(404);
  });

  it('does not chain', async () => {
    const res = await fetchPath('/a/', { headers }, { REWRITES: '{"/a/":"/acme/","/acme/":"/acme/index/"}' });
    expect(res.status).toBe(404);
  });
});

describe('config parsing', () => {
  it('parses each config value once per isolate and logs a bad one once', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Values no other test uses, so nothing has cached them yet.
      const overrides = { IP_GATES: '{"acme":["once"]}', REDIRECTS: '{"/once//":"/x/"}', REWRITES: '{"/once//":"/x/"}' };
      for (let i = 0; i < 3; i++) await fetchPath('/deck/', {}, overrides);
      const messages = log.mock.calls.map((call) => String(call[0]));
      expect(messages.filter((m) => m.startsWith('IP_GATES'))).toHaveLength(1);
      expect(messages.filter((m) => m.startsWith('REDIRECTS'))).toHaveLength(1);
      expect(messages.filter((m) => m.startsWith('REWRITES'))).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });

  it('serves a cross-host self-target as the page, not a redirect loop', async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>deck</p>', meta('public'));
    const redirects = { REDIRECTS: '{"/deck/":"https://share.test/deck/","deck":"https://share.test/deck/"}' };
    expect((await fetchPath('/deck/', { redirect: 'manual' }, redirects)).status).toBe(200);
  });

  it('skips a full-URL slug target inside the slug only on that host', async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>deck</p>', meta('public'));
    const target = (host: string) => ({ REDIRECTS: JSON.stringify({ deck: `https://${host}/deck/new/` }) });
    expect((await fetchPath('/deck/', { redirect: 'manual' }, target('share.test'))).status).toBe(200);
    expect((await fetchPath('/deck/x', { redirect: 'manual' }, target('other.test'))).headers.get('Location')).toBe(
      'https://other.test/deck/new/x',
    );
  });
});

describe('gated artifacts', () => {
  beforeEach(async () => {
    await putArtifactIndex(env.BUCKET, 'report', '<p>acme report</p>', gated('acme'));
    await env.BUCKET.put('gated/acme/report/x.png', new Uint8Array([9]));
    await putArtifactIndex(env.BUCKET, 'pr/some-repo/123', '<p>pr page</p>', gated('acme'));
    await putArtifactIndex(env.BUCKET, 'report', '<p>example report</p>', gated('example'));
  });

  it.each([
    ['acme', '192.0.2.10', '<p>acme report</p>'],
    ['acme', '2001:db8:1::5', '<p>acme report</p>'],
    ['example', '198.51.100.20', '<p>example report</p>'],
    ['example', '3fff:0:1::5', '<p>example report</p>'],
  ])('allows %s from %s', async (gate, ip, body) => {
    const res = await fetchPath(`/${gate}/report/`, { headers: { 'CF-Connecting-IP': ip } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(body);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
  });

  it('serves assets and multi-segment slugs', async () => {
    const headers = { 'CF-Connecting-IP': '192.0.2.10' };
    expect((await fetchPath('/acme/report/x.png', { headers })).headers.get('Content-Type')).toBe('image/png');
    expect(await (await fetchPath('/acme/pr/some-repo/123/', { headers })).text()).toBe('<p>pr page</p>');
    const bare = await fetchPath('/acme/pr/some-repo/123', { headers, redirect: 'manual' });
    expect(bare.status).toBe(308);
    expect(bare.headers.get('Location')).toBe('/acme/pr/some-repo/123/');
  });

  it.each([
    ['acme', '203.0.113.5'],
    ['acme', '2001:db9::1'],
    ['acme', 'garbage'],
    ['example', '203.0.113.5'],
    ['example', '3fff:1000::1'],
  ])('denies %s to %s with a generic 403 page', async (gate, ip) => {
    const res = await fetchPath(`/${gate}/report/`, { headers: { 'CF-Connecting-IP': ip } });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('This page is restricted to an allowlisted network.');
    expect(html).not.toContain('report');
    expect(html).not.toContain(gate);
  });

  it('keeps gates apart: an address allowed for one gate is refused by the other', async () => {
    const acmeIp = { 'CF-Connecting-IP': '192.0.2.10' };
    const exampleIp = { 'CF-Connecting-IP': '3fff::1' };
    expect((await fetchPath('/example/report/', { headers: acmeIp })).status).toBe(403);
    expect((await fetchPath('/acme/report/', { headers: exampleIp })).status).toBe(403);
    expect((await fetchPath('/acme/report/x.png', { headers: exampleIp })).status).toBe(403);
  });

  it('denies HEAD, a bare slug and a missing file just as it denies a page', async () => {
    const headers = { 'CF-Connecting-IP': '203.0.113.5' };
    for (const path of ['/acme/report/', '/acme/report', '/acme/report/missing.js']) {
      expect((await fetchPath(path, { headers, redirect: 'manual' })).status, path).toBe(403);
      const head = await fetchPath(path, { method: 'HEAD', headers, redirect: 'manual' });
      expect(head.status, path).toBe(403);
      expect(head.headers.get('ETag'), path).toBeNull();
    }
  });

  it('denies a request with no CF-Connecting-IP', async () => {
    expect((await fetchPath('/acme/report/')).status).toBe(403);
    expect((await fetchPath('/acme/report/x.png')).status).toBe(403);
    expect((await fetchPath('/example/report/')).status).toBe(403);
  });

  it('ignores X-Forwarded-For and X-Real-IP', async () => {
    const spoofed = await fetchPath('/acme/report/', {
      headers: { 'CF-Connecting-IP': '203.0.113.5', 'X-Forwarded-For': '192.0.2.10' },
    });
    expect(spoofed.status).toBe(403);
    for (const name of ['X-Forwarded-For', 'X-Real-IP']) {
      expect((await fetchPath('/acme/report/', { headers: { [name]: '192.0.2.10' } })).status, name).toBe(403);
    }
    const otherGate = await fetchPath('/example/report/', {
      headers: { 'CF-Connecting-IP': '192.0.2.10', 'X-Forwarded-For': '198.51.100.20' },
    });
    expect(otherGate.status).toBe(403);
  });

  it('denies everyone when a gate has no ranges', async () => {
    const IP_GATES = JSON.stringify({ acme: [], example: ['198.51.100.0/24'] });
    const res = await fetchPath('/acme/report/', { headers: { 'CF-Connecting-IP': '192.0.2.10' } }, { IP_GATES });
    expect(res.status).toBe(403);
  });

  it('fails closed for every gate, and only for gates, when IP_GATES has a bad entry', async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>public deck</p>', meta('public'));
    const pwhash = await hashPassword(PASSWORD, 1);
    await putArtifactIndex(env.BUCKET, 'locked', '<p>x</p>', meta('secured', { pwhash }));
    const IP_GATES = JSON.stringify({ acme: ['192.0.2.0/24'], example: ['198.51.100.0/99'] });
    const acme = await fetchPath('/acme/report/', { headers: { 'CF-Connecting-IP': '192.0.2.10' } }, { IP_GATES });
    expect(acme.status).toBe(403);
    expect(await acme.text()).not.toContain('acme report');
    const example = await fetchPath('/example/report/', { headers: { 'CF-Connecting-IP': '198.51.100.20' } }, { IP_GATES });
    expect(example.status).toBe(403);
    expect((await fetchPath('/deck/', {}, { IP_GATES })).status).toBe(200);
    expect((await fetchPath('/_/locked/', {}, { IP_GATES })).status).toBe(401);
  });

  it.each([
    ['unparseable IP_GATES', 'not json'],
    ['IP_GATES that is not an object', '["acme"]'],
    ['the gate removed from IP_GATES', '{"example":["198.51.100.0/24"]}'],
    ['no IP_GATES', ''],
  ])('404s a gated URL whose object exists, with %s', async (_name, IP_GATES) => {
    for (const path of ['/acme/report/', '/acme/report/x.png', '/acme/pr/some-repo/123/']) {
      const res = await fetchPath(path, { headers: { 'CF-Connecting-IP': '192.0.2.10' } }, { IP_GATES });
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('report');
    }
  });

  it('never serves gated objects through public or secured URLs', async () => {
    const headers = { 'CF-Connecting-IP': '192.0.2.10' };
    for (const path of ['/gated/acme/report/', '/gated/acme/report/x.png', '/_/gated/acme/report/']) {
      expect((await fetchPath(path, { headers })).status, path).toBe(404);
    }
  });

  it('404s an unknown slug under a gate for an allowed address', async () => {
    expect((await fetchPath('/acme/nope/', { headers: { 'CF-Connecting-IP': '192.0.2.10' } })).status).toBe(404);
  });

  it('serves the gate rather than a public artifact of the same name', async () => {
    // Uploaded as public before the gate existed.
    await env.BUCKET.put('acme/index.html', '<p>old public</p>', {
      customMetadata: { visibility: 'public', created: NOW, updated: NOW, listed: 'false' },
    });
    const res = await fetchPath('/acme/', { headers: { 'CF-Connecting-IP': '203.0.113.5' } });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('old public');
  });
});

describe('secured artifacts', () => {
  let pwhash: string;

  beforeEach(async () => {
    pwhash = await hashPassword(PASSWORD, 1);
    await putArtifactIndex(env.BUCKET, 'deck', '<p>secret deck</p>', meta('secured', { pwhash }));
    await env.BUCKET.put('_/deck/app.js', 'secret js');
    await putArtifactIndex(env.BUCKET, 'other', '<p>other deck</p>', meta('secured', { pwhash: await hashPassword('other', 1) }));
  });

  async function expectLoginForm(res: Response): Promise<string> {
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain('<form method="post"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('secret');
    expect(html).not.toContain(pwhash);
    expect(html).not.toContain('pbkdf2');
    return html;
  }

  it('shows the login form without a cookie', async () => {
    await expectLoginForm(await fetchPath('/_/deck/'));
    // The form posts back to the URL as requested.
    expect(await expectLoginForm(await fetchPath('/_/deck/app.js?v=1&w=2'))).toContain('action="/_/deck/app.js?v=1&amp;w=2"');
    // Whether a file exists is not revealed.
    await expectLoginForm(await fetchPath('/_/deck/missing.js'));
    const head = await fetchPath('/_/deck/', { method: 'HEAD' });
    expect(head.status).toBe(401);
    expect(head.headers.get('ETag')).toBeNull();
  });

  it('shows the login form for a bad cookie', async () => {
    await expectLoginForm(await fetchPath('/_/deck/', { headers: { Cookie: 'share_auth=ok' } }));
    await expectLoginForm(await fetchPath('/_/deck/', { headers: { Cookie: 'share_auth=1999999999.AAAA' } }));
  });

  it('shows the login form for an expired cookie', async () => {
    const past = Math.floor(Date.now() / 1000) - COOKIE_TTL_SECONDS - 60;
    const value = await signCookie(env.COOKIE_SECRET, 'deck', pwhash, past);
    await expectLoginForm(await fetchPath('/_/deck/', { headers: { Cookie: `share_auth=${value}` } }));
  });

  it('shows the login form for a cookie issued for another slug', async () => {
    const res = await login('other', 'other');
    expect(res.status).toBe(303);
    await expectLoginForm(await fetchPath('/_/deck/', { headers: { Cookie: cookieFrom(res) } }));
  });

  it('logs in, sets a scoped signed cookie, and serves with it', async () => {
    const res = await login('deck', PASSWORD, '/_/deck/app.js?v=1');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/_/deck/app.js?v=1');
    const setCookie = res.headers.get('Set-Cookie')!;
    expect(setCookie).toMatch(/^share_auth=\d+\.[A-Za-z0-9_-]+;/);
    expect(setCookie).toContain('Path=/_/deck/');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Max-Age=604800');

    const cookie = cookieFrom(res);
    const page = await fetchPath('/_/deck/', { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('<p>secret deck</p>');
    expect(page.headers.get('Cache-Control')).toBe('private, no-store');
    expect(page.headers.get('X-Robots-Tag')).toBe('noindex');
    const asset = await fetchPath('/_/deck/app.js', { headers: { Cookie: cookie } });
    expect(await asset.text()).toBe('secret js');
  });

  it('returns a login at the bare slug to the page', async () => {
    const res = await login('deck', PASSWORD, '/_/deck?v=1');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/_/deck/?v=1');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('accepts a valid cookie alongside a junk one of the same name', async () => {
    const cookie = cookieFrom(await login('deck', PASSWORD));
    const res = await fetchPath('/_/deck/', { headers: { Cookie: `share_auth=junk; ${cookie}` } });
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });

  it('re-shows the form with an error for a wrong or missing password', async () => {
    for (const body of [new URLSearchParams({ password: 'wrong' }), new URLSearchParams(), new URLSearchParams({ password: '' })]) {
      const res = await fetchPath('/_/deck/', {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': nextClientIp() },
      });
      expect(res.headers.get('Set-Cookie')).toBeNull();
      const html = await expectLoginForm(res);
      expect(html).toContain('Wrong password.');
    }
  });

  it('rejects old cookies after the password changes', async () => {
    const cookie = cookieFrom(await login('deck', PASSWORD));
    const newHash = await hashPassword('new password', 1);
    await putArtifactIndex(env.BUCKET, 'deck', '<p>secret deck v2</p>', meta('secured', { pwhash: newHash }));
    await expectLoginForm(await fetchPath('/_/deck/', { headers: { Cookie: cookie } }));
    const fresh = cookieFrom(await login('deck', 'new password'));
    expect(await (await fetchPath('/_/deck/', { headers: { Cookie: fresh } })).text()).toBe('<p>secret deck v2</p>');
  });

  it('rejects old cookies after a re-upload with the same password', async () => {
    const cookie = cookieFrom(await login('deck', PASSWORD));
    await putArtifactIndex(env.BUCKET, 'deck', '<p>again</p>', meta('secured', { pwhash: await hashPassword(PASSWORD, 1) }));
    await expectLoginForm(await fetchPath('/_/deck/', { headers: { Cookie: cookie } }));
  });

  it('308s the bare slug and 404s unknown slugs', async () => {
    const bare = await fetchPath('/_/deck', { redirect: 'manual' });
    expect(bare.status).toBe(308);
    expect(bare.headers.get('Location')).toBe('/_/deck/');
    expect((await fetchPath('/_/nope/')).status).toBe(404);
    expect((await login('nope', PASSWORD)).status).toBe(404);
  });

  it('fails closed when the artifact has no valid metadata', async () => {
    await env.BUCKET.put('_/bare/index.html', '<p>no meta</p>');
    const res = await fetchPath('/_/bare/');
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('no meta');
  });

  it('refuses to serve when COOKIE_SECRET is unset', async () => {
    const res = await fetchPath('/_/deck/', {}, { COOKIE_SECRET: '' });
    expect(res.status).toBe(500);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).not.toContain('secret deck');
  });
});

describe('login rate limit', () => {
  beforeEach(async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>secret deck</p>', meta('secured', { pwhash: await hashPassword(PASSWORD, 1) }));
    await putArtifactIndex(env.BUCKET, 'other', '<p>other deck</p>', meta('secured', { pwhash: await hashPassword('other', 1) }));
  });

  async function expectLimited(res: Response): Promise<void> {
    expect(res.status).toBe(429);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('<form method="post"');
    expect(html).toContain('Too many attempts');
    expect(html).not.toContain('secret deck');
  }

  it('is bound in the test Worker from wrangler.toml', () => {
    expect(env.LOGIN_LIMIT).toBeDefined();
  });

  it('allows 10 attempts a minute from one IP across separate requests, then answers 429 without checking the password', async () => {
    const ip = '198.18.0.1';
    for (let i = 0; i < 9; i++) expect((await login('deck', 'wrong', undefined, ip)).status).toBe(401);
    expect((await login('deck', PASSWORD, undefined, ip)).status).toBe(303);
    await expectLimited(await login('deck', PASSWORD, undefined, ip));
    // The count is per IP, not per slug.
    await expectLimited(await login('other', 'other', undefined, ip));
    // A request through the Worker's own entry point shares the same count.
    const res = await exports.default.fetch('https://share.test/_/deck/', {
      method: 'POST',
      body: new URLSearchParams({ password: PASSWORD }),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
      redirect: 'manual',
    });
    await expectLimited(res);
    expect((await login('deck', PASSWORD, undefined, '198.18.0.2')).status).toBe(303);
  });

  it('keys on CF-Connecting-IP, whatever the client says in other headers', async () => {
    const wrong = () => new URLSearchParams({ password: 'wrong' });
    for (const claimed of ['198.18.0.4', '198.18.0.5']) {
      const headers = { 'CF-Connecting-IP': '192.0.2.7', 'X-Forwarded-For': claimed, 'X-Real-IP': claimed };
      expect((await postLogin('/_/deck/', wrong(), headers)).status).toBe(401);
    }
    expect(await countFor('192.0.2.7')).toBe(2);
    // Clients with no usable address share one count rather than going uncounted.
    for (const ip of ['', 'garbage']) await postLogin('/_/deck/', wrong(), { 'CF-Connecting-IP': ip });
    expect(await countFor('unknown')).toBe(2);
  });

  it('counts an IPv6 client by its /64, so it cannot rotate addresses', async () => {
    for (const ip of ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:fffe', '2001:db8:1:3::1', '::ffff:192.0.2.9']) {
      expect((await login('deck', 'wrong', undefined, ip)).status).toBe(401);
    }
    expect(await countFor('2001:db8:1:2::/64')).toBe(2);
    expect(await countFor('2001:db8:1:3::/64')).toBe(1);
    expect(await countFor('192.0.2.9')).toBe(1);
  });

  it('answers 429 for unknown slugs too, so the limit also covers probing', async () => {
    await setWindow('192.0.2.8', 10);
    await expectLimited(await login('nope', PASSWORD, undefined, '192.0.2.8'));
  });

  it('says when to retry, and does not extend the window for refused attempts', async () => {
    await setWindow('192.0.2.10', 10, 15_000);
    const res = await login('deck', PASSWORD, undefined, '192.0.2.10');
    await expectLimited(res);
    expect(res.headers.get('Retry-After')).toBe('45');
    expect(await countFor('192.0.2.10')).toBe(10);
  });

  it('opens a new window once a minute has passed', async () => {
    await setWindow('192.0.2.11', 10, 61_000);
    expect((await login('deck', PASSWORD, undefined, '192.0.2.11')).status).toBe(303);
    expect(await countFor('192.0.2.11')).toBe(1);
  });

  it('ends the window, and sets the alarm, exactly a minute after the first attempt', async () => {
    // In the future, so the alarm does not run during the test.
    const start = Date.now() + 3_600_000;
    const clock = vi.spyOn(Date, 'now');
    try {
      await runInDurableObject(limiterFor('192.0.2.15'), async (limiter: LoginLimiter, state) => {
        const attemptAt = (ms: number) => {
          clock.mockReturnValue(start + ms);
          return limiter.attempt();
        };
        for (let i = 0; i < 10; i++) expect(await attemptAt(i * 5_000)).toEqual({ allowed: true });
        expect(await state.storage.getAlarm()).toBe(start + 60_000);
        expect(await attemptAt(50_000)).toEqual({ allowed: false, retryAfter: 10 });
        expect(await attemptAt(59_999)).toEqual({ allowed: false, retryAfter: 1 });
        expect(await attemptAt(60_000)).toEqual({ allowed: true });
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a live window when its alarm runs early, and deletes it once it has ended', async () => {
    expect((await login('deck', 'wrong', undefined, '192.0.2.12')).status).toBe(401);
    const stub = limiterFor('192.0.2.12');
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await countFor('192.0.2.12')).toBe(1);
    await setWindow('192.0.2.12', 1, 61_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_limiter: LoginLimiter, state) => [...state.storage.kv.list()].length)).toBe(0);
  });

  it('does not limit page views', async () => {
    await setWindow('192.0.2.13', 10);
    const res = await fetchPath('/_/deck/', { headers: { 'CF-Connecting-IP': '192.0.2.13' } });
    expect(res.status).toBe(401);
    await res.body?.cancel();
    expect(await countFor('192.0.2.13')).toBe(10);
  });

  it('refuses logins without the binding rather than allowing unlimited attempts', async () => {
    const res = await login('deck', PASSWORD, undefined, '198.18.0.3', { LOGIN_LIMIT: undefined });
    expect(res.status).toBe(500);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(await res.text()).not.toContain('secret deck');
  });
});

describe('login body limit', () => {
  // An oversized body: a login with the right password, then 10 MB of padding.
  const START = new TextEncoder().encode(`${new URLSearchParams({ password: PASSWORD })}&pad=`);
  const PADDING = new TextEncoder().encode('a'.repeat(64 * 1024));
  const PADDING_CHUNKS = 160;
  const SIZE = START.length + PADDING_CHUNKS * PADDING.length;

  beforeEach(async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<p>secret deck</p>', meta('secured', { pwhash: await hashPassword(PASSWORD, 1) }));
  });

  /** Posts the oversized body. `chunks` is how much of it had been read by the time of the answer. */
  async function oversized(headers: Record<string, string> = {}, slug = 'deck', overrides: Partial<Env> = {}) {
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(chunks === 0 ? START : PADDING);
          if (++chunks > PADDING_CHUNKS) controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await postLogin(`/_/${slug}/`, body, headers, overrides);
    return { res, chunks };
  }

  it.each([
    ['with Content-Length', { 'Content-Length': String(SIZE) }, 0],
    ['chunked', {}, 8],
    ['with a small Content-Length beside Transfer-Encoding', { 'Content-Length': '10', 'Transfer-Encoding': 'chunked' }, 8],
  ])('refuses an oversized body %s, without reading it all or checking the password', async (_kind, headers, mostChunks) => {
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    try {
      const { res, chunks } = await oversized(headers);
      expect(res.status).toBe(413);
      expect(res.headers.get('Set-Cookie')).toBeNull();
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const html = await res.text();
      expect(html).toContain('<form method="post"');
      expect(html).toContain('too long');
      expect(chunks).toBeLessThanOrEqual(mostChunks);
      expect(derive).not.toHaveBeenCalled();
    } finally {
      derive.mockRestore();
    }
  });

  it('counts an oversized attempt, and answers 429 to one over the rate limit', async () => {
    const ip = '192.0.2.14';
    expect((await oversized({ 'CF-Connecting-IP': ip })).res.status).toBe(413);
    expect(await countFor(ip)).toBe(1);
    await setWindow(ip, 10);
    const { res, chunks } = await oversized({ 'CF-Connecting-IP': ip });
    expect(res.status).toBe(429);
    expect(chunks).toBe(0);
  });

  it('accepts the longest password an upload can set', async () => {
    // Fills 128 KiB of request headers. Each "%" is three bytes in the form.
    const longest = '%'.repeat(128 * 1024);
    await putArtifactIndex(env.BUCKET, 'deck', '<p>secret deck</p>', meta('secured', { pwhash: await hashPassword(longest, 1) }));
    const form = new URLSearchParams({ password: longest }).toString();
    const kinds: Record<string, string>[] = [{ 'Content-Length': String(form.length) }, { 'Transfer-Encoding': 'chunked' }];
    for (const headers of kinds) {
      const res = await postLogin('/_/deck/', form, headers);
      expect(res.status).toBe(303);
      expect(cookieFrom(res)).toMatch(/^share_auth=/);
    }
  });

  it.each([
    ['an unknown slug', 'nope', {}, 404],
    ['an invalid slug', 'Not-A-Slug', {}, 404],
    ['a missing COOKIE_SECRET', 'deck', { COOKIE_SECRET: '' }, 500],
    ['a missing LOGIN_LIMIT', 'deck', { LOGIN_LIMIT: undefined }, 500],
  ])('answers %s as before, without reading the body', async (_case, slug, overrides, status) => {
    const { res, chunks } = await oversized({}, slug, overrides);
    expect(res.status).toBe(status);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(chunks).toBe(0);
  });

  it('treats a body it cannot parse as a wrong password', async () => {
    const res = await postLogin('/_/deck/', 'not multipart', { 'Content-Type': 'multipart/form-data; boundary=x' });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Wrong password.');
  });
});

describe('analytics snippet', () => {
  beforeEach(async () => {
    await putArtifactIndex(env.BUCKET, 'deck', '<html><head><title>Deck</title></head><body>deck</body></html>', meta('public'));
    await env.BUCKET.put('deck/app.js', 'console.log("</head>")');
  });

  it.each([
    ['artifact', '/deck/', 200, {}],
    ['index', '/', 200, {}],
    ['404 page', '/nope/', 404, {}],
    ['403 page', '/acme/x/', 403, {}],
    ['login page', '/_/locked/', 401, {}],
  ])('is injected before </head> on the %s', async (_name, path, status, headers) => {
    await putArtifactIndex(env.BUCKET, 'locked', '<p>x</p>', meta('secured', { pwhash: await hashPassword('pw', 1) }));
    const res = await fetchPath(path, { headers }, { ANALYTICS_SNIPPET: SNIPPET });
    expect(res.status).toBe(status);
    const html = await res.text();
    expect(html).toContain(`${SNIPPET}</head>`);
    expect(html.split(SNIPPET)).toHaveLength(2);
  });

  it('is not injected into non-HTML responses', async () => {
    const res = await fetchPath('/deck/app.js', {}, { ANALYTICS_SNIPPET: SNIPPET });
    expect(await res.text()).toBe('console.log("</head>")');
    expect(res.headers.get('ETag')).not.toMatch(/^W\//);
  });

  it('leaves HTML unchanged when unset or empty', async () => {
    const original = '<html><head><title>Deck</title></head><body>deck</body></html>';
    expect(await (await fetchPath('/deck/', {}, { ANALYTICS_SNIPPET: '' })).text()).toBe(original);
    expect(await (await fetchPath('/deck/', {}, { ANALYTICS_SNIPPET: undefined })).text()).toBe(original);
  });

  it('weakens the ETag of rewritten pages and still answers If-None-Match', async () => {
    const first = await fetchPath('/deck/', {}, { ANALYTICS_SNIPPET: SNIPPET });
    const etag = first.headers.get('ETag')!;
    expect(etag).toMatch(/^W\//);
    expect(first.headers.get('Content-Length')).toBeNull();
    await first.body?.cancel();
    const res = await fetchPath('/deck/', { headers: { 'If-None-Match': etag } }, { ANALYTICS_SNIPPET: SNIPPET });
    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe(etag);
    // A new snippet must not be hidden behind a 304 for the old one, even one of the same length.
    const newSnippet = SNIPPET.replace('analytics', 'scitylana');
    const changed = await fetchPath('/deck/', { headers: { 'If-None-Match': etag } }, { ANALYTICS_SNIPPET: newSnippet });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toContain(`${newSnippet}</head>`);
    const removed = await fetchPath('/deck/', { headers: { 'If-None-Match': etag } }, { ANALYTICS_SNIPPET: '' });
    expect(removed.status).toBe(200);
    await removed.body?.cancel();
    // Nor must a new version of the page.
    await putArtifactIndex(env.BUCKET, 'deck', '<html><head></head><body>v2</body></html>', meta('public'));
    const replaced = await fetchPath('/deck/', { headers: { 'If-None-Match': etag } }, { ANALYTICS_SNIPPET: SNIPPET });
    expect(replaced.status).toBe(200);
    expect(await replaced.text()).toContain('v2');
  });
});

describe('api routes', () => {
  it('are not handled by serving', async () => {
    const res = await fetchPath('/api/artifacts');
    expect(res.headers.get('Content-Type')).toContain('application/json');
  });
});
