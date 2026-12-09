// Advanced: deposits several ERC-1155 token ids from Ethereum to Polygon in one transaction.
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

// The ERC-1155 contract on Ethereum, from the client. You supply the address.
const multiToken = pos.parent.erc1155('0x<address of the contract on Ethereum>');

// Let the bridge move your tokens of this contract, unless it already may.
if (!(await multiToken.isApprovedAll(account.address))) {
  const approval = await multiToken.approveAll();
  console.log('approval sent:', approval.hash);
  await approval.confirmed();
}

// amounts[i] is the amount of tokenIds[i]: this deposits 5 of id 1 and 3 of id 2.
const deposit = await multiToken.depositMany({
  tokenIds: [1n, 2n],
  amounts: [5n, 3n],
  userAddress: account.address
});
console.log('deposit sent:', deposit.hash);
await deposit.confirmed();
