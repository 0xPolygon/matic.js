// Deposits an ERC-20 token from Ethereum to Polygon and waits for it to arrive.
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

// The token on Ethereum, from the client. You supply the address.
const token = pos.parent.erc20('0x<address of the token on Ethereum>');
const amount = 1_000_000n; // in the token's base units

// The bridge moves the tokens for you, so it needs an allowance first.
if ((await token.getAllowance(account.address)) < amount) {
  const approval = await token.approve(amount);
  console.log('approval sent:', approval.hash);
  await approval.confirmed();
}

// The second argument is the address that receives the tokens on Polygon.
const deposit = await token.deposit(amount, account.address);
console.log('deposit sent:', deposit.hash);
// Take the hash from the receipt, not from the result of the call: a transaction
// re-sent with a higher fee is mined under a new hash.
const depositTxHash = (await deposit.confirmed()).transactionHash;

// The tokens arrive on Polygon later, without another transaction from you. Check once
// a minute, for up to an hour. 'delivery-failed' ends the wait: Polygon could not
// deliver the deposit, and examples/deposit-replay.ts retries the delivery.
let status = await pos.getDepositStatus(depositTxHash);
for (let checks = 0; checks < 60 && !status.deposited; checks += 1) {
  if (status.reason === 'delivery-failed') break;
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  status = await pos.getDepositStatus(depositTxHash);
}
console.log(depositTxHash, status.deposited ? 'arrived on Polygon' : status.reason);
