// Runs the examples that only read, against the RPC endpoints in ETHEREUM_RPC_URL
// and POLYGON_RPC_URL. No example listed here creates a wallet or sends a
// transaction. The examples that send one run against a local devnet in packages/e2e;
// the few that tier cannot run are listed in NOT_RUN in
// packages/e2e/test/examples-staking.e2e.test.ts and compiled only.
import { describe, expect, it } from 'vitest';

describe('read-only examples', { timeout: 120_000 }, () => {
  it('log-error.ts runs offline', async () => {
    await import('./log-error.js');
  });

  it('log-error-safely.ts reads both chains and logs any failure', async () => {
    await import('./log-error-safely.js');
  });

  it('token-handles.ts reads through a handle on each chain', async () => {
    await import('./token-handles.js');
  });

  it('read-balances.ts reads both chains', async () => {
    await import('./read-balances.js');
  });

  it('read-checkpoints.ts reads the last checkpointed block', async () => {
    await import('./read-checkpoints.js');
  });

  it('plasma-exit-period.ts reads the waiting period', async () => {
    await import('./plasma-exit-period.js');
  });

  it('staking-read.ts reads the stake manager', async () => {
    await import('./staking-read.js');
  });

  it('deposit-status.ts reads the status of a deposit', async () => {
    // Any transaction that emitted StateSynced is a deposit; find a recent one.
    const { createPublicClient, http, parseAbiItem } = await import('viem');
    const { mainnet } = await import('viem/chains');
    const client = createPublicClient({
      chain: mainnet,
      transport: http(process.env.ETHEREUM_RPC_URL)
    });
    const head = await client.getBlockNumber();
    const logs = await client.getLogs({
      address: '0x28e4F3a7f651294B9564800b2D01f35189A5bFbE',
      event: parseAbiItem(
        'event StateSynced(uint256 indexed id, address indexed contractAddress, bytes data)'
      ),
      fromBlock: head - 120n,
      toBlock: head
    });
    const hash = logs.at(0)?.transactionHash;
    expect(hash, 'a recent deposit transaction').a('string');
    process.env.DEPOSIT_TX_HASH = hash;
    await import('./deposit-status.js');
  });

  it('the withdrawal status examples read the status of a burn', async () => {
    // Find a recent withdrawal: a transfer of WETH on Polygon to the zero address
    // is a burn.
    const { createPublicClient, http, parseAbiItem } = await import('viem');
    const { polygon } = await import('viem/chains');
    const client = createPublicClient({
      chain: polygon,
      transport: http(process.env.POLYGON_RPC_URL)
    });
    const head = await client.getBlockNumber();
    let hash: string | undefined;
    for (
      let toBlock = head - 3000n;
      hash === undefined && toBlock > head - 90_000n;
      toBlock -= 3000n
    ) {
      const logs = await client.getLogs({
        address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',
        event: parseAbiItem(
          'event Transfer(address indexed from, address indexed to, uint256 value)'
        ),
        args: { to: '0x0000000000000000000000000000000000000000' },
        fromBlock: toBlock - 2999n,
        toBlock
      });
      hash = logs.at(-1)?.transactionHash;
    }
    expect(hash, 'a recent burn transaction').a('string');
    process.env.BURN_TX_HASH = hash;
    await import('./checkpoint-status.js');
    await import('./withdraw-status.js');
    await import('./event-signature.js');
  });
});
