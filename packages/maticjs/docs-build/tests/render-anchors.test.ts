import { describe, expect, it } from 'vitest';

import {
  fn,
  interfaceDecl,
  intrinsic,
  method,
  moduleDecl,
  page,
  parameter,
  project,
  property,
  render
} from './typedoc-fixtures.ts';

const STRING = intrinsic('string');

describe('anchors', () => {
  it('gives parameters of the same name in two methods different ids', () => {
    const cls = interfaceDecl({
      name: 'Client',
      children: [
        method({ name: 'deposit', parameters: [parameter({ name: 'amount', type: STRING })] }),
        method({ name: 'withdraw', parameters: [parameter({ name: 'amount', type: STRING })] })
      ]
    });
    const rendered = render(project([moduleDecl({ name: 'pos', children: [cls] })]));
    const text = page({ rendered, slug: 'pos/interfaces/Client' });
    expect(rendered.problems).deep.equal([]);
    expect(text).include('id={"deposit-amount"}');
    expect(text).include('id={"withdraw-amount"}');
  });

  it('reports two fields that would get one id on one page', () => {
    // "fooBar" and "FooBar" both become "property-foo-bar".
    const options = interfaceDecl({
      name: 'Options',
      children: [
        property({ name: 'fooBar', type: STRING }),
        property({ name: 'FooBar', type: STRING })
      ]
    });
    const rendered = render(
      project([moduleDecl({ name: 'pos', children: [options, fn({ name: 'unused' })] })])
    );
    expect(rendered.problems).include(
      'pos/interfaces/Options: the id property-foo-bar is used twice'
    );
  });
});
