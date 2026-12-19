/**
 * The addresses a `PlasmaClient` needs on the devnet. Shared by the cycle
 * tests and by the example shim in `src/example-entry/plasma.ts`.
 */
import { createPublicClient, http } from 'viem';

import type { PlasmaAddresses } from '@polygonlabs/maticjs/plasma';

import { devnetChains, VIEM_POLLING_INTERVAL_MS } from './adapters.ts';
import { plasmaRegistryAbi } from './devnet-abis.ts';
import { getTestEnv } from './test-env.ts';

/**
 * The seven addresses a `PlasmaClient` needs, from the devnet env plus the
 * live ERC-20 predicate. The predicate is read from `Registry` with plain
 * viem, not taken from the address JSON: the registry is what the deposit
 * manager and the withdraw manager consult, so it cannot be stale.
 */
export async function plasmaAddresses(): Promise<PlasmaAddresses> {
  const { addresses } = getTestEnv().E2E_ADDRESSES_JSON;
  const PlasmaERC20Predicate = await createPublicClient({
    chain: devnetChains().l1,
    transport: http(),
    pollingInterval: VIEM_POLLING_INTERVAL_MS
  }).readContract({
    address: addresses.PlasmaRegistry,
    abi: plasmaRegistryAbi,
    functionName: 'erc20Predicate'
  });
  return {
    RootChain: addresses.RootChain,
    DepositManager: addresses.DepositManager,
    WithdrawManager: addresses.WithdrawManager,
    PlasmaERC20Predicate,
    ExitNFT: addresses.ExitNFT,
    MaticToken: addresses.MaticToken,
    PolToken: addresses.PolToken
  };
}
