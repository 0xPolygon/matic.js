import { beforeAll, describe, expect, it } from 'vitest';

import type { OptionPage } from '../maticjs/checks/option-families.ts';
import type { OptionsTable } from '../maticjs/checks/options-by-method.ts';

import { checkOptionSentences, readOptionPage } from '../maticjs/checks/option-sentences.ts';
import { buildOptionsTable } from '../maticjs/checks/options-by-method.ts';
import { packageRoot } from '../paths.ts';
import { mdxPage, optionsField, readSource } from './source-fixtures.ts';

// The table is read from the real src: ERC20.prepareApprove uses only value, ERC20.deposit
// hands its options to a write.
let table!: OptionsTable;

beforeAll(() => {
  table = buildOptionsTable({ packageRoot });
});

// The TxOptions page: the family rules are written for it, and the check fails without it.
const txOptionsPage = (intro: string): OptionPage =>
  readOptionPage({
    rel: 'matic-js/reference/PoS-bridge/interfaces/TxOptions.mdx',
    text: mdxPage({ title: 'TxOptions', body: intro }),
    readSnippet: () => ''
  });

// An ERC20 page that shows one method with the given options text.
const erc20Page = ({ method, text }: { method: string; text: string }): OptionPage =>
  readOptionPage({
    rel: 'matic-js/reference/PoS-bridge/interfaces/ERC20.mdx',
    text: mdxPage({
      title: 'ERC20',
      body: '## Methods\n\n### ' + method + '()\n\n' + optionsField({ method, text })
    }),
    readSnippet: () => ''
  });

const check = (pages: OptionPage[]) =>
  checkOptionSentences({ rows: table.rows, noOptions: table.noOptions, pages, readSource });

const ERC20 = 'tools/matic-js/reference/PoS-bridge/interfaces/ERC20';

describe('option sentences', () => {
  it('fails a prepare method whose options text says from and value are used', () => {
    const result = check([
      txOptionsPage(''),
      erc20Page({ method: 'prepareApprove', text: 'Overrides; only `from` and `value` are used.' })
    ]);
    expect(
      result.failures.filter((f) => f.rule === 'options-only-used').map((f) => f.file)
    ).deep.equal([ERC20]);
  });

  it('fails a write whose options text says only blockTag is used', () => {
    const result = check([
      txOptionsPage(''),
      erc20Page({ method: 'deposit', text: 'Overrides; only `blockTag` is used.' })
    ]);
    expect(
      result.failures.filter((f) => f.rule === 'options-only-used').map((f) => f.file)
    ).deep.equal([ERC20]);
  });

  it('fails a sentence of the TxOptions introduction that no rule covers', () => {
    const result = check([txOptionsPage('Each option here is weighed twice before a call.')]);
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal([
      'tools/matic-js/reference/PoS-bridge/interfaces/TxOptions options-uncovered'
    ]);
  });
});
