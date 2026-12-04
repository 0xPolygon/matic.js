import { describe, expect, it } from 'vitest';

import {
  fn,
  interfaceDecl,
  intrinsic,
  moduleDecl,
  page,
  parameter,
  project,
  property,
  reference,
  render
} from './typedoc-fixtures.ts';

const STRING = intrinsic('string');

// The opening tag of the field with this name.
const fieldTag = ({ text, name }: { text: string; name: string }): string => {
  const tag = text.split('\n').find((l) => l.startsWith('<ResponseField name={"' + name + '"}'));
  if (tag === undefined) throw new Error('no field ' + name + ' in:\n' + text);
  return tag;
};

describe('required', () => {
  it('is printed on non-optional fields of a type the reader builds, never on a returned type', () => {
    const input = interfaceDecl({
      name: 'DepositOptions',
      children: [
        property({ name: 'amount', type: STRING }),
        property({ name: 'note', type: STRING, optional: true })
      ]
    });
    const output = interfaceDecl({
      name: 'Receipt',
      children: [
        property({ name: 'hash', type: STRING }),
        property({ name: 'memo', type: STRING, optional: true })
      ]
    });
    const deposit = fn({
      name: 'deposit',
      parameters: [
        parameter({
          name: 'options',
          type: reference({ name: 'DepositOptions', target: input.id })
        })
      ],
      returns: reference({ name: 'Receipt', target: output.id })
    });
    const rendered = render(
      project([moduleDecl({ name: 'pos', children: [input, output, deposit] })])
    );
    expect(rendered.problems).deep.equal([]);
    const inputPage = page({ rendered, slug: 'pos/interfaces/DepositOptions' });
    const outputPage = page({ rendered, slug: 'pos/interfaces/Receipt' });
    expect(fieldTag({ text: inputPage, name: 'amount' })).match(/ required>$/);
    expect(fieldTag({ text: inputPage, name: 'note' })).not.include('required');
    expect(fieldTag({ text: outputPage, name: 'hash' })).not.include('required');
    expect(fieldTag({ text: outputPage, name: 'memo' })).not.include('required');
  });
});
