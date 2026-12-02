// Build step: no everyday example may call a member the reference files under an Advanced
// group.
import path from 'node:path';

import { createProgram, parseJsonConfigFileContent, readConfigFile, sys } from 'typescript';

import { readJson } from '../lib/files.ts';
import { printFailures } from '../lib/report.ts';
import { checkAdvancedUse } from '../maticjs/checks/advanced-use.ts';
import { referenceLayoutSchema } from '../maticjs/schemas.ts';
import { configFiles, examplesDir } from '../paths.ts';

const projects = [
  path.join(examplesDir, 'tsconfig.json'),
  path.join(examplesDir, 'ethers-v5', 'tsconfig.json')
];

const programs = projects.map((file) => {
  const parsed = parseJsonConfigFileContent(
    readConfigFile(file, sys.readFile).config,
    sys,
    path.dirname(file)
  );
  return createProgram(parsed.fileNames, parsed.options);
});

const layout = readJson({ file: configFiles.referenceLayout, schema: referenceLayoutSchema });
const failures = checkAdvancedUse({ layout: layout.classes, programs, examplesDir });
if (failures.length > 0) {
  printFailures({ failures, write: (line) => console.error(line) });
  process.exitCode = 1;
} else {
  console.log('no everyday example calls a member of an Advanced group');
}
