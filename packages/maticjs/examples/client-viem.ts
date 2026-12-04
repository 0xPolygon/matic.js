// Creates a PoS bridge client with viem. Creating the client sends no transaction.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The account that signs, and one transport per chain. PRIVATE_KEY is a 0x-prefixed
// key; the two URLs are your RPC endpoints for Ethereum and Polygon.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);

// One adapter per chain. `public` reads; `wallet` signs and sends.
const parent = viemAdapter({
  public: createPublicClient({ chain: mainnet, transport: ethereum }),
  wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
});
const child = viemAdapter({
  public: createPublicClient({ chain: polygon, transport: polygonPos }),
  wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
});

// parent is Ethereum, child is Polygon.
const pos = await POSClient.init({ network: 'mainnet', parent, child });

// The client is ready: get a token handle from pos.parent or pos.child and call it.
const balance = await pos.child
  .erc20('0x<address of the token on Polygon>')
  .getBalance(account.address);
console.log('balance on Polygon, in base units:', balance);
