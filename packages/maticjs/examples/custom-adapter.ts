// Advanced: wraps an adapter to log every read and write the SDK makes through it.
// Read-only: creating the client sends no transaction.
import { createPublicClient, http } from 'viem';
import { mainnet, polygon } from 'viem/chains';

import type { Adapter, ReadRequest, WriteRequest } from '@polygonlabs/maticjs';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

const base = viemAdapter({
  public: createPublicClient({ chain: mainnet, transport: http(process.env.ETHEREUM_RPC_URL) })
});

// An Adapter is the SDK's connection to one chain. This one forwards every call to the
// viem adapter and logs the reads and the writes first. The SDK builds the ReadRequest
// and the WriteRequest; the adapter only passes them on.
const logging: Adapter = {
  getChainId: () => base.getChainId(),
  read: (req: ReadRequest) => {
    console.log('read', req.functionName, 'on', req.address);
    return base.read(req);
  },
  write: (req: WriteRequest) => {
    console.log('write', req.functionName, 'on', req.address);
    return base.write(req);
  },
  prepareWrite: (req) => base.prepareWrite(req),
  estimateGas: (req) => base.estimateGas(req),
  getTransactionReceipt: (hash) => base.getTransactionReceipt(hash),
  keccak256: (data) => base.keccak256(data),
  request: <T>(method: string, params: readonly unknown[]) => base.request<T>(method, params)
};

const pos = await POSClient.init({
  network: 'mainnet',
  parent: logging,
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: http(process.env.POLYGON_RPC_URL) })
  })
});
// This read goes through the logging adapter, which prints the call.
const balance = await pos.parent
  .erc20('0x6B175474E89094C44Da98b954EedeAC495271d0F')
  .getBalance('0x0000000000000000000000000000000000001010');
console.log('balance, in base units:', balance);
