import type { JsonRpcError, JsonRpcPayload, JsonRpcResult } from 'ethers';

import { JsonRpcApiProvider, Network, Wallet as V6Wallet } from 'ethers';
import { providers as v5providers, Wallet as V5Wallet } from 'ethers-v5';
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  toEventSelector,
  toFunctionSelector
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import type { Adapter, Hex, Receipt, ReceiptLog, TxResult } from '../../src/adapter.ts';
import type { PlasmaAddresses } from '../../src/plasma/addresses.ts';

import { PlasmaWithdrawManagerABI } from '../../src/abi/plasma/WithdrawManager.ts';
import { ethersV5Adapter } from '../../src/adapters/ethers-v5.ts';
import { ethersV6Adapter } from '../../src/adapters/ethers-v6.ts';
import { viemAdapter } from '../../src/adapters/viem.ts';
import { L1_CHAIN_ID, L2_CHAIN_ID } from '../../src/networks.ts';
import { PlasmaClient } from '../../src/plasma/plasma-client.ts';
import { PlasmaProcessExitsGasLimitReachedABI } from '../../src/plasma/process-exit-gas-limit-abi.ts';
import {
  PROCESS_EXITS_EVENT_TOPICS,
  readProcessExitsOutcome,
  withProcessExitsOutcome
} from '../../src/plasma/process-exits-outcome.ts';
import { recordingAdapter } from './library-errors.ts';

/**
 * What a `processExits` transaction did, read from its receipt logs.
 *
 * The decoder is checked against logs built from the event fragments with
 * viem, so a wrong topic or a wrong word is the test's failure, not a copy of
 * the same mistake. The wrapper is checked through `PlasmaClient.processExits`
 * and `completeWithdraw` over the REAL adapters and web3 libraries; only the
 * JSON-RPC transport is stubbed.
 */

const MANAGER: Hex = '0x3333333333333333333333333333333333333333';
const WRAPPER: Hex = '0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a';
const TOKEN: Hex = '0x9999999999999999999999999999999999999999';
const TOKEN_B: Hex = '0x8888888888888888888888888888888888888888';
const EXITOR: Hex = '0x1234567890abcdef1234567890abcdef12345678';
const EXITOR_B: Hex = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const QUEUE: Hex = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

/** Every argument is given, so every topic is a word; `encodeEventTopics` types the unindexed gaps as null. */
const hexTopics = (topics: ReadonlyArray<Hex | Hex[] | null>): Hex[] =>
  topics.flatMap((topic) => (typeof topic === 'string' ? [topic] : []));

const withdrawLog = ({
  address = MANAGER,
  exitId,
  user,
  token,
  amount
}: {
  address?: Hex;
  exitId: bigint;
  user: Hex;
  token: Hex;
  amount: bigint;
}): Omit<ReceiptLog, 'logIndex'> => ({
  address,
  topics: hexTopics(
    encodeEventTopics({
      abi: PlasmaWithdrawManagerABI,
      eventName: 'Withdraw',
      args: { exitId, user, token }
    })
  ),
  data: encodeAbiParameters([{ type: 'uint256' }], [amount])
});

const gasGateLog = ({
  address = MANAGER,
  token,
  exitId,
  gasLeft
}: {
  address?: Hex;
  token: Hex;
  exitId: bigint;
  gasLeft: bigint;
}): Omit<ReceiptLog, 'logIndex'> => ({
  address,
  topics: hexTopics(
    encodeEventTopics({
      abi: PlasmaProcessExitsGasLimitReachedABI,
      eventName: 'ProcessExitsGasLimitReached',
      args: { token, exitId }
    })
  ),
  data: encodeAbiParameters([{ type: 'uint256' }], [gasLeft])
});

const logsOf = (logs: ReadonlyArray<Omit<ReceiptLog, 'logIndex'>>): ReceiptLog[] =>
  logs.map((log, logIndex) => ({ ...log, logIndex }));

const W1 = withdrawLog({ exitId: 11n, user: EXITOR, token: TOKEN, amount: 500n });
const W2 = withdrawLog({ exitId: 12n, user: EXITOR_B, token: TOKEN, amount: 700n });
const STOP_A = gasGateLog({ token: TOKEN, exitId: 13n, gasLeft: 790_000n });
const STOP_B = gasGateLog({ token: TOKEN_B, exitId: 21n, gasLeft: 780_000n });

describe('the event topics', () => {
  it('are the keccak256 of the signatures the contract declares', () => {
    expect(PROCESS_EXITS_EVENT_TOPICS.withdraw).equals(
      keccak256(new TextEncoder().encode('Withdraw(uint256,address,address,uint256)'))
    );
    expect(PROCESS_EXITS_EVENT_TOPICS.gasGateReached).equals(
      keccak256(new TextEncoder().encode('ProcessExitsGasLimitReached(address,uint256,uint256)'))
    );
  });

  it('match the event fragments the logs are built from', () => {
    const withdraw = PlasmaWithdrawManagerABI.find(
      (item) => item.type === 'event' && item.name === 'Withdraw'
    );
    expect(withdraw?.type).equals('event');
    if (withdraw?.type !== 'event') return;
    expect(PROCESS_EXITS_EVENT_TOPICS.withdraw).equals(toEventSelector(withdraw));
    expect(PROCESS_EXITS_EVENT_TOPICS.gasGateReached).equals(
      toEventSelector(PlasmaProcessExitsGasLimitReachedABI[0])
    );
  });
});

describe('readProcessExitsOutcome', () => {
  const read = (
    logs: ReadonlyArray<Omit<ReceiptLog, 'logIndex'>>,
    emitsGasGateEvent?: boolean,
    withdrawManager: Hex = MANAGER
  ) =>
    readProcessExitsOutcome({
      receipt: { logs: logsOf(logs) },
      withdrawManager,
      ...(emitsGasGateEvent !== undefined ? { emitsGasGateEvent } : {})
    });

  it('decodes each Withdraw and gate log from its own topics and data words', () => {
    const outcome = read([W1, STOP_A, W2], true);
    expect(outcome).deep.equals({
      gasGate: 'reached',
      stops: [{ token: TOKEN, exitId: 13n, gasLeft: 790_000n }],
      processed: [
        { exitId: 11n, exitor: EXITOR, token: TOKEN, amount: 500n },
        { exitId: 12n, exitor: EXITOR_B, token: TOKEN, amount: 700n }
      ]
    });
  });

  it('reports not-reached only when the contract is known to emit the event', () => {
    expect(read([W1], true)).deep.equals({
      gasGate: 'not-reached',
      stops: [],
      processed: [{ exitId: 11n, exitor: EXITOR, token: TOKEN, amount: 500n }]
    });
    expect(read([W1]))
      .property('gasGate')
      .equals('unknown');
    expect(read([W1], false))
      .property('gasGate')
      .equals('unknown');
    expect(read([], true)).deep.equals({ gasGate: 'not-reached', stops: [], processed: [] });
  });

  it('reports reached from the event whatever emitsGasGateEvent says, and with nothing processed', () => {
    for (const flag of [undefined, false, true]) {
      expect(read([STOP_A], flag)).deep.equals({
        gasGate: 'reached',
        stops: [{ token: TOKEN, exitId: 13n, gasLeft: 790_000n }],
        processed: []
      });
    }
  });

  it('counts only logs the withdraw manager emitted, matched by emitter and topic, in any address case', () => {
    // A wrapper contract's receipt: `to` is not the withdraw manager, and the
    // wrapper emits look-alike events of its own around the real ones.
    const forgedWithdraw = withdrawLog({
      address: WRAPPER,
      exitId: 99n,
      user: EXITOR,
      token: TOKEN,
      amount: 1n
    });
    const forgedStop = gasGateLog({ address: WRAPPER, token: TOKEN, exitId: 98n, gasLeft: 1n });
    const outcome = read(
      [forgedWithdraw, W1, STOP_A, forgedStop],
      false,
      MANAGER.toUpperCase().replace('0X', '0x') as Hex
    );
    expect(outcome.gasGate).equals('reached');
    expect(outcome.stops.map((stop) => stop.exitId)).deep.equals([13n]);
    expect(outcome.processed.map((exit) => exit.exitId)).deep.equals([11n]);
    // Look-alikes alone prove nothing.
    expect(read([forgedWithdraw, forgedStop], true)).deep.equals({
      gasGate: 'not-reached',
      stops: [],
      processed: []
    });
  });

  it('aggregates several inner calls: one stop per call in log order, every Withdraw', () => {
    const outcome = read([W1, STOP_A, W2, STOP_B], true);
    expect(outcome.stops.map((stop) => [stop.token, stop.exitId])).deep.equals([
      [TOKEN, 13n],
      [TOKEN_B, 21n]
    ]);
    expect(outcome.processed.map((exit) => exit.exitId)).deep.equals([11n, 12n]);
  });

  const SHORT = '0x00';
  it.each([
    ['a gate log with one topic too few', { ...STOP_A, topics: STOP_A.topics.slice(0, 2) }],
    [
      'a gate log with one topic too many',
      { ...STOP_A, topics: [...STOP_A.topics, STOP_A.topics[1] ?? SHORT] }
    ],
    ['a gate log with short data', { ...STOP_A, data: SHORT as Hex }],
    ['a gate log with no data', { ...STOP_A, data: '0x' as Hex }],
    ['a Withdraw log with one topic too few', { ...W1, topics: W1.topics.slice(0, 3) }],
    ['a Withdraw log with short data', { ...W1, data: SHORT as Hex }],
    [
      'a Withdraw log with a topic that is not a word',
      { ...W1, topics: [W1.topics[0] ?? SHORT, '0xzz', SHORT, SHORT] as Hex[] }
    ]
  ])('answers unknown with empty lists for %s, and never throws', (_name, malformed) => {
    const logs = [W1, malformed, STOP_B];
    for (const flag of [undefined, true]) {
      expect(read(logs, flag)).deep.equals({ gasGate: 'unknown', stops: [], processed: [] });
    }
  });
});

// --- through PlasmaClient, on the real libraries --------------------------------

const PARENT = L1_CHAIN_ID.amoy;
const CHILD = L2_CHAIN_ID.amoy;
// Throwaway fixture key: signs locally, never touches a real network.
const TEST_KEY = `0x${'11'.repeat(32)}` as const;
const ACCOUNT = privateKeyToAccount(TEST_KEY);
const GWEI = 1_000_000_000n;
const BLOCK_HASH = `0x${'aa'.repeat(32)}`;
const POLL_MS = 20;

const ADDRESSES: PlasmaAddresses = {
  RootChain: '0x1111111111111111111111111111111111111111',
  DepositManager: '0x2222222222222222222222222222222222222223',
  WithdrawManager: MANAGER,
  PlasmaERC20Predicate: '0x5555555555555555555555555555555555555556',
  ExitNFT: '0x4444444444444444444444444444444444444444',
  MaticToken: '0x6666666666666666666666666666666666666666',
  PolToken: '0x7777777777777777777777777777777777777777'
};

const toQuantity = (v: bigint | number): string => `0x${v.toString(16)}`;
const word = (v: Hex | bigint): Hex =>
  encodeAbiParameters([typeof v === 'bigint' ? { type: 'uint256' } : { type: 'address' }], [v]);

const SELECTOR_PROCESS_EXIT_GAS_LIMIT = toFunctionSelector('function PROCESS_EXIT_GAS_LIMIT()');
const READS: Record<string, Hex> = {
  [toFunctionSelector('function exitsQueues(address)')]: word(QUEUE),
  [toFunctionSelector('function currentSize()')]: word(1n)
};

const block = (number: bigint): Record<string, unknown> => ({
  hash: BLOCK_HASH,
  parentHash: `0x${'bb'.repeat(32)}`,
  sha3Uncles: `0x${'cc'.repeat(32)}`,
  stateRoot: `0x${'dd'.repeat(32)}`,
  transactionsRoot: `0x${'ee'.repeat(32)}`,
  receiptsRoot: `0x${'ff'.repeat(32)}`,
  mixHash: `0x${'00'.repeat(32)}`,
  logsBloom: `0x${'00'.repeat(256)}`,
  number: toQuantity(number),
  timestamp: '0x1',
  nonce: '0x0000000000000000',
  difficulty: '0x0',
  totalDifficulty: '0x0',
  size: '0x1',
  gasLimit: '0x1c9c380',
  gasUsed: '0x0',
  miner: '0x0000000000000000000000000000000000000000',
  extraData: '0x',
  uncles: [],
  transactions: [],
  baseFeePerGas: toQuantity(10n * GWEI)
});

interface Scenario {
  /** `PROCESS_EXIT_GAS_LIMIT`: a number, or `'absent'` for the deployment before the upgrade. */
  gate: bigint | 'absent';
  /** Logs of the mined transaction. */
  logs: ReadonlyArray<Omit<ReceiptLog, 'logIndex'>>;
  /** The `to` of the mined transaction: not the withdraw manager for a wrapper contract. */
  to?: Hex;
  status?: '0x0' | '0x1';
}

/** A chain on which the one transaction broadcast mines in block 100 with the scenario's receipt. */
class Chain {
  readonly rawTxs: Hex[] = [];
  readonly gateReads: number[] = [];
  private readonly chainId: number;
  private readonly scenario: Scenario;

  constructor({ chainId, scenario }: { chainId: number; scenario: Scenario }) {
    this.chainId = chainId;
    this.scenario = scenario;
  }

  answer(method: string, params: readonly unknown[]): unknown {
    const raw = this.rawTxs[0];
    const hash = raw === undefined ? undefined : keccak256(raw);
    switch (method) {
      case 'eth_chainId':
        return toQuantity(this.chainId);
      case 'net_version':
        return String(this.chainId);
      case 'eth_blockNumber':
        return toQuantity(100);
      case 'eth_gasPrice':
        return toQuantity(40n * GWEI);
      case 'eth_maxPriorityFeePerGas':
        return toQuantity(30n * GWEI);
      case 'eth_getTransactionCount':
        return toQuantity(7);
      case 'eth_estimateGas':
        return toQuantity(100_000n);
      case 'eth_getBlockByNumber':
        return block(100n);
      case 'eth_call': {
        const call = params[0];
        const data: unknown =
          typeof call === 'object' && call !== null ? Reflect.get(call, 'data') : undefined;
        if (typeof data !== 'string') throw rpcError('stub chain: eth_call without data');
        if (data.startsWith(SELECTOR_PROCESS_EXIT_GAS_LIMIT)) {
          this.gateReads.push(this.gateReads.length);
          // The deployment before the upgrade answers an unknown getter with empty data.
          return this.scenario.gate === 'absent' ? '0x' : word(this.scenario.gate);
        }
        const answer = READS[data.slice(0, 10)];
        if (answer === undefined) throw rpcError(`stub chain: unscripted eth_call ${data}`);
        return answer;
      }
      case 'eth_sendRawTransaction': {
        const sent = params[0];
        if (typeof sent !== 'string' || !sent.startsWith('0x')) {
          throw rpcError('stub chain: malformed raw transaction');
        }
        const hex = sent as Hex;
        this.rawTxs.push(hex);
        return keccak256(hex);
      }
      case 'eth_getTransactionByHash':
        return hash !== undefined && params[0] === hash
          ? { hash, blockHash: BLOCK_HASH, blockNumber: '0x64', transactionIndex: '0x0' }
          : null;
      case 'eth_getTransactionReceipt':
        if (hash === undefined || params[0] !== hash) return null;
        return {
          transactionHash: hash,
          transactionIndex: '0x0',
          blockHash: BLOCK_HASH,
          blockNumber: '0x64',
          from: ACCOUNT.address.toLowerCase(),
          to: (this.scenario.to ?? MANAGER).toLowerCase(),
          cumulativeGasUsed: '0xc350',
          gasUsed: '0xc350',
          effectiveGasPrice: toQuantity(40n * GWEI),
          contractAddress: null,
          logs: this.scenario.logs.map((log, index) => ({
            ...log,
            blockNumber: '0x64',
            blockHash: BLOCK_HASH,
            transactionHash: hash,
            transactionIndex: '0x0',
            logIndex: toQuantity(index),
            removed: false
          })),
          logsBloom: `0x${'00'.repeat(256)}`,
          status: this.scenario.status ?? '0x1',
          type: '0x2'
        };
      default:
        // -32601 is "method not found": viem does not retry it.
        throw rpcError(`stub chain: unexpected RPC ${method}`, -32601);
    }
  }
}

const rpcError = (message: string, code = -32603): Error =>
  Object.assign(new Error(message), { code });

const codeAndMessage = (err: unknown): { code: number; message: string } => {
  const code: unknown = err instanceof Error ? Reflect.get(err, 'code') : undefined;
  return {
    code: typeof code === 'number' ? code : -32603,
    message: err instanceof Error ? err.message : String(err)
  };
};

class V5StubProvider extends v5providers.StaticJsonRpcProvider {
  private readonly chain: Chain;
  constructor({ chain, chainId }: { chain: Chain; chainId: number }) {
    super('http://stub.invalid', { chainId, name: 'stub' });
    this.chain = chain;
    this.pollingInterval = POLL_MS;
  }
  override async send(method: string, params: unknown[]): Promise<unknown> {
    return this.chain.answer(method, params);
  }
}

class V6StubProvider extends JsonRpcApiProvider {
  private readonly chain: Chain;
  constructor({ chain, chainId }: { chain: Chain; chainId: number }) {
    super(Network.from(chainId), {
      staticNetwork: true,
      batchMaxCount: 1,
      pollingInterval: POLL_MS
    });
    this.chain = chain;
  }
  override async _send(
    payload: JsonRpcPayload | JsonRpcPayload[]
  ): Promise<Array<JsonRpcResult | JsonRpcError>> {
    const batch = Array.isArray(payload) ? payload : [payload];
    return batch.map((p) => {
      try {
        return {
          id: p.id,
          result: this.chain.answer(p.method, Array.isArray(p.params) ? p.params : [])
        };
      } catch (err) {
        return { id: p.id, error: codeAndMessage(err) };
      }
    });
  }
}

const LIBRARIES: ReadonlyArray<[string, (args: { chain: Chain; chainId: number }) => Adapter]> = [
  [
    'viem',
    ({ chain }) => {
      const transport = custom({
        request: async ({ method, params }: { method: string; params?: unknown }) =>
          chain.answer(method, Array.isArray(params) ? params : [])
      });
      return viemAdapter({
        public: createPublicClient({ transport, pollingInterval: POLL_MS }),
        wallet: createWalletClient({ account: ACCOUNT, transport })
      });
    }
  ],
  [
    'ethers v5',
    ({ chain, chainId }) => {
      const provider = new V5StubProvider({ chain, chainId });
      return ethersV5Adapter({ provider, signer: new V5Wallet(TEST_KEY, provider) });
    }
  ],
  [
    'ethers v6',
    ({ chain, chainId }) => {
      const provider = new V6StubProvider({ chain, chainId });
      return ethersV6Adapter({ provider, signer: new V6Wallet(TEST_KEY, provider) });
    }
  ]
];

const GATE = 800_000n;

describe.each(LIBRARIES)('processExits and completeWithdraw outcome on %s', (_library, build) => {
  const setup = async (scenario: Scenario) => {
    const parentChain = new Chain({ chainId: PARENT, scenario });
    const parent = recordingAdapter(build({ chain: parentChain, chainId: PARENT }));
    const child = build({
      chain: new Chain({ chainId: CHILD, scenario: { gate: 'absent', logs: [] } }),
      chainId: CHILD
    });
    const plasma = await PlasmaClient.init({
      network: 'amoy',
      parent: parent.adapter,
      child,
      addresses: ADDRESSES
    });
    return { plasma, parentChain, thrown: parent.thrown };
  };

  const rejectionOf = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e
    );

  it('answers unknown on a contract without the gate, and processed from the Withdraw logs', async () => {
    const { plasma } = await setup({ gate: 'absent', logs: [W1, W2] });
    const sent = await plasma.processExits({ tokens: [TOKEN] });
    const receipt = await sent.confirmed();
    expect(receipt.status).equals('success');
    expect(receipt.exits).deep.equals({
      gasGate: 'unknown',
      stops: [],
      processed: [
        { exitId: 11n, exitor: EXITOR, token: TOKEN, amount: 500n },
        { exitId: 12n, exitor: EXITOR_B, token: TOKEN, amount: 700n }
      ]
    });
  });

  it('answers not-reached on a contract with the gate when no stop was logged', async () => {
    const { plasma } = await setup({ gate: GATE, logs: [W1] });
    const { exits } = await (await plasma.processExits({ tokens: [TOKEN] })).confirmed();
    expect(exits).property('gasGate').equals('not-reached');
    expect(exits.processed.map((exit) => exit.exitId)).deep.equals([11n]);
  });

  it('answers reached with the stop when the gate event is logged', async () => {
    const { plasma } = await setup({ gate: GATE, logs: [W1, STOP_A] });
    const { exits } = await (await plasma.processExits({ tokens: [TOKEN] })).confirmed();
    expect(exits).deep.equals({
      gasGate: 'reached',
      stops: [{ token: TOKEN, exitId: 13n, gasLeft: 790_000n }],
      processed: [{ exitId: 11n, exitor: EXITOR, token: TOKEN, amount: 500n }]
    });
  });

  it('answers reached from the event even when the gate read found no gate', async () => {
    const { plasma } = await setup({ gate: 'absent', logs: [STOP_A] });
    const { exits } = await (await plasma.processExits({ tokens: [TOKEN] })).confirmed();
    expect(exits).property('gasGate').equals('reached');
  });

  it('reads the outcome of a batch of tokens with two stops, in log order', async () => {
    const { plasma } = await setup({ gate: GATE, logs: [W1, STOP_A, STOP_B] });
    const { exits } = await (await plasma.processExits({ tokens: [TOKEN, TOKEN_B] })).confirmed();
    expect(exits.stops.map((stop) => stop.exitId)).deep.equals([13n, 21n]);
  });

  it('ignores the look-alike logs of a wrapper contract that is the transaction target', async () => {
    const lookAlike = withdrawLog({
      address: WRAPPER,
      exitId: 99n,
      user: EXITOR,
      token: TOKEN,
      amount: 1n
    });
    const { plasma } = await setup({ gate: GATE, logs: [lookAlike, W1], to: WRAPPER });
    const { exits } = await (await plasma.processExits({ tokens: [TOKEN] })).confirmed();
    expect(exits.processed.map((exit) => exit.exitId)).deep.equals([11n]);
  });

  it('does not reject for a malformed log of the withdraw manager', async () => {
    const malformed = { ...STOP_A, topics: STOP_A.topics.slice(0, 2) };
    const { plasma } = await setup({ gate: GATE, logs: [W1, malformed] });
    const { exits } = await (await plasma.processExits({ tokens: [TOKEN] })).confirmed();
    expect(exits).deep.equals({ gasGate: 'unknown', stops: [], processed: [] });
  });

  it('gives completeWithdraw the same outcome', async () => {
    const { plasma } = await setup({ gate: GATE, logs: [W2, STOP_A] });
    const sent = await plasma.parent.erc20(TOKEN).completeWithdraw();
    const { exits } = await sent.confirmed();
    expect(exits).property('gasGate').equals('reached');
    expect(exits.stops.map((stop) => stop.exitId)).deep.equals([13n]);
    expect(exits.processed.map((exit) => exit.exitId)).deep.equals([12n]);
  });

  it('reads the gas gate once before sending and nothing more at confirmation', async () => {
    const { plasma, parentChain } = await setup({ gate: GATE, logs: [W1] });
    const sent = await plasma.processExits({ tokens: [TOKEN] });
    const readsBeforeConfirm = parentChain.gateReads.length;
    expect(readsBeforeConfirm).equals(1);
    await sent.confirmed();
    expect(parentChain.gateReads).lengthOf(readsBeforeConfirm);
  });

  it('reads the gas gate once before sending a caller gasLimit too', async () => {
    const { plasma, parentChain } = await setup({ gate: GATE, logs: [W1, STOP_A] });
    const sent = await plasma.processExits({ tokens: [TOKEN] }, { gasLimit: 2_000_000n });
    expect(parentChain.gateReads).lengthOf(1);
    const { exits } = await sent.confirmed();
    expect(exits).property('gasGate').equals('reached');
  });

  it('resolves the same receipt object-for-object on every call', async () => {
    const { plasma } = await setup({ gate: GATE, logs: [W1] });
    const sent = await plasma.processExits({ tokens: [TOKEN] });
    const first = sent.confirmed();
    const second = sent.confirmed();
    expect(second).equals(first);
    expect(await first).equals(await second);
  });

  it('rejects a reverted transaction exactly as the adapter does, the very same error on every call', async () => {
    const { plasma, thrown } = await setup({ gate: GATE, logs: [], status: '0x0' });
    const sent = await plasma.processExits({ tokens: [TOKEN] });
    const err = await rejectionOf(sent.confirmed());
    // The adapter's own rejection reached the caller unwrapped: the recording
    // adapter saw this very object leave its `confirmed()`.
    expect(thrown).include(err);
    expect(await rejectionOf(sent.confirmed())).equals(err);
  });
});

// --- the wrapper's promise handling, on a scripted adapter result -----------------

describe('withProcessExitsOutcome', () => {
  const RECEIPT: Receipt = {
    transactionHash: `0x${'01'.repeat(32)}`,
    status: 'success',
    blockNumber: 100n,
    logs: logsOf([W1])
  };

  const scripted = (outcomes: Array<Receipt | Error>) => {
    let calls = 0;
    const result: TxResult = {
      hash: RECEIPT.transactionHash,
      confirmed: () => {
        const next = outcomes[Math.min(calls, outcomes.length - 1)];
        calls++;
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? RECEIPT);
      }
    };
    return {
      result,
      calls: () => calls
    };
  };
  const wrap = (result: TxResult) =>
    withProcessExitsOutcome({ result, withdrawManager: MANAGER, emitsGasGateEvent: true });

  it('keeps the hash, adds exits to the receipt, and asks the adapter once however often it is called', async () => {
    const adapter = scripted([RECEIPT]);
    const wrapped = wrap(adapter.result);
    expect(wrapped.hash).equals(RECEIPT.transactionHash);
    const first = wrapped.confirmed();
    expect(wrapped.confirmed()).equals(first);
    const receipt = await first;
    expect(receipt).property('blockNumber').equals(100n);
    expect(receipt.exits).property('gasGate').equals('not-reached');
    await wrapped.confirmed();
    expect(adapter.calls()).equals(1);
  });

  it("rejects with the adapter's own error object, and leaves a transient failure retryable", async () => {
    const final = new Error('reverted');
    const transient = new Error('rpc blip');
    const adapter = scripted([transient, final]);
    const wrapped = wrap(adapter.result);
    expect(
      await wrapped.confirmed().then(
        () => undefined,
        (e: unknown) => e
      )
    ).equals(transient);
    // The adapter decides what a second call gives: here its next answer.
    expect(
      await wrapped.confirmed().then(
        () => undefined,
        (e: unknown) => e
      )
    ).equals(final);
    expect(adapter.calls()).equals(2);
  });
});
