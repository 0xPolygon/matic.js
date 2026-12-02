// Creates a staking client and reads staking state from Ethereum. Read-only: needs
// no wallet.
import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';

import { StakingClient } from '@polygonlabs/maticjs/staking';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The staking contracts are on Ethereum, so the client takes one adapter.
const staking = await StakingClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: http(process.env.ETHEREUM_RPC_URL) })
  })
});

// staking.stakeManager reads protocol values and looks up validators.
const epoch = await staking.stakeManager.getCurrentEpoch();
const totalStaked = await staking.stakeManager.getTotalStaked();
console.log({ epoch, totalStaked }); // bigint; totalStaked is in POL base units

// A validator, by its id, and the address of its share contract.
const validator = await staking.stakeManager.getValidator({ validatorId: 1n });
console.log('validator 1 share contract:', validator.contractAddress);
