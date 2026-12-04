// Withdraws an ERC-20 token from Polygon to Ethereum, in one run.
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

// Step 1, on Polygon: burn the tokens.
const burn = await pos.child.erc20('0x<address of the token on Polygon>').startWithdraw(1_000_000n);
console.log('burn sent:', burn.hash);
// Every later step takes the burn's hash. Take it from the receipt, not from the result
// of the call: a transaction re-sent with a higher fee is mined under a new hash.
const burnTxHash = (await burn.confirmed()).transactionHash;
console.log('burned on Polygon in transaction', burnTxHash);

// Step 2: wait until the burn is covered by a checkpoint on Ethereum. 'pending' and
// 'not-checkpointed' mean keep waiting; 'not-exited' means it can be completed.
const token = pos.parent.erc20('0x<address of the token on Ethereum>');
let status = await token.getWithdrawExitStatus(burnTxHash);
while (!status.exited && status.reason !== 'not-exited') {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  status = await token.getWithdrawExitStatus(burnTxHash);
}

// Step 3, on Ethereum, once: complete the withdrawal. The tokens go to the account
// that burned.
if (!status.exited) {
  const exit = await token.completeWithdraw(burnTxHash);
  console.log('exit sent:', exit.hash);
  await exit.confirmed();
}
console.log('withdrawn');
