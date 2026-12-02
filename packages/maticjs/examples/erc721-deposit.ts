// Deposits one NFT (ERC-721) from Ethereum to Polygon.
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

// The collection on Ethereum, from the client. You supply the address.
const collection = pos.parent.erc721('0x<address of the collection on Ethereum>');
const tokenId = 42n;

// Let the bridge move this token, unless it already may.
if (!(await collection.isApproved(tokenId))) {
  const approval = await collection.approve(tokenId);
  console.log('approval sent:', approval.hash);
  await approval.confirmed();
}

// The second argument is the address that receives the NFT on Polygon.
const deposit = await collection.deposit(tokenId, account.address);
console.log('deposit sent:', deposit.hash);
// Take the hash from the receipt, not from the result of the call: if the wallet
// re-sends the transaction with a higher fee (a "speed up"), the transaction that is
// mined has a new hash, and the first one is never mined.
const depositTxHash = (await deposit.confirmed()).transactionHash;
console.log('deposited in transaction', depositTxHash);

// The NFT arrives on Polygon later. Read pos.getDepositStatus(depositTxHash) to follow
// it, as examples/erc20-deposit.ts does.
