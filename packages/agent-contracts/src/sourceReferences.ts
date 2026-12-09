import { hasOnlyKeys, isJsonObject } from './json';

/** Inclusive lines in the UTF-8 text version observed by the source tool. */
export type SourceReference = { path: string; startLine: number; endLine: number; sha256?: string };

export function isSourceReference(value: unknown): value is SourceReference {
  if (!isJsonObject(value) || !hasOnlyKeys(value, ['path', 'startLine', 'endLine', 'sha256'])) return false;
  const { path, startLine, endLine, sha256 } = value;
  return typeof path === 'string' && path.length > 0 && !/[:\\\u0000-\u001f\u007f]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
    && typeof startLine === 'number' && Number.isSafeInteger(startLine) && startLine > 0
    && typeof endLine === 'number' && Number.isSafeInteger(endLine) && endLine >= startLine
    && (sha256 === undefined || (typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)));
}
