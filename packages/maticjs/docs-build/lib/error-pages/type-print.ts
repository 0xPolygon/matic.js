// Prints the type of an info field or a function parameter for a page. A reference to a type
// that has a reference page links to it; a reference to a small alias that has none (the
// reason unions and typeof unions) is expanded in place, so a reader sees the values without a
// page to follow.
import type { DeclarationJson, TypeJson } from '../typedoc-json.ts';
import type { Links } from './comment-paragraphs.ts';

import { KIND } from '../typedoc-json.ts';
import { paragraphsOf, partsText } from './comment-paragraphs.ts';

// The alias types that are expanded in place, and how deep: an alias of an alias of a union is
// still short enough to read in a table cell.
const EXPANDED_TYPES: ReadonlySet<string> = new Set([
  'union',
  'literal',
  'templateLiteral',
  'intrinsic'
]);
const MAX_EXPANSION_DEPTH = 2;

// A name with a reference page is printed between these marks, so that the Markdown step can
// link it after the whole type is printed.
const MARK = '@@';

const printType = ({
  type,
  links,
  expanded,
  depth
}: {
  type: TypeJson | undefined;
  links: Links;
  // Collects the aliases that were expanded, for their "The values are:" paragraph.
  expanded: Set<DeclarationJson>;
  depth: number;
}): string => {
  const print = (inner: TypeJson | undefined): string =>
    printType({ type: inner, links, expanded, depth });
  if (type === undefined) return 'unknown';
  switch (type.type) {
    case 'intrinsic':
      return type.name;
    case 'literal':
      return typeof type.value === 'string' ? "'" + type.value + "'" : String(type.value);
    case 'templateLiteral':
      return 'string';
    case 'array':
      return print(type.elementType) + '[]';
    case 'union':
      return type.types.map((t) => print(t)).join(' | ');
    case 'intersection':
      return type.types.map((t) => print(t)).join(' & ');
    case 'typeOperator':
      return type.operator + ' ' + print(type.target);
    case 'reflection':
      return type.declaration.children
        ? '{ ' +
            type.declaration.children
              .map((c) => c.name + (c.flags.isOptional ? '?' : '') + ': ' + print(c.type))
              .join('; ') +
            ' }'
        : 'object';
    case 'reference': {
      const args = type.typeArguments?.length
        ? '<' + type.typeArguments.map((t) => print(t)).join(', ') + '>'
        : '';
      if (links.pageOf.has(type.name)) return MARK + type.name + MARK + args;
      const target = typeof type.target === 'number' ? links.byId.get(type.target) : undefined;
      if (
        target?.variant === 'declaration' &&
        target.kind === KIND.typeAlias &&
        depth < MAX_EXPANSION_DEPTH &&
        target.type !== undefined &&
        EXPANDED_TYPES.has(target.type.type)
      ) {
        expanded.add(target);
        return printType({ type: target.type, links, expanded, depth: depth + 1 });
      }
      return type.name + args;
    }
    default:
      return 'name' in type && typeof type.name === 'string' ? type.name : 'unknown';
  }
};

// A type as plain text, for a signature in a code block.
export const plainType = ({ type, links }: { type: TypeJson | undefined; links: Links }): string =>
  printType({ type, links, expanded: new Set(), depth: 0 }).replaceAll(MARK, '');

// A type as inline code, with the names that have pages as links, and the "The values are:"
// paragraphs of the aliases it expanded, joined, for the field's meaning.
export const typeMarkdown = ({
  type,
  links
}: {
  type: TypeJson | undefined;
  links: Links;
}): { markdown: string; values: string } => {
  const expanded = new Set<DeclarationJson>();
  const markdown = printType({ type, links, expanded, depth: 0 })
    .split(/(@@\w+@@)/)
    .map((segment) => {
      if (segment.startsWith(MARK)) {
        const name = segment.slice(MARK.length, -MARK.length);
        return '[`' + name + '`](' + (links.pageOf.get(name) ?? '') + ')';
      }
      return segment.trim() ? '`' + segment.trim() + '`' : '';
    })
    .join(' ')
    .trim();
  const values = [...expanded]
    .map((alias) =>
      paragraphsOf(partsText({ parts: alias.comment?.summary, links })).find((p) =>
        p.startsWith('The values are:')
      )
    )
    .filter((paragraph) => paragraph !== undefined)
    .join(' ');
  return { markdown, values };
};
