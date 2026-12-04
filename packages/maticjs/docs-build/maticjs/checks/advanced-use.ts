import type { Node, Program } from 'typescript';

// An example that is not itself marked "Advanced:" in its first comment must not call a
// member that the reference files under a page's collapsed Advanced group. A reader following
// an everyday example would be sent to a group introduced as "Most applications never call
// these".
import path from 'node:path';

import {
  forEachChild,
  isClassDeclaration,
  isInterfaceDeclaration,
  isPropertyAccessExpression
} from 'typescript';

import type { Failure } from '../../lib/report.ts';
import type { ReferenceLayout } from '../schemas.ts';

// A class in the source -> the pages that show its members.
const pagesOf = (cls: string): string[] =>
  cls === 'PlasmaERC20' ? ['PlasmaParentERC20', 'PlasmaChildERC20'] : [cls];

const inAdvanced = ({
  layout,
  page,
  member
}: {
  layout: ReferenceLayout['classes'];
  page: string;
  member: string;
}): boolean => {
  const sections = layout[page];
  const advanced = sections?.Advanced;
  if (sections === undefined || advanced === undefined) return false;
  const everyday = Object.entries(sections).some(
    ([title, names]) => title !== 'Advanced' && names.includes(member)
  );
  if (everyday) return false;
  return advanced.some((n) => (n.endsWith('*') ? member.startsWith(n.slice(0, -1)) : n === member));
};

// layout: the class sections of the reference layout. programs: the programs of the example
// projects. Files outside examplesDir, dependencies, the example runners and the generated
// example are not examples a reader follows.
export const checkAdvancedUse = ({
  layout,
  programs,
  examplesDir
}: {
  layout: ReferenceLayout['classes'];
  programs: readonly Program[];
  examplesDir: string;
}): Failure[] => {
  const failures: Failure[] = [];
  for (const program of programs) {
    const checker = program.getTypeChecker();
    for (const source of program.getSourceFiles()) {
      const rel = path.relative(examplesDir, source.fileName).split(path.sep).join('/');
      if (
        rel.startsWith('..') ||
        rel.includes('node_modules') ||
        /(^|\/)(readonly\.run|vitest\.config)\.ts$/.test(rel) ||
        rel.startsWith('generated')
      )
        continue;
      if (/\bAdvanced:/.test(source.text.split('\n').slice(0, 5).join(' '))) continue;
      const visit = (node: Node): void => {
        if (isPropertyAccessExpression(node)) {
          const owner = checker.getSymbolAtLocation(node.name)?.declarations?.[0]?.parent;
          if (
            owner &&
            (isClassDeclaration(owner) || isInterfaceDeclaration(owner)) &&
            owner.name &&
            pagesOf(owner.name.text).some((page) =>
              inAdvanced({ layout, page, member: node.name.text })
            )
          ) {
            failures.push({
              file: 'examples/' + rel,
              rule: 'advanced-use',
              message:
                'calls ' +
                owner.name.text +
                '.' +
                node.name.text +
                ', which is in an Advanced group'
            });
          }
        }
        forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return failures;
};
