import { describe, expect, it } from 'vitest';

import {
  classDecl,
  group,
  method,
  moduleDecl,
  page,
  project,
  property,
  render
} from './typedoc-fixtures.ts';

describe('class sections', () => {
  it('prints the groups of the layout in group order, each member under its own group', () => {
    // The source order (read before create) is the opposite of the section order.
    const read = method({ name: 'balanceOf' });
    const create = method({ name: 'deposit' });
    const cls = classDecl({
      name: 'Token',
      children: [read, create],
      groups: [
        group({ title: 'Create', members: [create] }),
        group({ title: 'Read', members: [read] })
      ]
    });
    const text = page({
      rendered: render(project([moduleDecl({ name: 'pos', children: [cls] })])),
      slug: 'pos/classes/Token'
    });
    const at = (s: string): number => {
      const i = text.indexOf(s);
      expect(i, s).greaterThan(-1);
      return i;
    };
    expect(at('## Create')).lessThan(at('### deposit()'));
    expect(at('### deposit()')).lessThan(at('## Read'));
    expect(at('## Read')).lessThan(at('### balanceOf()'));
  });

  it("prints Fields and Methods for a class with only TypeDoc's default groups", () => {
    const cls = classDecl({
      name: 'Plain',
      children: [
        property({ name: 'amount', type: { type: 'intrinsic', name: 'string' } }),
        method({ name: 'run' })
      ]
    });
    const text = page({
      rendered: render(project([moduleDecl({ name: 'pos', children: [cls] })])),
      slug: 'pos/classes/Plain'
    });
    const headings = text.split('\n').filter((l) => l.startsWith('## '));
    expect(headings).deep.equal(['## Fields', '## Methods']);
  });
});
