/**
 * The example programs in `packages/maticjs/examples/` that move tokens across
 * the PoS bridge, run unchanged against the devnet (see `src/run-example.ts`).
 *
 * Each row runs one example as a program and then reads its effect on the chain
 * with plain viem, not from what the example printed: an example that prints
 * success and moves nothing fails here. The examples run one after another,
 * because they share one key and one process environment.
 */
import { isAddressEqual, isHash } from 'viem';
import { describe, expect, it } from 'vitest';

import { keyFor } from '../src/keys.ts';
import { runExample } from '../src/run-example.ts';
import { getTestEnv } from '../src/test-env.ts';
import { CYCLE_TIMEOUT_MS, erc20BalanceOf, readers } from './cycle.ts';

const KEY = { suite: 'examples', adapter: 'viem' } as const;

describe('examples: PoS bridge', { timeout: CYCLE_TIMEOUT_MS }, () => {
  it('erc20-deposit.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address });
    const l2Before = await erc20BalanceOf({
      client: l2,
      token: tokens.child.erc20,
      owner: address
    });

    const { logs } = await runExample({
      file: 'erc20-deposit.ts',
      key: KEY,
      fill: { 'address of the token on Ethereum': tokens.root.erc20 }
    });

    // The example's own line names the transaction; the chain says what it did.
    const sent = logs.find((line) => line.startsWith('deposit sent:'));
    const hash = sent?.slice('deposit sent:'.length).trim();
    if (hash === undefined || !isHash(hash)) {
      expect.fail(
        `the example printed no "deposit sent: <hash>" line; it printed: ${logs.join(' | ')}`
      );
    }
    const receipt = await l1.getTransactionReceipt({ hash });
    expect(receipt).property('status').equals('success');
    expect(isAddressEqual(receipt.from, address)).equals(true);

    expect(await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address })).equals(
      l1Before - 1_000_000n
    );
    expect(await erc20BalanceOf({ client: l2, token: tokens.child.erc20, owner: address })).equals(
      l2Before + 1_000_000n
    );
  });
});