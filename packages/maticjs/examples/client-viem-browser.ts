// Creates a PoS bridge client in a browser, where the user's wallet extension signs, and
// sends one transaction with it.
// Sends a transaction: it needs a browser wallet with funds, so it is compiled and not run.
/// <reference lib="dom" />
import type { Chain, EIP1193Provider } from 'viem';

import {
  BaseError,
  createPublicClient,
  createWalletClient,
  custom,
  http,
  SwitchChainError
} from 'viem';
import { mainnet, polygon } from 'viem/chains';

import { POSClient } from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// A wallet extension puts its provider on window.ethereum. TypeScript does not know
// that property, so it is declared here.
declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}
const walletProvider = window.ethereum;
if (walletProvider === undefined) throw new Error('no wallet extension found');

// Ask the wallet for the user's address. The wallet shows its connect prompt here.
const wallet = createWalletClient({ transport: custom(walletProvider) });
const [account] = await wallet.requestAddresses();

// One adapter per chain. Reads go to your own RPC endpoints; both wallet clients use
// the one wallet.
const ethereum = createPublicClient({
  chain: mainnet,
  transport: http('https://<your Ethereum RPC URL>')
});
const parent = viemAdapter({
  public: ethereum,
  wallet: createWalletClient({ account, chain: mainnet, transport: custom(walletProvider) })
});
const child = viemAdapter({
  public: createPublicClient({ chain: polygon, transport: http('https://<your Polygon RPC URL>') }),
  wallet: createWalletClient({ account, chain: polygon, transport: custom(walletProvider) })
});
const pos = await POSClient.init({ network: 'mainnet', parent, child });

// The wallet is on one chain at a time. Switch it to the chain of each transaction
// first: a call sent while the wallet is on another chain sends nothing and
// rejects with its operation error, whose cause is UnsupportedNetworkError. A wallet that does not know the chain
// yet answers the switch with viem's SwitchChainError; add the chain, then switch.
async function useChain(chain: Chain): Promise<void> {
  try {
    await wallet.switchChain({ id: chain.id });
  } catch (err) {
    if (!(err instanceof BaseError && err.walk((e) => e instanceof SwitchChainError))) throw err;
    await wallet.addChain({ chain });
    await wallet.switchChain({ id: chain.id });
  }
}

// One transaction: the burn that starts a withdrawal, on Polygon. The wallet asks the
// user to confirm it.
await useChain(polygon);
const burn = await pos.child.erc20('0x<address of the token on Polygon>').startWithdraw(1_000_000n);
console.log('burn sent:', burn.hash);
// Every later step of the withdrawal takes the burn's hash. Take it from the receipt,
// not from the result of the call: if the user presses "speed up" in the wallet, the
// transaction that is mined has a new hash.
const burnTxHash = (await burn.confirmed()).transactionHash;
console.log('burned on Polygon in transaction', burnTxHash);
