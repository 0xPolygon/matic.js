// Advanced: gives the client the bridge contract addresses, and calls a bridge contract
// with its ABI. Read-only: needs no wallet.
import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import type { NetworkAddresses } from '@polygonlabs/maticjs';

import { POSClient } from '@polygonlabs/maticjs';
import { RootChainABI } from '@polygonlabs/maticjs/abi';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

const ethereumClient = createPublicClient({
  chain: mainnet,
  transport: http(process.env.ETHEREUM_RPC_URL)
});
const parent = viemAdapter({ public: ethereumClient });
const child = viemAdapter({
  public: createPublicClient({ chain: polygon, transport: http(process.env.POLYGON_RPC_URL) })
});

// A client downloads the address list from Polygon's address index when it starts.
const downloading = await POSClient.init({ network: 'mainnet', parent, child });
const addresses: NetworkAddresses = await downloading.getAddresses();

// A client given the list uses it as it is and downloads nothing. You keep the list
// current: store the one you read here, and read it again when the bridge is upgraded.
const pos = await POSClient.init({ network: 'mainnet', parent, child, addresses });
console.log('deposits go to', (await pos.getAddresses()).RootChainManager);

// A bridge contract the SDK does not wrap: call it with the ABI from the /abi entry.
const lastChildBlock = await ethereumClient.readContract({
  address: addresses.RootChain,
  abi: RootChainABI,
  functionName: 'getLastChildBlock'
});
console.log('last Polygon block in a checkpoint:', lastChildBlock);
