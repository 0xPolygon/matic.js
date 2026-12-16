import type { JsonRpcError, JsonRpcPayload, JsonRpcResult } from 'ethers';

import { JsonRpcApiProvider, Network } from 'ethers';
import { providers as v5providers } from 'ethers-v5';
import { createPublicClient, custom, toFunctionSelector } from 'viem';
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

import { ethersV5Adapter } from '../../src/adapters/ethers-v5.ts';
import { ethersV6Adapter } from '../../src/adapters/ethers-v6.ts';
import { viemAdapter } from '../../src/adapters/viem.ts';
import {
  ExitError,
  ExitGasLimitTooLowError,
  ExitQueueEmptyError,
  isMaticjsError
} from '../../src/errors.ts';
import { noopLogger } from '../../src/logger.ts';
import {
  MAX_PROCESS_EXITS_GAS_LIMIT,
  PlasmaWithdrawManager,
  PRE_LOOP_GAS_ALLOWANCE,
  PROCESS_EXIT_FIRST_EXIT_GAS,
  PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE
} from '../../src/plasma/withdraw-manager.ts';
import { recordingAdapter } from './library-errors.ts';

const MANAGER: Hex = '0x32Ac76FdbF38b50D584DD943daCDA4b07FdcBFC7';
const TOKEN_A: Hex = '0x8E1700577B7aE261753c67e1B93Fe60Dd3e205fa';
const TOKEN_B: Hex = '0x40cb9fd0ab94bd96a17614c0f94706a0f6080e5d';
const QUEUE_A: Hex = '0xAf95eD2163905569Caa28977F0b8a2210c1364c0';
const QUEUE_B: Hex = '0xbCDC7A2F051dF9EBbFEFd1Dd5F57EE9616555Ac8';
const ZERO: Hex = '0x0000000000000000000000000000000000000000';
const PARENT_CHAIN_ID = 11155111;
const ESTIMATE = 159_335n;
const ON_FINALIZE = 300_000n;
const FLOOR = ON_FINALIZE + PRE_LOOP_GAS_ALLOWANCE;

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

/**
 * What viem raises when a call returns empty data, which is how a deployment
 * without the constant answers. The real libraries are exercised below; this
 * stands in for it in the scripted chain.
 */
class AbsentConstantError extends Error {
  override readonly name = 'ContractFunctionZeroDataError';
}

/** One parent chain behind one adapter; records everything that would hit the network. */
class ParentChain implements Adapter {
  readonly reads: ReadRequest[] = [];
  readonly writes: WriteRequest[] = [];
  readonly prepares: WriteRequest[] = [];
  readonly estimates: WriteRequest[] = [];
  readonly queueByToken = new Map<string, Hex>();
  readonly sizeByQueue = new Map<string, bigint>();
  onFinalize: bigint | Error = ON_FINALIZE;
  /**
   * The contract's `PROCESS_EXIT_GAS_LIMIT`: a number, `'absent'` for a
   * deployment without it (the library's empty-return error), or an error.
   * It defaults to absent: the deployment before the upgrade.
   */
  processExitGate: bigint | 'absent' | Error = 'absent';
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
      case 'PROCESS_EXIT_GAS_LIMIT':
        if (this.processExitGate === 'absent') return Promise.reject(new AbsentConstantError());
        return this.processExitGate instanceof Error
          ? Promise.reject(this.processExitGate)
          : Promise.resolve(this.processExitGate);
      case 'ON_FINALIZE_GAS_LIMIT':
        return this.onFinalize instanceof Error
          ? Promise.reject(this.onFinalize)
          : Promise.resolve(this.onFinalize);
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
  it.each([1n, 3n])('is estimate + n * 350000 for n = %s', async (n) => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0])
      .property('gasLimit')
      .equals(ESTIMATE + n * 350_000n);
  });

  it('counts the queued exits of every token named', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 2n });
    chain.queue({ token: TOKEN_B, queue: QUEUE_B, size: 3n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A, TOKEN_B] });
    expect(chain.writes[0])
      .property('gasLimit')
      .equals(ESTIMATE + 5n * 350_000n);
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
    [1n, ESTIMATE + 350_000n],
    [3n, ESTIMATE + 3n * 350_000n],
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
    expect(limit).equals(ESTIMATE + 5n * 350_000n);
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
  it('rejects a limit one below ON_FINALIZE_GAS_LIMIT + 30000 and sends nothing', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const err = await rejection(() =>
      managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR - 1n })
    );
    expect(err).instanceOf(ExitError);
    const low = ExitGasLimitTooLowError.find(err);
    expect(low?.info.gasLimit).equals(FLOOR - 1n);
    expect(low?.info.minimum).equals(330_000n);
    expect(chain.writes).lengthOf(0);
    expect(chain.estimates).lengthOf(0);
  });

  it('sends exactly the minimum untouched, without estimating', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR });
    expect(FLOOR).equals(330_000n);
    expect(chain.writes[0]).property('gasLimit').equals(330_000n);
    expect(chain.estimates).lengthOf(0);
  });

  it('sends the SDK one-exit default and a 600000 limit untouched', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const manager = managerOn(chain);
    await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: ESTIMATE + 350_000n });
    await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 600_000n });
    expect(chain.writes[0]).property('gasLimit').equals(509_335n);
    expect(chain.writes[1]).property('gasLimit').equals(600_000n);
  });

  it('sends the default limit when none is given, whatever the floor is', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0]).property('gasLimit').equals(509_335n);
  });

  it('sends a limit above the cap untouched: the caller always wins above the floor', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: 20_000_000n });
    expect(chain.writes[0]).property('gasLimit').equals(20_000_000n);
  });

  it('uses the value the contract reports, not a hardcoded one', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    chain.onFinalize = 500_000n;
    const err = await rejection(() =>
      managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR })
    );
    expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(530_000n);
  });

  it('does not read the constant when no limit is given', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);
  });

  it('rethrows a failed read as the same object, caches nothing, and reads again on the next call', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    const libraryError = new Error('rpc down');
    chain.onFinalize = libraryError;
    const manager = managerOn(chain);

    const err = await rejection(() =>
      manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 329_999n })
    );
    expect(err).equals(libraryError);
    expect(chain.writes).lengthOf(0);
    const prepared = await rejection(() =>
      manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: 330_000n })
    );
    expect(prepared).equals(libraryError);
    expect(chain.prepares).lengthOf(0);

    chain.onFinalize = 400_000n;
    const next = await rejection(() =>
      manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 330_000n })
    );
    expect(ExitGasLimitTooLowError.find(next)?.info.minimum).equals(430_000n);
    expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(3);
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

// --- a contract that declares PROCESS_EXIT_GAS_LIMIT -----------------------------

const GATE = 800_000n;
const GATE_FLOOR = GATE + PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE;

/**
 * The default limit for `size` queued exits at gate `gate` and node estimate
 * `estimate`, written out from the formula: the larger of the gate-based and
 * the estimate-based value, capped at 16,000,000.
 */
const gateDefault = ({
  gate,
  size,
  estimate = ESTIMATE
}: {
  gate: bigint;
  size: bigint;
  estimate?: bigint;
}): bigint => {
  const gateBased = gate + 300_000n + (size - 1n) * 350_000n;
  const estimateBased = estimate + size * 350_000n;
  const sized = gateBased > estimateBased ? gateBased : estimateBased;
  return sized < 16_000_000n ? sized : 16_000_000n;
};

describe('PlasmaWithdrawManager with PROCESS_EXIT_GAS_LIMIT', () => {
  const upgraded = (gate: bigint = GATE): ParentChain => {
    const chain = new ParentChain();
    chain.processExitGate = gate;
    return chain;
  };

  it('pins the constants the floor and the default are built from', () => {
    expect(PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE).equals(50_000n);
    expect(PROCESS_EXIT_FIRST_EXIT_GAS).equals(300_000n);
    expect(PRE_LOOP_GAS_ALLOWANCE).equals(30_000n);
    expect(GATE_FLOOR).equals(850_000n);
  });

  describe('default gas', () => {
    it.each([
      [1n, 1_100_000n],
      [2n, 1_450_000n],
      [3n, 1_800_000n]
    ])(
      'is 1.1M plus 350000 per exit after the first at an 800000 gate: %s exits -> %s',
      async (n, expected) => {
        const chain = upgraded();
        chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: n });
        await managerOn(chain).processExits({ tokens: [TOKEN_A] });
        expect(chain.writes[0]).property('gasLimit').equals(expected);
        expect(gateDefault({ gate: GATE, size: n })).equals(expected);
      }
    );

    it.each([500_000n, 800_000n, 1_200_000n, 3_000_000n])(
      'follows the gate the contract declares: %s',
      async (gate) => {
        const chain = upgraded(gate);
        chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
        const manager = managerOn(chain);
        expect(await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })).equals(
          gate + 300_000n
        );
        await manager.processExits({ tokens: [TOKEN_A] });
        expect(chain.writes[0])
          .property('gasLimit')
          .equals(gate + 300_000n);
      }
    );

    it('counts the queued exits of every token named', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 2n });
      chain.queue({ token: TOKEN_B, queue: QUEUE_B, size: 3n });
      await managerOn(chain).processExits({ tokens: [TOKEN_A, TOKEN_B] });
      expect(chain.writes[0]).property('functionName').equals('processExitsBatch');
      expect(chain.writes[0])
        .property('gasLimit')
        .equals(gateDefault({ gate: GATE, size: 5n }));
    });

    it('is the gate-based value while the node estimate is the smaller term', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      chain.estimate = 50_000n;
      await managerOn(chain).processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[0]).property('gasLimit').equals(1_100_000n);
    });

    it('is the estimate plus 350000 per queued exit when that exceeds the gate-based value', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 2n });
      chain.estimate = 2_000_000n;
      const manager = managerOn(chain);
      expect(await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })).equals(2_700_000n);
      await manager.processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[0]).property('gasLimit').equals(2_700_000n);
    });

    it.each([
      // gate, size, estimate -> max(gate + 300000 + (size - 1) * 350000, estimate + size * 350000)
      [0n, 1n, ESTIMATE],
      [0n, 3n, ESTIMATE],
      [1n, 1n, ESTIMATE],
      [100_000n, 2n, ESTIMATE],
      [100_000n, 1n, 1_000_000n],
      [GATE, 1n, 2_000_000n],
      [GATE, 4n, ESTIMATE]
    ])(
      'is max(gate-based, estimate + queue x 350000): gate %s, %s exits, estimate %s',
      async (gate, size, estimate) => {
        const chain = upgraded(gate);
        chain.queue({ token: TOKEN_A, queue: QUEUE_A, size });
        chain.estimate = estimate;
        const expected = gateDefault({ gate, size, estimate });
        const manager = managerOn(chain);
        expect(await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })).equals(expected);
        await manager.processExits({ tokens: [TOKEN_A] });
        expect(chain.writes[0]).property('gasLimit').equals(expected);
      }
    );

    it('does not leave the default below the estimate-based value when the gate is 0', async () => {
      const chain = upgraded(0n);
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      await managerOn(chain).processExits({ tokens: [TOKEN_A] });
      // The gate-based value alone would be 300000.
      expect(chain.writes[0])
        .property('gasLimit')
        .equals(ESTIMATE + 350_000n);
    });

    it('is capped at the 16M limit for a long queue', async () => {
      const long = upgraded();
      long.queue({ token: TOKEN_A, queue: QUEUE_A, size: 500n });
      await managerOn(long).processExits({ tokens: [TOKEN_A] });
      expect(long.writes[0]).property('gasLimit').equals(MAX_PROCESS_EXITS_GAS_LIMIT);
    });

    it('sends the 16M cap when the gate leaves it exactly at the floor (gate 15,950,000)', async () => {
      const chain = upgraded(15_950_000n);
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const manager = managerOn(chain);
      expect(await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })).equals(16_000_000n);
      await manager.processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[0]).property('gasLimit').equals(16_000_000n);
      // The very limit the SDK sends is one it accepts when a caller passes it.
      await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 16_000_000n });
      expect(chain.writes[1]).property('gasLimit').equals(16_000_000n);
    });

    it.each([15_950_001n, 20_000_000n])(
      'refuses to send or recommend the capped default when it is below the floor (gate %s), reading the gate once',
      async (gate) => {
        const chain = upgraded(gate);
        chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
        const manager = managerOn(chain);
        const minimum = gate + 50_000n;

        const sent = await rejection(() => manager.processExits({ tokens: [TOKEN_A] }));
        expect(sent).instanceOf(ExitError);
        const low = ExitGasLimitTooLowError.find(sent);
        expect(low?.info.gasLimit).equals(16_000_000n);
        expect(low?.info.minimum).equals(minimum);
        expect(chain.reads_('PROCESS_EXIT_GAS_LIMIT')).lengthOf(1);
        expect(chain.writes).lengthOf(0);
        expect(chain.estimates).lengthOf(0);

        const recommended = await rejection(() =>
          manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })
        );
        expect(ExitGasLimitTooLowError.find(recommended)?.info.minimum).equals(minimum);
        expect(chain.reads_('PROCESS_EXIT_GAS_LIMIT')).lengthOf(2);
        expect(chain.writes).lengthOf(0);
        expect(chain.estimates).lengthOf(0);

        // The explicit path refuses the same limit, so the two now agree.
        const explicit = await rejection(() =>
          manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 16_000_000n })
        );
        expect(ExitGasLimitTooLowError.find(explicit)?.info.minimum).equals(minimum);
        expect(chain.writes).lengthOf(0);
      }
    );

    it('leaves the legacy contract alone: the capped default there is still sent', async () => {
      const chain = new ParentChain();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 500n });
      await managerOn(chain).processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[0]).property('gasLimit').equals(MAX_PROCESS_EXITS_GAS_LIMIT);
    });

    it('still estimates first, so a reverting call fails before anything is sent, with the same error object', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const libraryError = new Error('execution reverted');
      chain.estimate = libraryError;
      expect(await rejection(() => managerOn(chain).processExits({ tokens: [TOKEN_A] }))).equals(
        libraryError
      );
      expect(
        await rejection(() => managerOn(chain).getProcessExitsGasLimit({ tokens: [TOKEN_A] }))
      ).equals(libraryError);
      expect(chain.writes).lengthOf(0);
    });

    it('getProcessExitsGasLimit equals the limit the write sends', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 3n });
      const manager = managerOn(chain);
      const limit = await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] });
      expect(limit).equals(1_800_000n);
      expect(chain.writes).lengthOf(0);
      await manager.processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[0]).property('gasLimit').equals(limit);
    });
  });

  describe('caller gas limit', () => {
    it('refuses a limit one below the gate plus 50000 and sends nothing', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const err = await rejection(() =>
        managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: GATE_FLOOR - 1n })
      );
      expect(err).instanceOf(ExitError);
      const low = ExitGasLimitTooLowError.find(err);
      expect(low?.info.gasLimit).equals(849_999n);
      expect(low?.info.minimum).equals(850_000n);
      expect(chain.writes).lengthOf(0);
      expect(chain.estimates).lengthOf(0);
    });

    it('sends exactly the minimum untouched, without estimating', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: GATE_FLOOR });
      expect(chain.writes[0]).property('gasLimit').equals(850_000n);
      expect(chain.estimates).lengthOf(0);
    });

    it('accepts a limit below 1.1M, so a limit above the minimum goes as given', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: 1_000_000n });
      await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: 20_000_000n });
      expect(chain.writes[0]).property('gasLimit').equals(1_000_000n);
      expect(chain.writes[1]).property('gasLimit').equals(20_000_000n);
    });

    it.each([
      [500_000n, 550_000n],
      [1_200_000n, 1_250_000n]
    ])(
      'derives the minimum from the gate the contract declares: gate %s -> minimum %s',
      async (gate, minimum) => {
        const chain = upgraded(gate);
        chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
        const err = await rejection(() =>
          managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: minimum - 1n })
        );
        expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(minimum);
        await managerOn(chain).processExits({ tokens: [TOKEN_A] }, { gasLimit: minimum });
        expect(chain.writes[0]).property('gasLimit').equals(minimum);
      }
    );

    it('does not read ON_FINALIZE_GAS_LIMIT when the contract has the new gate', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      chain.onFinalize = new Error('would fail');
      const manager = managerOn(chain);
      await manager.processExits({ tokens: [TOKEN_A] });
      await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: GATE_FLOOR });
      await manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: GATE_FLOOR });
      expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);
    });

    it('applies the floor when preparing, and prepares a limit at the minimum', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const manager = managerOn(chain);
      const err = await rejection(() =>
        manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: GATE_FLOOR - 1n })
      );
      expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(850_000n);
      expect(chain.prepares).lengthOf(0);
      await manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: GATE_FLOOR });
      expect(chain.prepares).lengthOf(1);
    });

    it('reads nothing to prepare without a limit, since a prepared call carries no gas', async () => {
      const chain = upgraded();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      await managerOn(chain).prepareProcessExits({ tokens: [TOKEN_A] });
      expect(chain.reads_('PROCESS_EXIT_GAS_LIMIT')).lengthOf(0);
      expect(chain.prepares).lengthOf(1);
    });
  });

  describe('failures on the gate read', () => {
    it('rethrows an RPC failure as the same object on every path, never reading the old constant or guessing', async () => {
      const chain = new ParentChain();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const libraryError = new Error('rpc down');
      chain.processExitGate = libraryError;
      const manager = managerOn(chain);
      expect(await rejection(() => manager.processExits({ tokens: [TOKEN_A] }))).equals(
        libraryError
      );
      expect(
        await rejection(() => manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: 850_000n }))
      ).equals(libraryError);
      expect(
        await rejection(() =>
          manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit: 850_000n })
        )
      ).equals(libraryError);
      expect(await rejection(() => manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] }))).equals(
        libraryError
      );
      expect(chain.writes).lengthOf(0);
      expect(chain.prepares).lengthOf(0);
      expect(chain.estimates).lengthOf(0);
      expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);
    });

    it('does not take an error that merely looks like a revert for a missing constant', async () => {
      const chain = new ParentChain();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const lookalike = Object.assign(new Error('execution reverted: rate limited'), {
        code: -32005
      });
      chain.processExitGate = lookalike;
      expect(await rejection(() => managerOn(chain).processExits({ tokens: [TOKEN_A] }))).equals(
        lookalike
      );
      expect(chain.writes).lengthOf(0);
    });
  });

  describe('a proxy upgrade between calls', () => {
    it('keeps no memory of an absent constant: the next call reads the new gate', async () => {
      const chain = new ParentChain();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      const manager = managerOn(chain);

      // Before the upgrade: old estimate-based default and old floor.
      await manager.processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[0])
        .property('gasLimit')
        .equals(ESTIMATE + 350_000n);
      const before = await rejection(() =>
        manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR - 1n })
      );
      expect(ExitGasLimitTooLowError.find(before)?.info.minimum).equals(FLOOR);

      // The same instance, the proxy now upgraded.
      chain.processExitGate = GATE;
      await manager.processExits({ tokens: [TOKEN_A] });
      expect(chain.writes[1]).property('gasLimit').equals(1_100_000n);
      const after = await rejection(() =>
        manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR })
      );
      expect(ExitGasLimitTooLowError.find(after)?.info.minimum).equals(850_000n);
    });

    it('follows a changed gate on the next call too', async () => {
      const chain = new ParentChain();
      chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
      chain.processExitGate = GATE;
      const manager = managerOn(chain);
      expect(await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })).equals(1_100_000n);
      chain.processExitGate = 1_000_000n;
      expect(await manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] })).equals(1_300_000n);
    });
  });
});

describe('PlasmaWithdrawManager on the contract before the upgrade', () => {
  it('keeps the estimate-based default and the ON_FINALIZE floor, reading the new gate once per call', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 2n });
    const manager = managerOn(chain);
    await manager.processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0])
      .property('gasLimit')
      .equals(ESTIMATE + 2n * 350_000n);
    expect(chain.reads_('PROCESS_EXIT_GAS_LIMIT')).lengthOf(1);
    expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);

    const err = await rejection(() =>
      manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR - 1n })
    );
    expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(330_000n);
    await manager.processExits({ tokens: [TOKEN_A] }, { gasLimit: FLOOR });
    expect(chain.writes[1]).property('gasLimit').equals(330_000n);
  });

  it('treats empty return data from the new getter as no gate', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    chain.processExitGate = Object.assign(new Error('returned no data'), {
      name: 'AbiDecodingZeroDataError'
    });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0]).property('gasLimit').equals(509_335n);
  });

  it('treats a revert of the new getter reported by the node as no gate', async () => {
    const chain = new ParentChain();
    chain.queue({ token: TOKEN_A, queue: QUEUE_A, size: 1n });
    chain.processExitGate = Object.assign(new Error('execution reverted'), {
      name: 'ContractFunctionRevertedError',
      cause: Object.assign(new Error('execution reverted'), { code: 3 })
    });
    await managerOn(chain).processExits({ tokens: [TOKEN_A] });
    expect(chain.writes[0]).property('gasLimit').equals(509_335n);
    expect(chain.reads_('ON_FINALIZE_GAS_LIMIT')).lengthOf(0);
  });
});

// --- ON_FINALIZE_GAS_LIMIT fallback, on the real libraries ----------------------
//
// Only the JSON-RPC transport is stubbed. Each library turns the node's answer
// into its own error shape, and the manager's classification of that shape is
// what is under test, so the stub must not stand in for the library.

/** What the stub node does for the `ON_FINALIZE_GAS_LIMIT` call. */
type ConstantAnswer =
  | { kind: 'value'; value: bigint }
  | { kind: 'return'; data: Hex }
  | { kind: 'rpc-error'; code: number; message: string; data?: Hex }
  | { kind: 'transport-failure' };

const word = (n: bigint): Hex => hex32(n);
const addressWord = (address: Hex): Hex => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

const SELECTOR_EXITS_QUEUES = toFunctionSelector('function exitsQueues(address)');
const SELECTOR_CURRENT_SIZE = toFunctionSelector('function currentSize()');
const SELECTOR_ON_FINALIZE = toFunctionSelector('function ON_FINALIZE_GAS_LIMIT()');
const SELECTOR_PROCESS_EXIT = toFunctionSelector('function PROCESS_EXIT_GAS_LIMIT()');

/** `Error(string)` revert data for `reason`. */
const revertData = (reason: string): Hex => {
  const bytes = new TextEncoder().encode(reason);
  const padded = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .padEnd(64, '0');
  return `0x08c379a0${word(32n).slice(2)}${word(BigInt(bytes.length)).slice(2)}${padded}`;
};

/**
 * A node with one queued exit for `TOKEN_A`, answering the two gas constants as
 * scripted. `gate` is `PROCESS_EXIT_GAS_LIMIT`, which the deployment before the
 * upgrade answers with empty data; `answer` is `ON_FINALIZE_GAS_LIMIT`.
 */
class StubNode {
  answer: ConstantAnswer = { kind: 'value', value: ON_FINALIZE };
  gate: ConstantAnswer = { kind: 'return', data: '0x' };
  /** One entry per `ON_FINALIZE_GAS_LIMIT` call that reached the node. */
  readonly constantReads: number[] = [];
  /** One entry per `PROCESS_EXIT_GAS_LIMIT` call that reached the node. */
  readonly gateReads: number[] = [];
  readonly transportError = new TypeError('fetch failed');

  /** The `eth_call` outcome: a result, or the JSON-RPC error body the node answers with. */
  call(data: string): { result: Hex } | { error: { code: number; message: string; data?: Hex } } {
    const selector = data.slice(0, 10);
    if (selector === SELECTOR_EXITS_QUEUES) return { result: addressWord(QUEUE_A) };
    if (selector === SELECTOR_CURRENT_SIZE) return { result: word(1n) };
    if (selector === SELECTOR_PROCESS_EXIT) {
      this.gateReads.push(this.gateReads.length);
      return this.respond(this.gate);
    }
    if (selector !== SELECTOR_ON_FINALIZE) {
      return { error: { code: -32601, message: `stub node: unexpected call ${selector}` } };
    }
    this.constantReads.push(this.constantReads.length);
    return this.respond(this.answer);
  }

  private respond(
    answer: ConstantAnswer
  ): { result: Hex } | { error: { code: number; message: string; data?: Hex } } {
    switch (answer.kind) {
      case 'value':
        return { result: word(answer.value) };
      case 'return':
        return { result: answer.data };
      case 'rpc-error':
        return {
          error: {
            code: answer.code,
            message: answer.message,
            ...(answer.data !== undefined ? { data: answer.data } : {})
          }
        };
      case 'transport-failure':
        throw this.transportError;
    }
  }
}

const callData = (params: unknown): string => {
  if (!Array.isArray(params)) return '';
  const first: unknown = params[0];
  const data: unknown =
    typeof first === 'object' && first !== null ? Reflect.get(first, 'data') : '';
  return typeof data === 'string' ? data : '';
};

/** A thrown node error, as an EIP-1193 / ethers v5 transport raises it. */
const thrownBy = (error: { code: number; message: string; data?: Hex }): Error =>
  Object.assign(new Error(error.message), error);

const nodeAnswer = (node: StubNode, method: string, params: unknown): unknown => {
  if (method === 'eth_chainId') return '0x1';
  if (method === 'net_version') return '1';
  if (method === 'eth_estimateGas') return `0x${ESTIMATE.toString(16)}`;
  if (method !== 'eth_call') throw new Error(`stub node: unexpected RPC ${method}`);
  const outcome = node.call(callData(params));
  if ('error' in outcome) throw thrownBy(outcome.error);
  return outcome.result;
};

class V5Provider extends v5providers.StaticJsonRpcProvider {
  private readonly node: StubNode;
  constructor(node: StubNode) {
    super('http://stub.invalid', { chainId: 1, name: 'stub' });
    this.node = node;
  }
  override async send(method: string, params: unknown[]): Promise<unknown> {
    return nodeAnswer(this.node, method, params);
  }
}

class V6Provider extends JsonRpcApiProvider {
  private readonly node: StubNode;
  constructor(node: StubNode) {
    super(Network.from(1), { staticNetwork: true, batchMaxCount: 1 });
    this.node = node;
  }
  override async _send(
    payload: JsonRpcPayload | JsonRpcPayload[]
  ): Promise<Array<JsonRpcResult | JsonRpcError>> {
    const batch = Array.isArray(payload) ? payload : [payload];
    return batch.map((p) => {
      try {
        return { id: p.id, result: nodeAnswer(this.node, p.method, p.params) };
      } catch (err) {
        // A JSON-RPC error body keeps its code and data; anything else is a
        // transport failure and leaves `_send` as it is.
        const code: unknown = err instanceof Error ? Reflect.get(err, 'code') : undefined;
        if (!(err instanceof Error) || typeof code !== 'number') throw err;
        const data: unknown = Reflect.get(err, 'data');
        return {
          id: p.id,
          error: { code, message: err.message, ...(typeof data === 'string' ? { data } : {}) }
        };
      }
    });
  }
}

const parentTransport = (node: StubNode) =>
  custom(
    {
      request: async ({ method, params }: { method: string; params?: unknown }) =>
        nodeAnswer(node, method, params)
    },
    // viem retries a failed call by default, which only slows the failure rows.
    { retryCount: 0 }
  );

const LIBRARIES: Array<[string, (node: StubNode) => Adapter]> = [
  [
    'viem',
    (node) => viemAdapter({ public: createPublicClient({ transport: parentTransport(node) }) })
  ],
  ['ethers v5', (node) => ethersV5Adapter({ provider: new V5Provider(node) })],
  ['ethers v6', (node) => ethersV6Adapter({ provider: new V6Provider(node) })]
];

/** The contract answered, but has no usable `ON_FINALIZE_GAS_LIMIT`. */
const ABSENT: Array<[string, ConstantAnswer]> = [
  ['an empty return', { kind: 'return', data: '0x' }],
  ['an undecodable return', { kind: 'return', data: '0x1234' }],
  [
    'a revert with data',
    { kind: 'rpc-error', code: 3, message: 'execution reverted: nope', data: revertData('nope') }
  ],
  ['a revert without data', { kind: 'rpc-error', code: 3, message: 'execution reverted' }]
];

/** Failures that never reached the contract, or that merely look like a revert. */
const NOT_AN_ANSWER: Array<[string, ConstantAnswer]> = [
  ['a transport failure', { kind: 'transport-failure' }],
  ['an internal RPC error', { kind: 'rpc-error', code: -32603, message: 'internal error' }],
  [
    // viem maps this to a ContractFunctionRevertedError and keeps the data, so
    // only the RPC code tells it from a revert.
    'an internal RPC error carrying hex data',
    { kind: 'rpc-error', code: -32603, message: 'internal error', data: revertData('proxy') }
  ],
  [
    'a rate limit whose text says execution reverted',
    { kind: 'rpc-error', code: -32005, message: 'execution reverted: rate limit exceeded' }
  ],
  ['a server error whose text says revert', { kind: 'rpc-error', code: -32000, message: 'revert' }]
];

describe.each(LIBRARIES)('ON_FINALIZE_GAS_LIMIT read on %s', (_library, build) => {
  const managerOver = (node: StubNode) => {
    const { adapter, thrown } = recordingAdapter(build(node));
    const manager = new PlasmaWithdrawManager({
      adapter,
      getWithdrawManagerAddress: () => Promise.resolve(MANAGER),
      logger: noopLogger,
      chainId: PARENT_CHAIN_ID
    });
    return { manager, thrown };
  };
  const prepareAt = (manager: PlasmaWithdrawManager, gasLimit: bigint): Promise<unknown> =>
    manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit });

  it('uses the constant the contract returns', async () => {
    const node = new StubNode();
    node.answer = { kind: 'value', value: 500_000n };
    const { manager } = managerOver(node);
    const err = await rejection(() => prepareAt(manager, FLOOR));
    expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(530_000n);
  });

  it.each(ABSENT)(
    'falls back to 300000 on %s, and reads the contract once',
    async (_name, answer) => {
      const node = new StubNode();
      node.answer = answer;
      const { manager } = managerOver(node);
      const err = await rejection(() => prepareAt(manager, 329_999n));
      expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(330_000n);
      // The fallback is cached: a library may retry a failed call inside one
      // read, so what is compared is the count before and after the next call.
      const readsAfterFirst = node.constantReads.length;
      expect(await prepareAt(manager, 330_000n))
        .property('to')
        .equals(MANAGER);
      expect(node.constantReads).lengthOf(readsAfterFirst);
    }
  );

  it.each(NOT_AN_ANSWER)(
    'rethrows %s as the very object the library threw, with no fallback and no cache',
    async (_name, answer) => {
      const node = new StubNode();
      node.answer = answer;
      const { manager, thrown } = managerOver(node);

      const err = await rejection(() => prepareAt(manager, 330_000n));

      // The consumer's error is what an adapter call rejected with: not
      // wrapped, not replaced, and no gas floor was guessed from it.
      expect(thrown).include(err);
      expect(isMaticjsError(err)).equals(false);
      expect(ExitGasLimitTooLowError.has(err)).equals(false);

      // The failure was not cached: the next call asks the contract again.
      const readsAfterFailure = node.constantReads.length;
      node.answer = { kind: 'value', value: 400_000n };
      const next = await rejection(() => prepareAt(manager, 330_000n));
      expect(ExitGasLimitTooLowError.find(next)?.info.minimum).equals(430_000n);
      expect(node.constantReads.length).greaterThan(readsAfterFailure);
    }
  );
});

// --- PROCESS_EXIT_GAS_LIMIT read, on the real libraries ---------------------------

describe.each(LIBRARIES)('PROCESS_EXIT_GAS_LIMIT read on %s', (_library, build) => {
  const managerOver = (node: StubNode) => {
    const { adapter, thrown } = recordingAdapter(build(node));
    const manager = new PlasmaWithdrawManager({
      adapter,
      getWithdrawManagerAddress: () => Promise.resolve(MANAGER),
      logger: noopLogger,
      chainId: PARENT_CHAIN_ID
    });
    return { manager, thrown };
  };
  const prepareAt = (manager: PlasmaWithdrawManager, gasLimit: bigint): Promise<unknown> =>
    manager.prepareProcessExits({ tokens: [TOKEN_A] }, { gasLimit });
  const defaultLimit = (manager: PlasmaWithdrawManager): Promise<bigint> =>
    manager.getProcessExitsGasLimit({ tokens: [TOKEN_A] }, { from: TOKEN_B });

  it('uses the gate the contract returns for the floor and the default, and never reads ON_FINALIZE_GAS_LIMIT', async () => {
    const node = new StubNode();
    node.gate = { kind: 'value', value: 1_000_000n };
    node.answer = { kind: 'transport-failure' };
    const { manager } = managerOver(node);
    const err = await rejection(() => prepareAt(manager, 1_049_999n));
    expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(1_050_000n);
    expect(await prepareAt(manager, 1_050_000n))
      .property('to')
      .equals(MANAGER);
    expect(await defaultLimit(manager)).equals(1_300_000n);
    expect(node.constantReads).lengthOf(0);
  });

  it('reads 800000 as the 850000 floor and the 1.1M default, refusing 849999 and accepting 850000', async () => {
    const node = new StubNode();
    node.gate = { kind: 'value', value: GATE };
    const { manager } = managerOver(node);
    const err = await rejection(() => prepareAt(manager, GATE_FLOOR - 1n));
    expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(850_000n);
    expect(await prepareAt(manager, GATE_FLOOR))
      .property('to')
      .equals(MANAGER);
    expect(await defaultLimit(manager)).equals(1_100_000n);
  });

  it('takes the estimate-based default when the gate is 0', async () => {
    const node = new StubNode();
    node.gate = { kind: 'value', value: 0n };
    const { manager } = managerOver(node);
    expect(await defaultLimit(manager)).equals(ESTIMATE + 350_000n);
  });

  it.each(ABSENT)(
    'falls back to the ON_FINALIZE sizing on %s, with the ON_FINALIZE floor and the estimate default',
    async (_name, answer) => {
      const node = new StubNode();
      node.gate = answer;
      const { manager } = managerOver(node);
      const err = await rejection(() => prepareAt(manager, 329_999n));
      expect(ExitGasLimitTooLowError.find(err)?.info.minimum).equals(330_000n);
      expect(await defaultLimit(manager)).equals(ESTIMATE + 350_000n);
    }
  );

  it.each(NOT_AN_ANSWER)(
    'rethrows %s as the very object the library threw, without falling back to ON_FINALIZE_GAS_LIMIT',
    async (_name, answer) => {
      const node = new StubNode();
      node.gate = answer;
      const { manager, thrown } = managerOver(node);

      const err = await rejection(() => prepareAt(manager, 850_000n));
      expect(thrown).include(err);
      expect(isMaticjsError(err)).equals(false);
      expect(ExitGasLimitTooLowError.has(err)).equals(false);
      expect(node.constantReads).lengthOf(0);

      const viaDefault = await rejection(() => defaultLimit(manager));
      expect(thrown).include(viaDefault);
      expect(node.constantReads).lengthOf(0);

      // Nothing is cached: the contract is asked again and its answer used.
      const gateReadsAfterFailure = node.gateReads.length;
      node.gate = { kind: 'value', value: 800_000n };
      const next = await rejection(() => prepareAt(manager, 849_999n));
      expect(ExitGasLimitTooLowError.find(next)?.info.minimum).equals(850_000n);
      expect(node.gateReads.length).greaterThan(gateReadsAfterFailure);
    }
  );

  it('forgets an absent constant: the same manager follows the proxy upgrade', async () => {
    const node = new StubNode();
    const { manager } = managerOver(node);

    const before = await rejection(() => prepareAt(manager, 329_999n));
    expect(ExitGasLimitTooLowError.find(before)?.info.minimum).equals(330_000n);
    expect(await defaultLimit(manager)).equals(ESTIMATE + 350_000n);

    node.gate = { kind: 'value', value: GATE };
    const after = await rejection(() => prepareAt(manager, 329_999n));
    expect(ExitGasLimitTooLowError.find(after)?.info.minimum).equals(850_000n);
    expect(await defaultLimit(manager)).equals(1_100_000n);
  });
});
