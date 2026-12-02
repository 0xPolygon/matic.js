// Retries the delivery of a deposit that Polygon received and could not deliver.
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
const polygonClient = createPublicClient({ chain: polygon, transport: polygonPos });
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: ethereum }),
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  }),
  child: viemAdapter({
    public: polygonClient,
    wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
  })
});

// The hash of the mined deposit transaction on Ethereum: transactionHash of the receipt
// that deposit(...).confirmed() resolved with.
const depositTxHash = process.env.DEPOSIT_TX_HASH;
if (depositTxHash === undefined) throw new Error('set DEPOSIT_TX_HASH');

const status = await pos.getDepositStatus(depositTxHash);
if (status.deposited) {
  console.log('the tokens are on Polygon');
} else if (status.reason !== 'delivery-failed') {
  // 'pending' or 'not-synced': there is nothing to replay, and both resolve on their own.
  console.log('not arrived yet:', status.reason);
} else if (!status.replayable) {
  // The failed record Polygon holds is not this deposit's own. replayDeposit would send
  // nothing and reject with a DepositError whose cause is DepositNotReplayableError.
  console.log('this deposit cannot be replayed');
} else {
  // The replay is a transaction on Polygon, from the account of the child adapter.
  // A run that starts while the replay of an earlier run is pending would send a second
  // one. So nothing is sent while the node reports a pending transaction for the account.
  const address = account.address;
  const mined = await polygonClient.getTransactionCount({ address });
  if ((await polygonClient.getTransactionCount({ address, blockTag: 'pending' })) > mined) {
    throw new Error(
      'the account has a pending transaction on Polygon: run again when it is mined; if it never is, replace or cancel it'
    );
  }
  const replay = await pos.replayDeposit(depositTxHash);
  console.log('replay sent:', replay.hash);
  await replay.confirmed();
  // The status can lag behind the replay for a while: read it again later.
  console.log('replayed');
}
