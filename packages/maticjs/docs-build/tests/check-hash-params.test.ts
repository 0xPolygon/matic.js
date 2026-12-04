import { describe, expect, it } from 'vitest';

import { checkHashParams } from '../maticjs/checks/hash-params.ts';
import { projectOf } from './source-fixtures.ts';

const REQUIRED_FILE = 'maticjs/checks/origin-required.json';

// A reference with one method whose txHash parameter does not say which receipt it is.
const project = projectOf([
  {
    name: 'POSClient',
    methods: [
      {
        name: 'getCheckpointStatus',
        parameters: [
          { name: 'txHash', type: 'string', description: 'The hash of the burn transaction.' }
        ]
      }
    ]
  }
]);

describe('hash parameters', () => {
  it('fails a hash parameter whose description names no receipt', () => {
    const result = checkHashParams({ project, required: [], requiredFile: REQUIRED_FILE });
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal([
      'POSClient.getCheckpointStatus(txHash) hash-origin-receipt'
    ]);
  });

  it('fails an origin-required entry that names a parameter the reference does not have', () => {
    const result = checkHashParams({
      project: projectOf([]),
      required: [{ where: 'POSClient.getBlockProof(blockNumber)', mustName: 'receipt' }],
      requiredFile: REQUIRED_FILE
    });
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal([
      REQUIRED_FILE + ' origin-required-stale'
    ]);
  });
});
