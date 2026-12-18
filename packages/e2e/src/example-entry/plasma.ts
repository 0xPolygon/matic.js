/**
 * What an example gets for `@polygonlabs/maticjs/plasma` on the devnet: the
 * built entry, with `PlasmaClient.init` given the devnet's Plasma addresses
 * and chain ids. See `vitest.e2e.config.ts`.
 */
/* eslint-disable import-x/export -- the local export replaces the one `export *` re-exports, on purpose */
import type { PlasmaClientConfig } from '@polygonlabs/maticjs/plasma';

import { PlasmaClient as SdkPlasmaClient } from '@polygonlabs/maticjs/plasma';

import { plasmaAddresses } from '../plasma-addresses.ts';
import { getTestEnv } from '../test-env.ts';

export * from '@polygonlabs/maticjs/plasma';

export const PlasmaClient = {
  async init(config: PlasmaClientConfig): Promise<SdkPlasmaClient> {
    const env = getTestEnv();
    return SdkPlasmaClient.init({
      ...config,
      addresses: await plasmaAddresses(),
      // Fixed addresses do not take the address index's options.
      addressIndexUrl: undefined,
      addressTTLMs: undefined,
      onAddressRefreshError: undefined,
      chainIds: { parent: env.E2E_L1_CHAIN_ID, child: env.E2E_L2_CHAIN_ID }
    });
  }
};
