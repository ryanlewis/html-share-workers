import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRedirects, pointsAt, redirectLocation, trimSlashes } from '../src/lib/redirects';

afterEach(() => vi.restoreAllMocks());

describe('trimSlashes', () => {
  const long = '/'.repeat(16_000);
  it.each([
    ['empty', '', ''],
    ['one slash', '/', ''],
    ['all slashes', '///', ''],
    ['no trailing slash', '/a/b', '/a/b'],
    ['trailing slashes', '/a/b//', '/a/b'],
    ['inner slashes', '//a//b/', '//a//b'],
    ['a long run at the end', `/a${long}`, '/a'],
    ['a long run before the end', `${long}x`, `${long}x`],
  ])('trims only the end: %s', (_name, path, expected) => {
    expect(trimSlashes(path)).toBe(expected);
  });
});

describe('parseRedirects', () => {
  it('splits exact-path keys from slug keys', () => {
    const r = parseRedirects('{"/lhv/":"/lhv/index/","/a/b":"/c/","old":"/acme/old/"}');
    expect([...r.exact]).toEqual([
      ['/lhv', '/lhv/index/'],
      ['/a/b', '/c/'],
    ]);
    expect([...r.slugs]).toEqual([['old', '/acme/old/']]);
  });

  it.each([undefined, '', 'not json', '[]', 'null'])('gives no redirects for %j', (text) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects(text);
    expect(r.exact.size + r.slugs.size).toBe(0);
  });

  it.each([
    ['{"/":"/x/"}', 'cannot be redirected'],
    ['{"/lhv//":"/lhv/index/"}', 'more than one slash'],
    ['{"old":5}', 'has no target'],
    ['{"old":""}', 'has no target'],
    ['{"/lhv/":"/lhv"}', 'redirects to itself'],
    ['{"/lhv/":"/lhv/?a=1"}', 'redirects to itself'],
    ['{"/lhv/":"/lhv/#top"}', 'redirects to itself'],
    ['{"/lhv/":"."}', 'redirects to itself'],
    ['{"/café/":"/caf%C3%A9/"}', 'redirects to itself'],
    ['{"old":"/old/"}', 'redirects to itself'],
    ['{"old":"/old/new/"}', 'redirects to itself'],
    ['{"old":"/x/../old/new/?a=1#top"}', 'redirects to itself'],
    ['{"café":"/caf%C3%A9/new/"}', 'redirects to itself'],
  ])('drops and logs %s', (text, message) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects(text);
    expect(r.exact.size + r.slugs.size).toBe(0);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain(message);
  });

  it.each([
    ['{"old/":"/acme/old/"}', 'slug key with a "/"'],
    ['{"a/b":"/c/"}', 'slug key with a "/"'],
    ['{"old":"acme/old/"}', 'not "/..." or a full URL'],
    ['{"/lhv/":"index/"}', 'not "/..." or a full URL'],
    ['{"old":"//evil.example/"}', 'not "/..." or a full URL'],
    ['{"old":"https://"}', 'not "/..." or a full URL'],
    ['{"old":"https:/example.com/x/"}', 'not "/..." or a full URL'],
    ['{"/lhv/":"https:example.com/x/"}', 'not "/..." or a full URL'],
    ['{"old":"/\\\\evil.example/"}', 'not "/..." or a full URL'],
    ['{"/caf%E9/":"/x/"}', 'does not percent-decode'],
    ['{"old":"/acme/old/\\n"}', 'has a control character in its target'],
    ['{"/lhv/":"https://example.com/\\r\\n"}', 'has a control character in its target'],
    ['{"/lhv/":"/\\t/evil.example/"}', 'has a control character in its target'],
    ['{"/lhv/":"/\\n/evil.example/"}', 'has a control character in its target'],
  ])('drops and logs %s', (text, message) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects(text);
    expect(r.exact.size + r.slugs.size).toBe(0);
    expect(log.mock.calls[0]![0]).toContain(message);
  });

  it('accepts a full URL target', () => {
    expect([...parseRedirects('{"old":"https://example.com/x/"}').slugs]).toEqual([['old', 'https://example.com/x/']]);
  });

  it('keeps a slug target that only looks like it is inside the slug, and an exact key above its target', () => {
    const r = parseRedirects('{"old":"/older/old/","a":"/a%2Fb/","/lhv/":"/lhv/index/"}');
    expect([...r.slugs.keys(), ...r.exact.keys()]).toEqual(['old', 'a', '/lhv']);
  });

  it('decodes percent-encoded exact keys', () => {
    expect([...parseRedirects('{"/caf%C3%A9/":"/x/"}').exact]).toEqual([['/café', '/x/']]);
  });

  it.each([
    ['{"/lhv/":"/lhv/index/","/lhv/index":"/lhv/"}', ['/lhv/', '/lhv/index']],
    ['{"/a":"/b/?x=1","/b":"/c#top","/c/":"/a/","/d":"/a"}', ['/a', '/b', '/c/']],
  ])('drops every exact key in a loop in %s', (text, looped) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects(text);
    for (const key of looped) expect(log.mock.calls[0]![0]).toContain(`"${key}" is in a redirect loop`);
    expect(r.exact.size).toBe(text.includes('"/d"') ? 1 : 0);
  });

  it('does not see a loop through an encoded slash', () => {
    expect(parseRedirects('{"/a/b/":"/c/","/c/":"/a%2Fb"}').exact.size).toBe(2);
  });

  it('keeps a chain that ends', () => {
    expect(parseRedirects('{"/a":"/b/","/b":"/c/"}').exact.size).toBe(2);
  });

  it.each([
    [undefined, []],
    ['', []],
    ['  ', []],
    ['{"old":"/x/"}', []],
    ['not json', ['REDIRECTS is not valid JSON; ignoring it']],
    ['["old"]', ['REDIRECTS is not a JSON object; ignoring it']],
    ['"old"', ['REDIRECTS is not a JSON object; ignoring it']],
    ['null', ['REDIRECTS is not a JSON object; ignoring it']],
  ])('logs only what is wrong with the whole value %j', (text, lines) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects(text);
    expect(log.mock.calls).toEqual(lines.map((line) => [line]));
    if (lines.length > 0) expect(r).toEqual({ exact: new Map(), slugs: new Map() });
  });

  it.each([
    ['{"a/b":5}', '"a/b" has no target'],
    ['{"/%zz":5}', '"/%zz" has no target'],
    ['{"/":5}', '"/" has no target'],
    ['{"a/b":"/x/\\n"}', '"a/b" has a control character in its target'],
    ['{"/%zz":"/x/\\n"}', '"/%zz" has a control character in its target'],
    ['{"/a/":"/a/\\n"}', '"/a/" has a control character in its target'],
    ['{"a":"/\\u0000"}', '"a" has a control character in its target'],
    ['{"a":"/\\u001f"}', '"a" has a control character in its target'],
    ['{"a":"/\\u007f"}', '"a" has a control character in its target'],
    ['{"old//":"/x/"}', '"old//" is a slug key with a "/"'],
    ['{"//":"/x/"}', '"//" cannot be redirected'],
    ['{"/%61//":"/a/"}', '"/%61//" ends in more than one slash'],
    ['{"old":"old/"}', '"old" has a target that is not "/..." or a full URL'],
  ])('logs only the first reason to drop %s', (text, reason) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    parseRedirects(text);
    expect(log.mock.calls).toEqual([[`REDIRECTS has bad entries, which are ignored: ${reason}`]]);
  });

  it('logs every bad entry in one line, loops last, with keys as written', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects('{"/b%2Fc/":"/d","/d/":"/b/c","x/":"/y/","old":"/acme/old/","z":""}');
    expect(log.mock.calls).toEqual([
      [
        'REDIRECTS has bad entries, which are ignored: "x/" is a slug key with a "/"; "z" has no target; ' +
          '"/b%2Fc/" is in a redirect loop; "/d/" is in a redirect loop',
      ],
    ]);
    expect(r).toEqual({ exact: new Map(), slugs: new Map([['old', '/acme/old/']]) });
  });

  it('decodes an encoded slash in an exact key, and leaves a slug key as written', () => {
    const r = parseRedirects('{"/a%2Fb/":"/x/","/c%2F":"/x/","%64":"/y/"}');
    expect([...r.exact.keys()]).toEqual(['/a/b', '/c']);
    expect([...r.slugs.keys()]).toEqual(['%64']);
  });

  it('uses the last of two keys for the same path', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect([...parseRedirects('{"/a":"/x/","/a/":"/y/"}').exact]).toEqual([['/a', '/y/']]);
    expect(log).not.toHaveBeenCalled();
    parseRedirects('{"/a":"/x/","/a/":"/b/","/b":"/a"}');
    expect(log.mock.calls[0]![0]).toContain('"/a/" is in a redirect loop');
    // A dropped entry does not count as the last one.
    parseRedirects('{"/a":"/b/","/b":"/a","/a/":5}');
    expect(log.mock.calls[1]![0]).toContain('"/a" is in a redirect loop');
  });

  it('keeps the good entries next to a bad one', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRedirects('{"/":"/x/","old":"/acme/old/"}');
    expect([...r.slugs]).toEqual([['old', '/acme/old/']]);
  });
});

describe('pointsAt', () => {
  it.each([
    ['https://share.test/lhv/', true],
    ['https://share.test/lhv/#top', true],
    ['https://other.test/lhv/', false],
    ['/lhv/index/', false],
  ])('%s from /lhv/ is %s', (target, expected) => {
    expect(pointsAt(target, 'https://share.test/lhv/', '/lhv')).toBe(expected);
  });
});

describe('redirectLocation', () => {
  it.each([
    ['/acme/old/', '/page', '?a=1', '/acme/old/page?a=1'],
    ['/acme/old/?ref=x', '/page', '?a=1', '/acme/old/page?ref=x&a=1'],
    ['/acme/old/?ref=x#top', '', '', '/acme/old/?ref=x#top'],
    ['/acme/old/#top', '/page', '?a=1', '/acme/old/page?a=1#top'],
    ['https://example.com/x/?ref=x', '/p', '?a=1', 'https://example.com/x/p?ref=x&a=1'],
    ['/', '//evil.example/x', '', '/evil.example/x'],
  ])('slug target %s + %s%s -> %s', (target, sub, search, expected) => {
    expect(redirectLocation(target, sub, search)).toBe(expected);
  });

  it.each([
    ['/lhv/index/', '', '/lhv/index/'],
    ['/lhv/index/', '?utm=x', '/lhv/index/?utm=x'],
    ['/lhv/index/#latest', '?utm=x', '/lhv/index/?utm=x#latest'],
    ['/lhv/index/?view=list#latest', '?utm=x', '/lhv/index/?view=list&utm=x#latest'],
  ])('exact target %s + %s -> %s', (target, search, expected) => {
    expect(redirectLocation(target, null, search)).toBe(expected);
  });
});
