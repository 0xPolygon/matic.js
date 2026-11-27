/**
 * The output directory prepare.mjs writes to is chosen before anything is
 * written, so its default has to be safe on a machine other users share.
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

interface PrepareModule {
  resolveOutDir: (params: { out?: string }) => string;
}
const prepareUrl = new URL('../../../../.github/scripts/meta-sync/prepare.mjs', import.meta.url)
  .href;
const { resolveOutDir }: PrepareModule = await import(prepareUrl);

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('prepare.mjs output directory', () => {
  it('defaults to a new empty directory each time, never a fixed path', () => {
    const first = resolveOutDir({});
    const second = resolveOutDir({});
    created.push(first, second);
    expect(first).not.equal(second);
    for (const dir of [first, second]) {
      expect(statSync(dir).isDirectory()).equal(true);
      expect(readdirSync(dir)).to.have.length(0);
    }
    expect(first).not.equal(join(tmpdir(), 'meta-sync-out'));
  });

  it('returns an explicit --out as given without creating it', () => {
    const out = join(tmpdir(), `meta-sync-explicit-${process.pid}`);
    expect(resolveOutDir({ out })).equal(out);
    expect(existsSync(out)).equal(false);
  });
});
