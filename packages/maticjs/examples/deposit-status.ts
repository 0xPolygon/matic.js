// Reads the status of a deposit and says what each answer means. Read-only: needs
// no wallet.
import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// A client that only reads: its adapters have no wallet.
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: http(process.env.ETHEREUM_RPC_URL) })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: http(process.env.POLYGON_RPC_URL) })
  })
});

// The hash of the mined deposit transaction on Ethereum: transactionHash of the receipt
// that deposit(...).confirmed() resolved with.
const depositTxHash = process.env.DEPOSIT_TX_HASH;
if (depositTxHash === undefined) throw new Error('set DEPOSIT_TX_HASH');

const status = await pos.getDepositStatus(depositTxHash);
if (status.deposited) {
  console.log('the tokens are on Polygon');
} else if (status.reason === 'delivery-failed') {
  // Polygon received the deposit and could not deliver it.
  console.log('delivery failed for state id', status.stateId, 'to contract', status.receiver);
  console.log(
    status.replayable
      ? 'call pos.replayDeposit(depositTxHash) with a client that has a Polygon wallet'
      : 'this deposit cannot be replayed'
  );
} else if (status.reason === 'pending') {
  console.log('the deposit transaction is not in a block yet: check again');
} else {
  // 'not-synced'
  console.log('mined on Ethereum, not delivered to Polygon yet: check again');
}
