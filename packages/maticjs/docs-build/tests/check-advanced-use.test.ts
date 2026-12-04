import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readJson } from '../lib/files.ts';
import { checkAdvancedUse } from '../maticjs/checks/advanced-use.ts';
import { referenceLayoutSchema } from '../maticjs/schemas.ts';
import { configFiles, examplesDir } from '../paths.ts';
import { programOf } from './source-fixtures.ts';

const layout = readJson({ file: configFiles.referenceLayout, schema: referenceLayoutSchema });

// A page of the real layout whose Advanced group takes its members by a "prefix*" entry,
// and a member name that only that entry covers.
const [page, prefix] = Object.entries(layout.classes)
  .flatMap(([name, sections]) =>
    (sections.Advanced ?? []).filter((n) => n.endsWith('*')).map((n) => [name, n.slice(0, -1)])
  )
  .at(0) ?? ['', ''];
const member = prefix + 'Fixture';

// An example that calls the member through a value of the page's type.
const callsMember = (firstComment: string): string =>
  [
    firstComment,
    'interface ' + page + ' { ' + member + '(): void }',
    'declare const token: ' + page + ';',
    'token.' + member + '();'
  ].join('\n');

describe('advanced use', () => {
  it('fails an everyday example that calls a member an Advanced prefix entry covers', () => {
    expect(prefix).not.equal('');
    const everyday = path.join(examplesDir, 'everyday.ts');
    const advanced = path.join(examplesDir, 'advanced.ts');
    const failures = checkAdvancedUse({
      layout: layout.classes,
      programs: [
        programOf({
          [everyday]: callsMember('// Deposit a token.'),
          [advanced]: callsMember('// Advanced: build the transaction without sending it.')
        })
      ],
      examplesDir
    });
    expect(failures.map((f) => f.file + ' ' + f.rule)).deep.equal([
      'examples/everyday.ts advanced-use'
    ]);
  });
});
