import { describe, expect, it } from 'vitest';

import { buildSteps, checkDrift } from '../pipeline.ts';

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
      'nothing-was-sent',
      'hash-parameters',
      'error-sentences',
      'option-sentences',
      'chain-id-sentences'
    ]);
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
