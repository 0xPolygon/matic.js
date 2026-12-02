// Delegates POL to a validator.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import { StakingClient } from '@polygonlabs/maticjs/staking';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The staking contracts are on Ethereum, so the client takes one adapter, with a
// wallet.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const staking = await StakingClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: ethereum }),
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  })
});

const amount = 10n ** 18n; // 1 POL, in base units

// staking.pol is the POL token. Let the stake manager spend the amount, unless it
// already may.
if ((await staking.pol.getAllowanceForStakeManager({ owner: account.address })) < amount) {
  const approval = await staking.pol.approveStakeManager({ amount });
  console.log('approval sent:', approval.hash);
  await approval.confirmed();
}

// Look up the validator's share contract by validator id, then delegate through it.
const validatorId = 1n;
const shareAddress = await staking.stakeManager.getValidatorContract({ validatorId });
const validator = staking.validatorShare(shareAddress);

// A delegation buys shares at the validator's exchange rate: shares = amount ×
// precision ÷ rate. The precision is 10^29, or 100 for a validator whose id is
// below 8.
const rate = await validator.getExchangeRate();
const precision = validatorId < 8n ? 100n : 10n ** 29n;
const expectedShares = (amount * precision) / rate;

// minSharesToMint is the fewest shares you accept: the transaction reverts if you
// would get fewer. This accepts up to 1% fewer than expected. 0n would accept any
// number, which gives no protection if the rate moves before the transaction is
// mined.
const delegation = await validator.delegate({
  amount,
  minSharesToMint: (expectedShares * 99n) / 100n
});
console.log('delegation sent:', delegation.hash);
await delegation.confirmed();

const { stake } = await validator.getTotalStake({ user: account.address });
console.log('staked with the validator, in POL base units:', stake);
