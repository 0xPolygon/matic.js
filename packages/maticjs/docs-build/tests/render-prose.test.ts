import { describe, expect, it } from 'vitest';

import { mdxSafe } from '../lib/render/prose.ts';

describe('prose made safe for MDX', () => {
  it('escapes < and { in prose', () => {
    expect(mdxSafe('Pass a < b and {x}.')).equal('Pass a \\< b and \\{x\\}.');
  });

  it('leaves inline code as it is', () => {
    expect(mdxSafe('Returns `Promise<{ ok: true }>` once.')).equal(
      'Returns `Promise<{ ok: true }>` once.'
    );
  });

  it('leaves a code span that wraps over a line break as it is', () => {
    const md = 'Returns `Map<string,\nbigint>` when {x} is set.';
    expect(mdxSafe(md)).equal('Returns `Map<string,\nbigint>` when \\{x\\} is set.');
  });

  it('leaves a fenced block as it is', () => {
    // The blank line inside is what an inline code span cannot cross.
    const fence = '```ts\nconst a: Array<{ b: 1 }> = [];\n\nconst c = {};\n```';
    expect(mdxSafe('Use <this>:\n\n' + fence)).equal('Use \\<this>:\n\n' + fence);
  });
});
