// Runs a validator: stakes, adds to the stake and tops up the Heimdall fee.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import type { TxResult } from '@polygonlabs/maticjs';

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

const confirm = async ({ label, tx }: { label: string; tx: TxResult }): Promise<void> => {
  console.log(label, 'sent:', tx.hash);
  await tx.confirmed();
};

// stakeFor takes the stake and one Heimdall fee from your POL, and the top-up a second fee.
const stakeManager = staking.stakeManager;
const minDeposit = await stakeManager.getMinDeposit();
const heimdallFee = await stakeManager.getMinHeimdallFee();
await confirm({
  label: 'approval',
  tx: await staking.pol.approveStakeManager({ amount: minDeposit + 2n * heimdallFee })
});

// The signer's public key: 64 bytes, the uncompressed key without its leading 04 byte.
await confirm({
  label: 'stake',
  tx: await stakeManager.stakeFor({
    user: account.address,
    amount: minDeposit,
    heimdallFee,
    acceptDelegation: true,
    signerPubkey: process.env.SIGNER_PUBKEY as `0x${string}`
  })
});

// The stake manager assigns the validator id once the stake is mined. Then add the
// accrued rewards to the stake, and top up the Heimdall fee.
const validatorId = await stakeManager.getValidatorId({ user: account.address });
await confirm({
  label: 'restake',
  tx: await stakeManager.restake({ validatorId, amount: 0n, stakeRewards: true })
});
await confirm({
  label: 'heimdall fee',
  tx: await stakeManager.topUpHeimdallFee({ user: account.address, heimdallFee })
});
