// A type printed as a list of tokens, each with the page it links to when it names an
// export. A type is never cut and never printed as "unknown": a kind of type this file
// cannot print is a problem, so a kind TypeDoc adds later fails the build.
import type { DeclarationJson, TypeJson } from '../typedoc-json.ts';
import type { PageScope } from './slugs.ts';

import { attr, codeSpan, escapeLinkText, oneLine } from './prose.ts';
import { href, problem } from './slugs.ts';

export type Token = { text: string; href?: string | undefined };

// The position a type is printed in, where it decides whether parentheses are needed.
type Parent = 'union' | 'intersection' | 'array' | undefined;

// Type names that need no link: they are part of the language or its standard library.
const KNOWN_TYPES: ReadonlySet<string> = new Set([
  'Promise',
  'Record',
  'Uint8Array',
  'Array',
  'ReadonlyArray',
  'Partial',
  'Readonly',
  'Error',
  'Date'
]);

const unprintable = ({ scope, message }: { scope: PageScope; message: string }): Token[] => {
  problem({ scope, message });
  return [{ text: '?' }];
};

export const tokens = ({
  scope,
  type,
  parent
}: {
  scope: PageScope;
  type: TypeJson | undefined;
  parent?: Parent;
}): Token[] => {
  if (!type) return [{ text: 'void' }];
  switch (type.type) {
    case 'intrinsic':
      return [{ text: type.name }];
    case 'reference': {
      const slug =
        typeof type.target === 'number' ? scope.context.slugById.get(type.target) : undefined;
      const link = slug
        ? href({ context: scope.context, slug })
        : type.externalUrl && /^https?:/.test(type.externalUrl)
          ? type.externalUrl
          : undefined;
      // A name with no link must be one a reader knows without this reference.
      if (!link && !KNOWN_TYPES.has(type.name) && !scope.typeParameters?.has(type.name))
        problem({
          scope,
          message:
            'the type name "' + type.name + '" is printed with no link and is not a standard type'
        });
      const head: Token = { text: type.name, href: link };
      // Uint8Array's type argument (the kind of buffer behind it) is noise to a reader.
      return type.typeArguments?.length && type.name !== 'Uint8Array'
        ? [
            head,
            { text: '<' },
            ...join({ scope, types: type.typeArguments, separator: ', ' }),
            { text: '>' }
          ]
        : [head];
    }
    case 'union':
      return join({ scope, types: type.types, separator: ' | ', parent: 'union' });
    case 'intersection': {
      const t = join({ scope, types: type.types, separator: ' & ', parent: 'intersection' });
      return parent === 'union' || parent === 'array' ? [{ text: '(' }, ...t, { text: ')' }] : t;
    }
    case 'array': {
      const element = type.elementType;
      const inner = tokens({ scope, type: element, parent: 'array' });
      const wrap =
        element.type === 'union' ||
        element.type === 'typeOperator' ||
        (element.type === 'reflection' && element.declaration.signatures !== undefined);
      return wrap ? [{ text: '(' }, ...inner, { text: ')[]' }] : [...inner, { text: '[]' }];
    }
    case 'literal': {
      const v = type.value;
      if (v === null) return [{ text: 'null' }];
      if (typeof v === 'object') return [{ text: (v.negative ? '-' : '') + v.value + 'n' }];
      return [
        { text: typeof v === 'string' ? "'" + v.replace(/[\\']/g, '\\$&') + "'" : String(v) }
      ];
    }
    case 'tuple':
      return [
        { text: '[' },
        ...join({ scope, types: type.elements, separator: ', ' }),
        { text: ']' }
      ];
    case 'rest':
      return [{ text: '...' }, ...tokens({ scope, type: type.elementType, parent: 'array' })];
    case 'namedTupleMember':
      return [
        { text: type.name + (type.isOptional ? '?: ' : ': ') },
        ...tokens({ scope, type: type.element })
      ];
    case 'reflection': {
      const t = reflectionTokens({ scope, declaration: type.declaration });
      return type.declaration.signatures && (parent === 'union' || parent === 'intersection')
        ? [{ text: '(' }, ...t, { text: ')' }]
        : t;
    }
    case 'typeOperator':
      return [{ text: type.operator + ' ' }, ...tokens({ scope, type: type.target })];
    case 'templateLiteral':
      return [{ text: 'string' }];
    default:
      return unprintable({ scope, message: 'cannot print a type of kind "' + type.type + '"' });
  }
};

const join = ({
  scope,
  types = [],
  separator,
  parent
}: {
  scope: PageScope;
  types: readonly TypeJson[] | undefined;
  separator: string;
  parent?: Parent;
}): Token[] =>
  types.flatMap((t, i) => [
    ...(i > 0 ? [{ text: separator }] : []),
    ...tokens({ scope, type: t, parent })
  ]);

// An object type: a function type when it has a signature, else its members in braces.
export const reflectionTokens = ({
  scope,
  declaration
}: {
  scope: PageScope;
  declaration: DeclarationJson;
}): Token[] => {
  const sig = declaration.signatures?.[0];
  if (sig)
    return [
      { text: '(' },
      ...(sig.parameters ?? []).flatMap((p, i) => [
        { text: (i > 0 ? ', ' : '') + p.name + (p.flags.isOptional ? '?' : '') + ': ' },
        ...tokens({ scope, type: p.type })
      ]),
      { text: ') => ' },
      ...tokens({ scope, type: sig.type })
    ];
  if (declaration.children?.length)
    return [
      { text: '{ ' },
      ...declaration.children.flatMap((c, i) => [
        { text: (i > 0 ? '; ' : '') + c.name + ': ' },
        // A method member has signatures and no type: print it as its signature.
        ...(c.type === undefined && c.signatures
          ? reflectionTokens({ scope, declaration: c })
          : tokens({ scope, type: c.type }))
      ]),
      { text: ' }' }
    ];
  return unprintable({
    scope,
    message: 'an object type with no members would print as "object"'
  });
};

export const typeText = ({
  scope,
  type,
  parent
}: {
  scope: PageScope;
  type: TypeJson | undefined;
  parent?: Parent;
}): string =>
  tokens({ scope, type, parent })
    .map((t) => t.text)
    .join('');

// The type as inline code with its links, or undefined when nothing in it links.
export const linkedType = ({
  scope,
  type
}: {
  scope: PageScope;
  type: TypeJson | undefined;
}): string | undefined => {
  const all = tokens({ scope, type });
  if (!all.some((t) => t.href)) return undefined;
  const merged: Token[] = [];
  for (const t of all) {
    const last = merged.at(-1);
    if (last && !last.href && !t.href) last.text += t.text;
    else merged.push({ ...t });
  }
  return (
    '<code>' +
    merged
      .map((t) =>
        t.href ? '[' + escapeLinkText(t.text) + '](' + t.href + ')' : attr(oneLine(t.text))
      )
      .join('') +
    '</code>'
  );
};

export const linkedOrCode = ({
  scope,
  type
}: {
  scope: PageScope;
  type: TypeJson | undefined;
}): string => linkedType({ scope, type }) ?? codeSpan(typeText({ scope, type }));
