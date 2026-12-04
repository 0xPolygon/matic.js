// Build step: every transaction hash an example or a page passes to the SDK is shown to
// come from a receipt. Read in order: the example files, the built pages (their programs
// and their prose), and the doc comments of the package source.
import path from 'node:path';

import type { Failure } from '../lib/report.ts';

import { listFiles, readText } from '../lib/files.ts';
import { expandSnippetImports, fencedBlocks } from '../lib/markdown.ts';
import { printFailures } from '../lib/report.ts';
import { readTypedocProject } from '../lib/typedoc-json.ts';
import { hashMethods, makeChecker } from '../maticjs/checks/hash-origin.ts';
import { examplesDir, outFiles, siteDir, srcDir } from '../paths.ts';

const methods = hashMethods({ project: readTypedocProject(outFiles.typedocFull) });
const { checkProgram, checkProse } = makeChecker({ methods });

const failures: Failure[] = [];
let programs = 0;
let calls = 0;
let pages = 0;
let comments = 0;
// A program shown on several pages is checked once, where it is first met.
const seen = new Set<string>();
const program = ({ code, file, block }: { code: string; file: string; block?: string }) => {
  if (seen.has(code)) return;
  seen.add(code);
  programs += 1;
  const result = checkProgram({ code, file, block });
  calls += result.calls;
  failures.push(...result.failures);
};

// 1. The example files.
for (const file of listFiles({
  dir: examplesDir,
  filter: (f) => f.endsWith('.ts') && !f.includes('node_modules')
}))
  program({ code: readText(path.join(examplesDir, file)).trim(), file: 'examples/' + file });

// 2. The built pages: programs as the page holds them, and the prose. A block is a program
// when it has a title or an import.
const toolsDir = path.join(siteDir, 'tools');
for (const rel of listFiles({ dir: toolsDir, filter: (f) => f.endsWith('.mdx') })) {
  pages += 1;
  const file = 'tools/' + rel;
  const text = expandSnippetImports({
    text: readText(path.join(toolsDir, rel)),
    readSnippet: (sitePath) => readText(path.join(siteDir, sitePath))
  });
  let prose = text;
  for (const block of fencedBlocks(text)) {
    prose = prose.replace(block.all, '');
    if (block.title !== undefined || /^import\s/m.test(block.code))
      program({ code: block.code, file, block: block.title });
  }
  failures.push(...checkProse({ text: prose.replace(/\s+/g, ' '), file }).failures);
}

// 3. The doc comments of the package source.
for (const rel of listFiles({
  dir: srcDir,
  filter: (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('abi/')
})) {
  const text = readText(path.join(srcDir, rel));
  for (const m of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    comments += 1;
    failures.push(
      ...checkProse({ text: m[0].replace(/\s*\n\s*\*\s?/g, ' '), file: 'src/' + rel }).failures
    );
  }
}

console.log(
  'hash origin: ' +
    methods.size +
    ' methods take a transaction hash (' +
    [...methods.keys()].sort().join(', ') +
    ')'
);
console.log(
  'hash origin: ' +
    programs +
    ' distinct programs with ' +
    calls +
    ' hash arguments followed, prose of ' +
    pages +
    ' pages and ' +
    comments +
    ' source comments read'
);
if (failures.length > 0) {
  console.error(failures.length + ' failures:');
  printFailures({ failures, write: (line) => console.error(line) });
  process.exitCode = 1;
}
