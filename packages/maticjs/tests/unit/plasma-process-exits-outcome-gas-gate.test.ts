import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Hex, ReceiptLog } from '../../src/adapter.ts';

import { readProcessExitsOutcome } from '../../src/plasma/process-exits-outcome.ts';

/**
 * The decoder against a receipt whose loop stopped at the gas gate: a call to
 * a wrapper contract that processed exits, produced on a local fork of
 * Ethereum mainnet with the withdraw manager proxy pointed at the upgraded
 * implementation. Its one log is `ProcessExitsGasLimitReached` from the
 * `WithdrawManagerProxy`; the receipt's `to` is the wrapper. The expected
 * stop is written out here, so a decoder that matches the wrong topic or reads
 * the wrong word fails.
 */

const WITHDRAW_MANAGER: Hex = '0x2A88696e0fFA76bAA1338F2C74497cC013495922';

interface RpcLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  logIndex: Hex;
}

const raw: { to: Hex; status: Hex; logs: RpcLog[] } = JSON.parse(
  readFileSync(
    join(__dirname, '..', 'fixtures', 'plasma', 'process-exits-gas-gate-fork-receipt.json'),
    'utf8'
  )
);
const logs: ReceiptLog[] = raw.logs.map((log) => ({
  address: log.address,
  topics: log.topics,
  data: log.data,
  logIndex: Number(log.logIndex)
}));

const reached = {
  gasGate: 'reached',
  stops: [
    {
      token: '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0',
      exitId: 0x6b22b30400000000000000000bd1e67800000050n,
      gasLeft: 757480n
    }
  ],
  processed: []
};

describe('readProcessExitsOutcome on a receipt that stopped at the gas gate', () => {
  it('is a successful call to a wrapper, not to the withdraw manager', () => {
    expect(raw.status).equal('0x1');
    expect(raw.to.toLowerCase()).not.equal(WITHDRAW_MANAGER.toLowerCase());
  });

  it('answers reached with the stop whether or not the contract is known to emit the event', () => {
    for (const emitsGasGateEvent of [false, true]) {
      expect(
        readProcessExitsOutcome({
          receipt: { logs },
          withdrawManager: WITHDRAW_MANAGER,
          emitsGasGateEvent
        }),
        String(emitsGasGateEvent)
      ).deep.equal(reached);
    }
  });

  it('reads the whole wrapper receipt by the emitter of its logs, not by its target', () => {
    const receipt = { to: raw.to, status: raw.status, logs };
    expect(readProcessExitsOutcome({ receipt, withdrawManager: WITHDRAW_MANAGER })).deep.equal(
      reached
    );
  });
});
