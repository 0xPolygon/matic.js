// Build step: every sentence that says which TxOptions fields a method uses, compared with
// what the code does with its options. The table of what each method the pages show does with
// its options is written for people to read.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { listFiles, readText } from '../lib/files.ts';
import { distinctFailures } from '../lib/report.ts';
import { checkOptionSentences, readOptionPage } from '../maticjs/checks/option-sentences.ts';
import { buildOptionsTable, formatOptionsTable } from '../maticjs/checks/options-by-method.ts';
import { outFiles, packageRoot, siteDir, srcDir } from '../paths.ts';

const toolsDir = path.join(siteDir, 'tools');
const pages = listFiles({ dir: toolsDir, filter: (f) => f.endsWith('.mdx') }).map((rel) =>
  readOptionPage({
    rel,
    text: readText(path.join(toolsDir, rel)),
    readSnippet: (sitePath) => readText(path.join(siteDir, sitePath))
  })
);

const table = buildOptionsTable({ packageRoot });
const result = checkOptionSentences({
  rows: table.rows,
  noOptions: table.noOptions,
  pages,
  readSource: (file) => readText(path.join(srcDir, file))
});
writeFileSync(
  outFiles.optionsByMethod,
  formatOptionsTable({ rows: result.rows, noOptions: result.noOptions })
);

const { counts } = result;
console.log(
  'option sentences: ' +
    result.rows.length +
    ' methods with options and ' +
    result.noOptions.length +
    ' without, on the pages (' +
    path.relative(packageRoot, outFiles.optionsByMethod) +
    ')'
);
console.log(
  'option sentences: ' +
    counts.optionsParams +
    ' options parameters read; ' +
    counts.family +
    ' sentences tested by a family rule; ' +
    counts.inSection +
    ' tested against their method; ' +
    counts.notAbout +
    ' listed as not about option use; ' +
    counts.adapter +
    ' TxOptions field sentences about adapter defaults not tested'
);
for (const s of result.notAboutSeen) console.log('  not about option use: ' + s);
const lines = distinctFailures(result.failures);
if (lines.length > 0) {
  console.error(lines.length + ' failures:\n' + lines.join('\n'));
  process.exitCode = 1;
}
