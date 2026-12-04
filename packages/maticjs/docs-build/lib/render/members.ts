// The body of a reference page: fields, signatures, the sections of a class, the shape of
// a type alias and the values of a constant.
//
// Kept in one file: every kind of member is printed with the same field and signature
// helpers, and the page shapes differ only in how they arrange them.
import type { DeclarationJson, SignatureJson, TypeJson } from '../typedoc-json.ts';
import type { PageScope } from './slugs.ts';

import { TICK } from '../markdown.ts';
import { KIND } from '../typedoc-json.ts';
import { attr, codeBlock, codeSpan, commentMarkdown, indent, parts } from './prose.ts';
import { hasSections, headingSlug, problem, propertyId } from './slugs.ts';
import { linkedOrCode, linkedType, tokens, typeText } from './type-tokens.ts';

// A type longer than this moves from the pill to a "Type:" line, so it is never cut.
const PILL_MAX = 60;

const VOID: TypeJson = { type: 'intrinsic', name: 'void' };

// A field of a data type or a parameter: name, type pill, description.
const field = ({
  scope,
  name,
  type,
  optional,
  showRequired,
  id,
  body
}: {
  scope: PageScope;
  name: string;
  type: TypeJson | undefined;
  optional: boolean;
  showRequired: boolean;
  id: string;
  body: string;
}): string => {
  const text = typeText({ scope, type });
  const all = tokens({ scope, type });
  const only = all.length === 1 ? all[0] : undefined;
  const single = only?.href ? only.href : undefined;
  const long = text.length > PILL_MAX;
  const typeLine =
    single && !long
      ? undefined
      : (linkedType({ scope, type }) ?? (long ? codeSpan(text) : undefined));
  const inner = [typeLine && '**Type:** ' + typeLine, body].filter(Boolean).join('\n\n');
  if (!inner) problem({ scope, message: name + ' has no description' });
  // The type is shown once: in the pill, or on a "Type:" line when it is long or has links inside it.
  const pill = typeLine ? '' : ' type=' + attr(text) + (single ? ' typeHref=' + attr(single) : '');
  if (!id) problem({ scope, message: 'field ' + name + ' has no id' });
  const { usedIds } = scope.context;
  if (usedIds.has(scope.pageSlug + '#' + id))
    problem({ scope, message: 'the id ' + id + ' is used twice' });
  usedIds.add(scope.pageSlug + '#' + id);
  return (
    '<ResponseField name=' +
    attr(name) +
    (id ? ' id=' + attr(id) : '') +
    pill +
    (showRequired && !optional ? ' required' : '') +
    '>\n' +
    indent(inner) +
    '\n</ResponseField>'
  );
};

const signatureLine = ({ scope, sig }: { scope: PageScope; sig: SignatureJson }): string => {
  const tp = sig.typeParameters?.length
    ? '<' + sig.typeParameters.map((t) => t.name).join(', ') + '>'
    : '';
  const params = (sig.parameters ?? []).map(
    (p) =>
      (p.flags.isRest ? '...' : '') +
      p.name +
      (p.flags.isOptional || p.defaultValue !== undefined ? '?' : '') +
      ': ' +
      typeText({ scope, type: p.type })
  );
  const one = sig.name + tp + '(' + params.join(', ') + '): ' + typeText({ scope, type: sig.type });
  return one.length <= 90 || params.length === 0
    ? one
    : sig.name +
        tp +
        '(\n' +
        params.map((p) => '  ' + p).join(',\n') +
        '\n): ' +
        typeText({ scope, type: sig.type });
};

// The one signature of a function or method: summary, signature line, the rest of the
// comment, then its type parameters, parameters and return type.
export const signatures = ({
  scope,
  node,
  level
}: {
  scope: PageScope;
  node: DeclarationJson;
  level: number;
}): string[] => {
  const sigs = node.signatures ?? [];
  if (sigs.length !== 1)
    problem({
      scope,
      message: node.name + ' has ' + sigs.length + ' signatures; this renderer prints one'
    });
  const [sig] = sigs;
  if (!sig) return [];
  scope.typeParameters = new Set((sig.typeParameters ?? []).map((t) => t.name));
  // On a function's own page these are sections. Under a method of a class page they are
  // labels, so the page outline lists the methods and not "Parameters" under each one.
  const h = (t: string): string => (level <= 2 ? '#'.repeat(level) + ' ' + t : '**' + t + '**');
  const out: string[] = [];
  const body = commentMarkdown({ scope, comment: sig.comment });
  if (!body) problem({ scope, message: node.name + '() has no description' });
  const [first = '', ...rest] = body.split('\n\n');
  // Summary sentence, then the signature, then the rest.
  out.push(first);
  out.push(codeBlock(signatureLine({ scope, sig })));
  if (rest.length) out.push(rest.join('\n\n'));
  if (sig.typeParameters?.length) {
    out.push(h('Type parameters'));
    for (const t of sig.typeParameters) {
      const c = commentMarkdown({ scope, comment: t.comment });
      if (!c)
        problem({
          scope,
          message: 'type parameter ' + t.name + ' of ' + node.name + '() has no description'
        });
      out.push(
        '<ResponseField name=' +
          attr(t.name) +
          ' id=' +
          attr(headingSlug(node.name) + '-type-' + headingSlug(t.name)) +
          '>\n' +
          indent(c) +
          '\n</ResponseField>'
      );
    }
  }
  if (sig.parameters?.length) {
    out.push(h('Parameters'));
    for (const p of sig.parameters) {
      const optional = p.flags.isOptional === true || p.defaultValue !== undefined;
      // The id names the method too: many methods of a page have a parameter of the same name.
      out.push(
        field({
          scope,
          name: p.name,
          type: p.type,
          optional,
          showRequired: true,
          id: headingSlug(node.name) + '-' + headingSlug(p.name),
          body: commentMarkdown({ scope, comment: p.comment })
        })
      );
    }
  }
  const ret = typeText({ scope, type: sig.type });
  if (ret && ret !== 'void') {
    out.push(h('Returns'));
    const tag = sig.comment?.blockTags?.find((t) => t.tag === '@returns');
    out.push(
      linkedOrCode({ scope, type: sig.type }) +
        (tag ? '\n\n' + parts({ scope, content: tag.content }) : '')
    );
  }
  return out;
};

// Members of a section of a class page: each one under its own heading, so the page
// outline lists it.
const sectionMembers = ({
  scope,
  members,
  level
}: {
  scope: PageScope;
  members: readonly DeclarationJson[];
  level: number;
}): string[] => {
  const out: string[] = [];
  for (const m of members) {
    if (m.kind === KIND.property || m.kind === KIND.accessor) {
      const type = m.kind === KIND.accessor ? m.getSignature?.type : m.type;
      const body = commentMarkdown({ scope, comment: m.comment ?? m.getSignature?.comment });
      if (!body) problem({ scope, message: m.name + ' has no description' });
      const [first = '', ...rest] = body.split('\n\n');
      out.push('#'.repeat(level) + ' ' + m.name);
      out.push(first);
      out.push('**Type:** ' + linkedOrCode({ scope, type }));
      if (rest.length) out.push(rest.join('\n\n'));
    } else if (m.kind === KIND.method) {
      out.push('#'.repeat(level) + ' ' + m.name + '()');
      out.push(...signatures({ scope, node: m, level: level + 1 }));
    } else
      problem({ scope, message: 'member ' + m.name + ' has a kind this renderer does not print' });
  }
  return out;
};

// A class or interface: its sections when the layout files its members under titles of
// their own, else its fields and its methods.
export const classLike = ({
  scope,
  node
}: {
  scope: PageScope;
  node: DeclarationJson;
}): string[] => {
  const out: string[] = [];
  const members = (node.children ?? []).filter((c) => !c.flags.isPrivate);
  const byId = new Map(members.map((m) => [m.id, m]));
  if (hasSections(node)) {
    for (const g of node.groups ?? []) {
      const list = (g.children ?? [])
        .map((id) => byId.get(id))
        .filter((m): m is DeclarationJson => m !== undefined);
      if (list.length === 0) continue;
      out.push('## ' + g.title);
      if (g.title === 'Advanced') {
        const names = list
          .map((m) => TICK + m.name + (m.kind === KIND.method ? '()' : '') + TICK)
          .join(', ');
        out.push('Most applications never call these. Open the group to read them: ' + names + '.');
        out.push(
          '<Accordion title="Advanced members">\n\n' +
            sectionMembers({ scope, members: list, level: 3 }).join('\n\n') +
            '\n\n</Accordion>'
        );
      } else out.push(...sectionMembers({ scope, members: list, level: 3 }));
    }
    return out;
  }
  const props = members.filter((m) => m.kind === KIND.property || m.kind === KIND.accessor);
  const methods = members.filter((m) => m.kind === KIND.method);
  const showRequired = scope.context.inputTypes.has(node.id);
  if (props.length) {
    out.push('## Fields');
    // On a type the reader builds, the fields that must be given come first.
    const ordered = showRequired
      ? [...props.filter((p) => !p.flags.isOptional), ...props.filter((p) => p.flags.isOptional)]
      : props;
    for (const p of ordered) {
      const optional = p.flags.isOptional === true;
      const type = p.kind === KIND.accessor ? p.getSignature?.type : p.type;
      const shown: TypeJson | undefined =
        !showRequired && optional
          ? { type: 'union', types: [type ?? VOID, { type: 'intrinsic', name: 'undefined' }] }
          : type;
      out.push(
        field({
          scope,
          name: p.name,
          type: shown,
          optional,
          showRequired,
          id: propertyId(p.name),
          body: commentMarkdown({ scope, comment: p.comment ?? p.getSignature?.comment })
        })
      );
    }
  }
  if (methods.length) {
    out.push('## Methods');
    out.push(...sectionMembers({ scope, members: methods, level: 3 }));
  }
  return out;
};

// "type X = A | B" printed one alternative per line when it is long.
export const aliasCode = ({ scope, node }: { scope: PageScope; node: DeclarationJson }): string => {
  const type = node.type;
  if (type?.type === 'union' && typeText({ scope, type }).length > 80) {
    return (
      'type ' +
      node.name +
      ' =\n' +
      type.types.map((t) => '  | ' + typeText({ scope, type: t, parent: 'union' })).join('\n')
    );
  }
  return 'type ' + node.name + ' = ' + typeText({ scope, type });
};

// An exported constant object: one row per key.
export const variable = ({
  scope,
  node
}: {
  scope: PageScope;
  node: DeclarationJson;
}): string[] => {
  const decl = node.type?.type === 'reflection' ? node.type.declaration : undefined;
  if (!decl?.children?.length)
    return [codeBlock('const ' + node.name + ': ' + typeText({ scope, type: node.type }))];
  const out = ['## Values'];
  for (const c of decl.children) {
    const body = commentMarkdown({ scope, comment: c.comment });
    if (!body) problem({ scope, message: node.name + '.' + c.name + ' has no description' });
    const type =
      c.type?.type === 'literal' && typeof c.type.value === 'string'
        ? 'string'
        : typeText({ scope, type: c.type });
    out.push(
      '<ResponseField name=' +
        attr(node.name + '.' + c.name) +
        ' type=' +
        attr(type) +
        '>\n' +
        indent(body) +
        '\n</ResponseField>'
    );
  }
  return out;
};
