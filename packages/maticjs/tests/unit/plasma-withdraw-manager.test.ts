import { describe, expect, it } from 'vitest';

import type {
  Adapter,
  Hex,
  PreparedTx,
  ReadRequest,
  Receipt,
  TxResult,
  WriteRequest
} from '../../src/adapter.ts';

import { ExitError, ExitGasLimitTooLowError, ExitQueueEmptyError } from '../../src/errors.ts';
import { noopLogger } from '../../src/logger.ts';
import {
  MAX_PROCESS_EXITS_GAS_LIMIT,
  PlasmaWithdrawManager,
  PRE_LOOP_GAS_ALLOWANCE,
  PROCESS_EXIT_GAS_LIMIT
} from '../../src/plasma/withdraw-manager.ts';

const MANAGER: Hex = '0x32Ac76FdbF38b50D584DD943daCDA4b07FdcBFC7';
const TOKEN_A: Hex = '0x8E1700577B7aE261753c67e1B93Fe60Dd3e205fa';
const TOKEN_B: Hex = '0x40cb9fd0ab94bd96a17614c0f94706a0f6080e5d';
const QUEUE_A: Hex = '0xAf95eD2163905569Caa28977F0b8a2210c1364c0';
const QUEUE_B: Hex = '0xbCDC7A2F051dF9EBbFEFd1Dd5F57EE9616555Ac8';
const ZERO: Hex = '0x0000000000000000000000000000000000000000';
const PARENT_CHAIN_ID = 11155111;
const ESTIMATE = 159_335n;
const FLOOR = PROCESS_EXIT_GAS_LIMIT + PRE_LOOP_GAS_ALLOWANCE;

const hex32 = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const txHash = (n: bigint): Hex => hex32(n);

const rejection = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
};

/** One parent chain behind one adapter; records everything that would hit the network. */
class ParentChain implements Adapter {
  readonly reads: ReadRequest[] = [];
  readonly writes: WriteRequest[] = [];
  readonly prepares: WriteRequest[] = [];
  readonly estimates: WriteRequest[] = [];
  readonly queueByToken = new Map<string, Hex>();
  readonly sizeByQueue = new Map<string, bigint>();
  estimate: bigint | Error = ESTIMATE;

  getChainId(): Promise<number> {
    return Promise.resolve(1);
  }

  read(req: ReadRequest): Promise<unknown> {
    this.reads.push(req);
    const [first] = req.args ?? [];
    switch (req.functionName) {
      case 'exitsQueues':
        return Promise.resolve(this.queueByToken.get(String(first).toLowerCase()) ?? ZERO);
      case 'currentSize':
        return Promise.resolve(this.sizeByQueue.get(req.address.toLowerCase()) ?? 0n);
      default:
        return Promise.reject(new Error(`unscripted read ${req.functionName}`));
    }
  }

  write(req: WriteRequest): Promise<TxResult> {
    this.writes.push(req);
    return Promise.resolve({
      hash: txHash(0xaan),
      confirmed: () => Promise.reject(new Error('n/a'))
    });
  }

  prepareWrite(req: WriteRequest): Promise<PreparedTx> {
    this.prepares.push(req);
    return Promise.resolve({ to: req.address, data: '0x' });
  }

  estimateGas(req: WriteRequest): Promise<bigint> {
    this.estimates.push(req);
    return this.estimate instanceof Error
      ? Promise.reject(this.estimate)
      : Promise.resolve(this.estimate);
  }

  getTransactionReceipt(): Promise<Receipt | null> {
    return Promise.resolve(null);
  }

  keccak256(): string {
    throw new Error('not used');
  }

  request<T>(method: string): Promise<T> {
    return Promise.reject(new Error(`unscripted ${method}`));
  }

  queue({ token, queue, size }: { token: Hex; queue: Hex; size: bigint }): void {
    this.queueByToken.set(token.toLowerCase(), queue);
    this.sizeByQueue.set(queue.toLowerCase(), size);
  }

  reads_(name: string): ReadRequest[] {
    return this.reads.filter((r) => r.functionName === name);
  }
}

const managerOn = (chain: ParentChain): PlasmaWithdrawManager =>
  new PlasmaWithdrawManager({
    adapter: chain,
    getWithdrawManagerAddress: () => Promise.resolve(MANAGER),
    logger: noopLogger,
    chainId: PARENT_CHAIN_ID
  });

describe('PlasmaWithdrawManager.processExits with nothing queued', () => {
  it('throws ExitQueueEmptyError naming the tokens and sends nothing', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 0n });
    const err = await rejection(() =>
      managerOn(chain).processExits({ tokens: [TOKEN_A, TOKEN_B] })
    );
    expect(err).instanceOf(ExitError);
    expect(ExitQueueEmptyError.find(err)?.info.tokens).deep.equals([TOKEN_A, TOKEN_B]);
    expect(chain.writes).lengthOf(0);
    expect(chain.estimates).lengthOf(0);
  });

  it('treats an empty token list as nothing to process', async () => {
    const chain = new ParentChain();
    const err = await rejection(() => managerOn(chain).processExits({ tokens: [] }));
    expect(ExitQueueEmptyError.find(err)?.info.tokens).deep.equals([]);
    expect(chain.writes).lengthOf(0);
  });

  it('throws before preparing too', async () => {
    const chain = new ParentChain();
    const err = await rejection(() => managerOn(chain).prepareProcessExits({ tokens: [TOKEN_A] }));
    expect(ExitQueueEmptyError.has(err)).equals(true);
    expect(chain.prepares).lengthOf(0);
  });

  it('processes when only one of several tokens has a queued exit', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_B, queue: QUEUE_B, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A, TOKEN_B] });
    expect(chain.writes).lengthOf(1);
  });
});

describe('PlasmaWithdrawManager.processExits default gas', () => {
  it.each([1n, 3n])('is 1100000 + (n - 1) * 350000 for n = %s', async (n) => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0])
      .property('gasLimit')
      .equals(1_100_000n + (n - 1n) * 350_000n);
  });

  it("does not take the node's estimate: it is the cheap run that pays nothing", async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    chain.estimate = 52_000n;
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.estimates).lengthOf(1);
    expect(chain.writes[0]).property('gasLimit').equals(1_100_000n);
  });

  it('counts the queued exits of every token named', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 2n });
    chain.queue({ token: TOKEN_B, queue: QUEUE_B, size: 3n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A, TOKEN_B] });
    expect(chain.writes[0])
      .property('gasLimit')
      .equals(1_100_000n + 4n * 350_000n);
  });

  it('is capped below the per-transaction gas limit at a large queue', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 500n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0]).property('gasLimit').equals(16_000_000n);
    expect(MAX_PROCESS_EXITS_GAS_LIMIT).equals(16_000_000n);
    expect(MAX_PROCESS_EXITS_GAS_LIMIT < 2n ** 24n).equals(true);
  });

  it('reaches the caller as the same object when estimateGas rejects', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const libraryError = new Error('execution reverted');
    chain.estimate = libraryError;
    const err = await rejection(() => managerOn(chain).processExits({ tokens: [TOKEN_A] }));
    expect(err).equals(libraryError);
    expect(chain.writes).lengthOf(0);
  });

  it('reaches the caller as the same object when a queue read rejects', async () => {
    const chain = new ParentChain();
    const libraryError = new Error('rpc down');
    chain.read = (): Promise<unknown> => Promise.reject(libraryError);
    const err = await rejection(() => managerOn(chain).processExits({ tokens: [TOKEN_A] }));
    expect(err).equals(libraryError);
  });
});

describe('PlasmaWithdrawManager.getProcessExitsGasLimit', () => {
  it.each([
    [1n, 1_100_000n],
    [3n, 1_800_000n],
    [500n, MAX_PROCESS_EXITS_GAS_LIMIT]
  ])('equals the limit the write sends for %s queued exits (%s)', async (size, expected) => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size });
    const manager = managerOn(chain);
    const limit = await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] });
    expect(limit).equals(expected);
    expect(chain.writes).lengthOf(0);
    expect(chain.prepares).lengthOf(0);
    await manager.processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0]).property('gasLimit').equals(limit);
  });

  it('equals the batch write limit, counting the exits of every token', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 2n });
    chain.queue({ token: TOKEN_B, queue: QUEUE_B, size: 3n });
    const manager = managerOn(chain);
    const limit = await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A, TOKEN_B] });
    expect(limit).equals(2_500_000n);
    await manager.processExits({ tokens: [TOKEN_A, TOKEN_B] });
    expect(chain.writes[0]).property('functionName').equals('processExitsBatch');
    expect(chain.writes[0]).property('gasLimit').equals(limit);
  });

  it('throws ExitQueueEmptyError as the write does, estimating nothing', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 0n });
    const err = await rejection(() =>
      managerOn(chain).getProcessExitsGasLimit({ tokens: [TOKEN_A, TOKEN_B] })
    );
    expect(err).instanceOf(ExitError);
    expect(err).nested.property('info.operation').equals('getProcessExitsGasLimit');
    expect(err).nested.property('info.mode').equals('read');
    expect(ExitQueueEmptyError.find(err)?.info.tokens).deep.equals([TOKEN_A, TOKEN_B]);
    expect(chain.estimates).lengthOf(0);
    expect(chain.writes).lengthOf(0);
  });

  it('throws on an empty token list too', async () => {
    const err = await rejection(() =>
      managerOn(new ParentChain()).getProcessExitsGasLimit({ tokens: [] })
    );
    expect(ExitQueueEmptyError.has(err)).equals(true);
  });

  it('rethrows an estimation failure and a queue read failure as the same object', async () => {
    const estimating = new ParentChain();
    estimating.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const estimateError = new Error('execution reverted');
    estimating.estimate = estimateError;
    expect(
      await rejection(() => managerOn(estimating).getProcessExitsGasLimit({ tokens: [TOKEN_A] }))
    ).equals(estimateError);

    const reading = new ParentChain();
    const readError = new Error('rpc down');
    reading.read = (): Promise<unknown> => Promise.reject(readError);
    expect(
      await rejection(() => managerOn(reading).getProcessExitsGasLimit({ tokens: [TOKEN_A] }))
    ).equals(readError);
  });

  it('does not read ON_FINALIZE_GAS_LIMIT: the default limit does not depend on it', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).getProcessExitsGasLimit({ tokens: [TOKEN_A] });
    expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);
  });
});

describe('PlasmaWithdrawManager.processExits caller gas limit', () => {
  it('rejects a limit one below PROCESS_EXIT_GAS_LIMIT + 100000 and sends nothing', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const err = await rejection(() =>
      managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR - 1n })
    );
    expect(err).instanceOf(ExitError);
    const low = ExitGasLimitTooLowError.find(err);
    expect(low?.info.gasLimit).equals(FLOOR - 1n);
    expect(low?.info.minimum).equals(900_000n);
    expect(chain.writes).lengthOf(0);
    expect(chain.estimates).lengthOf(0);
  });

  it('sends exactly the minimum untouched, without estimating', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR });
    expect(FLOOR).equals(900_000n);
    expect(chain.writes[0]).property('gasLimit').equals(900_000n);
    expect(chain.estimates).lengthOf(0);
  });

  it('sends the SDK one-exit default and a 900000 limit untouched', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const manager = managerOn(chain);
    await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 1_100_000n });
    await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 900_000n });
    expect(chain.writes[0]).property('gasLimit').equals(1_100_000n);
    expect(chain.writes[1]).property('gasLimit').equals(900_000n);
  });

  it('sends the default limit when none is given, whatever the floor is', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0]).property('gasLimit').equals(1_100_000n);
  });

  it('sends a limit above the cap untouched: the caller always wins above the floor', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: 20_000_000n });
    expect(chain.writes[0]).property('gasLimit').equals(20_000_000n);
  });

  it.each([600_000n, 847_000n])(
    'rejects a %s limit, which pays no exit after the upgrade',
    async (gasLimit) => {
      const chain = new ParentChain();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const err = await rejection(() =>
        managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit })
      );
      expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(900_000n);
      expect(chain.writes).lengthOf(0);
    }
  );

  it('reads no gas constant from the contract, with or without a limit', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const manager = managerOn(chain);
    await manager.processExits({ tokens: [TOKEN_A] });
    await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR });
    expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);
    expect(chain.writes).lengthOf(2);
  });

  it('applies the floor when preparing, and prepares a limit at the minimum', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const manager = managerOn(chain);
    const err = await rejection(() =>
      manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR - 1n })
    );
    expect(ExitGasLimitTooLowError.has(err)).equals(true);
    expect(chain.prepares).lengthOf(0);
    await manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR });
    expect(chain.prepares).lengthOf(1);
  });
});
