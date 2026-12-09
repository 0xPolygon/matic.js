// Transfers ERC-1155 tokens to another address on Polygon.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The client, created as in examples/client-viem.ts.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: ethereum }),
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: polygonPos }),
    wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
  })
});

// The ERC-1155 contract on Polygon, from the client. You supply the address.
const multiToken = pos.child.erc1155('0x<address of the contract on Polygon>');

// Move 2 of token id 1 from your address to another. The recipient must be able to
// receive ERC-1155 tokens: a contract that cannot makes the transfer revert.
const transfer = await multiToken.transfer({
  tokenId: 1n,
  amount: 2n,
  from: account.address,
  to: '0x<address of the recipient>'
});
console.log('transfer sent:', transfer.hash);
await transfer.confirmed();
