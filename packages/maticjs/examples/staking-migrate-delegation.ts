// Moves delegated stake from one validator to another.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import { StakingClient } from '@polygonlabs/maticjs/staking';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The client, created as in examples/staking-delegate.ts.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const staking = await StakingClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: ethereum }),
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  })
});

// Both validators must exist, and the one you move to must have an id of 8 or higher.
// The stake moves in the same transaction: nothing is withdrawn or waited for.
const migration = await staking.stakeManager.migrateDelegation({
  fromValidatorId: 1n,
  toValidatorId: 8n,
  amount: 10n ** 18n // 1 POL, in base units
});
console.log('migration sent:', migration.hash);
await migration.confirmed();
