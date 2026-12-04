import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import { POSClient, sanitiseError } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';
// Logs failed calls without the API key in your RPC URL. Read-only: sends no transaction.
// serializeError comes from @polygonlabs/verror 1.2.0 or later; install it beside this package.
import { serializeError } from '@polygonlabs/verror';

// sanitiseError replaces each token= query value with ***. serializeError then reduces every
// http(s) URL in a viem or ethers RPC request error to its origin, removing a key in the path.
function logFailure(what: string, err: unknown): void {
  console.error(what, JSON.stringify(serializeError(sanitiseError(err))));
}

const ethereum = createPublicClient({
  chain: mainnet,
  transport: http(process.env.ETHEREUM_RPC_URL)
});
const polygonPos = createPublicClient({
  chain: polygon,
  transport: http(process.env.POLYGON_RPC_URL)
});

// A call of your own: a viem error reaches you as viem threw it, with the full URL.
try {
  console.log('Ethereum block:', await ethereum.getBlockNumber());
} catch (err) {
  logFailure('reading the block number failed', err);
}

// A call through the SDK: it fails with an SDK error, or with the viem error itself when
// the node fails. The same function logs both.
try {
  const pos = await POSClient.init({
    network: 'mainnet',
    parent: viemAdapter({ public: ethereum }),
    child: viemAdapter({ public: polygonPos })
  });
  const pol = pos.parent.erc20('0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6');
  console.log('POL balance:', await pol.getBalance('0x0000000000000000000000000000000000001010'));
} catch (err) {
  logFailure('reading the POL balance failed', err);
}
