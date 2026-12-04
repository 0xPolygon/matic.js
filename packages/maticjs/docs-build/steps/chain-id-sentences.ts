// Build step: every sentence about which chain id a write uses or is checked against, tied to
// facts tested on the source. The facts, the ContractCaller constructions and the sentences
// are written to a table for people to read.
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { listFiles, readText } from '../lib/files.ts';
import { expandSnippetImports } from '../lib/markdown.ts';
import { distinctFailures } from '../lib/report.ts';
import {
  factTable,
  findContractCallers,
  isFactSource,
  testFacts
} from '../maticjs/checks/chain-id-facts.ts';
import { checkChainIdSentences } from '../maticjs/checks/chain-id-sentences.ts';
import { outFiles, packageRoot, siteDir, srcDir } from '../paths.ts';

const readSource = (file: string): string | undefined => {
  const full = path.join(srcDir, file);
  return existsSync(full) ? readText(full) : undefined;
};
const sourceFiles = listFiles({ dir: srcDir, filter: isFactSource });
const facts = testFacts({ readSource, sourceFiles });
const callers = findContractCallers({ readSource, sourceFiles });

const toolsDir = path.join(siteDir, 'tools');
const pages = listFiles({ dir: toolsDir, filter: (f) => f.endsWith('.mdx') }).map((rel) => ({
  file: 'tools/' + rel,
  text: expandSnippetImports({
    text: readText(path.join(toolsDir, rel)),
    readSnippet: (sitePath) => readText(path.join(siteDir, sitePath))
  })
}));

const result = checkChainIdSentences({ facts, pages });
writeFileSync(outFiles.chainIdTable, factTable({ facts, callers }) + '\n' + result.table);

console.log(
  'chain-id sentences: ' +
    String(facts.length) +
    ' facts tested on the source, ' +
    String(callers.length) +
    ' ContractCaller constructions listed (' +
    path.relative(packageRoot, outFiles.chainIdTable) +
    ')'
);
console.log(
  'chain-id sentences: ' +
    String(result.sentences) +
    ' sentences read (' +
    String(result.distinct) +
    ' distinct), each matched to a rule'
);
const lines = distinctFailures(result.failures);
if (lines.length > 0) {
  console.error(String(lines.length) + ' failures:\n' + lines.join('\n'));
  process.exitCode = 1;
}
