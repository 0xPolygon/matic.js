/**
 * What an example gets for `viem/chains` on the devnet: viem's chains, with
 * `mainnet` and `polygon` being the devnet's L1 and L2. An example that builds
 * a wallet client for `mainnet` and sends directly with it then sends to the
 * devnet's chain id, which is the one its RPC serves.
 */
/* eslint-disable import-x/export -- the local export replaces the one `export *` re-exports, on purpose */
import { devnetChains } from '../adapters.ts';

export * from 'viem/chains';

const { l1, l2 } = devnetChains();

export const mainnet = l1;
export const polygon = l2;
