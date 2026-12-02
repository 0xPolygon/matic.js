import { existsSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildSteps, checkDrift, stepEntry } from '../pipeline.ts';

describe('buildSteps', () => {
  it('the steps are in build order', () => {
    expect(buildSteps().map((step) => step.name)).deep.equal([
      'typedoc-full',
      'error-pages',
      'examples-compile',
      'typedoc-reference',
      'advanced-use',
      'reference-pages',
      'snippets',
      'built-pages',
      'hash-origin',
      'hash-parameters',
      'error-sentences',
      'option-sentences',
      'chain-id-sentences'
    ]);
  });

  // A step runs its entry and nothing else, so a missing entry would only show when the build
  // reaches it.
  it('every step entry exists', () => {
    const entries = buildSteps()
      .map((step) => /docs-build[\\/]steps[\\/]([\w-]+)\.ts/.exec(step.command)?.[1])
      .filter((name) => name !== undefined);
    expect(entries).length(10);
    for (const name of [...entries, 'served-pages'])
      expect(existsSync(stepEntry(name)), name).equal(true);
  });
});

describe('checkDrift', () => {
  const git = (porcelain: string) => async (args: readonly string[]) => ({
    exitCode: 0,
    signal: null,
    stdout: args.includes('status') ? porcelain : ' 1 file changed\n',
    stderr: ''
  });

  it('a changed page fails the check', async () => {
    const result = await checkDrift({
      git: git(' M docs/reference/tools/matic-js/reference/pos/functions/sanitiseError.mdx\n')
    });
    expect(result.ok).equal(false);
    expect(result.message).contain('functions/sanitiseError.mdx');
  });

  it('pages that match the source pass', async () => {
    const result = await checkDrift({ git: git('') });
    expect(result).deep.equal({
      ok: true,
      message: 'The committed API reference matches the source.'
    });
  });
});
