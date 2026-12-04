import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import type { BuiltPageFacts } from '../maticjs/checks/built-page-rules.ts';

import { readJson, readText } from '../lib/files.ts';
import { MAX_EXAMPLE_LINES } from '../maticjs/checks/built-page-rules.ts';
import {
  checkBuiltPages,
  hiddenNamesIn,
  QUOTED_MESSAGE_SOURCE
} from '../maticjs/checks/built-pages.ts';
import { hiddenNamesAllowedSchema } from '../maticjs/schemas.ts';
import { configFiles, packageRoot } from '../paths.ts';
import { exampleBlock, mdxPage, readSource, rulesOf, sourceFiles } from './source-fixtures.ts';

// The names the reference hides, read from the real src with the real allowed list.
let facts!: BuiltPageFacts;
let hidden!: string;
let quotedSource!: string;

beforeAll(() => {
  const allowed = readJson({
    file: configFiles.hiddenNamesAllowed,
    schema: hiddenNamesAllowedSchema
  });
  const hiddenNames = hiddenNamesIn({
    sources: sourceFiles().map(readSource),
    allowed: new Set(allowed.map((entry) => entry.name))
  });
  hidden = [...hiddenNames].sort()[0] ?? '';
  facts = {
    hiddenNames,
    visibleNames: { reference: new Set(), errors: new Set() },
    longExamplesAllowed: new Set()
  };
  quotedSource = readText(path.join(packageRoot, QUOTED_MESSAGE_SOURCE));
});

// One page, its example blocks given back word for word by the examples reader.
const rulesBroken = ({
  body,
  examples = {}
}: {
  body: string;
  examples?: Readonly<Record<string, string>>;
}): string[] => {
  const text = mdxPage({
    title: 'Page',
    body: [
      body,
      ...Object.entries(examples).map(([file, code]) => exampleBlock({ file, code }))
    ].join('\n\n')
  });
  const result = checkBuiltPages({
    pages: [{ file: 'tools/matic-js/start/page.mdx', text }],
    examples: (file) => examples[file],
    facts,
    quotedSource
  });
  return rulesOf(result.failures);
};

describe('built-page rules', () => {
  it('send-note-missing: an example that sends and waits with no note under it', () => {
    const code = [
      'const tx = await token.deposit(amount);',
      'console.log(tx.hash);',
      'await tx.confirmed();'
    ].join('\n');
    expect(rulesBroken({ body: 'Deposit a token.', examples: { 'deposit.ts': code } })).deep.equal([
      'send-note-missing'
    ]);
  });

  it('hash-phrase: a sentence that says to keep the returned hash', () => {
    expect(rulesBroken({ body: 'Keep the returned hash for the next step.' })).deep.equal([
      'hash-phrase'
    ]);
  });

  it('raw-tag: a documentation tag outside code', () => {
    expect(rulesBroken({ body: 'See {@link TxOptions} for the fields.' })).deep.equal(['raw-tag']);
  });

  it('duplicate-id: one id on two fields', () => {
    const field =
      '<ResponseField name={"amount"} id={"deposit-amount"}>\n  The amount.\n</ResponseField>';
    expect(rulesBroken({ body: field + '\n\n' + field })).deep.equal(['duplicate-id']);
  });

  it('hidden-name: a hidden symbol named in inline code', () => {
    expect(hidden).not.equal('');
    expect(rulesBroken({ body: 'Call `' + hidden + '` first.' })).deep.equal(['hidden-name']);
  });

  it('long-example: a shown example longer than the limit and not on the allowed list', () => {
    const code = Array.from(
      { length: MAX_EXAMPLE_LINES + 1 },
      (_, i) => 'export const a' + String(i) + ' = ' + String(i) + ';'
    ).join('\n');
    expect(rulesBroken({ body: 'A long one.', examples: { 'long.ts': code } })).deep.equal([
      'long-example'
    ]);
  });
});
