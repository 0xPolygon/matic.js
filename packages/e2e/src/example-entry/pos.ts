/**
 * What an example gets for `@polygonlabs/maticjs` on the devnet: the built
 * package, with `POSClient.init` given the devnet's contract addresses and
 * chain ids. The example's own call is otherwise untouched, and the example
 * still names `network: 'mainnet'`. See `vitest.e2e.config.ts`.
 */
/* eslint-disable import-x/export -- the local export replaces the one `export *` re-exports, on purpose */
import type { POSClientConfig } from '@polygonlabs/maticjs';

import { POSClient as SdkPOSClient } from '@polygonlabs/maticjs';

import { getTestEnv } from '../test-env.ts';

export * from '@polygonlabs/maticjs';

export const POSClient = {
  init(config: POSClientConfig): Promise<SdkPOSClient> {
    const env = getTestEnv();
    return SdkPOSClient.init({
      ...config,
      addresses: env.E2E_ADDRESSES_JSON.addresses,
      chainIds: { parent: env.E2E_L1_CHAIN_ID, child: env.E2E_L2_CHAIN_ID }
    });
  }
};
