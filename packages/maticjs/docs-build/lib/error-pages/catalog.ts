// The error catalog: the two tables of error classes, one per family, and the section on the
// functions that inspect a caught error. The catalog page itself is hand-written and imports
// these as snippets.
import type { JSONOutput } from 'typedoc';

import type { Failure } from '../report.ts';
import type { DeclarationJson } from '../typedoc-json.ts';
import type { Links, Prose } from './comment-paragraphs.ts';

import { KIND } from '../typedoc-json.ts';
import { cell, mdx, partsText } from './comment-paragraphs.ts';
import { plainType } from './type-print.ts';

export type ErrorFamily = 'operation' | 'condition';

// What the error pages need to know about the site they are written for.
export type ErrorPagesSite = {
  // Where the detail pages go, relative to the site root, and the URL of the catalog page.
  ERROR_PAGES_DIR: string;
  ERROR_CATALOG_URL: string;
  // Where the catalog snippets go, relative to the site root.
  SNIPPETS_DIR: string;
  REFERENCE_URL: string;
  // The import path of each module, by the module's name in the TypeDoc project.
  IMPORT_PATH: Readonly<Record<string, string>>;
  // The TypeDoc category of an error class, and its family.
  ERROR_FAMILIES: Readonly<Record<string, ErrorFamily>>;
  // The categories the reference build leaves out: their symbols have no reference page.
  EXCLUDED_CATEGORIES: ReadonlySet<string>;
  // The functions documented beside the classes.
  ERROR_FUNCTIONS: readonly string[];
  // The notices at the top of a generated page and of the generated example file.
  ERROR_PAGES_NOTICE: string;
  ERROR_EXAMPLES_NOTICE: string;
  // The module most readers import from: its errors need no note on where to import them.
  MAIN_MODULE: string;
  // The short name of a module, as the "<name> only" note of the catalog shows it.
  moduleShortName: (module: string) => string;
};

export type ErrorClass = {
  name: string;
  // The module the class is documented under, and the file a reader changes to fix its text.
  module: string;
  source: string;
  family: ErrorFamily;
  meaning: string;
  whatToDo: string;
  cause: string | undefined;
  raisedBy: string | undefined;
  more: string[];
  // The fields of the class's info type; a condition error documents them on its page.
  fields: DeclarationJson[];
  // The literal value of the class's 'type' property, when it has one.
  typeField: JSONOutput.LiteralType['value'] | undefined;
  hasPage: boolean;
};

const SHARED_WHAT_TO_DO_MIN = 3;

const nameCell = ({ error, site }: { error: ErrorClass; site: ErrorPagesSite }): string =>
  (error.hasPage
    ? '[`' + error.name + '`](/' + site.ERROR_PAGES_DIR + '/' + error.name + ')'
    : '`' + error.name + '`') +
  (error.module === site.MAIN_MODULE
    ? ''
    : '<br />' +
      site.moduleShortName(error.module) +
      ' only: import it from `' +
      (site.IMPORT_PATH[error.module] ?? '') +
      '`');

// The classes of one family by name. The collation is fixed to English so that the order,
// and so the bytes of the committed tables, do not depend on the locale of the machine.
const sortedFamily = ({
  errors,
  family
}: {
  errors: readonly ErrorClass[];
  family: ErrorFamily;
}): ErrorClass[] =>
  errors.filter((e) => e.family === family).sort((x, y) => x.name.localeCompare(y.name, 'en'));

// The two catalog tables, as files relative to the site root.
export const catalogFiles = ({
  errors,
  site,
  prose
}: {
  errors: readonly ErrorClass[];
  site: ErrorPagesSite;
  prose: Prose;
}): { files: Map<string, string>; failures: Failure[] } => {
  const failures: Failure[] = [];
  const notice = site.ERROR_PAGES_NOTICE + '\n\n';

  // Operation errors mostly share one "What to do"; it is printed once above the table, so a
  // second shared text would have no place to go.
  const operations = sortedFamily({ errors, family: 'operation' });
  const count = new Map<string, number>();
  for (const e of operations) count.set(e.whatToDo, (count.get(e.whatToDo) ?? 0) + 1);
  const shared = [...count].filter(([, n]) => n >= SHARED_WHAT_TO_DO_MIN).map(([text]) => text);
  if (shared.length > 1) {
    const sharing = operations.filter((e) => shared.includes(e.whatToDo));
    failures.push({
      file: sharing[0]?.source ?? '',
      rule: 'shared-what-to-do',
      message:
        'operation errors share more than one "What to do:" text; make them one (' +
        sharing.map((e) => e.name).join(', ') +
        ')'
    });
  }
  const operationRows = operations.map((e) => {
    if (e.raisedBy === undefined)
      failures.push({
        file: e.source,
        rule: 'raised-by',
        message: e.name + ': an operation error needs an "It is raised by ..." paragraph'
      });
    return (
      '| ' +
      nameCell({ error: e, site }) +
      ' | ' +
      cell(
        mdx(e.meaning) +
          (shared.includes(e.whatToDo) ? '' : ' ' + prose({ text: e.whatToDo, self: e.name }))
      ) +
      ' | ' +
      cell(
        prose({
          text: (e.raisedBy ?? '').replace(/^Raised by /, '').replace(/^./, (c) => c.toUpperCase()),
          self: e.name
        })
      ) +
      ' |'
    );
  });
  const conditionRows = sortedFamily({ errors, family: 'condition' }).map(
    (e) =>
      '| ' +
      nameCell({ error: e, site }) +
      ' | ' +
      cell(mdx(e.meaning)) +
      ' | ' +
      cell(prose({ text: e.whatToDo, self: e.name })) +
      ' |'
  );
  const sharedText = shared[0];
  const files = new Map<string, string>([
    [
      site.SNIPPETS_DIR + '/error-catalog-operation.mdx',
      notice +
        (sharedText === undefined
          ? ''
          : '**What to do with an operation error.** ' +
            prose({ text: sharedText, self: '' }) +
            '\n\n') +
        '| Error | What it means | Raised by |\n| --- | --- | --- |\n' +
        operationRows.join('\n') +
        '\n'
    ],
    [
      site.SNIPPETS_DIR + '/error-catalog-condition.mdx',
      notice +
        '| Error | What it means | What to do |\n| --- | --- | --- |\n' +
        conditionRows.join('\n') +
        '\n'
    ]
  ]);
  return { files, failures };
};

// The section on the functions that inspect a caught error: signature, summary, parameters and
// return value, each from the function's JSDoc. A function with an undocumented parameter or
// return value fails the build, so the section never shows an empty description.
export const functionsFile = ({
  site,
  links,
  sourceOf
}: {
  site: ErrorPagesSite;
  links: Links;
  sourceOf: (reflection: DeclarationJson) => string;
}): { files: Map<string, string>; failures: Failure[] } => {
  const failures: Failure[] = [];
  const sections: string[] = [];
  for (const name of site.ERROR_FUNCTIONS) {
    const declaration = [...links.byId.values()].find(
      (n) => n.name === name && n.kind === KIND.function
    );
    const signature =
      declaration?.variant === 'declaration' ? declaration.signatures?.[0] : undefined;
    if (declaration?.variant !== 'declaration' || signature === undefined) {
      failures.push({
        file: site.SNIPPETS_DIR + '/error-functions.mdx',
        rule: 'error-function',
        message: 'function not found: ' + name
      });
      continue;
    }
    const sig =
      name +
      '(' +
      (signature.parameters ?? [])
        .map((p) => p.name + ': ' + plainType({ type: p.type, links }))
        .join(', ') +
      '): ' +
      plainType({ type: signature.type, links });
    const params = (signature.parameters ?? []).map(
      (p) => '- `' + p.name + '`: ' + mdx(partsText({ parts: p.comment?.summary, links }).trim())
    );
    const returns = signature.comment?.blockTags?.find((t) => t.tag === '@returns');
    if (params.some((p) => p.endsWith(': ')) || returns === undefined) {
      failures.push({
        file: sourceOf(declaration),
        rule: 'function-docs',
        message: name + ': every parameter and the return value need a description'
      });
      continue;
    }
    sections.push(
      '### ' +
        name +
        '\n\n```ts\n' +
        sig +
        '\n```\n\n' +
        mdx(partsText({ parts: signature.comment?.summary, links }).trim()) +
        '\n\n' +
        params.join('\n') +
        '\n- Returns: ' +
        mdx(partsText({ parts: returns.content, links }).trim())
    );
  }
  const files = new Map([
    [
      site.SNIPPETS_DIR + '/error-functions.mdx',
      site.ERROR_PAGES_NOTICE + '\n\n' + sections.join('\n\n') + '\n'
    ]
  ]);
  return { files, failures };
};
