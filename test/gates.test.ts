import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipAllowed } from '../src/lib/cidr';
import { parseGates } from '../src/lib/gates';

afterEach(() => vi.restoreAllMocks());

describe('parseGates', () => {
  it('parses several gates with IPv4 and IPv6 ranges', () => {
    const gates = parseGates('{"acme":["192.0.2.0/24","2001:db8::/32"],"example":["198.51.100.7"]}');
    expect([...gates.names]).toEqual(['acme', 'example']);
    const acme = gates.ranges!.get('acme')!;
    expect(ipAllowed('192.0.2.9', acme)).toBe(true);
    expect(ipAllowed('2001:db8::1', acme)).toBe(true);
    expect(ipAllowed('198.51.100.7', acme)).toBe(false);
    expect(ipAllowed('198.51.100.7', gates.ranges!.get('example')!)).toBe(true);
  });

  it.each([undefined, '', '  ', '{}'])('gives no gates for %j', (text) => {
    const gates = parseGates(text);
    expect(gates.names.size).toBe(0);
    expect(gates.ranges).not.toBeNull();
  });

  it('allows a gate with no ranges, which admits nobody', () => {
    const gates = parseGates('{"acme":[]}');
    expect(gates.names.has('acme')).toBe(true);
    expect(gates.ranges!.get('acme')).toEqual([]);
  });

  it.each(['not json', '["acme"]', '"acme"', 'null', '5'])('gives no gates for unusable JSON %j', (text) => {
    expect(parseGates(text).names.size).toBe(0);
  });

  it.each([
    '{"acme":["192.0.2.0/99"]}',
    '{"acme":["garbage"]}',
    '{"acme":[5]}',
    '{"acme":"192.0.2.0/24"}',
    '{"acme":["192.0.2.0/24"],"API":["198.51.100.0/24"]}',
    '{"acme":["192.0.2.0/24"],"api":["198.51.100.0/24"]}',
    '{"acme":["192.0.2.0/24"],"__proto__":["198.51.100.0/24"]}',
  ])('keeps the valid names but drops every range for a bad entry in %s', (text) => {
    const gates = parseGates(text);
    expect(gates.names.has('acme')).toBe(true);
    expect(gates.ranges).toBeNull();
  });

  it.each([
    [undefined, []],
    ['', []],
    ['  ', []],
    ['{"acme":[]}', []],
    ['not json', ['IP_GATES is not valid JSON; no gates are configured']],
    ['["acme"]', ['IP_GATES is not a JSON object; no gates are configured']],
    ['"acme"', ['IP_GATES is not a JSON object; no gates are configured']],
    ['null', ['IP_GATES is not a JSON object; no gates are configured']],
  ])('logs only what is wrong with the whole value %j', (text, lines) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const gates = parseGates(text);
    expect(log.mock.calls).toEqual(lines.map((line) => [line]));
    if (lines.length > 0) expect(gates).toEqual({ names: new Set(), ranges: new Map() });
  });

  it.each([
    [
      '{"API":["192.0.2.0/24"],"acme":["192.0.2.0/24"]}',
      ['acme'],
      'gate name "API" must be lowercase letters, digits and single hyphens',
    ],
    ['{"acme":"192.0.2.0/24","example":["192.0.2.0/24"]}', ['acme', 'example'], 'gate "acme" is not an array of CIDRs'],
    [
      '{"acme":["x","192.0.2.0/24",5],"example":["192.0.2.0/24"]}',
      ['acme', 'example'],
      'gate "acme" has a bad entry: "x"; gate "acme" has a bad entry: 5',
    ],
    [
      '{"acme":["192.0.2.0::/24"],"example":["198.51.100.0/24"]}',
      ['acme', 'example'],
      'gate "acme" has a bad entry: "192.0.2.0::/24"',
    ],
  ])('closes every gate, keeps the valid names and logs each problem in one line for %s', (text, names, problems) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const gates = parseGates(text);
    expect([...gates.names]).toEqual(names);
    expect(gates.ranges).toBeNull();
    expect(log.mock.calls).toEqual([[`IP_GATES has bad entries, so every gate refuses access: ${problems}`]]);
  });
});
