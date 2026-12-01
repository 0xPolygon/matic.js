import { describe, expect, it } from 'vitest';

import type { Hex } from '../../src/adapter.ts';
import type { PlasmaAddresses } from '../../src/plasma/addresses.ts';

import { noopLogger } from '../../src/logger.ts';
import { PlasmaClient } from '../../src/plasma/plasma-client.ts';
import { POSClient } from '../../src/pos-client.ts';
import { GasSwapper } from '../../src/pos/gas_swapper.ts';
import { StakingClient } from '../../src/staking/staking-client.ts';
import {
  ADDRESSES,
  RecordingAdapter,
  RequestLog,
  STAKING_ADDRESSES,
  USER,
  VALIDATOR_SHARE
} from './contract-call-harness.ts';

/**
 * SDK objects keep working when a consumer wraps them in a Proxy-based
 * reactivity system (Vue's `reactive()`, Pinia state). The package README
 * promises it under "Inspectable by design". An ECMAScript `#` field breaks the
 * promise: a method called through the proxy runs with the proxy as `this`, and
 * reading a `#` member off a proxy throws "Cannot read private member ... from
 * an object whose class did not declare it".
 *
 * The wrapper below does what Vue's does: `get` and `set` traps that forward
 * with `Reflect` and the proxy as the receiver, and a result that is a plain
 * or class-instance object is wrapped in turn. Only the chain boundary is
 * faked, by a recording adapter, so every call runs the real handle, caller and
 * decoder. A handle returned by a factory call (`erc20(token)`,
 * `validatorShare(address)`) is wrapped by the test, as a consumer does when it
 * stores the handle in reactive state.
 */

const proxies = new WeakMap<object, object>();

const isWrappable = (value: unknown): value is object =>
  typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';

const reactive = <T extends object>(target: T): T => {
  const existing = proxies.get(target);
  if (existing !== undefined) return existing as T;
  const proxy = new Proxy(target, {
    get(object, key, receiver): unknown {
      const value: unknown = Reflect.get(object, key, receiver);
      return isWrappable(value) ? reactive(value) : value;
    },
    set(object, key, value, receiver): boolean {
      return Reflect.set(object, key, value, receiver);
    }
  });
  proxies.set(target, proxy);
  return proxy;
};

const TOKEN: Hex = '0x00000000000000000000000000000000000000c1';
const WORD = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const recording = (side: 'parent' | 'child', log: RequestLog): RecordingAdapter =>
  new RecordingAdapter({
    side,
    log,
    answers: { minDeposit: 10n, exchangeRate: 11n }
  });

const PLASMA_ADDRESSES: PlasmaAddresses = {
  RootChain: '0x6666666666666666666666666666666666666666',
  DepositManager: '0x1111111111111111111111111111111111111111',
  WithdrawManager: '0x2222222222222222222222222222222222222222',
  PlasmaERC20Predicate: '0x3333333333333333333333333333333333333333',
  ExitNFT: '0x4444444444444444444444444444444444444444',
  MaticToken: '0x8888888888888888888888888888888888888888',
  PolToken: '0x9999999999999999999999999999999999999999'
};

describe('SDK instances called through a Proxy-based reactive wrapper', { timeout: 30_000 }, () => {
  const pos = async (): Promise<POSClient> => {
    const log = new RequestLog();
    return POSClient.init({
      network: 'mainnet',
      parent: recording('parent', log),
      child: recording('child', log),
      addresses: ADDRESSES
    });
  };

  it('reads an ERC-20 balance on the child and the parent', async () => {
    const client = await pos();
    const child = reactive(client.child.erc20(TOKEN));
    const parent = reactive(client.parent.erc20(TOKEN));

    expect(await child.getBalance(USER)).equals(100n);
    expect(await parent.getBalance(USER)).equals(100n);
  });

  it('reads through RootChainManager', async () => {
    const client = reactive(await pos());

    expect(await client.rootChainManager.isExitProcessed(WORD(1n))).equals(false);
    expect((await client.rootChainManager.prepareExit('0x')).to).equals(ADDRESSES.RootChainManager);
  });

  it('reads through RootChain', async () => {
    const client = reactive(await pos());

    expect(await client.rootChain.getLastChildBlock()).equals(1_000_000n);
  });

  it('prepares a deposit through the gas swapper', async () => {
    const log = new RequestLog();
    const swapper = reactive(
      new GasSwapper({
        adapter: recording('parent', log),
        getAddress: () => Promise.resolve(ADDRESSES.GasSwapper),
        logger: noopLogger
      })
    );

    const prepared = await swapper.prepareDepositWithGas(TOKEN, WORD(5n), USER, '0xabcdef');

    expect(prepared.to).equals(ADDRESSES.GasSwapper);
  });

  describe('staking', () => {
    const staking = async (): Promise<StakingClient> =>
      StakingClient.init({
        network: 'mainnet',
        parent: recording('parent', new RequestLog()),
        addresses: { ...STAKING_ADDRESSES, ...ADDRESSES }
      });

    it('reads through the stake manager', async () => {
      const client = reactive(await staking());

      expect(await client.stakeManager.getMinDeposit()).equals(10n);
    });

    it('reads through the POL token and a validator share', async () => {
      const client = reactive(await staking());

      const share = reactive(client.validatorShare(VALIDATOR_SHARE));

      expect(await client.pol.getBalance({ user: USER })).equals(100n);
      expect(await share.getExchangeRate()).equals(11n);
    });
  });

  it('reads a Plasma ERC-20 balance', async () => {
    const log = new RequestLog();
    const plasma = reactive(
      await PlasmaClient.init({
        network: 'mainnet',
        parent: recording('parent', log),
        child: recording('child', log),
        addresses: PLASMA_ADDRESSES
      })
    );

    const token = reactive(plasma.parent.erc20(TOKEN));

    expect(await token.getBalance(USER)).equals(100n);
  });
});
