// Builds a withdrawal proof and submits it to the bridge contract directly.
// Advanced: completeWithdraw on a token handle does both steps for you. Sends a
// transaction: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import { LogEventSignature, POSClient } from '@polygonlabs/maticjs';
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

// The hash of a mined burn transaction on Polygon that a checkpoint already covers:
// transactionHash of the receipt that startWithdraw(...).confirmed() resolved with.
const burnTxHash = process.env.BURN_TX_HASH;
if (burnTxHash === undefined) throw new Error('set BURN_TX_HASH');

// The event signature says which kind of token the burn withdrew.
const payload = await pos.buildExitPayload(burnTxHash, LogEventSignature.Erc20Transfer);
const exit = await pos.rootChainManager.exit(payload);
console.log('exit sent:', exit.hash);
const receipt = await exit.confirmed();
console.log('exit sent from', account.address, 'in transaction', receipt.transactionHash);
