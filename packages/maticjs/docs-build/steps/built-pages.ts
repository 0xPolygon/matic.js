// Build step: every code block of every built page, compiled exactly as the page holds it,
// and the text scans of built-page-rules.ts on every page. A block that does not compile
// on its own fails the build.
import { existsSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { compileBlocks } from '../lib/compile-blocks.ts';
import { listFiles, readJson, readText } from '../lib/files.ts';
import { expandSnippetImports } from '../lib/markdown.ts';
import { printFailures } from '../lib/report.ts';
import {
  BLOCK_PROJECTS,
  checkBuiltPages,
  hiddenNamesIn,
  QUOTED_MESSAGE_SOURCE,
  reflectionNames
} from '../maticjs/checks/built-pages.ts';
import { hiddenNamesAllowedSchema, longExamplesAllowedSchema } from '../maticjs/schemas.ts';
import {
  asBuiltDir,
  configFiles,
  examplesDir,
  nodeEntry,
  outFiles,
  packageRoot,
  siteDir,
  srcDir
} from '../paths.ts';

const toolsDir = path.join(siteDir, 'tools');
const pages = listFiles({ dir: toolsDir, filter: (f) => f.endsWith('.mdx') }).map((rel) => ({
  file: 'tools/' + rel,
  text: expandSnippetImports({
    text: readText(path.join(toolsDir, rel)),
    readSnippet: (sitePath) => readText(path.join(siteDir, sitePath))
  })
}));

const sources = listFiles({
  dir: srcDir,
  filter: (f) => f.endsWith('.ts') && !f.startsWith('abi/')
}).map((f) => readText(path.join(srcDir, f)));
const hiddenAllowed = readJson({
  file: configFiles.hiddenNamesAllowed,
  schema: hiddenNamesAllowedSchema
});
const longAllowed = readJson({
  file: configFiles.longExamplesAllowed,
  schema: longExamplesAllowedSchema
});
// The reference pages are judged against the reference's own symbols, the error pages
// against the symbols of the full build they are generated from as well.
const reference = reflectionNames(
  readJson({ file: outFiles.typedocReference, schema: z.unknown() })
);
const full = reflectionNames(readJson({ file: outFiles.typedocFull, schema: z.unknown() }));

const result = checkBuiltPages({
  pages,
  examples: (file) => {
    const absolute = path.join(examplesDir, file);
    return existsSync(absolute) ? readText(absolute) : undefined;
  },
  facts: {
    hiddenNames: hiddenNamesIn({
      sources,
      allowed: new Set(hiddenAllowed.map((entry) => entry.name))
    }),
    visibleNames: { reference, errors: new Set([...reference, ...full]) },
    longExamplesAllowed: new Set(longAllowed.map((entry) => entry.file))
  },
  quotedSource: readText(path.join(packageRoot, QUOTED_MESSAGE_SOURCE))
});
const failures = [
  ...result.failures,
  ...(await compileBlocks({
    programs: result.programs,
    projects: BLOCK_PROJECTS,
    workDir: asBuiltDir,
    packageRoot,
    tsc: nodeEntry.tsc
  }))
];

console.log(
  'example files shown, by length: ' +
    [...result.exampleLines]
      .sort((a, b) => b[1] - a[1])
      .map(([f, n]) => f + ' ' + n)
      .join(', ')
);
console.log(
  result.pages +
    ' built pages, ' +
    result.blocks +
    ' code blocks, ' +
    result.programs.length +
    ' distinct programs compiled as the pages hold them'
);
if (failures.length > 0) {
  console.error(failures.length + ' failures:');
  printFailures({ failures, write: (line) => console.error(line) });
  process.exitCode = 1;
}
