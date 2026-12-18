// Sends a transaction with fee limits of your own, and reads at a chosen block.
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

const token = pos.parent.erc20('0x<address of the token on Ethereum>');

// The last argument of a method that sends is its TxOptions. Leave out what you do not
// need: the SDK estimates the gas limit and the viem client sets the fees and the nonce.
// A fixed gasLimit must cover the operation's real cost, which changes with network upgrades,
// so this call leaves it to the SDK's estimate.
const approval = await token.approve(1_000_000n, {
  maxFeePerGas: 60n * 10n ** 9n, // wei per gas: 60 gwei
  maxPriorityFeePerGas: 2n * 10n ** 9n // 2 gwei
});
console.log('approval sent:', approval.hash);
await approval.confirmed();

// A read uses only blockTag, the block it is made at.
const balance = await token.getBalance(account.address, { blockTag: 'finalized' });
console.log('balance at the last finalized block, in base units:', balance);
