// Build step: every sentence a reader can see that says which error a call gives is compared
// with what the code throws. The error table and the options table it is compared with are
// written for people to read.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import type { TextToCheck } from '../maticjs/checks/error-sentences.ts';

import { listFiles, readText } from '../lib/files.ts';
import { anyFencePattern, expandSnippetImports } from '../lib/markdown.ts';
import { distinctFailures, printFailures } from '../lib/report.ts';
import { checkErrorSentences } from '../maticjs/checks/error-sentences.ts';
import { buildErrorTable } from '../maticjs/checks/error-table.ts';
import { examplesDir, outFiles, packageRoot, siteDir, srcDir } from '../paths.ts';

// The comment lines of a piece of code, their "//" taken off.
const lineComments = (code: string): string =>
  code
    .split('\n')
    .filter((l) => /^\s*\/\//.test(l))
    .map((l) => l.replace(/^\s*\/\/ ?/, ''))
    .join('\n');

// b: the prose and the code comments of every built page, snippets expanded. An error's own
// page is generated from its class comment, which describes the error itself.
const pageTexts = (): { texts: TextToCheck[]; pages: number } => {
  const toolsDir = path.join(siteDir, 'tools');
  const texts: TextToCheck[] = [];
  let pages = 0;
  for (const rel of listFiles({ dir: toolsDir, filter: (f) => f.endsWith('.mdx') })) {
    if (/(^|\/)errors\/[A-Z]\w+Error\.mdx$/.test(rel)) continue;
    pages += 1;
    // The error catalog is generated from the class comments too.
    const src = expandSnippetImports({
      text: readText(path.join(toolsDir, rel)),
      readSnippet: (sitePath) =>
        /error-catalog-/.test(sitePath) ? '' : readText(path.join(siteDir, sitePath))
    });
    let prose = src;
    const comments: string[] = [];
    for (const m of src.matchAll(anyFencePattern())) {
      prose = prose.replace(m[0], '');
      comments.push(lineComments(m[2] ?? ''));
    }
    const page = 'tools/' + rel.replace(/\.mdx$/, '');
    texts.push(
      { where: page, text: prose.replace(/\]\([^)]*\)/g, ']'), hint: page },
      { where: page + ' (comment in a code block)', text: comments.join('\n'), hint: page }
    );
  }
  return { texts, pages };
};

// c: the comments of every example file a reader follows.
const exampleTexts = (): TextToCheck[] =>
  listFiles({
    dir: examplesDir,
    filter: (f) => f.endsWith('.ts') && !f.includes('node_modules') && !f.startsWith('generated')
  }).map((f) => ({
    where: 'examples/' + f,
    text: lineComments(readText(path.join(examplesDir, f))),
    hint: f
  }));

const built = buildErrorTable({
  sourceFiles: listFiles({
    dir: srcDir,
    filter: (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('abi/')
  }).map((rel) => ({ rel, text: readText(path.join(srcDir, rel)) }))
});

if (!built.ok) {
  printFailures({ failures: [built.failure], write: (line) => console.error(line) });
  process.exitCode = 1;
} else {
  const { table } = built;
  writeFileSync(outFiles.errorTable, table.tableLines.join('\n') + '\n');
  writeFileSync(outFiles.optionsTable, table.optionsLines.join('\n') + '\n');
  const pages = pageTexts();
  const examples = exampleTexts();
  const result = checkErrorSentences({ table, texts: [...pages.texts, ...examples] });
  const failures = [...table.failures, ...result.failures];
  console.log(
    'error sentences: ' +
      table.tableCount +
      ' methods and functions in the table (' +
      path.relative(packageRoot, outFiles.errorTable) +
      '); ' +
      table.optionsCount +
      ' with an options parameter (' +
      path.relative(packageRoot, outFiles.optionsTable) +
      ')'
  );
  console.log(
    'error sentences: functions a reader can call that throw a condition error unwrapped: ' +
      ([...table.unwrapped].map(([c, fns]) => fns.join(', ') + ' (' + c + ')').join('; ') || 'none')
  );
  console.log(
    'error sentences: ' +
      result.sentencesRead +
      ' sentences that name a condition error read, on ' +
      pages.pages +
      ' pages and ' +
      examples.length +
      ' example files'
  );
  if (failures.length > 0) {
    console.error(distinctFailures(failures).length + ' failures:');
    printFailures({ failures, write: (line) => console.error(line) });
    process.exitCode = 1;
  }
}
