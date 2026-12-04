// The detail page of one error class: what to do, how to find it in a caught error, the fields
// of its info, and its other fields. An info field with no description fails the build: the
// table would have an empty "Meaning" cell.
import type { Failure } from '../report.ts';
import type { ErrorClass, ErrorPagesSite } from './catalog.ts';
import type { Links, Prose } from './comment-paragraphs.ts';

import { cell, mdx, partsText } from './comment-paragraphs.ts';
import { typeMarkdown } from './type-print.ts';

// The title of the catalog section of a family: the TypeDoc category the family comes from.
const categoryOf = ({ error, site }: { error: ErrorClass; site: ErrorPagesSite }): string =>
  Object.keys(site.ERROR_FAMILIES).find((title) => site.ERROR_FAMILIES[title] === error.family) ??
  error.family;

export const detailPage = ({
  error,
  importPath,
  snippet,
  site,
  links,
  prose
}: {
  error: ErrorClass;
  importPath: string;
  snippet: readonly string[];
  site: ErrorPagesSite;
  links: Links;
  prose: Prose;
}): { text: string; failures: Failure[] } => {
  const failures: Failure[] = [];
  const catalog = site.ERROR_CATALOG_URL;
  const lines = [
    '---',
    'title: ' + JSON.stringify(error.name),
    'description: ' + JSON.stringify(error.meaning),
    '---',
    '',
    site.ERROR_PAGES_NOTICE,
    '',
    (error.family === 'condition'
      ? 'A condition error: it says why a call failed.'
      : 'An operation error: it says which call failed.') +
      ' Import it from `' +
      importPath +
      '`. [Errors](' +
      catalog +
      ') explains how the two kinds fit together; this class is listed under [' +
      categoryOf({ error, site }) +
      '](' +
      catalog +
      '#' +
      error.family +
      '-errors).',
    '',
    '## What to do',
    '',
    prose({ text: error.whatToDo, self: error.name }),
    ''
  ];
  if (error.raisedBy !== undefined)
    lines.push(prose({ text: error.raisedBy, self: error.name }), '');
  for (const p of error.more) lines.push(prose({ text: p, self: error.name }), '');
  lines.push(
    '## Find it in a caught error',
    '',
    'Put the call that can fail in the `try` block:',
    '',
    '```ts',
    'import { ' + error.name + " } from '" + importPath + "';",
    '',
    ...snippet,
    '```',
    ''
  );
  if (error.fields.length > 0) {
    lines.push('## Fields of `info`', '');
    lines.push('| Field | Type | Meaning |', '| --- | --- | --- |');
    for (const field of error.fields) {
      const doc = partsText({ parts: field.comment?.summary, links }).trim();
      if (!doc) {
        failures.push({
          file: error.source,
          rule: 'info-field-doc',
          message: error.name + ': info field "' + field.name + '" has no description'
        });
        continue;
      }
      const { markdown, values } = typeMarkdown({ type: field.type, links });
      lines.push(
        '| `' +
          field.name +
          '`' +
          (field.flags.isOptional ? ' (optional)' : '') +
          ' | ' +
          cell(markdown) +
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
    "| `name` | `'" + error.name + "'` |",
    '| `message` | A sentence for people; do not branch on it. |'
  );
  if (error.typeField) lines.push("| `type` | `'" + String(error.typeField) + "'` |");
  if (error.cause)
    lines.push(
      '| `cause` | ' +
        cell(
          prose({
            text: error.cause.replace(/^./, (c) => c.toUpperCase()),
            self: error.name
          })
        ) +
        ' |'
    );
  return { text: lines.join('\n') + '\n', failures };
};
