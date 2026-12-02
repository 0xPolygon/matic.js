import { describe, expect, it } from 'vitest';

import { hashMethods, makeChecker } from '../maticjs/checks/hash-origin.ts';
import { projectOf } from './source-fixtures.ts';

// The two status reads of POSClient, each taking the hash of a transaction.
const { checkProgram, checkProse } = makeChecker({
  methods: hashMethods({
    project: projectOf([
      {
        name: 'POSClient',
        methods: [
          {
            name: 'getCheckpointStatus',
            parameters: [{ name: 'txHash', type: 'string', description: 'The burn receipt.' }]
          },
          {
            name: 'getDepositStatus',
            parameters: [{ name: 'txHash', type: 'string', description: 'The deposit receipt.' }]
          }
        ]
      }
    ])
  })
});

const FILE = 'examples/pos-withdraw.ts';

describe('hash origin', () => {
  it('fails a program that passes the hash a write returned', () => {
    const result = checkProgram({
      code: [
        'const result = await token.startWithdraw(amount);',
        'const status = await client.getCheckpointStatus(result.hash);'
      ].join('\n'),
      file: FILE
    });
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal([FILE + ' hash-origin']);
  });

  it('fails prose that writes the call with the hash a write returned', () => {
    const result = checkProse({
      text: 'Later, call getDepositStatus(tx.hash) to see where the deposit is.',
      file: 'tools/matic-js/start/deposit.mdx'
    });
    expect(result.failures.map((f) => f.rule)).deep.equal(['hash-in-prose']);
  });

  it("accepts a program that passes the receipt's transactionHash", () => {
    const result = checkProgram({
      code: [
        'const result = await token.startWithdraw(amount);',
        'const receipt = await result.confirmed();',
        'const status = await client.getCheckpointStatus(receipt.transactionHash);'
      ].join('\n'),
      file: FILE
    });
    expect(result).deep.equal({ calls: 1, failures: [] });
  });
});
