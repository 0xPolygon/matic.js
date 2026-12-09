// Passes your own logger to the client. Read-only: needs no wallet.
import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import type { Logger } from '@polygonlabs/maticjs';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// Any object with these five methods is a Logger. A pino logger fits as it is: pass it
// instead of this one. The fields come first and the message second.
const logger: Logger = {
  trace: () => {},
  debug: (fields, message) => console.debug(message ?? 'debug', fields), // each contract call
  info: (fields, message) => console.info(message ?? 'info', fields),
  warn: (fields, message) => console.warn(message ?? 'warn', fields), // a failure the SDK recovered from
  error: (fields, message) => console.error(message ?? 'error', fields)
};

const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: http(process.env.ETHEREUM_RPC_URL) })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: http(process.env.POLYGON_RPC_URL) })
  }),
  logger
});

// This read logs one debug line with the contract address, the method and its arguments.
const owner = '0x0000000000000000000000000000000000001010';
const balance = await pos.parent
  .erc20('0x6B175474E89094C44Da98b954EedeAC495271d0F')
  .getBalance(owner);
console.log('balance, in base units:', balance);
