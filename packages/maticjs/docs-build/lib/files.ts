// File access shared by every step. Directory order is the file system's, so every listing
// is sorted here; a page built from an unsorted listing could differ between machines.
import type { z } from 'zod';

import fs from 'node:fs';
import path from 'node:path';

// Every file under dir, as paths relative to dir with "/" separators on every platform,
// sorted by UTF-16 code unit (the order of Array.prototype.sort, independent of locale).
// Directories are descended into and not listed. filter receives the relative path.
export const listFiles = ({
  dir,
  filter = () => true
}: {
  dir: string;
  filter?: (relativePath: string) => boolean;
}): string[] => {
  const found: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const rel = relative === '' ? entry.name : relative + '/' + entry.name;
      if (entry.isDirectory()) walk(rel);
      else if (filter(rel)) found.push(rel);
    }
  };
  walk('');
  return found.sort();
};

// A JSON object, as opposed to an array, null or a primitive.
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const readText = (file: string): string => fs.readFileSync(file, 'utf8');

// Reads a JSON file and checks it against a schema. The error names the file and the path
// of every field that breaks the schema, so a bad edit to a config file is found at once.
export const readJson = <T>({ file, schema }: { file: string; schema: z.ZodType<T> }): T => {
  let raw: unknown;
  try {
    raw = JSON.parse(readText(file));
  } catch (err) {
    throw new Error(
      file + ': not valid JSON: ' + (err instanceof Error ? err.message : String(err)),
      {
        cause: err
      }
    );
  }
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) =>
      '  ' +
      (issue.path.length > 0 ? issue.path.map(String).join('.') : '(the whole file)') +
      ': ' +
      issue.message
  );
  throw new Error(file + ': does not match its schema:\n' + problems.join('\n'));
};
