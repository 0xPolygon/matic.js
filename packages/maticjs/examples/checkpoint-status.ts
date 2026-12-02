// Reads whether a burn on Polygon is covered by a checkpoint on Ethereum yet.
// Read-only: needs no wallet.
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

// The hash of the mined burn transaction on Polygon: transactionHash of the receipt
// that startWithdraw(...).confirmed() resolved with.
const burnTxHash = process.env.BURN_TX_HASH;
if (burnTxHash === undefined) throw new Error('set BURN_TX_HASH');

const status = await pos.getCheckpointStatus(burnTxHash);
if (status.checkpointed) {
  console.log('checkpointed: completeWithdraw can be called for this burn');
} else if (status.reason === 'pending') {
  console.log('the burn transaction is not in a block yet: check again');
} else {
  // 'not-checkpointed'
  console.log('mined on Polygon, waiting for a checkpoint on Ethereum: check again');
}
