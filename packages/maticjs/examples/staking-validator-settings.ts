// Changes a validator's commission rate and signer key. Send it from the wallet that owns the validator.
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

// The validator's id, from the stake manager.
const validatorId = await staking.stakeManager.getValidatorId({ user: account.address });

// The share of its delegators' rewards the validator keeps, as a whole percentage. The
// contract refuses a change made too soon after the last one.
const commission = await staking.stakeManager.updateCommissionRate({
  validatorId,
  commissionRate: 5n
});
console.log('commission change sent:', commission.hash);
await commission.confirmed();

// The new signer's public key: 64 bytes, the uncompressed key without its leading 04 byte.
// The contract refuses ('Not allowed') a change within signerUpdateLimit epochs of the last one.
const signer = await staking.stakeManager.updateSigner({
  validatorId,
  signerPubkey: process.env.NEW_SIGNER_PUBKEY as `0x${string}`
});
console.log('signer change sent:', signer.hash);
await signer.confirmed();
