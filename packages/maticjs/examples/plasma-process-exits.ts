// Advanced: pays out the queued Plasma exits of a token that are ready.
// Sends a transaction: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import { PlasmaClient } from '@polygonlabs/maticjs/plasma';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// One adapter per chain, as in examples/client-viem.ts.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);
const plasma = await PlasmaClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: ethereum }),
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: polygonPos })
  })
});

// Name the tokens, by their addresses on Ethereum. The exits pay out in the order they
// were queued, and the gas limit grows with the number of exits in the queue.
// A burn of Polygon's native token is queued under the MATIC token on Ethereum, not POL.
const sent = await plasma.processExits({
  tokens: ['0x<address of the token on Ethereum>']
});
console.log('process exits sent:', sent.hash);
const { exits } = await sent.confirmed();
// A successful transaction can leave due exits queued when it runs short of gas.
// A stop is logged only by an upgraded contract; read getWithdrawStatus either way.
if (exits.stops.length > 0) {
  console.log(
    'stopped for gas; first exits left:',
    exits.stops.map((stop) => stop.exitId)
  );
} else {
  console.log('no gas stop logged; exits processed:', exits.processed.length);
}
