// Gets a token handle for each chain and reads through it. Read-only: needs no
// wallet.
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

// The DAI token: its contract on Ethereum, and its contract on Polygon. You supply
// both addresses; the SDK does not look one up from the other.
const onEthereum = pos.parent.erc20('0x6B175474E89094C44Da98b954EedeAC495271d0F');
const onPolygon = pos.child.erc20('0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063');

// The account to read. Any address works for a read.
const owner = '0x0000000000000000000000000000000000001010';

// pos.parent handles approve, deposit and complete withdrawals. Reads work the same
// way.
const allowance = await onEthereum.getAllowance(owner);
// pos.child handles start withdrawals.
const balance = await onPolygon.getBalance(owner);
console.log({ allowance, balance }); // bigint, in the token's base units
