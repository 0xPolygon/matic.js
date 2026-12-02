import { describe, expect, it } from 'vitest';

import type { Fact } from '../maticjs/checks/chain-id-facts.ts';

import { isFactSource, testFacts } from '../maticjs/checks/chain-id-facts.ts';
import { checkChainIdSentences } from '../maticjs/checks/chain-id-sentences.ts';
import { readSource, rulesOf, sourceFiles } from './source-fixtures.ts';

const PAGE = 'tools/matic-js/start/configure.mdx';
const CALLER = 'internal/contract-caller.ts';
const PRECEDENCE =
  'const chainId = options.chainId ?? this.pinnedChainId ?? (await this.getChainId());';
const SWAPPED =
  'const chainId = this.pinnedChainId ?? options.chainId ?? (await this.getChainId());';

const factSources = sourceFiles().filter(isFactSource);
const realFacts = (): Fact[] => testFacts({ readSource, sourceFiles: factSources });

describe('chain-id sentences', () => {
  it('fails a sentence about a chain id that no rule accepts', () => {
    const sentences = [
      "When omitted, the network's own chain id is used.",
      'The client never reads the IDs from the RPC.'
    ];
    const result = checkChainIdSentences({
      facts: realFacts(),
      pages: sentences.map((text, i) => ({ file: PAGE.replace('.mdx', String(i) + '.mdx'), text }))
    });
    const uncovered = result.failures.filter((f) => f.rule === 'chain-id-sentence-uncovered');
    expect(uncovered.map((f) => f.file)).deep.equal([
      PAGE.replace('.mdx', '0'),
      PAGE.replace('.mdx', '1')
    ]);
  });

  it('fails the precedence fact, and a sentence resting on it, when the source swaps the operands', () => {
    const original = readSource(CALLER);
    // The fixture is only a control while the source holds the line it swaps.
    expect(original).include(PRECEDENCE);
    const facts = testFacts({
      readSource: (file) =>
        file === CALLER ? original.replace(PRECEDENCE, SWAPPED) : readSource(file),
      sourceFiles: factSources
    });
    expect(facts.find((f) => f.name === 'precedence')).property('holds', false);
    const result = checkChainIdSentences({
      facts,
      pages: [{ file: PAGE, text: 'Chain id of the chain the write targets.' }]
    });
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal([
      'src chain-id-fact',
      'tools/matic-js/start/configure chain-id-fact'
    ]);
    expect(rulesOf(result.failures)).deep.equal(['chain-id-fact']);
  });
});
