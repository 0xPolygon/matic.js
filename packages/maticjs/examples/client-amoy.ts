// Creates a read-only PoS bridge client for the test network: Sepolia and Polygon
// Amoy.
import { createPublicClient, http } from 'viem';
import { polygonAmoy, sepolia } from 'viem/chains';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// network 'amoy' pairs Sepolia (parent) with Polygon Amoy (child). Adapters without
// a wallet can read but not send.
const pos = await POSClient.init({
  network: 'amoy',
  parent: viemAdapter({
    public: createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygonAmoy, transport: http(process.env.AMOY_RPC_URL) })
  })
});

// The native-token contract on Polygon Amoy, read for one address.
const holder = '0x0000000000000000000000000000000000001010';
const balance = await pos.child
  .erc20('0x0000000000000000000000000000000000001010')
  .getBalance(holder);
console.log('balance on Polygon Amoy, in base units:', balance);
