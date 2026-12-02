// Creates a PoS bridge client with ethers version 5. Creating the client sends no
// transaction.
import { providers, Wallet } from 'ethers';

import { POSClient } from '@polygonlabs/maticjs';
import { ethersV5Adapter } from '@polygonlabs/maticjs/ethers-v5';

// One provider per chain, and the key that signs. PRIVATE_KEY is a 0x-prefixed key;
// the two URLs are your RPC endpoints for Ethereum and Polygon.
const privateKey = process.env.PRIVATE_KEY;
if (privateKey === undefined) throw new Error('set PRIVATE_KEY');
const ethereum = new providers.JsonRpcProvider(process.env.ETHEREUM_RPC_URL);
const polygonPos = new providers.JsonRpcProvider(process.env.POLYGON_RPC_URL);

// One adapter per chain. `provider` reads; `signer` signs and sends.
const parent = ethersV5Adapter({ provider: ethereum, signer: new Wallet(privateKey, ethereum) });
const child = ethersV5Adapter({ provider: polygonPos, signer: new Wallet(privateKey, polygonPos) });

// parent is Ethereum, child is Polygon.
const pos = await POSClient.init({ network: 'mainnet', parent, child });

// The client is ready: get a token handle from pos.parent or pos.child and call it.
const holder = await new Wallet(privateKey).getAddress();
const balance = await pos.child.erc20('0x<address of the token on Polygon>').getBalance(holder);
console.log('balance on Polygon, in base units:', balance);
