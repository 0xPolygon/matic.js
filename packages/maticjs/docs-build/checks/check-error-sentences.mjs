#!/usr/bin/env node
// Build step: every sentence a reader can see that says which error a call gives is
// compared with what the code throws.
//
// Usage: node checks/check-error-sentences.mjs <packageDir> <typescript dir> <siteDir> <table file> <options table file>
//
// 1. The table, from the source, for every method of every class and every exported
//    function, described or not (private and #private members left out):
//      wrapper     the operation error of the withOperation({ error: X }) call in its body.
//                  Inside it an SDK condition is thrown as the cause of X, whatever
//                  function raises it, and an error of the wallet, the node or the web3
//                  library is rethrown unchanged (src/errors.ts).
//      conditions  the condition errors constructed in its own body. In a method with no
//                  wrapper these are thrown as they are ("unwrapped").
//    Written to the table file.
// 2. The sentences. A sentence is checked when it has a word of giving an error (reject,
//    refuse, throw, fail, raise, report, "errors with", "error is") and names an SDK error
//    class. Where they are read:
//      a. the description of every method and function (against its own wrapper);
//      b. every built page: its prose and the comments of its code blocks, snippets
//         expanded. That is every description of a method, field, type and config as
//         the reader gets it, and the hand-written Start, Overview and Errors pages;
//      c. the comments of every file of examples/.
//    The rule:
//      - in a, an operation error named must be the method's wrapper;
//      - everywhere, a condition error named must be shown as a cause: the sentence says
//        "cause" or "caused by". The one other way is a function that the table shows
//        throwing it unwrapped, when the sentence or the page names that function.
//    Not checked: the class comments of src/errors.ts and the error pages and catalog
//    rows generated from them, which describe the error itself ("Raised by ...").
// 3. The options table: for every method with an options parameter, what its body does
//    with it (reads a key, hands it to a contract read, write, prepare or estimate).
//    Written to the options table file. A description that says only blockTag is used
//    fails when the method hands its options to a write or a prepare.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const [, , pkg, tsDir, siteDir, tableFile, optionsFile] = process.argv;
const ts = createRequire(import.meta.url)(tsDir);
const TICK = String.fromCharCode(96);
const FENCE = TICK.repeat(3);
const srcDir = path.join(pkg, 'src');
const read = (f) => fs.readFileSync(f, 'utf8');
const errorsText = read(path.join(srcDir, 'errors.ts'));
const listOf = (name) =>
  new Set(
    [
      ...(
        new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\]').exec(errorsText)?.[1] ?? ''
      ).matchAll(/'(\w+)'/g)
    ].map((m) => m[1])
  );
const operations = listOf('OPERATION_NAMES');
const conditions = listOf('CONDITION_NAMES');
if (operations.size === 0 || conditions.size === 0) {
  console.error('could not read OPERATION_NAMES / CONDITION_NAMES from src/errors.ts');
  process.exit(1);
}
const VERB = /\b(reject\w*|refus\w*|throw\w*|fail\w*|rais\w*|report\w*|errors? with|error is)\b/i;
const SHOWN_AS_CAUSE = /\bcause[ds]?\b|caused by/;
const ONLY_BLOCKTAG = new RegExp(
  'only ' + TICK + 'blockTag' + TICK + ' is used|uses only ' + TICK + 'blockTag' + TICK
);
const failures = [];
const table = [];
const optionsTable = [];
const unwrapped = new Map(); // condition -> names of functions that throw it with no wrapper of their own
const sentencesOf = (text) => text.replace(/\s+/g, ' ').split(/(?<=[.;:|])\s+/);
const namesIn = (s) => [...new Set([...s.matchAll(/\b([A-Z]\w+Error)\b/g)].map((m) => m[1]))];
const plain = (comment) => comment.replace(/\s*\n\s*\*\s?/g, ' ').replace(/^\/\*\*|\*\/$/g, ' ');

// ---- 1, 2a and 3: the source
const otherComments = []; // [where, text, name of the function it describes] for 2b
for (const rel of fs
  .readdirSync(srcDir, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('abi' + path.sep))
  .sort()) {
  const text = read(path.join(srcDir, rel));
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.ES2022, true);
  const describes = new Map(); // start of a doc comment -> name of the function it describes
  (function visit(node, outer) {
    const owner = ts.isClassDeclaration(node) && node.name ? node.name.text : outer;
    const isFn =
      (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.body && node.name;
    const hidden =
      isFn &&
      (ts.isPrivateIdentifier(node.name) ||
        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) !== 0);
    if (isFn)
      for (const d of ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc))
        describes.set(d.getStart(sf), node.name.getText(sf));
    if (isFn && !hidden) {
      const doc = ts
        .getJSDocCommentsAndTags(node)
        .filter(ts.isJSDoc)
        .map((d) => plain(d.getText(sf)))
        .join(' ');
      let wrapper;
      const made = new Set();
      const uses = new Set();
      const optionsParam = node.parameters.find((p) => p.name.getText(sf) === 'options');
      (function scan(n) {
        if (n !== node && (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n))) return;
        if (ts.isCallExpression(n)) {
          const callee = n.expression.getText(sf);
          if (
            callee === 'withOperation' &&
            n.arguments[0] &&
            ts.isObjectLiteralExpression(n.arguments[0])
          ) {
            const e = n.arguments[0].properties.find((p) => p.name?.getText(sf) === 'error');
            if (e && ts.isPropertyAssignment(e) && wrapper === undefined)
              wrapper = e.initializer.getText(sf);
          }
          if (optionsParam && n.arguments.some((a) => /\boptions\b/.test(a.getText(sf)))) {
            const m = /\.(read|write|prepareWrite|estimateGas)$/.exec(callee);
            if (callee !== 'withOperation')
              uses.add(
                m
                  ? 'hands options to ' + m[1]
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
          ts.isPropertyAccessExpression(n) &&
          n.expression.getText(sf) === 'options'
        )
          uses.add('reads options.' + n.name.text);
        if (ts.isNewExpression(n) && conditions.has(n.expression.getText(sf)))
          made.add(n.expression.getText(sf));
        n.forEachChild(scan);
      })(node.body);
      const name = (owner ? owner + '.' : '') + node.name.getText(sf);
      table.push(
        rel +
          ' | ' +
          name +
          ' | ' +
          (wrapper ?? '(none)') +
          ' | ' +
          ([...made].sort().join(', ') || '-') +
          (wrapper === undefined && made.size > 0 ? ' (unwrapped)' : '')
      );
      // "Unwrapped" counts for the rule only for a function a reader can call: exported
      // at the top level of a file outside internal/, utils/ and services/.
      const callable =
        ts.isFunctionDeclaration(node) &&
        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0 &&
        !['internal', 'utils', 'services'].includes(rel.split(path.sep)[0]);
      if (wrapper === undefined && callable)
        for (const c of made)
          unwrapped.set(c, [...(unwrapped.get(c) ?? []), node.name.getText(sf)]);
      if (optionsParam) {
        optionsTable.push(
          rel + ' | ' + name + ' | ' + ([...uses].sort().join('; ') || 'does not touch options')
        );
        if (
          ONLY_BLOCKTAG.test(doc) &&
          [...uses].some((u) => /hands options to (write|prepareWrite)/.test(u))
        )
          failures.push(
            'src/' +
              rel +
              ' ' +
              name +
              ': the description says only blockTag is used, and the method hands its options to a write or a prepare'
          );
      }
      if (doc.trim() !== '' && wrapper !== undefined && operations.has(wrapper)) {
        for (const sentence of sentencesOf(doc)) {
          if (!VERB.test(sentence)) continue;
          for (const n of namesIn(sentence)) {
            if (operations.has(n) && n !== wrapper && !/cause|inside/.test(sentence))
              failures.push(
                'src/' +
                  rel +
                  ' ' +
                  name +
                  ': the description names ' +
                  n +
                  ', and the method throws ' +
                  wrapper +
                  ': "' +
                  sentence.trim().slice(0, 120) +
                  '"'
              );
          }
        }
      }
    }
    node.forEachChild((c) => visit(c, owner));
  })(sf, undefined);
  if (rel !== 'errors.ts')
    for (const m of text.matchAll(/\/\*\*[\s\S]*?\*\//g))
      otherComments.push(['src/' + rel, plain(m[0]), describes.get(m.index) ?? '']);
}
fs.writeFileSync(
  tableFile,
  'file | method or function | wrapper (withOperation) | condition errors constructed in its own body\n' +
    table.join('\n') +
    '\n'
);
fs.writeFileSync(
  optionsFile,
  'file | method | what its body does with options\n' + optionsTable.join('\n') + '\n'
);

// ---- the rule for a condition error, used in 2b to 2d
let sentencesRead = 0;
function checkText(where, text, hint) {
  for (const sentence of sentencesOf(text)) {
    if (!VERB.test(sentence)) continue;
    const named = namesIn(sentence).filter((n) => conditions.has(n));
    if (named.length === 0) continue;
    sentencesRead += 1;
    if (SHOWN_AS_CAUSE.test(sentence)) continue;
    for (const n of named) {
      // a function that throws it unwrapped, named in the sentence as code or as a call, or the page's own symbol
      const free = (unwrapped.get(n) ?? []).some(
        (fn) =>
          sentence.includes(TICK + fn + TICK) ||
          sentence.includes(fn + '(') ||
          hint.split('/').pop() === fn
      );
      if (!free)
        failures.push(
          where +
            ': names ' +
            n +
            ' as what a call gives, and does not show it as the cause of the operation error: "' +
            sentence.trim().slice(0, 130) +
            '"'
        );
    }
  }
}
// 2b: the documentation comments that are not a method's are read where a reader sees
// them, on the built pages (2c). The source holds many more, on internal functions that
// do throw a condition error as it is, one level below the public method that wraps it.

// ---- 2c: the built pages
let pages = 0;
for (const rel of fs
  .readdirSync(path.join(siteDir, 'tools'), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.mdx'))
  .sort()) {
  if (/(^|\/)errors\/[A-Z]\w+Error\.mdx$/.test(rel)) continue; // an error's own page, generated from its class comment
  pages += 1;
  let src = read(path.join(siteDir, 'tools', rel));
  const imports = new Map();
  for (const m of src.matchAll(/^import (\w+) from '(\/snippets\/[^']+\.mdx)';?$/gm))
    imports.set(m[1], path.join(siteDir, m[2]));
  src = src.replace(/^import \w+ from '\/snippets\/[^']+\.mdx';?$/gm, '');
  for (const [name, file] of imports)
    src = src.replace(new RegExp('<' + name + ' */>', 'g'), () =>
      /error-catalog-/.test(file) ? '' : read(file)
    );
  let prose = src;
  const comments = [];
  for (const m of src.matchAll(
    new RegExp('^( *)' + FENCE + '[^\\n]*\\n([\\s\\S]*?)\\n\\1' + FENCE + ' *$', 'gm')
  )) {
    prose = prose.replace(m[0], '');
    comments.push(
      m[2]
        .split('\n')
        .filter((l) => /^\s*\/\//.test(l))
        .map((l) => l.replace(/^\s*\/\/ ?/, ''))
        .join('\n')
    );
  }
  const page = 'tools/' + rel.replace(/\.mdx$/, '');
  checkText(page, prose.replace(/\]\([^)]*\)/g, ']'), page);
  checkText(page + ' (comment in a code block)', comments.join('\n'), page);
}
// ---- 2d: the example files
let examples = 0;
for (const f of fs
  .readdirSync(path.join(pkg, 'examples'), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.ts') && !f.includes('node_modules') && !f.startsWith('generated'))
  .sort()) {
  examples += 1;
  checkText(
    'examples/' + f,
    read(path.join(pkg, 'examples', f))
      .split('\n')
      .filter((l) => /^\s*\/\//.test(l))
      .map((l) => l.replace(/^\s*\/\/ ?/, ''))
      .join('\n'),
    f
  );
}
const unique = [...new Set(failures)];
console.log(
  'error sentences: ' +
    table.length +
    ' methods and functions in the table (' +
    tableFile +
    '); ' +
    optionsTable.length +
    ' with an options parameter (' +
    optionsFile +
    ')'
);
console.log(
  'error sentences: functions a reader can call that throw a condition error unwrapped: ' +
    ([...unwrapped].map(([c, fns]) => fns.join(', ') + ' (' + c + ')').join('; ') || 'none')
);
console.log(
  'error sentences: ' +
    sentencesRead +
    ' sentences that name a condition error read, on ' +
    pages +
    ' pages and ' +
    examples +
    ' example files'
);
if (unique.length > 0) {
  console.error(unique.length + ' failures:\n' + unique.join('\n'));
  process.exit(1);
}
