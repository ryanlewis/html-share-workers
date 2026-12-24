import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRewrites } from '../src/lib/rewrites';

afterEach(() => vi.restoreAllMocks());

describe('parseRewrites', () => {
  it('keys targets by decoded path without trailing slashes', () => {
    const r = parseRewrites('{"/lhv/":"/lhv/index/","/caf%C3%A9":"/x/y/"}');
    expect([...r]).toEqual([
      ['/lhv', '/lhv/index/'],
      ['/café', '/x/y/'],
    ]);
  });

  it('keeps a target with dot segments that resolves to an allowed folder', () => {
    expect([...parseRewrites('{"/lhv/":"/_/../deck/"}')]).toEqual([['/lhv', '/_/../deck/']]);
  });

  it.each([undefined, '', 'not json', '[]', 'null'])('gives no rewrites for %j', (text) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(parseRewrites(text).size).toBe(0);
  });

  it.each([
    ['{"lhv":"/lhv/index/"}', 'not a path'],
    ['{"/":"/x/"}', 'cannot be rewritten'],
    ['{"/%zz/":"/x/"}', 'does not percent-decode'],
    ['{"/lhv//":"/lhv/index/"}', 'more than one slash'],
    ['{"/lhv/":5}', 'not a folder path'],
    ['{"/lhv/":"/lhv/index"}', 'not a folder path'],
    ['{"/lhv/":"https://other.example/x/"}', 'not a folder path'],
    ['{"/lhv/":"//other.example/x/"}', 'not a folder path'],
    ['{"/lhv/":"/lhv//x/"}', 'not a folder path'],
    ['{"/lhv/":"/lhv/index/?a=1"}', 'not a folder path'],
    ['{"/lhv/":"/lhv/index/#top"}', 'not a folder path'],
    ['{"/lhv/":"/a%2Fb/"}', 'not a folder path'],
    ['{"/lhv/":"/_/secret/"}', 'secured target'],
    ['{"/lhv/":"/a/../_/secret/"}', 'secured target'],
    ['{"/lhv/":"/a/%2e%2e/_/secret/"}', 'secured target'],
    ['{"/lhv/":"/a\\\\..\\\\_/secret/"}', 'secured target'],
    ['{"/lhv/":"/a/../"}', 'not a folder path'],
    ['{"/lhv/":"/\\\\:x/"}', 'not a folder path'],
    ['{"/lhv/":"/lhv/"}', 'rewrites to itself'],
    ['{"/lhv/":"/a/../lhv/"}', 'rewrites to itself'],
  ])('drops and logs %s', (text, message) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(parseRewrites(text).size).toBe(0);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain(message);
  });

  it.each([
    [undefined, []],
    ['', []],
    ['  ', []],
    ['{"/lhv/":"/x/"}', []],
    ['not json', ['REWRITES is not valid JSON; ignoring it']],
    ['["/lhv/"]', ['REWRITES is not a JSON object; ignoring it']],
    ['"/lhv/"', ['REWRITES is not a JSON object; ignoring it']],
    ['null', ['REWRITES is not a JSON object; ignoring it']],
  ])('logs only what is wrong with the whole value %j', (text, lines) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = parseRewrites(text);
    expect(log.mock.calls).toEqual(lines.map((line) => [line]));
    if (lines.length > 0) expect(r).toEqual(new Map());
  });

  const NOT_A_FOLDER = 'has a target that is not a folder path like "/gate/slug/"';
  it.each([
    ['{"lhv":5}', '"lhv" is not a path starting with "/"'],
    ['{"/%zz/":5}', '"/%zz/" does not percent-decode'],
    ['{"/a%2Fb/":"/x/"}', '"/a%2Fb/" does not percent-decode'],
    ['{"/":5}', '"/" cannot be rewritten'],
    ['{"//":"/x/"}', '"//" cannot be rewritten'],
    ['{"/a//":5}', '"/a//" ends in more than one slash'],
    ['{"/a/":"/_/x"}', `"/a/" ${NOT_A_FOLDER}`],
    ['{"/a/":"/a"}', `"/a/" ${NOT_A_FOLDER}`],
    ['{"/a/":"/x/?b=/"}', `"/a/" ${NOT_A_FOLDER}`],
    ['{"/a/":"/x/#b/"}', `"/a/" ${NOT_A_FOLDER}`],
    ['{"/a/":"/_/"}', '"/a/" has a secured target'],
    ['{"/_/x/":"/_/x/"}', '"/_/x/" has a secured target'],
    ['{"/%61/":"/a/"}', '"/%61/" rewrites to itself'],
  ])('logs only the first reason to drop %s', (text, reason) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    parseRewrites(text);
    expect(log.mock.calls).toEqual([[`REWRITES has bad entries, which are ignored: ${reason}`]]);
  });

  it('keeps the good entries next to bad ones, which it logs in one line', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect([...parseRewrites('{"lhv":"/x/","/a/":"/x/","/":"/x/"}')]).toEqual([['/a', '/x/']]);
    expect(log.mock.calls).toEqual([
      ['REWRITES has bad entries, which are ignored: "lhv" is not a path starting with "/"; "/" cannot be rewritten'],
    ]);
  });

  it('keeps a target that only starts like the secured prefix, and dot segments in a key', () => {
    expect([...parseRewrites('{"/a/":"/_x/","/a/../b/":"/b/"}')]).toEqual([
      ['/a', '/_x/'],
      ['/a/../b', '/b/'],
    ]);
  });

  it('uses the last of two keys for the same path', () => {
    expect([...parseRewrites('{"/a":"/x/","/a/":"/y/"}')]).toEqual([['/a', '/y/']]);
  });
});
