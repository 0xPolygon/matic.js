// Build step: every parameter and field of the reference whose name holds "hash" says which
// receipt the hash comes from. The full list is written for people to read.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { readJson } from '../lib/files.ts';
import { printFailures } from '../lib/report.ts';
import { readTypedocProject } from '../lib/typedoc-json.ts';
import { checkHashParams } from '../maticjs/checks/hash-params.ts';
import { originRequiredSchema } from '../maticjs/schemas.ts';
import { configFiles, outFiles, packageRoot, toolRoot } from '../paths.ts';

const required = readJson({ file: configFiles.originRequired, schema: originRequiredSchema });
const result = checkHashParams({
  project: readTypedocProject(outFiles.typedocReference),
  required,
  requiredFile: path.relative(toolRoot, configFiles.originRequired)
});
writeFileSync(outFiles.hashParameters, result.lines.join('\n') + '\n');
console.log('other parameters with a required origin: ' + required.length);
console.log(
  'hash parameters and fields: ' +
    result.hashCount +
    ' listed in ' +
    path.relative(packageRoot, outFiles.hashParameters) +
    ', ' +
    result.mustNameReceipt +
    ' must name a receipt'
);
if (result.failures.length > 0) {
  console.error(result.failures.length + ' failures:');
  printFailures({ failures: result.failures, write: (line) => console.error(line) });
  process.exitCode = 1;
}
