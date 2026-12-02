#!/usr/bin/env node
// Renders the API reference pages as MDX from the TypeDoc JSON, and writes the sidebar
// groups of those pages into docs.json.
//
// Usage: node render-reference.mjs <typedoc.json> <siteDir> <slugPrefix> <examplesDir>
//
// Why the pages are rendered here and not by the docs platform's own TypeDoc import:
// that import cannot collapse a section, cuts a type at 80 characters, prints "required"
// beside every property (including ones a reader only reads), and drops type parameters
// from signature lines. A page written by this script is plain MDX, so it renders the
// same way in a local preview and in a hosted build.
//
// What it decides:
// - A section titled "Advanced" is one collapsed <Accordion>.
// - "required" is printed only on a property of a type the reader builds: a type that is
//   the type of a parameter somewhere, or of a property of such a type.
// - A type is never cut. A long type moves from the pill to a "Type:" line.
// - The build fails on a type this script cannot print, so nothing is printed "unknown".
// - A code block in a comment must be one whole file of the package's examples directory
//   (the comment includes it with {@includeCode}). The block is titled with the file's
//   path. A block that is not a whole example file fails the build.
import fs from 'node:fs';
import path from 'node:path';

import { SEND_NOTE, sendsAndWaits } from './send-note.mjs';

const [, , jsonFile, siteDir, slugPrefix, examplesDir] = process.argv;
const project = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
const TICK = String.fromCharCode(96);
const FENCE = TICK.repeat(3);

const K = {
  module: 2,
  namespace: 4,
  enum: 8,
  variable: 32,
  function: 64,
  class: 128,
  interface: 256,
  constructor: 512,
  property: 1024,
  method: 2048,
  accessor: 262144,
  typeAlias: 2097152
};
const PAGE_KINDS = [
  { kind: K.class, dir: 'classes' },
  { kind: K.interface, dir: 'interfaces' },
  { kind: K.function, dir: 'functions' },
  { kind: K.typeAlias, dir: 'types' },
  { kind: K.variable, dir: 'variables' }
];
const DEFAULT_GROUPS = new Map([
  [K.constructor, 'Constructors'],
  [K.property, 'Properties'],
  [K.accessor, 'Accessors'],
  [K.method, 'Methods']
]);
const PILL_MAX = 60;
// Type names that need no link: they are part of the language or its standard library.
const KNOWN_TYPES = new Set([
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
// Every problem is collected and reported together; any problem fails the build.
const problems = [];
const problem = (message) => {
  problems.push(message);
  return [{ text: '?' }];
};

const slugPart = (s) => s.replace(/[^a-zA-Z0-9-_.]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
const headingSlug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
const propertyId = (name) => 'property-' + headingSlug(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2'));

const modules = project.children.filter((c) => c.kind === K.module);
const slugById = new Map(); // page id -> slug (without prefix)
const anchorById = new Map(); // member id -> slug#anchor
const nodeById = new Map();
for (const mod of modules) {
  for (const node of mod.children ?? []) {
    const pk = PAGE_KINDS.find((p) => p.kind === node.kind);
    if (!pk) continue;
    slugById.set(node.id, path.posix.join(slugPart(mod.name), pk.dir, slugPart(node.name)));
    nodeById.set(node.id, node);
  }
}
const hasSections = (node) => {
  const byId = new Map((node.children ?? []).map((m) => [m.id, m]));
  return (node.groups ?? []).some((g) =>
    g.children.some((id) => DEFAULT_GROUPS.get(byId.get(id)?.kind) !== g.title)
  );
};

// ---- Which types does a reader build? -------------------------------------------------
const inputTypes = new Set();
function refs(type, out) {
  if (!type || typeof type !== 'object') return;
  if (type.type === 'reference' && typeof type.target === 'number') out.add(type.target);
  for (const key of ['elementType', 'target', 'objectType', 'indexType'])
    if (typeof type[key] === 'object') refs(type[key], out);
  for (const key of ['types', 'typeArguments', 'elements'])
    for (const t of type[key] ?? []) refs(t, out);
  if (type.type === 'reflection') {
    for (const child of type.declaration?.children ?? []) refs(child.type, out);
    for (const sig of type.declaration?.signatures ?? [])
      for (const p of sig.parameters ?? []) refs(p.type, out);
  }
}
{
  const queue = new Set();
  const eachSignature = (node, fn) => {
    for (const sig of node.signatures ?? []) fn(sig);
    for (const child of node.children ?? []) eachSignature(child, fn);
  };
  for (const mod of modules)
    eachSignature(mod, (sig) => {
      for (const p of sig.parameters ?? []) refs(p.type, queue);
    });
  for (const id of queue) {
    const node = nodeById.get(id);
    if (!node || inputTypes.has(id)) continue;
    inputTypes.add(id);
    for (const child of node.children ?? []) if (child.kind === K.property) refs(child.type, queue);
    if (node.type) refs(node.type, queue);
  }
}

// ---- MDX-safe prose ---------------------------------------------------------------
// Comment text is Markdown. Outside code, "<" and "{" would start JSX in MDX.
function mdxSafe(md) {
  // Fenced blocks are kept as they are. Between them, the text is split on inline code
  // spans, which may run over a line break inside a paragraph, and only the text outside
  // the spans is escaped. (Splitting line by line would treat the two halves of a span
  // that wraps as prose, and print a backslash inside the code.)
  const fenceRe = new RegExp(
    '^[ \\t]*(' + TICK + '{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?\\n[ \\t]*\\1[ \\t]*$',
    'gm'
  );
  const spanRe = new RegExp(
    '(' + TICK + '+)(?:(?!\\n[ \\t]*\\n)[\\s\\S])+?\\1(?!' + TICK + ')',
    'g'
  );
  const prose = (text) => {
    let out = '';
    let last = 0;
    const esc = (s) =>
      s
        .replace(/([<{}])/g, '\\$1')
        .replace(/^(import|export)(?=\s|$)/gm, (w) => '&#' + w.charCodeAt(0) + ';' + w.slice(1));
    for (const m of text.matchAll(spanRe)) {
      out += esc(text.slice(last, m.index)) + m[0];
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  };
  const src = md.replace(/\r\n/g, '\n');
  if ((src.match(new RegExp('^[ \\t]*' + TICK + '{3,}', 'gm')) ?? []).length % 2 !== 0)
    throw new Error('unclosed code fence in a comment: ' + md.slice(0, 80));
  let out = '';
  let last = 0;
  for (const m of src.matchAll(fenceRe)) {
    out += prose(src.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  out += prose(src.slice(last));
  return out.replace(/\n{3,}/g, '\n\n').trim();
}
// Example files by their trimmed text.
const exampleByText = new Map();
for (const f of fs.readdirSync(examplesDir, { recursive: true }).map(String)) {
  if (f.endsWith('.ts') && !f.includes('node_modules'))
    exampleByText.set(
      fs.readFileSync(path.join(examplesDir, f), 'utf8').trim(),
      f.split(path.sep).join('/')
    );
}
const usedExamples = new Set();
const usedIds = new Set();
// Every fenced block in a comment must be one whole example file; it gets the file's path as its title.
// An example that sends and keeps no record is followed by the note of send-note.mjs.
function titleExamples(md, where) {
  const re = new RegExp('^' + FENCE + '(\\w*)\\n([\\s\\S]*?)\\n' + FENCE + '[ \\t]*$', 'gm');
  return md.replace(re, (all, lang, code) => {
    const file = exampleByText.get(code.trim());
    if (!file) {
      problem(
        where +
          ': a code block in a comment is not a whole file of the examples directory (starts: ' +
          code.trim().slice(0, 60) +
          ')'
      );
      return all;
    }
    usedExamples.add(file);
    return (
      FENCE +
      'ts examples/' +
      file +
      '\n' +
      code.trim() +
      '\n' +
      FENCE +
      (sendsAndWaits(file, code) ? '\n\n' + SEND_NOTE : '')
    );
  });
}
const attr = (v) => '{' + JSON.stringify(v) + '}';
const oneLine = (s) => s.replace(/[\r\n]+[ \t]*/g, ' ');
const escapeLinkText = (s) =>
  oneLine(s).replace(new RegExp('[\\\\' + TICK + '*_{}\\[\\]<>]', 'g'), '\\$&');
const indent = (s) =>
  s
    .split('\n')
    .map((l) => l && '  ' + l)
    .join('\n');
function codeSpan(s) {
  const t = oneLine(s).trim();
  const longest = Math.max(0, ...(t.match(new RegExp(TICK + '+', 'g')) ?? []).map((x) => x.length));
  const ticks = TICK.repeat(longest + 1);
  const pad = t.startsWith(TICK) || t.endsWith(TICK) ? ' ' : '';
  return ticks + pad + t + pad + ticks;
}
const codeBlock = (code) => FENCE + 'typescript\n' + code + '\n' + FENCE;

class Renderer {
  constructor(pageSlug) {
    this.pageSlug = pageSlug;
  }
  href(slug) {
    return '/' + path.posix.join(slugPrefix, slug);
  }

  // ---- Types ----------------------------------------------------------------------
  tokens(type, parent) {
    if (!type) return [{ text: 'void' }];
    switch (type.type) {
      case 'intrinsic':
        return [{ text: type.name }];
      case 'reference': {
        const slug = typeof type.target === 'number' ? slugById.get(type.target) : undefined;
        const href = slug
          ? this.href(slug)
          : type.externalUrl && /^https?:/.test(type.externalUrl)
            ? type.externalUrl
            : undefined;
        // A name with no link must be one a reader knows without this reference.
        if (!href && !KNOWN_TYPES.has(type.name) && !this.typeParameters?.has(type.name))
          problem(
            this.pageSlug +
              ': the type name "' +
              type.name +
              '" is printed with no link and is not a standard type'
          );
        const head = { text: type.name, href };
        // Uint8Array's type argument (the kind of buffer behind it) is noise to a reader.
        return type.typeArguments?.length && type.name !== 'Uint8Array'
          ? [head, { text: '<' }, ...this.join(type.typeArguments, ', '), { text: '>' }]
          : [head];
      }
      case 'union':
        return this.join(type.types, ' | ', 'union');
      case 'intersection': {
        const t = this.join(type.types, ' & ', 'intersection');
        return parent === 'union' || parent === 'array' ? [{ text: '(' }, ...t, { text: ')' }] : t;
      }
      case 'array': {
        const inner = this.tokens(type.elementType, 'array');
        const wrap =
          ['union', 'typeOperator'].includes(type.elementType.type) ||
          (type.elementType.type === 'reflection' && type.elementType.declaration?.signatures);
        return wrap ? [{ text: '(' }, ...inner, { text: ')[]' }] : [...inner, { text: '[]' }];
      }
      case 'literal': {
        const v = type.value;
        if (v === null) return [{ text: 'null' }];
        if (typeof v === 'object') return [{ text: (v.negative ? '-' : '') + v.value + 'n' }];
        return [{ text: typeof v === 'string' ? "'" + v.replace(/'/g, "\\'") + "'" : String(v) }];
      }
      case 'tuple':
        return [{ text: '[' }, ...this.join(type.elements, ', '), { text: ']' }];
      case 'namedTupleMember':
        return [
          { text: type.name + (type.isOptional ? '?: ' : ': ') },
          ...this.tokens(type.element)
        ];
      case 'reflection': {
        const t = this.reflection(type.declaration);
        return type.declaration?.signatures && (parent === 'union' || parent === 'intersection')
          ? [{ text: '(' }, ...t, { text: ')' }]
          : t;
      }
      case 'typeOperator':
        return [{ text: type.operator + ' ' }, ...this.tokens(type.target)];
      case 'templateLiteral':
        return [{ text: 'string' }];
      default:
        return problem(this.pageSlug + ': cannot print a type of kind "' + type.type + '"');
    }
  }
  join(types = [], sep, parent) {
    return types.flatMap((t, i) => [...(i > 0 ? [{ text: sep }] : []), ...this.tokens(t, parent)]);
  }
  reflection(decl) {
    const sig = decl?.signatures?.[0];
    if (sig)
      return [
        { text: '(' },
        ...(sig.parameters ?? []).flatMap((p, i) => [
          { text: (i > 0 ? ', ' : '') + p.name + (p.flags?.isOptional ? '?' : '') + ': ' },
          ...this.tokens(p.type)
        ]),
        { text: ') => ' },
        ...this.tokens(sig.type)
      ];
    if (decl?.children?.length)
      return [
        { text: '{ ' },
        ...decl.children.flatMap((c, i) => [
          { text: (i > 0 ? '; ' : '') + c.name + ': ' },
          // A method member has signatures and no type: print it as its signature.
          ...(c.type === undefined && c.signatures ? this.reflection(c) : this.tokens(c.type))
        ]),
        { text: ' }' }
      ];
    return problem(this.pageSlug + ': an object type with no members would print as "object"');
  }
  text(type) {
    return this.tokens(type)
      .map((t) => t.text)
      .join('');
  }
  // The type as inline code with its links, or undefined when nothing in it links.
  linked(type) {
    const tokens = this.tokens(type);
    if (!tokens.some((t) => t.href)) return undefined;
    const merged = [];
    for (const t of tokens) {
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
  }
  linkedOrCode(type) {
    return this.linked(type) ?? codeSpan(this.text(type));
  }

  // ---- Comments ---------------------------------------------------------------------
  partsMarkdown(parts) {
    return parts
      .map((p) => {
        if (p.kind !== 'inline-tag') return p.text;
        const slug =
          typeof p.target === 'number'
            ? (slugById.get(p.target) ?? anchorById.get(p.target))
            : undefined;
        if (slug) return '[' + p.text + '](' + this.href(slug) + ')';
        if (typeof p.target === 'string') return '[' + p.text + '](' + p.target + ')';
        if (p.tag === '@link' || p.tag === '@linkcode' || p.tag === '@linkplain')
          return TICK + p.text + TICK;
        problem(this.pageSlug + ': inline tag ' + p.tag + ' was left unresolved: ' + p.text);
      })
      .join('');
  }
  parts(parts) {
    return titleExamples(mdxSafe(this.partsMarkdown(parts)), this.pageSlug);
  }
  comment(c) {
    if (!c?.summary?.length) return '';
    const out = [this.parts(c.summary)];
    const dep = c.blockTags?.find((t) => t.tag === '@deprecated');
    if (dep)
      out.push(
        '<Warning>Deprecated' +
          (dep.content.length ? ': ' + this.parts(dep.content) : '') +
          '</Warning>'
      );
    for (const ex of (c.blockTags ?? []).filter((t) => t.tag === '@example'))
      out.push(this.parts(ex.content));
    return out.filter(Boolean).join('\n\n');
  }
  firstSentence(c) {
    if (!c?.summary?.length) return undefined;
    const t = c.summary
      .map((p) => p.text)
      .join('')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(new RegExp('[' + TICK + '*_]', 'g'), '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!t) return undefined;
    return t.split(/(?<=\.)\s/)[0] ?? t;
  }

  // ---- Members ------------------------------------------------------------------------
  // A field of a data type or a parameter: name, type pill, description.
  field(name, type, { optional, showRequired, id, body }) {
    const text = this.text(type);
    const tokens = this.tokens(type);
    const single = tokens.length === 1 && tokens[0].href ? tokens[0].href : undefined;
    const long = text.length > PILL_MAX;
    const typeLine =
      single && !long ? undefined : (this.linked(type) ?? (long ? codeSpan(text) : undefined));
    const inner = [typeLine && '**Type:** ' + typeLine, body].filter(Boolean).join('\n\n');
    if (!inner) problem(this.pageSlug + ': ' + name + ' has no description');
    // The type is shown once: in the pill, or on a "Type:" line when it is long or has links inside it.
    const pill = typeLine
      ? ''
      : ' type=' + attr(text) + (single ? ' typeHref=' + attr(single) : '');
    if (!id) problem(this.pageSlug + ': field ' + name + ' has no id');
    if (usedIds.has(this.pageSlug + '#' + id))
      problem(this.pageSlug + ': the id ' + id + ' is used twice');
    usedIds.add(this.pageSlug + '#' + id);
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
  }
  signatureLine(sig) {
    const tp = sig.typeParameters?.length
      ? '<' + sig.typeParameters.map((t) => t.name).join(', ') + '>'
      : '';
    const params = (sig.parameters ?? []).map(
      (p) =>
        (p.flags?.isRest ? '...' : '') +
        p.name +
        (p.flags?.isOptional || p.defaultValue !== undefined ? '?' : '') +
        ': ' +
        this.text(p.type)
    );
    const one = sig.name + tp + '(' + params.join(', ') + '): ' + this.text(sig.type);
    return one.length <= 90 || params.length === 0
      ? one
      : sig.name +
          tp +
          '(\n' +
          params.map((p) => '  ' + p).join(',\n') +
          '\n): ' +
          this.text(sig.type);
  }
  signatures(node, level) {
    const sigs = node.signatures ?? [];
    if (sigs.length !== 1)
      problem(
        this.pageSlug +
          ': ' +
          node.name +
          ' has ' +
          sigs.length +
          ' signatures; this renderer prints one'
      );
    const [sig] = sigs;
    this.typeParameters = new Set((sig.typeParameters ?? []).map((t) => t.name));
    // On a function's own page these are sections. Under a method of a class page they are
    // labels, so the page outline lists the methods and not "Parameters" under each one.
    const h = (t) => (level <= 2 ? '#'.repeat(level) + ' ' + t : '**' + t + '**');
    const out = [];
    const body = this.comment(sig.comment);
    if (!body) problem(this.pageSlug + ': ' + node.name + '() has no description');
    const [first, ...rest] = body.split('\n\n');
    // Summary sentence, then the signature, then the rest.
    out.push(first);
    out.push(codeBlock(this.signatureLine(sig)));
    if (rest.length) out.push(rest.join('\n\n'));
    if (sig.typeParameters?.length) {
      out.push(h('Type parameters'));
      for (const t of sig.typeParameters) {
        const c = this.comment(t.comment);
        if (!c)
          problem(
            this.pageSlug +
              ': type parameter ' +
              t.name +
              ' of ' +
              node.name +
              '() has no description'
          );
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
        const optional = p.flags?.isOptional === true || p.defaultValue !== undefined;
        // The id names the method too: many methods of a page have a parameter of the same name.
        out.push(
          this.field(p.name, p.type, {
            optional,
            showRequired: true,
            id: headingSlug(node.name) + '-' + headingSlug(p.name),
            body: this.comment(p.comment)
          })
        );
      }
    }
    const ret = this.text(sig.type);
    if (ret && ret !== 'void') {
      out.push(h('Returns'));
      const tag = sig.comment?.blockTags?.find((t) => t.tag === '@returns');
      out.push(this.linkedOrCode(sig.type) + (tag ? '\n\n' + this.parts(tag.content) : ''));
    }
    return out;
  }
  // Members of a section of a class page: each one under its own heading, so the page
  // outline lists it.
  sectionMembers(members, level) {
    const out = [];
    for (const m of members) {
      if (m.kind === K.property || m.kind === K.accessor) {
        const type = m.kind === K.accessor ? m.getSignature?.type : m.type;
        const body = this.comment(m.comment ?? m.getSignature?.comment);
        if (!body) problem(this.pageSlug + ': ' + m.name + ' has no description');
        const [first, ...rest] = body.split('\n\n');
        out.push('#'.repeat(level) + ' ' + m.name);
        out.push(first);
        out.push('**Type:** ' + this.linkedOrCode(type));
        if (rest.length) out.push(rest.join('\n\n'));
      } else if (m.kind === K.method) {
        out.push('#'.repeat(level) + ' ' + m.name + '()');
        out.push(...this.signatures(m, level + 1));
      } else
        problem(this.pageSlug + ': member ' + m.name + ' has a kind this renderer does not print');
    }
    return out;
  }
  classLike(node) {
    const out = [];
    const members = (node.children ?? []).filter((c) => !c.flags?.isPrivate);
    const byId = new Map(members.map((m) => [m.id, m]));
    if (hasSections(node)) {
      for (const g of node.groups) {
        const list = g.children.map((id) => byId.get(id)).filter(Boolean);
        if (list.length === 0) continue;
        out.push('## ' + g.title);
        if (g.title === 'Advanced') {
          const names = list
            .map((m) => TICK + m.name + (m.kind === K.method ? '()' : '') + TICK)
            .join(', ');
          out.push(
            'Most applications never call these. Open the group to read them: ' + names + '.'
          );
          out.push(
            '<Accordion title="Advanced members">\n\n' +
              this.sectionMembers(list, 3).join('\n\n') +
              '\n\n</Accordion>'
          );
        } else out.push(...this.sectionMembers(list, 3));
      }
      return out;
    }
    const props = members.filter((m) => m.kind === K.property || m.kind === K.accessor);
    const methods = members.filter((m) => m.kind === K.method);
    const showRequired = inputTypes.has(node.id);
    if (props.length) {
      out.push('## Fields');
      // On a type the reader builds, the fields that must be given come first.
      const ordered = showRequired
        ? [
            ...props.filter((p) => !p.flags?.isOptional),
            ...props.filter((p) => p.flags?.isOptional)
          ]
        : props;
      for (const p of ordered) {
        const optional = p.flags?.isOptional === true;
        const type = p.kind === K.accessor ? p.getSignature?.type : p.type;
        const shown =
          !showRequired && optional
            ? { type: 'union', types: [type, { type: 'intrinsic', name: 'undefined' }] }
            : type;
        out.push(
          this.field(p.name, shown, {
            optional,
            showRequired,
            id: propertyId(p.name),
            body: this.comment(p.comment ?? p.getSignature?.comment)
          })
        );
      }
    }
    if (methods.length) {
      out.push('## Methods');
      out.push(...this.sectionMembers(methods, 3));
    }
    return out;
  }
  // "type X = A | B" printed one alternative per line when it is long.
  aliasCode(node) {
    const type = node.type;
    if (type.type === 'union' && this.text(type).length > 80) {
      return (
        'type ' +
        node.name +
        ' =\n' +
        type.types
          .map(
            (t) =>
              '  | ' +
              this.tokens(t, 'union')
                .map((x) => x.text)
                .join('')
          )
          .join('\n')
      );
    }
    return 'type ' + node.name + ' = ' + this.text(type);
  }
  // An exported constant object: one row per key.
  variable(node) {
    const decl = node.type?.type === 'reflection' ? node.type.declaration : undefined;
    if (!decl?.children?.length)
      return [codeBlock('const ' + node.name + ': ' + this.text(node.type))];
    const out = ['## Values'];
    for (const c of decl.children) {
      const body = this.comment(c.comment);
      if (!body) problem(this.pageSlug + ': ' + node.name + '.' + c.name + ' has no description');
      const type =
        c.type?.type === 'literal' && typeof c.type.value === 'string'
          ? 'string'
          : this.text(c.type);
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
  }
  page(node) {
    const out = [];
    let description;
    if (node.kind === K.function) {
      description = this.firstSentence(node.signatures[0].comment);
      out.push(...this.signatures(node, 2));
    } else {
      description = this.firstSentence(node.comment);
      const c = this.comment(node.comment);
      if (!c) problem(this.pageSlug + ': no description');
      out.push(c);
      if (node.kind === K.class || node.kind === K.interface) out.push(...this.classLike(node));
      else if (node.kind === K.typeAlias) out.push('## Shape', codeBlock(this.aliasCode(node)));
      else if (node.kind === K.variable) out.push(...this.variable(node));
    }
    let content = out.filter(Boolean).join('\n\n');
    // The description is printed under the title; do not repeat it as the first paragraph.
    const plain = (s) =>
      s
        .replace(/!?\[([^\][\n]*)\]\([^()\n]*\)/g, '$1')
        .replace(new RegExp('[' + TICK + '*_\\\\]', 'g'), '')
        .replace(/\s+/g, ' ')
        .trim();
    if (description) {
      const [first, ...rest] = content.split('\n\n');
      if (plain(first) !== plain(description))
        problem(
          this.pageSlug +
            ': the summary must be one sentence in a paragraph of its own (got: ' +
            plain(first).slice(0, 90) +
            ')'
        );
      content = rest.join('\n\n');
    }
    const fm = [
      'title: ' + JSON.stringify(node.name),
      ...(description ? ['description: ' + JSON.stringify(description)] : [])
    ];
    return (
      '---\n' +
      fm.join('\n') +
      '\n---\n\n{/* Generated by render-reference.mjs from the package source. Do not edit. */}\n\n' +
      content +
      '\n'
    );
  }
}

// Member anchors, for links to "Class.member".
for (const [id, node] of nodeById) {
  const sections = hasSections(node);
  for (const m of node.children ?? []) {
    const anchor = m.kind === K.method || sections ? headingSlug(m.name) : propertyId(m.name);
    anchorById.set(m.id, slugById.get(id) + '#' + anchor);
  }
}

// ---- Write ------------------------------------------------------------------------
const outDir = path.join(siteDir, slugPrefix);
fs.rmSync(outDir, { recursive: true, force: true });
let count = 0;
for (const [id, node] of nodeById) {
  const slug = slugById.get(id);
  const file = path.join(outDir, slug + '.mdx');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, new Renderer(slug).page(node));
  count += 1;
}

// Sidebar: one group per module, holding the module's own groups in their order.
// The first module and its first group are open, so the entry point (the client a reader
// creates) is visible without a click. Every other group starts collapsed.
const nav = modules
  .map((mod, m) => ({
    group: mod.name,
    ...(m === 0 ? { expanded: true } : {}),
    pages: (mod.groups ?? [])
      .map((g) => ({
        group: g.title,
        pages: g.children
          .filter((id) => slugById.has(id))
          .map((id) => path.posix.join(slugPrefix, slugById.get(id)))
      }))
      .filter((g) => g.pages.length > 0)
      .map((g, i) => (m === 0 && i === 0 ? { group: g.group, expanded: true, pages: g.pages } : g))
  }))
  .map((mod) => (mod.pages.length === 1 ? { group: mod.group, pages: mod.pages[0].pages } : mod));
const listed = new Set(
  nav.flatMap((m) => m.pages.flatMap((g) => (typeof g === 'string' ? [g] : g.pages)))
);
for (const slug of slugById.values())
  if (!listed.has(path.posix.join(slugPrefix, slug)))
    throw new Error(slug + ': page is in no sidebar group');
const docsFile = path.join(siteDir, 'docs.json');
const docs = JSON.parse(fs.readFileSync(docsFile, 'utf8'));
let placed = false;
(function place(n) {
  if (Array.isArray(n)) return n.forEach(place);
  if (!n || typeof n !== 'object') return;
  // Pages listed by hand in this group (the Errors page) stay, after the generated groups.
  if (n.group === 'API reference') {
    n.pages = [...nav, ...(n.pages ?? []).filter((p) => typeof p === 'string')];
    delete n.expanded;
    delete n.sdk;
    placed = true;
    return;
  }
  Object.values(n).forEach(place);
})(docs.navigation);
if (!placed) throw new Error('docs.json has no group named "API reference"');
fs.writeFileSync(docsFile, JSON.stringify(docs, null, 1) + '\n');
if (problems.length > 0) {
  console.error(problems.length + ' problems:\n' + [...new Set(problems)].join('\n'));
  process.exit(1);
}
// For the checks: the pages of the types a reader builds, where "required" is meaningful.
fs.writeFileSync(
  path.join(path.dirname(jsonFile), 'input-type-pages.json'),
  JSON.stringify(
    [...inputTypes].map((id) => path.posix.join(slugPrefix, slugById.get(id))).sort(),
    null,
    1
  ) + '\n'
);
console.log(count + ' reference pages, ' + inputTypes.size + ' types the reader builds');
