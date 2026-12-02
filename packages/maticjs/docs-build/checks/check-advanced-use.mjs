#!/usr/bin/env node
// Build step: an example that is not itself marked "Advanced:" in its first comment must
// not call a member that the reference files under a page's collapsed Advanced group.
// A reader following an everyday example would be sent to a group introduced as
// "Most applications never call these".
//
// Usage: node checks/check-advanced-use.mjs <packageDir> <reference-layout.json> <typescript module dir>
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const [, , pkg, layoutFile, tsDir] = process.argv;
const ts = createRequire(import.meta.url)(tsDir);
const layout = JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
// class name in the source -> the pages that show its members
const pagesOf = (cls) =>
  cls === 'PlasmaERC20' ? ['PlasmaParentERC20', 'PlasmaChildERC20'] : [cls];
const inAdvanced = (page, member) => {
  const sections = layout[page];
  if (!sections?.Advanced) return false;
  const everyday = Object.entries(sections).some(
    ([title, names]) => title !== 'Advanced' && names.includes(member)
  );
  if (everyday) return false;
  return sections.Advanced.some((n) =>
    n.endsWith('*') ? member.startsWith(n.slice(0, -1)) : n === member
  );
};

const failures = [];
for (const project of ['examples/tsconfig.json', 'examples/ethers-v5/tsconfig.json']) {
  const file = path.join(pkg, project);
  const parsed = ts.parseJsonConfigFileContent(
    ts.readConfigFile(file, ts.sys.readFile).config,
    ts.sys,
    path.dirname(file)
  );
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const checker = program.getTypeChecker();
  for (const source of program.getSourceFiles()) {
    const rel = path.relative(path.join(pkg, 'examples'), source.fileName);
    if (
      rel.startsWith('..') ||
      rel.includes('node_modules') ||
      /(^|\/)(readonly\.run|vitest\.config)\.ts$/.test(rel) ||
      rel.startsWith('generated')
    )
      continue;
    if (/\bAdvanced:/.test(source.text.split('\n').slice(0, 5).join(' '))) continue;
    (function visit(node) {
      if (ts.isPropertyAccessExpression(node)) {
        const owner = checker.getSymbolAtLocation(node.name)?.declarations?.[0]?.parent;
        if (
          owner &&
          (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) &&
          owner.name &&
          pagesOf(owner.name.text).some((p) => inAdvanced(p, node.name.text))
        ) {
          failures.push(
            'examples/' +
              rel +
              ' calls ' +
              owner.name.text +
              '.' +
              node.name.text +
              ', which is in an Advanced group'
          );
        }
      }
      ts.forEachChild(node, visit);
    })(source);
  }
}
if (failures.length > 0) {
  console.error([...new Set(failures)].join('\n'));
  process.exit(1);
}
console.log('no everyday example calls a member of an Advanced group');
