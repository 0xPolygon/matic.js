// Reads a token balance on each chain. Read-only: needs no wallet.
import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// A client that only reads: its adapters have no wallet.
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: http(process.env.ETHEREUM_RPC_URL) })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: http(process.env.POLYGON_RPC_URL) })
  })
});

// The POL token: its contract on Ethereum, and the native-token contract on
// Polygon.
const holder = '0x0000000000000000000000000000000000001010';
const onEthereum = await pos.parent
  .erc20('0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6')
  .getBalance(holder);
const onPolygon = await pos.child
  .erc20('0x0000000000000000000000000000000000001010')
  .getBalance(holder);
console.log({ onEthereum, onPolygon }); // bigint, in base units
