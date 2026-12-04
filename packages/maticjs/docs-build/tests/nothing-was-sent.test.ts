import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readText } from '../lib/files.ts';
import {
  cases,
  countSendRequests,
  errorOf,
  extractPredicate,
  sendCountCases
} from '../maticjs/checks/nothing-was-sent.ts';
import { examplesDir } from '../paths.ts';

// The predicates are read from the examples as they are written, so these tests fail when an
// example's text changes in a way that makes its answer wrong.
const nothingWasSent = extractPredicate({
  source: readText(path.join(examplesDir, 'send-safely.ts')),
  name: 'nothingWasSent'
});
const refusedBeforeSending = extractPredicate({
  source: readText(path.join(examplesDir, 'catch-error.ts')),
  name: 'refusedBeforeSending'
});

describe('nothing was sent', () => {
  it.each(cases)(
    'nothingWasSent answers true only where nothing went out: $label',
    async (errorCase) => {
      const error = await errorOf(errorCase);
      expect(nothingWasSent(error)).equal(errorCase.expected.nothingWasSent);
    }
  );

  it.each(cases)(
    'refusedBeforeSending answers true only before a send: $label',
    async (errorCase) => {
      const error = await errorOf(errorCase);
      expect(refusedBeforeSending(error)).equal(errorCase.expected.refusedBeforeSending);
    }
  );

  it.each(sendCountCases)(
    'the wallet sees the expected number of send requests: $label',
    async ({ answers, expected }) => {
      expect(await countSendRequests(answers)).equal(expected);
    }
  );
});
