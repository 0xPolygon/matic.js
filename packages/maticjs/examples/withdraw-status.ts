// Reads the status of a withdrawal and says what each answer means. Read-only:
// needs no wallet.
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

// Ask the handle of the burned token on Ethereum. This is WETH; use your token's
// address.
const token = pos.parent.erc20('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2');
const status = await token.getWithdrawExitStatus(burnTxHash);
if (status.exited) {
  console.log('the withdrawal is complete: the tokens are on Ethereum');
} else if (status.reason === 'pending') {
  console.log('the burn transaction is not in a block yet: check again');
} else if (status.reason === 'not-checkpointed') {
  console.log('burned, not covered by a checkpoint on Ethereum yet: check again');
} else {
  // 'not-exited': checkpointed and not yet completed.
  console.log('ready: call completeWithdraw(burnTxHash) on this handle with a wallet');
}
