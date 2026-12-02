// Reads the waiting period of the Plasma bridge from its WithdrawManager contract.
// Advanced: getWithdrawStatus tells you when an exit can be paid out; this reads the
// setting behind that answer. Read-only: needs no wallet.
import { createPublicClient, http, parseAbi } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import { PlasmaClient } from '@polygonlabs/maticjs/plasma';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

const ethereum = createPublicClient({
  chain: mainnet,
  transport: http(process.env.ETHEREUM_RPC_URL)
});
const plasma = await PlasmaClient.init({
  network: 'mainnet',
  parent: viemAdapter({ public: ethereum }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: http(process.env.POLYGON_RPC_URL) })
  })
});

// The contract's address comes from the client; the value is read with viem.
const { WithdrawManager } = await plasma.getAddresses();
const halfExitPeriod = await ethereum.readContract({
  address: WithdrawManager,
  abi: parseAbi(['function HALF_EXIT_PERIOD() view returns (uint256)']),
  functionName: 'HALF_EXIT_PERIOD'
});
console.log('HALF_EXIT_PERIOD, in seconds:', halfExitPeriod);
