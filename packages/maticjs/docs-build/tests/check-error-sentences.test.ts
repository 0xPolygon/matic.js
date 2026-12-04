import { beforeAll, describe, expect, it } from 'vitest';

import type { ErrorTable } from '../maticjs/checks/error-table.ts';

import { checkErrorSentences } from '../maticjs/checks/error-sentences.ts';
import { buildErrorTable } from '../maticjs/checks/error-table.ts';
import { readSource, sourceFiles } from './source-fixtures.ts';

let table!: ErrorTable;

beforeAll(() => {
  const built = buildErrorTable({
    sourceFiles: sourceFiles().map((rel) => ({ rel, text: readSource(rel) }))
  });
  if (!built.ok) throw new Error(built.failure.message);
  table = built.table;
});

// A condition error that no function a reader calls throws unwrapped: every sentence that
// says a call gives it must show it as the cause.
const CONDITION = 'ProofApiNotSetError';
const SAYS_REJECTS = 'The call rejects with a ' + CONDITION + ' when no proof API is set.';

describe('error sentences', () => {
  it("fails a method description that names an operation error other than the method's wrapper", () => {
    const method = table.methods.find((m) => m.name === 'POSClient.getCheckpointStatus');
    expect(method).property('wrapper', 'BridgeStatusError');
    if (method === undefined) return;
    const result = checkErrorSentences({
      table: {
        ...table,
        methods: [{ ...method, doc: 'Rejects with a DepositError when the burn is not found.' }]
      },
      texts: []
    });
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal([
      'src/pos-client.ts operation-error-named'
    ]);
  });

  it('fails a page, a config page and an example comment that give a condition error without its cause', () => {
    expect(table.conditions.has(CONDITION)).equal(true);
    expect(table.unwrapped.has(CONDITION)).equal(false);
    const where = [
      'tools/matic-js/start/quick-start',
      'tools/matic-js/reference/PoS-bridge/interfaces/POSClientConfig',
      'examples/pos-withdraw.ts'
    ];
    const result = checkErrorSentences({
      table: { ...table, methods: [] },
      texts: [
        ...where.map((w) => ({ where: w, text: SAYS_REJECTS, hint: w })),
        // The accepted form: the condition shown as the cause of the operation error.
        {
          where: 'tools/matic-js/start/errors',
          text: 'The call rejects with a BridgeStatusError whose cause is a ' + CONDITION + '.',
          hint: 'tools/matic-js/start/errors'
        }
      ]
    });
    expect(result.failures.map((f) => f.file + ' ' + f.rule)).deep.equal(
      where.map((w) => w + ' condition-error-as-cause')
    );
  });
});
