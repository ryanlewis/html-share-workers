/**
 * The entries of a config value that holds a JSON object. Null when it is
 * unset or blank, or is not a JSON object. The latter is logged, followed by
 * outcome: what happens without the value.
 */
export function configEntries(name: string, text: string | undefined, outcome: string): [string, unknown][] | null {
  if (!text || text.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.error(`${name} is not valid JSON; ${outcome}`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error(`${name} is not a JSON object; ${outcome}`);
    return null;
  }
  return Object.entries(parsed);
}
