import { describe, expect, it } from 'vitest';

import type { TypeJson } from '../lib/typedoc-json.ts';

import { typeText } from '../lib/render/type-tokens.ts';
import {
  emptyScope,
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
const NUMBER = intrinsic('number');
const UNDEFINED = intrinsic('undefined');

const callback: TypeJson = {
  type: 'reflection',
  declaration: {
    id: fn({ name: 'callback' }).id,
    variant: 'declaration',
    name: '__type',
    kind: 65536,
    flags: {},
    signatures: fn({ name: '__type', parameters: [parameter({ name: 'x', type: STRING })] })
      .signatures
  }
};

const ROWS: { name: string; type: TypeJson; text: string }[] = [
  {
    name: 'a union inside an array gets parentheses',
    type: { type: 'array', elementType: { type: 'union', types: [STRING, NUMBER] } },
    text: '(string | number)[]'
  },
  {
    name: 'an intersection inside a union gets parentheses',
    type: {
      type: 'union',
      types: [{ type: 'intersection', types: [STRING, NUMBER] }, UNDEFINED]
    },
    text: '(string & number) | undefined'
  },
  {
    name: 'a function type inside a union gets parentheses',
    type: { type: 'union', types: [callback, UNDEFINED] },
    text: '((x: string) => void) | undefined'
  },
  {
    name: 'a negative bigint literal prints with its sign and n',
    type: { type: 'literal', value: { negative: true, value: '1' } },
    text: '-1n'
  },
  {
    name: 'an optional named tuple member prints name?:',
    type: {
      type: 'tuple',
      elements: [
        { type: 'namedTupleMember', name: 'to', isOptional: false, element: STRING },
        { type: 'namedTupleMember', name: 'data', isOptional: true, element: STRING }
      ]
    },
    text: '[to: string, data?: string]'
  },
  {
    name: 'a rest element in a tuple prints with its dots',
    type: {
      type: 'tuple',
      elements: [STRING, { type: 'rest', elementType: { type: 'array', elementType: STRING } }]
    },
    text: '[string, ...string[]]'
  },
  {
    name: "Uint8Array's type argument is not printed",
    type: reference({
      name: 'Uint8Array',
      typeArguments: [reference({ name: 'ArrayBufferLike' })]
    }),
    text: 'Uint8Array'
  }
];

describe('types printed as text', () => {
  it.each(ROWS)('$name', ({ type, text }) => {
    const scope = emptyScope();
    expect(typeText({ scope, type })).equal(text);
    expect(scope.context.problems).deep.equal([]);
  });

  it('reports a kind of type it does not know and does not print unknown', () => {
    const scope = emptyScope();
    const printed = typeText({
      scope,
      type: {
        type: 'conditional',
        checkType: STRING,
        extendsType: STRING,
        trueType: STRING,
        falseType: NUMBER
      }
    });
    expect(printed).not.include('unknown');
    expect(scope.context.problems).deep.equal(['page: cannot print a type of kind "conditional"']);
  });
});

describe('the type pill', () => {
  it('moves a type longer than 60 characters to a Type: line', () => {
    const long: TypeJson = {
      type: 'union',
      types: ['deposit', 'withdraw', 'approve', 'transfer', 'burn', 'mint'].map((value) => ({
        type: 'literal',
        value
      }))
    };
    const options = interfaceDecl({
      name: 'Options',
      children: [
        property({ name: 'short', type: STRING }),
        property({ name: 'action', type: long })
      ]
    });
    const rendered = render(project([moduleDecl({ name: 'pos', children: [options] })]));
    const text = page({ rendered, slug: 'pos/interfaces/Options' });
    expect(rendered.problems).deep.equal([]);
    expect(text).include('<ResponseField name={"short"} id={"property-short"} type={"string"}>');
    expect(text).include('<ResponseField name={"action"} id={"property-action"}>');
    expect(text).include(
      "**Type:** `'deposit' | 'withdraw' | 'approve' | 'transfer' | 'burn' | 'mint'`"
    );
  });
});
