// Creates a Plasma bridge client with viem. Creating the client sends no
// transaction.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import { PlasmaClient } from '@polygonlabs/maticjs/plasma';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// One adapter per chain, as in examples/client-viem.ts.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);
const parent = viemAdapter({
  public: createPublicClient({ chain: mainnet, transport: ethereum }),
  wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
});
const child = viemAdapter({
  public: createPublicClient({ chain: polygon, transport: polygonPos }),
  wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
});

// The Plasma client takes the same two adapters as the PoS client.
const plasma = await PlasmaClient.init({ network: 'mainnet', parent, child });

// The client is ready: get a token handle from plasma.parent or plasma.child and
// call it.
const balance = await plasma.child
  .erc20('0x<address of the token on Polygon>')
  .getBalance(account.address);
console.log('balance on Polygon, in base units:', balance);
