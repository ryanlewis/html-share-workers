import { DEFAULT_PAGE, InvalidKeyError, objectKey, type Scope, validatePath } from '../lib/artifacts';
import { typeFromExtension } from '../lib/content-type';

/** Most files one upload may hold, index.html included. */
export const MAX_FILES = 200;

export interface Asset {
  key: string;
  body: ArrayBuffer;
  contentType: string;
}

export interface ParsedUpload {
  /** Root index.html. Written with the artifact's metadata. */
  index: ArrayBuffer;
  /** Every other file. Written without metadata. */
  assets: Asset[];
}

export type ParseResult = { ok: true; upload: ParsedUpload } | { ok: false; error: string };

/**
 * Turns multipart fields into files. Each field name is a path relative to
 * the artifact root and each value must be a file. The root index.html is
 * required and kept apart so it is only written with metadata.
 */
export async function parseMultipart(
  form: FormData,
  scope: Scope,
  slug: string,
): Promise<ParseResult> {
  const indexKey = objectKey(scope, slug);
  const seen = new Set<string>();
  let index: ArrayBuffer | undefined;
  const assets: Asset[] = [];
  for (const [path, value] of form.entries()) {
    if (typeof value === 'string') {
      return { ok: false, error: `field "${path}" must be a file, not text` };
    }
    if (path === '') return { ok: false, error: 'a field has an empty path' };
    const check = validatePath(path);
    if (!check.ok) return { ok: false, error: `"${path}": ${check.error}` };
    let key: string;
    try {
      key = objectKey(scope, slug, path);
    } catch (err) {
      if (err instanceof InvalidKeyError) return { ok: false, error: `"${path}": ${err.message}` };
      throw err;
    }
    if (seen.has(key)) return { ok: false, error: `"${path}" appears more than once` };
    seen.add(key);
    if (seen.size > MAX_FILES) return { ok: false, error: `more than ${MAX_FILES} files` };
    const body = await value.arrayBuffer();
    if (key === indexKey) index = body;
    else assets.push({ key, body, contentType: typeFromExtension(key) || value.type || 'application/octet-stream' });
  }
  if (index === undefined) return { ok: false, error: `multipart upload must include ${DEFAULT_PAGE}` };
  if (index.byteLength === 0) return { ok: false, error: `${DEFAULT_PAGE} is empty` };
  return { ok: true, upload: { index, assets } };
}
