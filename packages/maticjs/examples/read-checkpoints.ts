// Reads how far Polygon has been checkpointed on Ethereum. Read-only: needs no
// wallet. Advanced: the status methods on the client and the token handles answer
// the usual questions.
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

// pos.rootChain is the checkpoint contract on Ethereum.
const lastCheckpointed = await pos.rootChain.getLastChildBlock();
console.log('last Polygon block covered by a checkpoint:', lastCheckpointed);
