/**
 * What an example gets for `@polygonlabs/maticjs/staking` on the devnet: the
 * built entry, with `StakingClient.init` given the devnet's three staking
 * addresses.
 *
 * `StakingClient.init` has no chain-id option: it pins the network's L1 chain
 * id on every write, and the devnet's is different. The `parent` adapter is
 * therefore wrapped so every write, prepared write and gas estimate is made for
 * the devnet's L1 chain id, the way `custom-adapter.ts` wraps an adapter. The
 * tests' own staking calls pass `{ chainId }` per call instead (see
 * `stakingTxOptions` in `../adapters.ts`).
 */
/* eslint-disable import-x/export -- the local export replaces the one `export *` re-exports, on purpose */
import type { Adapter } from '@polygonlabs/maticjs';
import type { StakingClientConfig } from '@polygonlabs/maticjs/staking';

import { StakingClient as SdkStakingClient } from '@polygonlabs/maticjs/staking';

import { getTestEnv } from '../test-env.ts';

export * from '@polygonlabs/maticjs/staking';

function signedForChain({ adapter, chainId }: { adapter: Adapter; chainId: number }): Adapter {
  return {
    getChainId: () => adapter.getChainId(),
    read: (req) => adapter.read(req),
    write: (req) => adapter.write({ ...req, chainId }),
    prepareWrite: (req) => adapter.prepareWrite({ ...req, chainId }),
    estimateGas: (req) => adapter.estimateGas({ ...req, chainId }),
    getTransactionReceipt: (hash) => adapter.getTransactionReceipt(hash),
    keccak256: (data) => adapter.keccak256(data),
    request: <T>(method: string, params: readonly unknown[]) => adapter.request<T>(method, params)
  };
}

export const StakingClient = {
  init(config: StakingClientConfig): Promise<SdkStakingClient> {
    const env = getTestEnv();
    const { StakeManager, MaticToken, PolToken } = env.E2E_ADDRESSES_JSON.addresses;
    return SdkStakingClient.init({
      ...config,
      addresses: { StakeManager, MaticToken, PolToken },
      parent: signedForChain({ adapter: config.parent, chainId: env.E2E_L1_CHAIN_ID })
    });
  }
};
