// Undelegates from a validator, then claims the tokens once the withdrawal delay has passed.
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

// The validator you delegated to, found as in examples/staking-delegate.ts.
const validatorId = 1n;
const validator = staking.validatorShare(
  await staking.stakeManager.getValidatorContract({ validatorId })
);

const amount = 10n ** 18n; // 1 POL, in base units

// maxSharesToBurn is the most shares you accept burning: the transaction reverts if it
// would burn more. The contract burns amount × precision ÷ rate shares, so this accepts
// up to 1% more than expected.
const rate = await validator.getExchangeRate();
const precision = validatorId < 8n ? 100n : 10n ** 29n;
const expectedShares = (amount * precision) / rate;
const undelegation = await validator.undelegate({
  amount,
  maxSharesToBurn: (expectedShares * 101n) / 100n
});
console.log('undelegation sent:', undelegation.hash);
await undelegation.confirmed();

// The request is stored under your unbond nonce; the latest one is the request just made.
const nonce = await validator.getUnbondNonce({ user: account.address });
const unbond = await validator.getUnbondNew({ user: account.address, nonce });
console.log('shares burned:', unbond.shares, 'requested in epoch', unbond.withdrawEpoch);

// The claim succeeds once withdrawEpoch plus the withdrawal delay is no later than the
// current epoch.
const delay = await staking.stakeManager.getWithdrawalDelay();
const epoch = await staking.stakeManager.getCurrentEpoch();
if (unbond.withdrawEpoch + delay <= epoch) {
  const claim = await validator.claimUndelegated({ nonce });
  console.log('claim sent:', claim.hash);
  await claim.confirmed();
} else {
  console.log('claimable from epoch', unbond.withdrawEpoch + delay, 'now at', epoch);
}
