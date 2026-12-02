import { describe, expect, it } from 'vitest';

import type { Step } from '../lib/steps.ts';

import { runSteps } from '../lib/steps.ts';

describe('runSteps', () => {
  it('stops at the first failure', async () => {
    const ran: string[] = [];
    const step = ({ name, exitCode }: { name: string; exitCode: number }): Step => ({
      name,
      command: 'node ' + name + '.ts',
      run: async () => {
        ran.push(name);
        return { exitCode, signal: null };
      }
    });
    const result = await runSteps({
      steps: [
        step({ name: 'first', exitCode: 0 }),
        step({ name: 'second', exitCode: 3 }),
        step({ name: 'third', exitCode: 0 })
      ]
    });
    expect(ran).deep.equal(['first', 'second']);
    expect(result).deep.equal({
      ok: false,
      failure: { step: 'second', command: 'node second.ts', exitCode: 3, signal: null }
    });
  });

  it('reports success when every step exits 0', async () => {
    const result = await runSteps({
      steps: [
        { name: 'only', command: 'node only.ts', run: async () => ({ exitCode: 0, signal: null }) }
      ]
    });
    expect(result).deep.equal({ ok: true });
  });
});
