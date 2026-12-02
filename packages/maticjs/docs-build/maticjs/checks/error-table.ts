import type { Node, SourceFile } from 'typescript';

// The table the error-sentence check compares sentences with, read from the source, for
// every method of every class and every exported function, described or not (private and
// #private members left out):
//   wrapper     the operation error of the withOperation({ error: X }) call in its body.
//               Inside it an SDK condition is thrown as the cause of X, whatever function
//               raises it, and an error of the wallet, the node or the web3 library is
//               rethrown unchanged (src/errors.ts).
//   conditions  the condition errors constructed in its own body. In a method with no
//               wrapper these are thrown as they are ("unwrapped").
//
// And the options table: for every method with an options parameter, what its body does with
// it (reads a key, hands it to a contract read, write, prepare or estimate). A description
// that says only blockTag is used fails when the method hands its options to a write or a
// prepare, because a write reads more of the options than blockTag.
import {
  createSourceFile,
  getCombinedModifierFlags,
  getJSDocCommentsAndTags,
  isCallExpression,
  isClassDeclaration,
  isFunctionDeclaration,
  isJSDoc,
  isMethodDeclaration,
  isNewExpression,
  isObjectLiteralExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSpreadAssignment,
  ModifierFlags,
  ScriptTarget
} from 'typescript';

import type { Failure } from '../../lib/report.ts';

import { TICK } from '../../lib/markdown.ts';

// A source file, by its path relative to the source directory with "/" separators.
export type SourceText = { rel: string; text: string };

export type MethodRow = {
  // The source file, relative to the source directory.
  file: string;
  // "Class.method", or the function's name.
  name: string;
  // The text of its documentation comments, on one line.
  doc: string;
  // The operation error it wraps its body in, if any.
  wrapper: string | undefined;
};

export type ErrorTable = {
  operations: ReadonlySet<string>;
  conditions: ReadonlySet<string>;
  methods: MethodRow[];
  // The lines of the error table a person reads, header first.
  tableLines: string[];
  // The lines of the options table a person reads, header first.
  optionsLines: string[];
  // How many methods and functions the tables hold, headers left out.
  tableCount: number;
  optionsCount: number;
  // Condition error -> names of the functions a reader can call that throw it with no
  // wrapper of their own.
  unwrapped: Map<string, string[]>;
  // Descriptions that say only blockTag is used of a method that writes.
  failures: Failure[];
};

const ONLY_BLOCKTAG = new RegExp(
  'only ' + TICK + 'blockTag' + TICK + ' is used|uses only ' + TICK + 'blockTag' + TICK
);

// A documentation comment as one run of text, its "*" margins and delimiters gone.
const plain = (comment: string): string =>
  comment.replace(/\s*\n\s*\*\s?/g, ' ').replace(/^\/\*\*|\*\/$/g, ' ');

// The names listed in "const <name> = [ ... ]" of src/errors.ts.
const listOf = ({ errorsText, name }: { errorsText: string; name: string }): Set<string> =>
  new Set(
    [
      ...(
        new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\]').exec(errorsText)?.[1] ?? ''
      ).matchAll(/'(\w+)'/g)
    ].map((m) => m[1] ?? '')
  );

// Only these directories hold functions a reader cannot import from the package.
const INTERNAL_DIRS: readonly string[] = ['internal', 'utils', 'services'];

// The parts of the table the scan of each file adds to.
type TableParts = Omit<ErrorTable, 'operations' | 'conditions' | 'tableCount' | 'optionsCount'>;

const scanSource = ({
  source,
  conditions,
  table
}: {
  source: SourceText;
  conditions: ReadonlySet<string>;
  table: TableParts;
}): void => {
  const { rel, text } = source;
  const sf: SourceFile = createSourceFile(rel, text, ScriptTarget.ES2022, true);
  const visit = ({ node, outer }: { node: Node; outer: string | undefined }): void => {
    const owner = isClassDeclaration(node) && node.name ? node.name.text : outer;
    if ((isMethodDeclaration(node) || isFunctionDeclaration(node)) && node.body && node.name) {
      const fnName = node.name;
      const hidden =
        isPrivateIdentifier(fnName) ||
        (getCombinedModifierFlags(node) & ModifierFlags.Private) !== 0;
      if (!hidden) {
        const doc = getJSDocCommentsAndTags(node)
          .filter(isJSDoc)
          .map((d) => plain(d.getText(sf)))
          .join(' ');
        let wrapper: string | undefined;
        const made = new Set<string>();
        const uses = new Set<string>();
        const optionsParam = node.parameters.find((p) => p.name.getText(sf) === 'options');
        // Nested function and method declarations are their own rows; arrow functions and
        // function expressions run as part of this body.
        const scan = (n: Node): void => {
          if (n !== node && (isFunctionDeclaration(n) || isMethodDeclaration(n))) return;
          if (isCallExpression(n)) {
            const callee = n.expression.getText(sf);
            const first = n.arguments[0];
            if (callee === 'withOperation' && first && isObjectLiteralExpression(first)) {
              const e = first.properties.find(
                (p) => !isSpreadAssignment(p) && p.name.getText(sf) === 'error'
              );
              if (e && isPropertyAssignment(e) && wrapper === undefined)
                wrapper = e.initializer.getText(sf);
            }
            if (optionsParam && n.arguments.some((a) => /\boptions\b/.test(a.getText(sf)))) {
              const m = /\.(read|write|prepareWrite|estimateGas)$/.exec(callee);
              if (callee !== 'withOperation')
                uses.add(
                  m
                    ? 'hands options to ' + (m[1] ?? '')
                    : 'hands options to ' +
                        callee
                          .replace(/^this\./, '')
                          .replace(/\s+/g, '')
                          .slice(0, 40)
                );
            }
          }
          if (
            optionsParam &&
            isPropertyAccessExpression(n) &&
            n.expression.getText(sf) === 'options'
          )
            uses.add('reads options.' + n.name.text);
          if (isNewExpression(n) && conditions.has(n.expression.getText(sf)))
            made.add(n.expression.getText(sf));
          n.forEachChild(scan);
        };
        scan(node.body);
        const name = (owner ? owner + '.' : '') + fnName.getText(sf);
        table.methods.push({ file: rel, name, doc, wrapper });
        table.tableLines.push(
          rel +
            ' | ' +
            name +
            ' | ' +
            (wrapper ?? '(none)') +
            ' | ' +
            ([...made].sort().join(', ') || '-') +
            (wrapper === undefined && made.size > 0 ? ' (unwrapped)' : '')
        );
        // "Unwrapped" counts for the rule only for a function a reader can call: exported at
        // the top level of a file outside internal/, utils/ and services/.
        const callable =
          isFunctionDeclaration(node) &&
          (getCombinedModifierFlags(node) & ModifierFlags.Export) !== 0 &&
          !INTERNAL_DIRS.includes(rel.split('/')[0] ?? '');
        if (wrapper === undefined && callable)
          for (const c of made)
            table.unwrapped.set(c, [...(table.unwrapped.get(c) ?? []), fnName.getText(sf)]);
        if (optionsParam) {
          table.optionsLines.push(
            rel + ' | ' + name + ' | ' + ([...uses].sort().join('; ') || 'does not touch options')
          );
          if (
            ONLY_BLOCKTAG.test(doc) &&
            [...uses].some((u) => /hands options to (write|prepareWrite)/.test(u))
          )
            table.failures.push({
              file: 'src/' + rel,
              rule: 'only-blocktag',
              message:
                name +
                ': the description says only blockTag is used, and the method hands its options to a write or a prepare'
            });
        }
      }
    }
    node.forEachChild((c) => visit({ node: c, outer: owner }));
  };
  visit({ node: sf, outer: undefined });
};

// sourceFiles: every source file the tables cover, src/errors.ts included, in the order the
// rows are listed. Fails when src/errors.ts does not list the operation and condition
// errors, since every rule of the check reads those lists.
export const buildErrorTable = ({
  sourceFiles
}: {
  sourceFiles: readonly SourceText[];
}): { ok: true; table: ErrorTable } | { ok: false; failure: Failure } => {
  const errorsText = sourceFiles.find((f) => f.rel === 'errors.ts')?.text ?? '';
  const operations = listOf({ errorsText, name: 'OPERATION_NAMES' });
  const conditions = listOf({ errorsText, name: 'CONDITION_NAMES' });
  if (operations.size === 0 || conditions.size === 0)
    return {
      ok: false,
      failure: {
        file: 'src/errors.ts',
        rule: 'error-name-lists',
        message: 'could not read OPERATION_NAMES / CONDITION_NAMES from src/errors.ts'
      }
    };
  const table: TableParts = {
    methods: [],
    tableLines: [
      'file | method or function | wrapper (withOperation) | condition errors constructed in its own body'
    ],
    optionsLines: ['file | method | what its body does with options'],
    unwrapped: new Map<string, string[]>(),
    failures: []
  };
  for (const source of sourceFiles) scanSource({ source, conditions, table });
  return {
    ok: true,
    table: {
      ...table,
      operations,
      conditions,
      tableCount: table.tableLines.length - 1,
      optionsCount: table.optionsLines.length - 1
    }
  };
};
