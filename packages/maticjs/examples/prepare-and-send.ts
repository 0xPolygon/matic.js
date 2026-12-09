// Advanced: builds the unsigned transactions of a deposit and sends them from your own wallet.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import type { PreparedTx } from '@polygonlabs/maticjs';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The client, created as in examples/client-viem.ts. The wallet client is kept apart so
// that this program can send what the SDK prepares.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);
const ethereumClient = createPublicClient({ chain: mainnet, transport: ethereum });
const ethereumWallet = createWalletClient({ account, chain: mainnet, transport: ethereum });
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({ public: ethereumClient, wallet: ethereumWallet }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: polygonPos })
  })
});

const token = pos.parent.erc20('0x<address of the token on Ethereum>');
const amount = 1_000_000n; // in the token's base units

// Each prepare method returns a PreparedTx: { to, data, value? }. Nothing is sent yet.
const calls: PreparedTx[] = [
  await token.prepareApprove(amount),
  await token.prepareDeposit(amount, account.address)
];

// A smart-contract wallet (a Safe, an account-abstraction bundler) takes the two calls as
// one batch. A plain wallet sends them one after the other, as here.
for (const call of calls) {
  const hash = await ethereumWallet.sendTransaction({
    to: call.to,
    data: call.data,
    value: call.value
  });
  console.log('sent:', hash);
  await ethereumClient.waitForTransactionReceipt({ hash });
}
