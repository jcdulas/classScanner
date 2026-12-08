// Compares file paths that may be written in different ways.

import path from 'node:path';

/** A path in a form that compares equal for the same file: Windows paths ignore case. */
export function comparablePath(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
