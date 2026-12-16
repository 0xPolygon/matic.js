import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Hex, ReceiptLog } from '../../src/adapter.ts';

import { readProcessExitsOutcome } from '../../src/plasma/process-exits-outcome.ts';

/**
 * The decoder against a real receipt: mainnet transaction
 * 0x879475868ecff32ef2824daebe571e9cb477e997324d095bc4ce49c47b9df02b, a
 * `processExits(MATIC)` call to the WithdrawManagerProxy that processed two
 * exits. The expected values are the words of its two `Withdraw` logs, written
 * out here, so a decoder that reads the wrong topic or word fails.
 */

const WITHDRAW_MANAGER: Hex = '0x2A88696e0fFA76bAA1338F2C74497cC013495922';

interface RpcLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  logIndex: Hex;
}

const raw: { transactionHash: Hex; logs: RpcLog[] } = JSON.parse(
  readFileSync(
    join(__dirname, '..', 'fixtures', 'plasma', 'process-exits-mainnet-receipt.json'),
    'utf8'
  )
);
const logs: ReceiptLog[] = raw.logs.map((log) => ({
  address: log.address,
  topics: log.topics,
  data: log.data,
  logIndex: Number(log.logIndex)
}));

describe('readProcessExitsOutcome on a mainnet processExits receipt', () => {
  it('is the recorded transaction', () => {
    expect(raw.transactionHash).equal(
      '0x879475868ecff32ef2824daebe571e9cb477e997324d095bc4ce49c47b9df02b'
    );
  });

  it('answers unknown on the contract without the gate and lists both processed exits', () => {
    const outcome = readProcessExitsOutcome({
      receipt: { logs },
      withdrawManager: WITHDRAW_MANAGER,
      emitsGasGateEvent: false
    });
    expect(outcome).deep.equal({
      gasGate: 'unknown',
      stops: [],
      processed: [
        {
          exitId: 0x6b21b88400000000000000000bd08fe80000001an,
          exitor: '0x65c340eb0688d8f8b64e9c6d580f312a97b615d8',
          token: '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0',
          amount: 0x54036752b012c5ed0000n
        },
        {
          exitId: 0x6b21e48800000000000000000bcf68ba00000092n,
          exitor: '0x59d99ab9fb2d12e38be850f6254167c7ddecff9b',
          token: '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0',
          amount: 0x56ac3265f67d6caan
        }
      ]
    });
  });

  it('counts none of the logs for another withdraw manager address', () => {
    const outcome = readProcessExitsOutcome({
      receipt: { logs },
      withdrawManager: '0x0000000000000000000000000000000000000001'
    });
    expect(outcome).deep.equal({ gasGate: 'unknown', stops: [], processed: [] });
  });
});
