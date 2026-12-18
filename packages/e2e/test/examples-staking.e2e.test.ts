import type { Address, Hash, Hex, PublicClient } from 'viem';

/**
 * The example programs in `packages/maticjs/examples/` that stake, delegate or
 * run a validator, run unchanged against the devnet (see `src/run-example.ts`),
 * and the guard that keeps the set of examples the tier runs honest.
 *
 * Each row runs one example as a program and then reads its effect on the chain
 * with plain viem, not from what the example printed: an example that prints
 * success and moves nothing fails here. The delegation rows share the
 * `examples` key and validator 1, one after another, because each needs the
 * stake the one before it left. The validator row signs with keys derived for
 * this run: an owner that holds no validator, and a different signer, so the
 * Heimdall fee top-up can be told apart from the owner's own fee. The new
 * validator has no node behind it, which is safe only on the two-validator
 * devnet (see `STAKING-COVERAGE.md`), so this file runs last, after
 * `staking-validator.e2e.test.ts`, and the harness unstakes the validator it
 * registered, then waits for heimdall to acknowledge one more checkpoint.
 *
 * `staking-undelegate.ts` runs its undelegation but not its claim: the
 * withdrawal delay has not passed in one run. `claimUndelegated` runs in
 * `staking-delegation.e2e.test.ts`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  createWalletClient,
  http,
  isAddressEqual,
  isHash,
  keccak256,
  parseAbi,
  parseEther,
  parseEventLogs,
  toHex,
  zeroAddress
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { StakingClient as StakingClientType } from '@polygonlabs/maticjs/staking';

import { StakingClient } from '@polygonlabs/maticjs/staking';

import { buildAdaptersForKey, devnetChains, stakingTxOptions } from '../src/adapters.ts';
import { dummyErc721Abi, erc20Abi, stakeManagerAbi, stakingInfoAbi } from '../src/devnet-abis.ts';
import { EXAMPLES_DIR } from '../src/example-source.ts';
import { keyFor } from '../src/keys.ts';
import { runExample } from '../src/run-example.ts';
import { getTestEnv } from '../src/test-env.ts';
import { pollUntil } from '../src/wait.ts';
import { CYCLE_TIMEOUT_MS, readers } from './cycle.ts';

const KEY = { suite: 'examples', adapter: 'viem' } as const;

/** What every delegation example moves: 1 POL, in base units. */
const AMOUNT = parseEther('1');
/** The validator every delegation example names. */
const VALIDATOR_ID = 1n;
/** Validators 1 and 2 run the devnet's nodes. No write of this file may unstake them. */
const NODE_BACKED_VALIDATORS = 2n;
/** Validator status `Active` in StakeManager's `Status` enum. */
const STATUS_ACTIVE = 1;
/** Share/stake conversions go through the validator's exchange rate, which can round by a few wei. */
const ROUNDING_WEI = 1_000n;
/** ETH the validator example's owner gets for gas. */
const OWNER_GAS = parseEther('1');
/** How long heimdall may take to acknowledge a new checkpoint after a group of writes. */
const CHECKPOINT_WAIT_MS = 180_000;
const POLL_MS = 2_000;
/** Mixed into the validator example's keys, so a second run on the same devnet registers a new signer. */
const RUN_ID = Date.now().toString();

const log = (line: string) => process.stderr.write(`[examples-staking] ${line}\n`);

const stakeManagerParamsAbi = parseAbi([
  'function minDeposit() view returns (uint256)',
  'function minHeimdallFee() view returns (uint256)',
  'function getValidatorId(address user) view returns (uint256)'
]);
const allowanceAbi = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function nonces(address owner) view returns (uint256)'
]);
const validatorShareAbi = parseAbi([
  'function getTotalStake(address user) view returns (uint256, uint256)',
  'function balanceOf(address user) view returns (uint256)',
  'function unbondNonces(address user) view returns (uint256)',
  'function unbonds_new(address user, uint256 nonce) view returns (uint256 shares, uint256 withdrawEpoch)',
  'function buyVoucher(uint256 amount, uint256 minSharesToMint) returns (uint256)'
]);

/**
 * Examples the tier does not run, each with the reason. The guard below fails
 * when a file that says it sends is neither run by a `test/examples-*.e2e.test.ts`
 * file nor listed here, and when an entry here no longer applies.
 */
const NOT_RUN: Record<string, string> = {
  'staking-validator-settings.ts':
    'it sends updateSigner, which the contract refuses until signerUpdateLimit (100 epochs, about 40 ' +
    'minutes) after a stake, and rotating the signer of a node-backed validator stops checkpoints; ' +
    'updateCommissionRate runs in staking-validator.e2e.test.ts and updateSigner stays gated there',
  'staking-migrate-delegation.ts':
    'it names validators 1 and 8, and validator 8 exists and accepts delegation only for a few minutes ' +
    'of one run on a fresh devnet; migrateDelegation runs in staking-validator.e2e.test.ts',
  'client-viem-browser.ts': 'it needs a browser wallet, which a Node test cannot provide',
  'client-viem-browser-withdrawal.ts': 'it needs a browser wallet, which a Node test cannot provide'
};

// The tier's test files, read as text: a file is "run" when a `runExample` call names it.
const TEST_DIR = new URL('.', import.meta.url).pathname;

/** Every `.ts` file under the examples directory, as a path relative to it. */
function exampleFiles(): string[] {
  return readdirSync(EXAMPLES_DIR, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && !path.split(sep).includes('node_modules'))
    .map((path) => path.split(sep).join('/'))
    .sort();
}

/**
 * The text of a file's `//` comments as one string, so a sentence that wraps over
 * two lines reads as one. A file says it sends in a comment, not always on its
 * first line: `send-safely.ts` opens with an import.
 */
function commentText(source: string): string {
  return source
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('//'))
    .map((line) => line.replace(/^\/\/\s?/, ''))
    .join(' ');
}

const SAYS_IT_SENDS = /\bSends\s+(?:an?\s+|one\s+)?transactions?\b/;

/** The files `readonly.run.ts` runs against the public networks: they send nothing. */
function readOnlyExamples(): Set<string> {
  const source = readFileSync(join(EXAMPLES_DIR, 'readonly.run.ts'), 'utf8');
  return new Set(
    [...source.matchAll(/import\(\s*'\.\/([^']+)\.js'\s*\)/g)].map(
      (match) => `${match[1] ?? ''}.ts`
    )
  );
}

/** Every example whose comments say it sends a transaction. */
function examplesThatSend(): string[] {
  const readOnly = readOnlyExamples();
  return exampleFiles().filter(
    (file) =>
      !readOnly.has(file) &&
      SAYS_IT_SENDS.test(commentText(readFileSync(join(EXAMPLES_DIR, file), 'utf8')))
  );
}

/** Every example a `runExample({ file: '...' })` call in an examples test file names. */
function examplesTheTierRuns(): string[] {
  const files = readdirSync(TEST_DIR).filter((name) => /^examples-.*\.e2e\.test\.ts$/.test(name));
  const named = files.flatMap((name) => {
    const code = readFileSync(join(TEST_DIR, name), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
      .join('\n');
    return [...code.matchAll(/\bfile:\s*'([^']+\.ts)'/g)].map((match) => match[1] ?? '');
  });
  return [...new Set(named)].sort();
}

describe('every example that sends is run by the tier or accounted for', () => {
  it('names each one in a test file or in NOT_RUN, with a reason', () => {
    const sending = examplesThatSend();
    const run = examplesTheTierRuns();

    expect(sending, 'the guard found no example that sends').length.greaterThan(0);
    const missing = run.filter((file) => !exampleFiles().includes(file));
    expect(missing, 'files named by runExample that are not examples').deep.equals([]);

    const unaccounted = sending.filter((file) => !run.includes(file) && !(file in NOT_RUN));
    expect(
      unaccounted,
      'examples that say they send, and that no test runs and NOT_RUN does not name'
    ).deep.equals([]);

    const stale = Object.keys(NOT_RUN).filter((file) => !sending.includes(file));
    expect(stale, 'NOT_RUN entries for a file that no longer says it sends').deep.equals([]);

    const both = Object.keys(NOT_RUN).filter((file) => run.includes(file));
    expect(both, 'NOT_RUN entries for an example a test runs').deep.equals([]);

    const unexplained = Object.entries(NOT_RUN)
      .filter(([, reason]) => reason.trim() === '')
      .map(([file]) => file);
    expect(unexplained, 'NOT_RUN entries with no reason').deep.equals([]);
    log(
      `${String(sending.length)} examples send: ${String(run.length)} run, ${String(Object.keys(NOT_RUN).length)} not run (${relative(process.cwd(), EXAMPLES_DIR)})`
    );
  });
});

/** The hash after `prefix` on the line an example printed that starts with it. */
function printedHash({ logs, prefix }: { logs: string[]; prefix: string }): Hash {
  const value = logs
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();
  if (value === undefined || !isHash(value)) {
    return expect.fail(
      'the example printed no "' + prefix + ' <hash>" line; it printed: ' + logs.join(' | ')
    );
  }
  return value;
}

const addresses = () => getTestEnv().E2E_ADDRESSES_JSON.addresses;

function validatorAt({ validatorId, blockNumber }: { validatorId: bigint; blockNumber?: bigint }) {
  return readers().l1.readContract({
    address: addresses().StakeManager,
    abi: stakeManagerAbi,
    functionName: 'validators',
    args: [validatorId],
    blockNumber
  });
}

function polBalanceAt({ owner, blockNumber }: { owner: Address; blockNumber?: bigint }) {
  return readers().l1.readContract({
    address: addresses().PolToken,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner],
    blockNumber
  });
}

function stakeAllowanceAt({ owner, blockNumber }: { owner: Address; blockNumber?: bigint }) {
  return readers().l1.readContract({
    address: addresses().PolToken,
    abi: allowanceAbi,
    functionName: 'allowance',
    args: [owner, addresses().StakeManager],
    blockNumber
  });
}

async function shareAddressOf(validatorId: bigint): Promise<Address> {
  const share = (await validatorAt({ validatorId }))[6];
  if (share === zeroAddress) expect.fail('validator ' + validatorId.toString() + ' has no share');
  return share;
}

/** The user's stake with a validator and the shares behind it, at a block. */
async function delegationAt({
  share,
  user,
  blockNumber
}: {
  share: Address;
  user: Address;
  blockNumber?: bigint;
}): Promise<{ stake: bigint; shares: bigint }> {
  const { l1 } = readers();
  const [[stake], shares] = await Promise.all([
    l1.readContract({
      address: share,
      abi: validatorShareAbi,
      functionName: 'getTotalStake',
      args: [user],
      blockNumber
    }),
    l1.readContract({
      address: share,
      abi: validatorShareAbi,
      functionName: 'balanceOf',
      args: [user],
      blockNumber
    })
  ]);
  return { stake, shares };
}

/**
 * Chai's range assertions take numbers and dates, not bigints, so token
 * amounts are range-checked here, with both bounds in the failure message.
 */
function expectRange({
  label,
  actual,
  min,
  max
}: {
  label: string;
  actual: bigint;
  min: bigint;
  max: bigint;
}): void {
  if (actual < min || actual > max) {
    expect.fail(
      label +
        ': ' +
        actual.toString() +
        ' is outside [' +
        min.toString() +
        ', ' +
        max.toString() +
        ']'
    );
  }
}

/** The receipt of a transaction an example printed, which must have succeeded and come from `from`. */
async function successfulReceipt({ hash, from }: { hash: Hash; from: Address }) {
  const receipt = await readers().l1.getTransactionReceipt({ hash });
  expect(receipt, 'transaction ' + hash)
    .property('status')
    .equals('success');
  expect(isAddressEqual(receipt.from, from)).equals(true);
  return receipt;
}

const KEY_ADDRESS = () => keyFor(KEY).address;

function examplesWallet() {
  return createWalletClient({
    account: keyFor(KEY),
    chain: devnetChains().l1,
    transport: http()
  });
}

/** Wait for a plain-viem write, from the examples key, and fail unless it succeeded. */
async function confirmPlain({ client, hash }: { client: PublicClient; hash: Hash }): Promise<void> {
  expect(await client.waitForTransactionReceipt({ hash, timeout: 120_000 }))
    .property('status')
    .equals('success');
}

/** Delegate to validator 1 with plain viem until the key holds at least `AMOUNT` with it. */
async function ensureDelegation(): Promise<void> {
  const { l1 } = readers();
  const share = await shareAddressOf(VALIDATOR_ID);
  const user = KEY_ADDRESS();
  if ((await delegationAt({ share, user })).stake >= AMOUNT) return;
  const wallet = examplesWallet();
  await confirmPlain({
    client: l1,
    hash: await wallet.writeContract({
      address: addresses().PolToken,
      abi: erc20Abi,
      functionName: 'approve',
      args: [addresses().StakeManager, AMOUNT]
    })
  });
  await confirmPlain({
    client: l1,
    hash: await wallet.writeContract({
      address: share,
      abi: validatorShareAbi,
      functionName: 'buyVoucher',
      args: [AMOUNT, 0n]
    })
  });
}

/** Set the key's POL allowance for the stake manager to zero, so a delegation cannot be paid from it. */
async function clearAllowance(): Promise<void> {
  if ((await stakeAllowanceAt({ owner: KEY_ADDRESS() })) === 0n) return;
  await confirmPlain({
    client: readers().l1,
    hash: await examplesWallet().writeContract({
      address: addresses().PolToken,
      abi: erc20Abi,
      functionName: 'approve',
      args: [addresses().StakeManager, 0n]
    })
  });
}

describe('examples: delegation to validator 1', { timeout: CYCLE_TIMEOUT_MS }, () => {
  it('staking-delegate.ts', async () => {
    const user = KEY_ADDRESS();
    const share = await shareAddressOf(VALIDATOR_ID);
    await clearAllowance();

    const { logs } = await runExample({ file: 'staking-delegate.ts', key: KEY });

    const delegation = await successfulReceipt({
      hash: printedHash({ logs, prefix: 'delegation sent:' }),
      from: user
    });
    expect(isAddressEqual(delegation.to ?? zeroAddress, share)).equals(true);
    const before = await delegationAt({
      share,
      user,
      blockNumber: delegation.blockNumber - 1n
    });
    const after = await delegationAt({ share, user, blockNumber: delegation.blockNumber });
    expectRange({
      label: 'stake with validator 1 after the delegation',
      actual: after.stake - before.stake,
      min: AMOUNT - ROUNDING_WEI,
      max: AMOUNT
    });
    expect(after.shares > before.shares, 'the delegation bought shares').equals(true);
    // The approval the example sent paid for the delegation, and nothing is left over.
    expect(await stakeAllowanceAt({ owner: user })).equals(0n);
  });

  it('staking-permit.ts', async () => {
    const user = KEY_ADDRESS();
    const share = await shareAddressOf(VALIDATOR_ID);
    // With no allowance, only the permit can pay for the delegation.
    await clearAllowance();
    const nonceBefore = await readers().l1.readContract({
      address: addresses().PolToken,
      abi: allowanceAbi,
      functionName: 'nonces',
      args: [user]
    });

    const { logs } = await runExample({ file: 'staking-permit.ts', key: KEY });

    const delegation = await successfulReceipt({
      hash: printedHash({ logs, prefix: 'delegation sent:' }),
      from: user
    });
    const before = await delegationAt({
      share,
      user,
      blockNumber: delegation.blockNumber - 1n
    });
    const after = await delegationAt({ share, user, blockNumber: delegation.blockNumber });
    expectRange({
      label: 'stake with validator 1 after the permit delegation',
      actual: after.stake - before.stake,
      min: AMOUNT - ROUNDING_WEI,
      max: AMOUNT
    });
    // The permit was used once, and the allowance it set was spent by the delegation.
    expect(
      await readers().l1.readContract({
        address: addresses().PolToken,
        abi: allowanceAbi,
        functionName: 'nonces',
        args: [user]
      })
    ).equals(nonceBefore + 1n);
    expect(await stakeAllowanceAt({ owner: user })).equals(0n);
  });

  it('staking-undelegate.ts', async () => {
    const { l1 } = readers();
    const user = KEY_ADDRESS();
    const share = await shareAddressOf(VALIDATOR_ID);
    await ensureDelegation();
    const nonceBefore = await l1.readContract({
      address: share,
      abi: validatorShareAbi,
      functionName: 'unbondNonces',
      args: [user]
    });

    const { logs } = await runExample({ file: 'staking-undelegate.ts', key: KEY });

    const undelegation = await successfulReceipt({
      hash: printedHash({ logs, prefix: 'undelegation sent:' }),
      from: user
    });
    const nonce = await l1.readContract({
      address: share,
      abi: validatorShareAbi,
      functionName: 'unbondNonces',
      args: [user]
    });
    expect(nonce).equals(nonceBefore + 1n);
    const [unbondShares] = await l1.readContract({
      address: share,
      abi: validatorShareAbi,
      functionName: 'unbonds_new',
      args: [user, nonce]
    });
    expect(unbondShares > 0n, 'the unbond holds shares').equals(true);

    const before = await delegationAt({
      share,
      user,
      blockNumber: undelegation.blockNumber - 1n
    });
    const after = await delegationAt({ share, user, blockNumber: undelegation.blockNumber });
    expectRange({
      label: 'stake with validator 1 after the undelegation',
      actual: before.stake - after.stake,
      min: AMOUNT - ROUNDING_WEI,
      max: AMOUNT + ROUNDING_WEI
    });
    expect(before.shares - after.shares).equals(unbondShares);
    // The example reports the shares the contract burned. The line is formatted by console.log, so a bigint ends in "n".
    const reported = logs.find((line) => line.startsWith('shares burned:'));
    expect(reported, 'the example reports the shares burned').a('string');
    expect(reported?.startsWith('shares burned: ' + unbondShares.toString())).equals(true);
  });
});

const heimdallRestUrl = () => getTestEnv().E2E_HEIMDALL_REST_URL;
const CheckpointCountSchema = z.object({ ack_count: z.coerce.number().int() });

/** Checkpoints heimdall has acknowledged so far. */
async function checkpointAcks(): Promise<number> {
  const response = await fetch(heimdallRestUrl() + '/checkpoints/count');
  if (!response.ok) {
    expect.fail('heimdall /checkpoints/count answered HTTP ' + String(response.status));
  }
  return CheckpointCountSchema.parse(await response.json()).ack_count;
}

interface LivenessMark {
  block: bigint;
  acks: number;
}

async function markLiveness(): Promise<LivenessMark> {
  const [block, acks] = await Promise.all([
    readers().l2.getBlockNumber({ cacheTime: 0 }),
    checkpointAcks()
  ]);
  return { block, acks };
}

/**
 * Fail unless L2 has advanced and heimdall has acknowledged a checkpoint since
 * `before`. Block production alone is not enough: an unstaked node-backed
 * validator left blocks flowing while every checkpoint reverted.
 */
async function expectCheckpointSince({
  label,
  before
}: {
  label: string;
  before: LivenessMark;
}): Promise<void> {
  const acks = await pollUntil({
    label: label + ': a checkpoint acknowledged after ack count ' + String(before.acks),
    pollMs: POLL_MS,
    timeoutMs: CHECKPOINT_WAIT_MS,
    fn: async () => {
      const count = await checkpointAcks();
      return count > before.acks ? count : undefined;
    }
  });
  const block = await readers().l2.getBlockNumber({ cacheTime: 0 });
  if (block <= before.block) {
    expect.fail(label + ': L2 did not advance past block ' + before.block.toString());
  }
  log(
    label +
      ': devnet live. Acks ' +
      String(before.acks) +
      ' -> ' +
      String(acks) +
      ', L2 block ' +
      before.block.toString() +
      ' -> ' +
      block.toString()
  );
}

/** The validator id an owner holds, or undefined when it holds no validator NFT (the read reverts). */
async function validatorIdOf(owner: Address): Promise<bigint | undefined> {
  try {
    return await readers().l1.readContract({
      address: addresses().StakeManager,
      abi: stakeManagerParamsAbi,
      functionName: 'getValidatorId',
      args: [owner]
    });
  } catch {
    return undefined;
  }
}

/**
 * Refuse any owner write aimed at a node-backed validator. Unstaking one
 * would stop checkpoints for the rest of the run.
 */
function assertNotNodeBacked({ validatorId }: { validatorId: bigint }): void {
  if (validatorId <= NODE_BACKED_VALIDATORS) {
    expect.fail('refusing an owner write on node-backed validator ' + validatorId.toString());
  }
}

async function stakingClientFor({ privateKey }: { privateKey: Hex }): Promise<StakingClientType> {
  const row = buildAdaptersForKey({ privateKey })[0];
  if (!row) throw new Error('no viem adapter row');
  const { StakeManager, MaticToken, PolToken } = addresses();
  return StakingClient.init({
    network: 'amoy',
    parent: row.parent,
    addresses: { StakeManager, MaticToken, PolToken }
  });
}

/**
 * Unstake the validator an owner registered, if it registered one, so the
 * next run starts from the same validator set. Never touches validators 1 and 2.
 */
async function unstakeRegisteredValidator({
  privateKey
}: {
  privateKey: Hex;
}): Promise<{ validatorId: bigint; after: LivenessMark } | undefined> {
  const validatorId = await validatorIdOf(privateKeyToAccount(privateKey).address);
  if (validatorId === undefined) return undefined;
  assertNotNodeBacked({ validatorId });
  const staking = await stakingClientFor({ privateKey });
  const tx = await staking.stakeManager.unstake({ validatorId }, stakingTxOptions());
  const receipt = await tx.confirmed();
  expect(receipt, 'unstake of validator ' + validatorId.toString() + ' (' + tx.hash + ')')
    .property('status')
    .equals('success');
  expect(
    (await validatorAt({ validatorId, blockNumber: receipt.blockNumber }))[3] > 0n,
    'validator ' + validatorId.toString() + ' has a deactivation epoch'
  ).equals(true);
  log('unstaked validator ' + validatorId.toString() + ': ' + tx.hash);
  return { validatorId, after: await markLiveness() };
}

describe('examples: running a validator', { timeout: CYCLE_TIMEOUT_MS }, () => {
  it('staking-validator.ts', async () => {
    const { l1 } = readers();
    const { StakeManager, PolToken } = addresses();
    const { admin } = getTestEnv().E2E_ADDRESSES_JSON;
    const ownerKey = keccak256(toHex('maticjs-e2e:examples-validator-owner:' + RUN_ID));
    const signerKey = keccak256(toHex('maticjs-e2e:examples-validator-signer:' + RUN_ID));
    const owner = privateKeyToAccount(ownerKey);
    const signer = privateKeyToAccount(signerKey);
    // The signer's public key as the example reads it: 64 bytes, without the leading 04 byte.
    const signerPubkey = ('0x' + signer.publicKey.slice(4)) as Hex;
    expect(isAddressEqual(signer.address, owner.address)).equals(false);

    const [minDeposit, minHeimdallFee, threshold, setSize] = await Promise.all([
      l1.readContract({
        address: StakeManager,
        abi: stakeManagerParamsAbi,
        functionName: 'minDeposit'
      }),
      l1.readContract({
        address: StakeManager,
        abi: stakeManagerParamsAbi,
        functionName: 'minHeimdallFee'
      }),
      l1.readContract({
        address: StakeManager,
        abi: stakeManagerAbi,
        functionName: 'validatorThreshold'
      }),
      l1.readContract({
        address: StakeManager,
        abi: stakeManagerAbi,
        functionName: 'currentValidatorSetSize'
      })
    ]);
    // The example stakes minDeposit and tops the fee up twice: one fee with the stake, one after it.
    const cost = minDeposit + 2n * minHeimdallFee;
    if (threshold - setSize < 1n) {
      expect.fail(
        'StakeManager has no free validator slot (threshold ' +
          threshold.toString() +
          ', ' +
          setSize.toString() +
          ' staked)'
      );
    }
    for (const validatorId of [1n, 2n]) {
      const validator = await validatorAt({ validatorId });
      if (validator[7] !== STATUS_ACTIVE || validator[3] !== 0n) {
        expect.fail(
          'validator ' +
            validatorId.toString() +
            ' is not active: this test needs the two-validator devnet of kurtosis-params.yml'
        );
      }
    }

    // The example's owner holds exactly what it spends and no validator.
    const adminWallet = createWalletClient({
      account: privateKeyToAccount(admin.privateKey),
      chain: devnetChains().l1,
      transport: http()
    });
    await confirmPlain({
      client: l1,
      hash: await adminWallet.sendTransaction({ to: owner.address, value: OWNER_GAS })
    });
    await confirmPlain({
      client: l1,
      hash: await adminWallet.writeContract({
        address: PolToken,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [owner.address, cost]
      })
    });
    expect(await polBalanceAt({ owner: owner.address })).equals(cost);
    expect(await validatorIdOf(owner.address)).equals(undefined);

    let cleanup: Awaited<ReturnType<typeof unstakeRegisteredValidator>>;
    try {
      const { logs } = await runExample({
        file: 'staking-validator.ts',
        key: KEY,
        env: { PRIVATE_KEY: ownerKey, SIGNER_PUBKEY: signerPubkey }
      });

      const hashes = {
        approval: printedHash({ logs, prefix: 'approval sent:' }),
        stake: printedHash({ logs, prefix: 'stake sent:' }),
        restake: printedHash({ logs, prefix: 'restake sent:' }),
        heimdallFee: printedHash({ logs, prefix: 'heimdall fee sent:' })
      };
      const receipts = {
        approval: await successfulReceipt({ hash: hashes.approval, from: owner.address }),
        stake: await successfulReceipt({ hash: hashes.stake, from: owner.address }),
        restake: await successfulReceipt({ hash: hashes.restake, from: owner.address }),
        heimdallFee: await successfulReceipt({ hash: hashes.heimdallFee, from: owner.address })
      };

      // The stake registered a validator for the owner, signed by the generated key.
      const [staked, ...otherStaked] = parseEventLogs({
        abi: stakingInfoAbi,
        eventName: 'Staked',
        logs: receipts.stake.logs
      });
      if (staked === undefined) expect.fail('the stake emitted no Staked event');
      expect(otherStaked).length(0);
      const validatorId = staked.args.validatorId;
      expect(validatorId > NODE_BACKED_VALIDATORS, 'a validator the devnet has no node for').equals(
        true
      );
      expect(isAddressEqual(staked.args.signer, signer.address)).equals(true);
      expect(staked.args.amount).equals(minDeposit);
      expect(await validatorIdOf(owner.address)).equals(validatorId);
      const nft = await l1.readContract({
        address: StakeManager,
        abi: stakeManagerAbi,
        functionName: 'NFTContract'
      });
      expect(
        isAddressEqual(
          await l1.readContract({
            address: nft,
            abi: dummyErc721Abi,
            functionName: 'ownerOf',
            args: [validatorId]
          }),
          owner.address
        )
      ).equals(true);
      const registered = await validatorAt({
        validatorId,
        blockNumber: receipts.heimdallFee.blockNumber
      });
      expect(registered[0], 'stake of the new validator').equals(minDeposit);
      expect(isAddressEqual(registered[5], signer.address)).equals(true);
      expect(registered[7]).equals(STATUS_ACTIVE);
      // acceptDelegation: true deploys the validator's ValidatorShare.
      expect(registered[6]).not.equals(zeroAddress);

      // The restake had nothing to add: the stake is what the stake left.
      expect(
        parseEventLogs({
          abi: stakingInfoAbi,
          eventName: 'Restaked',
          args: { validatorId },
          logs: receipts.restake.logs
        })
      ).length(1);
      expect(
        (await validatorAt({ validatorId, blockNumber: receipts.restake.blockNumber }))[0]
      ).equals(minDeposit);

      // The fee top-up is credited to the signer, not to the owner who paid it.
      const topUps = parseEventLogs({
        abi: stakingInfoAbi,
        eventName: 'TopUpFee',
        logs: receipts.heimdallFee.logs
      });
      expect(topUps).length(1);
      expect(isAddressEqual(topUps[0]?.args.user ?? zeroAddress, signer.address)).equals(true);
      expect(topUps[0]?.args.fee).equals(minHeimdallFee);
      const totalFee = (blockNumber: bigint) =>
        l1.readContract({
          address: StakeManager,
          abi: stakeManagerAbi,
          functionName: 'totalHeimdallFee',
          blockNumber
        });
      for (const { blockNumber } of [receipts.stake, receipts.heimdallFee]) {
        expect((await totalFee(blockNumber)) - (await totalFee(blockNumber - 1n))).equals(
          minHeimdallFee
        );
      }

      // The approval covered the stake and both fees, and the three sends that spend it used all of it.
      expect(
        await stakeAllowanceAt({ owner: owner.address, blockNumber: receipts.approval.blockNumber })
      ).equals(cost);
      expect(
        await stakeAllowanceAt({ owner: owner.address, blockNumber: receipts.stake.blockNumber })
      ).equals(minHeimdallFee);
      expect(
        await stakeAllowanceAt({
          owner: owner.address,
          blockNumber: receipts.heimdallFee.blockNumber
        })
      ).equals(0n);
      expect(await stakeAllowanceAt({ owner: owner.address })).equals(0n);
      // The owner paid the stake and two fees, in POL.
      expect(await polBalanceAt({ owner: owner.address })).equals(0n);
    } finally {
      cleanup = await unstakeRegisteredValidator({ privateKey: ownerKey });
    }
    // The cleanup must not have stalled the checkpoints: one more must land after it.
    if (cleanup === undefined) expect.fail('the example registered no validator to unstake');
    await expectCheckpointSince({ label: 'after the cleanup', before: cleanup.after });
  });
});
