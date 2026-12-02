// Reads a withdrawal's status from the client, which needs to be told what kind of
// token was burned. Advanced: getWithdrawExitStatus on a token handle needs no
// event signature. Read-only: needs no wallet.
import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import { LogEventSignature, POSClient } from '@polygonlabs/maticjs';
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

// The hash of a mined transaction on Polygon that burned an ERC-20 token:
// transactionHash of the receipt that startWithdraw(...).confirmed() resolved with.
const burnTxHash = process.env.BURN_TX_HASH;
if (burnTxHash === undefined) throw new Error('set BURN_TX_HASH');

// Erc20Transfer because the burn was of an ERC-20 token. For an NFT pass
// Erc721Transfer, and for an ERC-1155 token Erc1155Transfer.
const status = await pos.getWithdrawStatus(burnTxHash, LogEventSignature.Erc20Transfer);
console.log(status.exited ? 'withdrawal complete' : `withdrawal: ${status.reason}`);
