// Completes a withdrawal in a later run, from the saved hash of its burn.
// Sends a transaction: it needs a funded wallet, so it is compiled and not run.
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
const ethereumClient = createPublicClient({ chain: mainnet, transport: ethereum });
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: ethereumClient,
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: polygonPos }),
    wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
  })
});

// The hash of the mined burn transaction on Polygon: transactionHash of the receipt
// that startWithdraw(...).confirmed() resolved with.
const burnTxHash = process.env.BURN_TX_HASH;
if (burnTxHash === undefined) throw new Error('set BURN_TX_HASH');

const token = pos.parent.erc20('0x<address of the token on Ethereum>');
const status = await token.getWithdrawExitStatus(burnTxHash);
if (status.exited) {
  console.log('the withdrawal is complete');
} else if (status.reason !== 'not-exited') {
  // 'pending' or 'not-checkpointed': run again later.
  console.log('not yet:', status.reason);
} else {
  // A checkpoint covers the burn and no exit is mined. The status sees an exit only
  // once it is mined, so do not send a second exit for the same burn.
  // A run that starts while the exit of an earlier run is pending would send a second
  // one. So nothing is sent while the node reports a pending transaction for the account.
  const address = account.address;
  const mined = await ethereumClient.getTransactionCount({ address });
  if ((await ethereumClient.getTransactionCount({ address, blockTag: 'pending' })) > mined) {
    throw new Error(
      'the account has a pending transaction on Ethereum: run again when it is mined; if it never is, replace or cancel it'
    );
  }
  const exit = await token.completeWithdraw(burnTxHash);
  console.log('exit sent:', exit.hash);
  await exit.confirmed();
  console.log('withdrawn');
}
