#!/usr/bin/env node
// Writes the error catalog tables and one detail page per error class that has typed
// 'info' fields or more to say than its catalog row, from the TypeDoc JSON of the package.
//
// Usage: node generate-error-pages.mjs <full.json> <siteDir> <links.json> <examples.ts>
//   full.json   TypeDoc JSON of every export, error classes included
//   siteDir     the docs site root; files are written under PAGES_DIR and SNIPPETS_DIR
//   links.json  written here: error class name -> URL, for the reference build to link
//               mentions of an error (typedoc-plugin-reference.mjs, option linkCodeNames)
//   examples.ts written here: the "find it in a caught error" snippet of every detail
//               page, one region per class, so typecheck:examples compiles what the pages show
//
// Source of every sentence is the JSDoc in src/errors.ts. A class comment is read as:
//   paragraph 1                  -> "What it means" (catalog row and page description)
//   paragraph "What to do: ..."  -> "What to do" (catalog row and page)
//   paragraph "Cause: ..."       -> the 'cause' row on the page
//   paragraph "It is raised ..." -> "Raised by" (the catalog row of an operation error; the page of a condition error)
//   any other paragraph          -> shown on the page
// An info field typed with a union alias (a reason) shows the alias's values in place, and
// the alias comment's paragraph that starts "The values are:" beside the field's meaning.
// A condition error gets a page when its info type has fields or it has such paragraphs;
// an operation error only when it has a paragraph beyond the four above.
// The script fails when a class has no paragraph 1 or no "What to do:".
import fs from 'node:fs';
import path from 'node:path';

const [, , fullPath, siteDir, linksPath, examplesPath] = process.argv;
const PAGES_DIR = 'tools/matic-js/errors';
const SNIPPETS_DIR = 'snippets/matic-js';
const CATALOG_URL = '/tools/matic-js/errors';
const REFERENCE_URL = '/tools/matic-js/reference';
const IMPORT_PATH = {
  'PoS bridge': '@polygonlabs/maticjs',
  'Plasma bridge': '@polygonlabs/maticjs/plasma',
  Staking: '@polygonlabs/maticjs/staking'
};
const FAMILIES = { 'Operation errors': 'operation', 'Condition errors': 'condition' };
// The categories the reference build leaves out (typedoc --excludeCategories): symbols in
// them have no reference page.
const EXCLUDED_CATEGORIES = new Set([
  'Checking errors',
  'Operation errors',
  'Condition errors',
  'Error details',
  'Expanded in place'
]);
const FUNCTIONS = ['isMaticjsError', 'rootCause'];
const K = {
  module: 2,
  variable: 32,
  function: 64,
  class: 128,
  interface: 256,
  property: 1024,
  typeAlias: 2097152
};
const DIRS = {
  [K.class]: 'classes',
  [K.interface]: 'interfaces',
  [K.function]: 'functions',
  [K.typeAlias]: 'types',
  [K.variable]: 'variables'
};
const slugify = (s) => s.replace(/[^a-zA-Z0-9-_.]+/g, '-').replace(/^-+|-+$/g, '') || 'item';

const full = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
const byId = new Map();
(function index(n) {
  if (n && typeof n === 'object') {
    if (typeof n.id === 'number' && n.name) byId.set(n.id, n);
    for (const v of Object.values(n))
      if (v && typeof v === 'object') Array.isArray(v) ? v.forEach(index) : index(v);
  }
})(full);
// Pages the rendered reference has, by symbol name (first module wins: the declaring one).
const pageOf = new Map();
for (const m of full.children ?? []) {
  const excluded = new Set(
    (m.groups ?? []).flatMap((gr) =>
      (gr.categories ?? [])
        .filter((c) => EXCLUDED_CATEGORIES.has(c.title))
        .flatMap((c) => c.children ?? [])
    )
  );
  for (const n of m.children ?? [])
    if (DIRS[n.kind] && !excluded.has(n.id) && !pageOf.has(n.name))
      pageOf.set(
        n.name,
        REFERENCE_URL + '/' + slugify(m.name) + '/' + DIRS[n.kind] + '/' + slugify(n.name)
      );
}

const cell = (s) => s.replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
// Escapes the characters MDX would read as JSX or an expression, outside inline code.
const mdx = (s) =>
  s
    .split(/(`[^`]*`)/)
    .map((seg, i) => (i % 2 ? seg : seg.replace(/[{}<]/g, (m) => '\\' + m)))
    .join('');
function partsText(parts) {
  return (parts ?? [])
    .map((p) => {
      if (p.kind !== 'inline-tag') return p.text;
      const target = typeof p.target === 'number' ? byId.get(p.target) : undefined;
      const url = target && pageOf.get(target.name);
      return url
        ? '[' + '`' + p.text + '`' + '](' + url + ')'
        : typeof p.target === 'string'
          ? '[' + p.text + '](' + p.target + ')'
          : '`' + p.text + '`';
    })
    .join('');
}
// Type printer. A reference to a type that has a reference page links to it; a reference
// to a union alias that has none (the reason and typeof unions) is expanded in place.
// Aliases expanded by the last typeMd call. A union alias explains its values in a
// paragraph that starts "The values are:"; that paragraph is shown with the field.
const expanded = new Set();
const valuesOf = () =>
  [...expanded]
    .map((a) =>
      partsText(a.comment?.summary)
        .split(/\n\s*\n/)
        .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
        .find((p) => p.startsWith('The values are:'))
    )
    .filter(Boolean)
    .join(' ');
function printType(t, depth = 0) {
  if (!t) return 'unknown';
  switch (t.type) {
    case 'intrinsic':
      return t.name;
    case 'literal':
      return typeof t.value === 'string' ? "'" + t.value + "'" : String(t.value);
    case 'templateLiteral':
      return 'string';
    case 'array':
      return printType(t.elementType, depth) + '[]';
    case 'union':
      return t.types.map((x) => printType(x, depth)).join(' | ');
    case 'intersection':
      return t.types.map((x) => printType(x, depth)).join(' & ');
    case 'typeOperator':
      return t.operator + ' ' + printType(t.target, depth);
    case 'reflection':
      return t.declaration?.children
        ? '{ ' +
            t.declaration.children
              .map(
                (c) => c.name + (c.flags?.isOptional ? '?' : '') + ': ' + printType(c.type, depth)
              )
              .join('; ') +
            ' }'
        : 'object';
    case 'reference': {
      const args = t.typeArguments?.length
        ? '<' + t.typeArguments.map((x) => printType(x, depth)).join(', ') + '>'
        : '';
      if (pageOf.has(t.name)) return '@@' + t.name + '@@' + args;
      const target = typeof t.target === 'number' ? byId.get(t.target) : undefined;
      if (
        target?.kind === K.typeAlias &&
        depth < 2 &&
        ['union', 'literal', 'templateLiteral', 'intrinsic'].includes(target.type?.type)
      ) {
        expanded.add(target);
        return printType(target.type, depth + 1);
      }
      return t.name + args;
    }
    default:
      return t.name ?? 'unknown';
  }
}
// Renders a printed type as inline code, with the names that have pages as links.
const typeMd = (t) =>
  (expanded.clear(), printType(t))
    .split(/(@@\w+@@)/)
    .map((seg) =>
      seg.startsWith('@@')
        ? '[`' + seg.slice(2, -2) + '`](' + pageOf.get(seg.slice(2, -2)) + ')'
        : seg.trim()
          ? '`' + seg.trim() + '`'
          : ''
    )
    .join(' ')
    .trim();

const errors = [];
for (const m of full.children ?? []) {
  const children = new Map((m.children ?? []).map((c) => [c.id, c]));
  for (const g of m.groups ?? [])
    for (const cat of g.categories ?? []) {
      const family = FAMILIES[cat.title];
      if (!family) continue;
      for (const id of cat.children ?? []) {
        const c = children.get(id);
        if (!c || c.kind !== K.class) continue; // re-exports are References
        const paragraphs = partsText(c.comment?.summary)
          .split(/\n\s*\n/)
          .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
          .filter(Boolean);
        const meaning = paragraphs[0];
        const take = (label) => {
          const i = paragraphs.findIndex((p, k) => k > 0 && p.startsWith(label));
          return i < 0 ? undefined : paragraphs.splice(i, 1)[0].slice(label.length).trim();
        };
        const whatToDo = take('What to do:');
        const cause = take('Cause:');
        if (!meaning || !whatToDo)
          throw new Error(
            c.name + ': the class comment needs a first sentence and a "What to do:" paragraph'
          );
        const raisedBy = take('It is raised');
        const more = paragraphs.slice(1);
        const prop = (name) =>
          (c.children ?? []).find((x) => x.name === name && x.kind === K.property);
        const infoRef = prop('info')?.type;
        const infoDecl = typeof infoRef?.target === 'number' ? byId.get(infoRef.target) : undefined;
        const fields =
          family === 'condition'
            ? (infoDecl?.type?.declaration?.children ?? infoDecl?.children ?? [])
            : [];
        const legacy = prop('type')?.type?.value;
        errors.push({
          name: c.name,
          module: m.name,
          family,
          meaning,
          whatToDo,
          cause,
          more,
          fields,
          infoSummary:
            family === 'condition'
              ? partsText(infoDecl?.comment?.summary)
                  .replace(/\s*\n\s*/g, ' ')
                  .trim()
              : '',
          legacy,
          raisedBy: raisedBy === undefined ? undefined : 'Raised' + raisedBy.replace(/^\s*/, ' '),
          hasPage:
            more.length > 0 ||
            (family === 'condition' && (fields.length > 0 || raisedBy !== undefined))
        });
      }
    }
}
if (!errors.length)
  throw new Error(
    'no error classes found: are the @category tags still "Operation errors" / "Condition errors"?'
  );

const urlOf = new Map(
  errors.map((e) => [
    e.name,
    e.hasPage ? '/' + PAGES_DIR + '/' + e.name : CATALOG_URL + '#' + e.family + '-errors'
  ])
);
fs.writeFileSync(linksPath, JSON.stringify(Object.fromEntries([...urlOf].sort()), null, 1) + '\n');
// Turns a mention of another error class in inline code into a link to its page.
const linkNames = (s, self) =>
  s.replace(/`(\w+Error)`/g, (m, name) =>
    name !== self && urlOf.has(name) ? '[' + m + '](' + urlOf.get(name) + ')' : m
  );
const prose = (s, self) => linkNames(mdx(s), self);
const pagesOut = path.join(siteDir, PAGES_DIR),
  snippetsOut = path.join(siteDir, SNIPPETS_DIR);
fs.rmSync(pagesOut, { recursive: true, force: true });
fs.mkdirSync(pagesOut, { recursive: true });
fs.mkdirSync(snippetsOut, { recursive: true });
const GENERATED =
  '{/* Generated by generate-error-pages.mjs from src/errors.ts. Do not edit. */}\n\n';

const nameCell = (e) =>
  (e.hasPage ? '[`' + e.name + '`](/' + PAGES_DIR + '/' + e.name + ')' : '`' + e.name + '`') +
  (e.module === 'PoS bridge'
    ? ''
    : '<br />' +
      e.module.replace(' bridge', '') +
      ' only: import it from `' +
      IMPORT_PATH[e.module] +
      '`');
const sorted = (family) =>
  errors.filter((e) => e.family === family).sort((x, y) => x.name.localeCompare(y.name));
{
  // Operation errors mostly share one "What to do"; it is printed once above the table.
  const ops = sorted('operation');
  const count = new Map();
  for (const e of ops) count.set(e.whatToDo, (count.get(e.whatToDo) ?? 0) + 1);
  const shared = [...count].filter(([, n]) => n > 2).map(([t]) => t);
  if (shared.length > 1)
    throw new Error('operation errors share more than one "What to do:" text; make them one');
  const rows = ops.map((e) => {
    if (!e.raisedBy)
      throw new Error(e.name + ': an operation error needs an "It is raised by ..." paragraph');
    return (
      '| ' +
      nameCell(e) +
      ' | ' +
      cell(mdx(e.meaning) + (shared.includes(e.whatToDo) ? '' : ' ' + prose(e.whatToDo, e.name))) +
      ' | ' +
      cell(
        prose(
          e.raisedBy.replace(/^Raised by /, '').replace(/^./, (c) => c.toUpperCase()),
          e.name
        )
      ) +
      ' |'
    );
  });
  fs.writeFileSync(
    path.join(snippetsOut, 'error-catalog-operation.mdx'),
    GENERATED +
      (shared.length
        ? '**What to do with an operation error.** ' + prose(shared[0], '') + '\n\n'
        : '') +
      '| Error | What it means | Raised by |\n| --- | --- | --- |\n' +
      rows.join('\n') +
      '\n'
  );
  const rows2 = sorted('condition').map(
    (e) =>
      '| ' +
      nameCell(e) +
      ' | ' +
      cell(mdx(e.meaning)) +
      ' | ' +
      cell(prose(e.whatToDo, e.name)) +
      ' |'
  );
  fs.writeFileSync(
    path.join(snippetsOut, 'error-catalog-condition.mdx'),
    GENERATED +
      '| Error | What it means | What to do |\n| --- | --- | --- |\n' +
      rows2.join('\n') +
      '\n'
  );
}

const fn = FUNCTIONS.map((name) => {
  const f = [...byId.values()].find((n) => n.name === name && n.kind === K.function);
  if (!f) throw new Error('function not found: ' + name);
  const s = f.signatures[0];
  const sig =
    name +
    '(' +
    (s.parameters ?? [])
      .map((p) => p.name + ': ' + printType(p.type).replace(/@@/g, ''))
      .join(', ') +
    '): ' +
    printType(s.type).replace(/@@/g, '');
  const params = (s.parameters ?? []).map(
    (p) => '- `' + p.name + '`: ' + mdx(partsText(p.comment?.summary).trim())
  );
  const returns = s.comment?.blockTags?.find((t) => t.tag === '@returns');
  if (params.some((p) => p.endsWith(': ')) || !returns)
    throw new Error(name + ': every parameter and the return value need a description');
  return (
    '### ' +
    name +
    '\n\n```ts\n' +
    sig +
    '\n```\n\n' +
    mdx(partsText(s.comment?.summary).trim()) +
    '\n\n' +
    params.join('\n') +
    '\n- Returns: ' +
    mdx(partsText(returns.content).trim())
  );
});
fs.writeFileSync(path.join(snippetsOut, 'error-functions.mdx'), GENERATED + fn.join('\n\n') + '\n');

const findSnippets = [];
for (const e of errors.filter((x) => x.hasPage)) {
  const imp = IMPORT_PATH[e.module] ?? IMPORT_PATH['PoS bridge'];
  const lines = [
    '---',
    'title: ' + JSON.stringify(e.name),
    'description: ' + JSON.stringify(e.meaning),
    '---',
    '',
    GENERATED.trim(),
    '',
    (e.family === 'condition'
      ? 'A condition error: it says why a call failed.'
      : 'An operation error: it says which call failed.') +
      ' Import it from ' +
      '`' +
      imp +
      '`' +
      '. [Errors](' +
      CATALOG_URL +
      ') explains how the two kinds fit together; this class is listed under [' +
      (e.family === 'condition' ? 'Condition errors' : 'Operation errors') +
      '](' +
      CATALOG_URL +
      '#' +
      e.family +
      '-errors).',
    '',
    '## What to do',
    '',
    prose(e.whatToDo, e.name),
    ''
  ];
  if (e.raisedBy) lines.push(prose(e.raisedBy, e.name), '');
  for (const p of e.more) lines.push(prose(p, e.name), '');
  const snippet = [
    'try {',
    '  // the call that can fail',
    '} catch (err) {',
    '  const found = ' + e.name + '.find(err);',
    '  if (found !== null) {',
    '    console.error(found.message, found.info);',
    '  } else {',
    '    throw err;',
    '  }',
    '}'
  ];
  findSnippets.push({ name: e.name, imp, snippet });
  lines.push(
    '## Find it in a caught error',
    '',
    'Put the call that can fail in the `try` block:',
    '',
    '```ts',
    'import { ' + e.name + " } from '" + imp + "';",
    '',
    ...snippet,
    '```',
    ''
  );
  if (e.fields.length) {
    lines.push('## Fields of ' + '`info' + '`', '');
    lines.push('| Field | Type | Meaning |', '| --- | --- | --- |');
    for (const f of e.fields) {
      const doc = partsText(f.comment?.summary).trim();
      if (!doc) throw new Error(e.name + ': info field "' + f.name + '" has no description');
      const type = cell(typeMd(f.type));
      const values = valuesOf();
      lines.push(
        '| ' +
          '`' +
          f.name +
          '`' +
          (f.flags?.isOptional ? ' (optional)' : '') +
          ' | ' +
          type +
          ' | ' +
          cell(mdx(doc + (values ? ' ' + values : ''))) +
          ' |'
      );
    }
    lines.push('');
  }
  lines.push(
    '## Other fields',
    '',
    '| Field | Value |',
    '| --- | --- |',
    '| ' + '`name' + '`' + ' | ' + '`' + "'" + e.name + "'" + '`' + ' |',
    '| ' + '`message' + '`' + ' | A sentence for people; do not branch on it. |'
  );
  if (e.legacy) lines.push('| ' + '`type' + '`' + ' | ' + '`' + "'" + e.legacy + "'" + '`' + ' |');
  if (e.cause)
    lines.push(
      '| ' +
        '`cause' +
        '`' +
        ' | ' +
        cell(
          prose(
            e.cause.replace(/^./, (c) => c.toUpperCase()),
            e.name
          )
        ) +
        ' |'
    );
  fs.writeFileSync(path.join(pagesOut, e.name + '.mdx'), lines.join('\n') + '\n');
}
{
  const byImport = new Map();
  for (const s of findSnippets) byImport.set(s.imp, [...(byImport.get(s.imp) ?? []), s.name]);
  const out = [
    '// Generated by generate-error-pages.mjs. Do not edit.',
    '// The snippet each error detail page shows, one region per class.'
  ];
  for (const [imp, names] of byImport)
    out.push('import {', ...names.sort().map((n) => '  ' + n + ','), "} from '" + imp + "';");
  for (const s of findSnippets)
    out.push('', '// #region ' + s.name, ...s.snippet, '// #endregion ' + s.name);
  fs.mkdirSync(path.dirname(examplesPath), { recursive: true });
  fs.writeFileSync(examplesPath, out.join('\n') + '\n');
}
console.log(
  errors.length +
    ' error classes (' +
    errors.filter((e) => e.family === 'operation').length +
    ' operation, ' +
    errors.filter((e) => e.family === 'condition').length +
    ' condition); ' +
    errors.filter((e) => e.hasPage).length +
    ' detail pages; ' +
    errors.filter((e) => !e.hasPage).map((e) => e.name).length +
    ' without a page'
);
