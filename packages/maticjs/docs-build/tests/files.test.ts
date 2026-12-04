import fs from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { listFiles, readJson } from '../lib/files.ts';
import { outDir } from '../paths.ts';

describe('files', () => {
  let dir = '';

  beforeAll(() => {
    fs.mkdirSync(outDir, { recursive: true });
    dir = fs.mkdtempSync(path.join(outDir, 'files-test-'));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists sorted, slash-separated paths', () => {
    const tree = path.join(dir, 'tree');
    // Created out of order, so a listing in creation or directory order would show it.
    // "a-b.mdx" sorts before "a/x.txt" ("-" is below "/"), which a walk that lists a
    // directory's contents right after its name would get wrong even from sorted entries.
    for (const rel of ['b/z.mdx', 'a.mdx', 'b/a.mdx', 'B.mdx', 'b/c/d.mdx', 'a/x.txt', 'a-b.mdx']) {
      fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
      fs.writeFileSync(path.join(tree, rel), '');
    }
    expect(listFiles({ dir: tree })).deep.equal([
      'B.mdx',
      'a-b.mdx',
      'a.mdx',
      'a/x.txt',
      'b/a.mdx',
      'b/c/d.mdx',
      'b/z.mdx'
    ]);
    expect(listFiles({ dir: tree, filter: (f) => f.endsWith('.mdx') })).deep.equal([
      'B.mdx',
      'a-b.mdx',
      'a.mdx',
      'b/a.mdx',
      'b/c/d.mdx',
      'b/z.mdx'
    ]);
  });

  it('a bad JSON file is named', () => {
    const file = path.join(dir, 'bad-list.json');
    fs.writeFileSync(file, JSON.stringify([{ name: 'Ok', reason: 'fine' }, { name: 'NoReason' }]));
    const schema = z.array(z.strictObject({ name: z.string(), reason: z.string() }));
    expect(() => readJson({ file, schema }))
      .throw(Error)
      .with.property('message')
      .that.include('bad-list.json')
      .and.include('1.reason');
  });
});
