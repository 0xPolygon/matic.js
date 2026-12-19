import type { Address, Hash, TransactionReceipt } from 'viem';

/**
 * The example programs in `packages/maticjs/examples/` that move tokens across
 * the PoS bridge or the Plasma bridge, run unchanged against the devnet (see
 * `src/run-example.ts`).
 *
 * Each row runs one example as a program and then reads its effect on the chain
 * with plain viem, not from what the example printed: an example that prints
 * success and moves nothing fails here. Where a row needs a hash, it takes it
 * from a line an example printed, as a reader would, or from a burn the harness
 * made up front (group B and the Plasma exit). The examples run
 * one after another, because they share a key and one process environment.
 *
 * The three groups are the deposits (A), the PoS withdrawals (B) and Plasma
 * (C). Group B burns its tokens in `beforeAll` so that one checkpoint wait
 * covers every burn, and group C does the same for the exit that
 * `plasma-process-exits.ts` pays.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createWalletClient,
  http,
  isAddressEqual,
  isHash,
  parseAbi,
  parseEventLogs,
  zeroAddress
} from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';

import type { PlasmaClient } from '@polygonlabs/maticjs/plasma';

import { buildAdapters, devnetChains, VIEM_POLLING_INTERVAL_MS } from '../src/adapters.ts';
import { dummyErc1155Abi, dummyErc721Abi } from '../src/devnet-abis.ts';
import { keyFor } from '../src/keys.ts';
import { runExample } from '../src/run-example.ts';
import { getTestEnv } from '../src/test-env.ts';
import { pollUntil } from '../src/wait.ts';
import {
  CHECKPOINT_TIMEOUT_MS,
  confirmSuccess,
  CYCLE_TIMEOUT_MS,
  erc1155BalanceOf,
  erc20BalanceOf,
  initPlasma,
  initPos,
  POLL_MS,
  readers,
  waitForCheckpoint,
  waitForExitable,
  waitForStateSync
} from './cycle.ts';
import {
  readStateSyncGasLimit,
  stateCommittedSuccess,
  stateSyncIdsOf,
  UBURU_STATE_SYNC_GAS_LIMIT
} from './state-sync-gas.ts';

const KEY = { suite: 'examples', adapter: 'viem' } as const;
const rows = buildAdapters({ suite: 'examples' });

/** What every erc20 example moves, in the token's base units. */
const AMOUNT = 1_000_000n;
/** What the harness burns for the examples that complete an existing withdrawal. */
const BURN_AMOUNT = 1_000n;
/** The one token id the ERC-721 examples name. */
const ERC721_TOKEN_ID = 42n;
/** The child chain's native-token contract: a burn here is a Plasma exit. */
const NATIVE_TOKEN_CONTRACT = '0x0000000000000000000000000000000000001010';

const allowanceAbi = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)'
]);
const withdrawManagerAbi = parseAbi([
  'event ExitStarted(address indexed exitor, uint256 indexed exitId, address indexed token, uint256 amount, bool isRegularExit)',
  'event Withdraw(uint256 indexed exitId, address indexed user, address indexed token, uint256 amount)'
]);

function rowNamed(name: 'viem' | 'ethers-v5' | 'ethers-v6') {
  return rows.find((row) => row.name === name) ?? expect.fail('no ' + name + ' row');
}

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

/** Every hash after `prefix` on the lines that start with it, in the order printed. */
function printedHashes({ logs, prefix }: { logs: string[]; prefix: string }): Hash[] {
  return logs
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
    .filter((value) => isHash(value));
}

/** A transaction hash the SDK returned as a string, narrowed rather than cast. */
function hashOf(value: string): Hash {
  return isHash(value) ? value : expect.fail('not a transaction hash: ' + value);
}

/** The viem key's own wallet, for the setup the examples assume (minting, resetting an allowance). */
function viemWallet(chain: 'l1' | 'l2') {
  return createWalletClient({
    account: keyFor(KEY),
    chain: devnetChains()[chain],
    transport: http(),
    pollingInterval: VIEM_POLLING_INTERVAL_MS
  });
}

async function erc721OwnerOf({
  client,
  token,
  tokenId
}: {
  client: ReturnType<typeof readers>['l1'];
  token: Address;
  tokenId: bigint;
}): Promise<Address | undefined> {
  try {
    return await client.readContract({
      address: token,
      abi: dummyErc721Abi,
      functionName: 'ownerOf',
      args: [tokenId]
    });
  } catch {
    // pos-portal tokens revert `ownerOf` for an id nobody holds.
    return undefined;
  }
}

/** Mint ERC-1155 tokens to the key, from the key, until it holds `atLeast` of the id. */
async function ensureErc1155({ id, atLeast }: { id: bigint; atLeast: bigint }): Promise<void> {
  const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
  const { l1 } = readers();
  const { address } = keyFor(KEY);
  const have = await erc1155BalanceOf({
    client: l1,
    token: tokens.root.erc1155,
    owner: address,
    id
  });
  if (have >= atLeast) return;
  const hash = await viemWallet('l1').writeContract({
    address: tokens.root.erc1155,
    abi: dummyErc1155Abi,
    functionName: 'mint',
    args: [address, id, atLeast - have]
  });
  expect(await l1.waitForTransactionReceipt({ hash }))
    .property('status')
    .equals('success');
}

describe('examples: PoS bridge deposits', { timeout: CYCLE_TIMEOUT_MS }, () => {
  it('erc20-deposit.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address });
    const l2Before = await erc20BalanceOf({
      client: l2,
      token: tokens.child.erc20,
      owner: address
    });

    const { logs } = await runExample({
      file: 'erc20-deposit.ts',
      key: KEY,
      fill: { 'address of the token on Ethereum': tokens.root.erc20 }
    });

    // The example's own line names the transaction; the chain says what it did.
    const hash = printedHash({ logs, prefix: 'deposit sent:' });
    const receipt = await l1.getTransactionReceipt({ hash });
    expect(receipt).property('status').equals('success');
    expect(isAddressEqual(receipt.from, address)).equals(true);

    expect(await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address })).equals(
      l1Before - AMOUNT
    );
    expect(await erc20BalanceOf({ client: l2, token: tokens.child.erc20, owner: address })).equals(
      l2Before + AMOUNT
    );
  });

  it('send-safely.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address });
    const l2Before = await erc20BalanceOf({
      client: l2,
      token: tokens.child.erc20,
      owner: address
    });

    // The example keeps its record of what it sent in files of its working directory.
    const directory = mkdtempSync(join(tmpdir(), 'send-safely-'));
    try {
      const { logs } = await runExample({
        file: 'send-safely.ts',
        key: KEY,
        cwd: directory,
        fill: { 'address of the token on Ethereum': tokens.root.erc20 }
      });

      const hash = printedHash({ logs, prefix: 'deposit transaction on Ethereum:' });
      const receipt = await l1.getTransactionReceipt({ hash });
      expect(receipt).property('status').equals('success');
      expect(isAddressEqual(receipt.from, address)).equals(true);
      expect(logs).include('arrived on Polygon');

      expect(await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address })).equals(
        l1Before - AMOUNT
      );
      expect(
        await erc20BalanceOf({ client: l2, token: tokens.child.erc20, owner: address })
      ).equals(l2Before + AMOUNT);
      // A finished deposit leaves no record: the next run starts another one.
      expect(readdirSync(directory)).deep.equals([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('prepare-and-send.ts', async () => {
    const { tokens, addresses } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address });
    const l2Before = await erc20BalanceOf({
      client: l2,
      token: tokens.child.erc20,
      owner: address
    });

    const { logs } = await runExample({
      file: 'prepare-and-send.ts',
      key: KEY,
      fill: { 'address of the token on Ethereum': tokens.root.erc20 }
    });

    // The example sends the approval and then the deposit from its own wallet.
    const [approval, deposit] = printedHashes({ logs, prefix: 'sent:' });
    if (approval === undefined || deposit === undefined) {
      expect.fail('the example printed fewer than two "sent: <hash>" lines: ' + logs.join(' | '));
    }
    const approvalReceipt = await l1.getTransactionReceipt({ hash: approval });
    expect(approvalReceipt).property('status').equals('success');
    expect(isAddressEqual(approvalReceipt.to ?? zeroAddress, tokens.root.erc20)).equals(true);
    const depositReceipt = await l1.getTransactionReceipt({ hash: deposit });
    expect(depositReceipt).property('status').equals('success');
    expect(isAddressEqual(depositReceipt.to ?? zeroAddress, addresses.RootChainManager)).equals(
      true
    );

    expect(await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address })).equals(
      l1Before - AMOUNT
    );
    // The example does not wait for Polygon. Later rows read the L2 balance, so wait here.
    await waitForStateSync({
      read: () => erc20BalanceOf({ client: l2, token: tokens.child.erc20, owner: address }),
      done: (balance) => balance === l2Before + AMOUNT,
      label: 'prepare-and-send.ts deposit on L2'
    });
  });

  it('tx-options.ts', async () => {
    const { tokens, addresses } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1 } = readers();
    const { address } = keyFor(KEY);
    const token = tokens.root.erc20;
    const allowance = () =>
      l1.readContract({
        address: token,
        abi: allowanceAbi,
        functionName: 'allowance',
        args: [address, addresses.ERC20Predicate]
      });
    // The example never spends its allowance, so an earlier run's would read the same afterwards.
    if ((await allowance()) !== 0n) {
      const hash = await viemWallet('l1').writeContract({
        address: token,
        abi: allowanceAbi,
        functionName: 'approve',
        args: [addresses.ERC20Predicate, 0n]
      });
      expect(await l1.waitForTransactionReceipt({ hash }))
        .property('status')
        .equals('success');
    }

    // The allowance is 0 here: the approval is a reader's first, a write to an empty storage slot,
    // and the SDK's own gas estimate has to cover it.
    const { logs } = await runExample({
      file: 'tx-options.ts',
      key: KEY,
      fill: { 'address of the token on Ethereum': token }
    });

    // What the example passed as TxOptions is what the chain mined, and the approval took effect.
    const hash = printedHash({ logs, prefix: 'approval sent:' });
    const sent = await l1.getTransaction({ hash });
    expect(isAddressEqual(sent.from, address)).equals(true);
    expect(sent.to === null ? undefined : isAddressEqual(sent.to, token)).equals(true);
    expect(sent)
      .property('maxFeePerGas')
      .equals(60n * 10n ** 9n);
    expect(sent)
      .property('maxPriorityFeePerGas')
      .equals(2n * 10n ** 9n);
    expect(await l1.getTransactionReceipt({ hash }))
      .property('status')
      .equals('success');
    expect(await allowance()).equals(1_000_000n);
  });

  // Token #42 can be deposited once per devnet, and the deposit fails on L2 by
  // design (see deposit-replay.ts below), so a second run on one devnet has
  // nothing to deposit. CI boots a fresh devnet every run.
  let tokenSkip: string | undefined;
  // A skip is honest on a reused devnet. CI boots a fresh one, where a skip would leave two rows
  // unrun and the job green, so there the same reason fails the row.
  const skipUnlessCI = (context: { skip: (note?: string) => never }, reason: string): never => {
    if (process.env['CI']) expect.fail(reason);
    return context.skip(reason);
  };
  let depositOf42: Hash | undefined;

  it('erc721-deposit.ts', async (context) => {
    const { tokens, addresses } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1 } = readers();
    const { address } = keyFor(KEY);
    const owner = await erc721OwnerOf({
      client: l1,
      token: tokens.root.erc721,
      tokenId: ERC721_TOKEN_ID
    });
    if (owner === undefined) {
      const hash = await viemWallet('l1').writeContract({
        address: tokens.root.erc721,
        abi: dummyErc721Abi,
        functionName: 'mint',
        args: [ERC721_TOKEN_ID]
      });
      expect(await l1.waitForTransactionReceipt({ hash }))
        .property('status')
        .equals('success');
    } else if (!isAddressEqual(owner, address)) {
      tokenSkip =
        'DummyERC721 #42 is held by ' +
        owner +
        ' on L1, from an earlier deposit on this devnet: boot a fresh devnet';
      skipUnlessCI(context, tokenSkip);
    }

    const { logs } = await runExample({
      file: 'erc721-deposit.ts',
      key: KEY,
      fill: { 'address of the collection on Ethereum': tokens.root.erc721 }
    });

    const deposit = printedHash({ logs, prefix: 'deposited in transaction' });
    expect(await l1.getTransactionReceipt({ hash: deposit }))
      .property('status')
      .equals('success');
    // The predicate holds the token while it lives on L2.
    expect(
      await erc721OwnerOf({ client: l1, token: tokens.root.erc721, tokenId: ERC721_TOKEN_ID })
    ).equals(addresses.ERC721Predicate);
    expect(await stateSyncIdsOf(deposit)).length(1);
    depositOf42 = deposit;
  });

  // The devnet boots with Uburu's 160,000-gas cap per state-sync record, and
  // minting an ERC-721 on L2 needs about 213,000, so this deposit is committed
  // FAILED on L2: the delivery failure deposit-replay.ts exists to retry.
  it('deposit-replay.ts', async (context) => {
    if (tokenSkip !== undefined) skipUnlessCI(context, tokenSkip);
    const deposit = depositOf42 ?? expect.fail('erc721-deposit.ts did not record its deposit');
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l2 } = readers();
    const { address } = keyFor(KEY);
    expect(await readStateSyncGasLimit(), 'the state-sync limit the devnet boots with').equals(
      UBURU_STATE_SYNC_GAS_LIMIT
    );
    const [stateId] = await stateSyncIdsOf(deposit);
    if (stateId === undefined) expect.fail('no state-sync id in ' + deposit);
    expect(
      await stateCommittedSuccess({ stateId, label: 'ERC-721 deposit ' + deposit }),
      'the deposit is committed failed on L2'
    ).equals(false);
    expect(
      await erc721OwnerOf({ client: l2, token: tokens.child.erc721, tokenId: ERC721_TOKEN_ID })
    ).equals(undefined);

    const { logs } = await runExample({
      file: 'deposit-replay.ts',
      key: KEY,
      env: { DEPOSIT_TX_HASH: deposit }
    });

    const replay = printedHash({ logs, prefix: 'replay sent:' });
    expect(await l2.getTransactionReceipt({ hash: replay }))
      .property('status')
      .equals('success');
    expect(
      await erc721OwnerOf({ client: l2, token: tokens.child.erc721, tokenId: ERC721_TOKEN_ID })
    ).equals(address);
  });

  it('erc1155-deposit.ts', async () => {
    const { tokens, addresses } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    // This example and the next one deposit 10 of id 1 between them.
    await ensureErc1155({ id: 1n, atLeast: 10n });
    const balance = ({ client, token }: { client: typeof l1; token: Address }) =>
      erc1155BalanceOf({ client, token, owner: address, id: 1n });
    const l1Before = await balance({ client: l1, token: tokens.root.erc1155 });
    const l2Before = await balance({ client: l2, token: tokens.child.erc1155 });

    const { logs } = await runExample({
      file: 'erc1155-deposit.ts',
      key: KEY,
      fill: { 'address of the contract on Ethereum': tokens.root.erc1155 }
    });

    const deposit = printedHash({ logs, prefix: 'deposited in transaction' });
    expect(await l1.getTransactionReceipt({ hash: deposit }))
      .property('status')
      .equals('success');
    expect(await balance({ client: l1, token: tokens.root.erc1155 })).equals(l1Before - 5n);
    await waitForStateSync({
      read: () => balance({ client: l2, token: tokens.child.erc1155 }),
      done: (value) => value === l2Before + 5n,
      label: 'erc1155-deposit.ts tokens on L2'
    });
    // The example asked the bridge's predicate for approval first.
    const approved = await l1.readContract({
      address: tokens.root.erc1155,
      abi: parseAbi([
        'function isApprovedForAll(address owner, address operator) view returns (bool)'
      ]),
      functionName: 'isApprovedForAll',
      args: [address, addresses.ERC1155Predicate]
    });
    expect(approved).equals(true);
  });

  it('erc1155-deposit-many.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    await ensureErc1155({ id: 1n, atLeast: 5n });
    await ensureErc1155({ id: 2n, atLeast: 3n });
    const balance = ({ client, token, id }: { client: typeof l1; token: Address; id: bigint }) =>
      erc1155BalanceOf({ client, token, owner: address, id });
    const l1Before = [
      await balance({ client: l1, token: tokens.root.erc1155, id: 1n }),
      await balance({ client: l1, token: tokens.root.erc1155, id: 2n })
    ];
    const l2Before = [
      await balance({ client: l2, token: tokens.child.erc1155, id: 1n }),
      await balance({ client: l2, token: tokens.child.erc1155, id: 2n })
    ];

    const { logs } = await runExample({
      file: 'erc1155-deposit-many.ts',
      key: KEY,
      fill: { 'address of the contract on Ethereum': tokens.root.erc1155 }
    });

    const deposit = printedHash({ logs, prefix: 'deposit sent:' });
    expect(await l1.getTransactionReceipt({ hash: deposit }))
      .property('status')
      .equals('success');
    expect(await balance({ client: l1, token: tokens.root.erc1155, id: 1n })).equals(
      (l1Before[0] ?? 0n) - 5n
    );
    expect(await balance({ client: l1, token: tokens.root.erc1155, id: 2n })).equals(
      (l1Before[1] ?? 0n) - 3n
    );
    // Wait for both ids to arrive, so the transfer below has its tokens on L2.
    await waitForStateSync({
      read: async () => [
        await balance({ client: l2, token: tokens.child.erc1155, id: 1n }),
        await balance({ client: l2, token: tokens.child.erc1155, id: 2n })
      ],
      done: ([one, two]) => one === (l2Before[0] ?? 0n) + 5n && two === (l2Before[1] ?? 0n) + 3n,
      label: 'erc1155-deposit-many.ts tokens on L2'
    });
  });

  it('erc1155-transfer.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l2 } = readers();
    const { address } = keyFor(KEY);
    const recipient = rowNamed('ethers-v5').address;
    const balance = (owner: Address) =>
      erc1155BalanceOf({ client: l2, token: tokens.child.erc1155, owner, id: 1n });
    const senderBefore = await balance(address);
    const recipientBefore = await balance(recipient);
    expect(senderBefore >= 2n, 'the sender holds the tokens to transfer on L2').equals(true);

    const { logs } = await runExample({
      file: 'erc1155-transfer.ts',
      key: KEY,
      fill: {
        'address of the contract on Polygon': tokens.child.erc1155,
        'address of the recipient': recipient
      }
    });

    const transfer = printedHash({ logs, prefix: 'transfer sent:' });
    expect(await l2.getTransactionReceipt({ hash: transfer }))
      .property('status')
      .equals('success');
    expect(await balance(recipient)).equals(recipientBefore + 2n);
    expect(await balance(address)).equals(senderBefore - 2n);
  });
});

describe('examples: PoS withdrawals', { timeout: CYCLE_TIMEOUT_MS }, () => {
  // One burn per example that completes an existing withdrawal, made up front so a
  // single checkpoint wait covers all of them. The viem key sends three, in order.
  let burns!: Record<
    'withdraw-complete' | 'advanced-exit' | 'catch-error' | 'ethers-v6' | 'ethers-v5',
    Hash
  >;

  beforeAll(async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const burn = async (name: 'viem' | 'ethers-v5' | 'ethers-v6'): Promise<Hash> => {
      const pos = await initPos(rowNamed(name));
      const receipt = await confirmSuccess(
        await pos.child.erc20(tokens.child.erc20).startWithdraw(BURN_AMOUNT)
      );
      return hashOf(receipt.transactionHash);
    };
    const { l2 } = readers();
    const l2Balance = await erc20BalanceOf({
      client: l2,
      token: tokens.child.erc20,
      owner: keyFor(KEY).address
    });
    expect(
      l2Balance >= AMOUNT + 3n * BURN_AMOUNT,
      'the viem key holds the tokens that erc20-withdraw.ts and three burns need on L2'
    ).equals(true);

    const [viem, v6, v5] = await Promise.all([
      (async () => {
        const hashes: Hash[] = [];
        for (let count = 0; count < 3; count++) hashes.push(await burn('viem'));
        return hashes;
      })(),
      burn('ethers-v6'),
      burn('ethers-v5')
    ]);
    burns = {
      'withdraw-complete': viem[0] ?? expect.fail('no first burn'),
      'advanced-exit': viem[1] ?? expect.fail('no second burn'),
      'catch-error': viem[2] ?? expect.fail('no third burn'),
      'ethers-v6': v6,
      'ethers-v5': v5
    };

    const pos = await initPos(rowNamed('viem'));
    for (const hash of [...viem, v6, v5]) {
      await waitForCheckpoint({ pos, burnHash: hash, label: 'burn ' + hash });
    }
  }, CYCLE_TIMEOUT_MS);

  /** The exit of a burn reads exited, and paid the account its tokens, whichever key made it. */
  async function expectExited({
    name,
    burnTxHash,
    l1Before
  }: {
    name: 'viem' | 'ethers-v5' | 'ethers-v6';
    burnTxHash: Hash;
    l1Before: bigint;
  }): Promise<void> {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const row = rowNamed(name);
    expect(
      await erc20BalanceOf({ client: readers().l1, token: tokens.root.erc20, owner: row.address })
    ).equals(l1Before + BURN_AMOUNT);
    const pos = await initPos(row);
    expect(await pos.parent.erc20(tokens.root.erc20).getWithdrawExitStatus(burnTxHash)).deep.equals(
      { exited: true }
    );
  }

  const l1BalanceOf = (owner: Address) =>
    erc20BalanceOf({
      client: readers().l1,
      token: getTestEnv().E2E_ADDRESSES_JSON.tokens.root.erc20,
      owner
    });

  it('erc20-withdraw.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address });
    const l2Before = await erc20BalanceOf({
      client: l2,
      token: tokens.child.erc20,
      owner: address
    });

    const { logs } = await runExample({
      file: 'erc20-withdraw.ts',
      key: KEY,
      fill: {
        'address of the token on Polygon': tokens.child.erc20,
        'address of the token on Ethereum': tokens.root.erc20
      }
    });

    const burn = printedHash({ logs, prefix: 'burned on Polygon in transaction' });
    expect(await l2.getTransactionReceipt({ hash: burn }))
      .property('status')
      .equals('success');
    const exit = printedHash({ logs, prefix: 'exit sent:' });
    expect(await l1.getTransactionReceipt({ hash: exit }))
      .property('status')
      .equals('success');
    expect(logs).include('withdrawn');

    expect(await erc20BalanceOf({ client: l2, token: tokens.child.erc20, owner: address })).equals(
      l2Before - AMOUNT
    );
    expect(await erc20BalanceOf({ client: l1, token: tokens.root.erc20, owner: address })).equals(
      l1Before + AMOUNT
    );
    const pos = await initPos(rowNamed('viem'));
    expect(await pos.parent.erc20(tokens.root.erc20).getWithdrawExitStatus(burn)).deep.equals({
      exited: true
    });
  });

  it('withdraw-complete.ts', async () => {
    const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await l1BalanceOf(address);

    const { logs } = await runExample({
      file: 'withdraw-complete.ts',
      key: KEY,
      env: { BURN_TX_HASH: burns['withdraw-complete'] },
      fill: { 'address of the token on Ethereum': tokens.root.erc20 }
    });

    const exit = printedHash({ logs, prefix: 'exit sent:' });
    expect(await l1.getTransactionReceipt({ hash: exit }))
      .property('status')
      .equals('success');
    expect(logs).include('withdrawn');
    await expectExited({ name: 'viem', burnTxHash: burns['withdraw-complete'], l1Before });
  });

  it('advanced-exit.ts', async () => {
    const { l1 } = readers();
    const { address } = keyFor(KEY);
    const l1Before = await l1BalanceOf(address);

    const { logs } = await runExample({
      file: 'advanced-exit.ts',
      key: KEY,
      env: { BURN_TX_HASH: burns['advanced-exit'] }
    });

    const exit = printedHash({ logs, prefix: 'exit sent:' });
    expect(await l1.getTransactionReceipt({ hash: exit }))
      .property('status')
      .equals('success');
    await expectExited({ name: 'viem', burnTxHash: burns['advanced-exit'], l1Before });
  });

  // catch-error runs twice on one burn. The first run completes the withdrawal. On the
  // second, the contract refuses the exit before anything is sent: the example
  // catches that, prints it and returns, so the run resolves with no transaction sent.
  describe.each([
    { file: 'catch-error.ts', name: 'viem', burn: 'catch-error', refusal: 'refused before sending:' },
    {
      file: 'catch-error-ethers-v6.ts',
      name: 'ethers-v6',
      burn: 'ethers-v6',
      refusal: 'the call would revert'
    },
    {
      file: 'ethers-v5/catch-error-ethers-v5.ts',
      name: 'ethers-v5',
      burn: 'ethers-v5',
      refusal: 'the call would revert'
    }
  ] as const)('$file', ({ file, name, burn, refusal }) => {
    it('completes the withdrawal, then refuses the same exit without sending', async () => {
      const { tokens } = getTestEnv().E2E_ADDRESSES_JSON;
      const { l1 } = readers();
      const { address } = rowNamed(name);
      const burnTxHash = burns[burn];
      const fill = {
        'address of the token on Ethereum': tokens.root.erc20,
        'hash of the burn transaction on Polygon': burnTxHash
      };
      const l1Before = await l1BalanceOf(address);

      const first = await runExample({ file, key: { suite: 'examples', adapter: name }, fill });
      const exit = printedHash({ logs: first.logs, prefix: 'exit sent:' });
      expect(await l1.getTransactionReceipt({ hash: exit }))
        .property('status')
        .equals('success');
      expect(first.errors, 'what the first run reported as failed').deep.equals([]);
      await expectExited({ name, burnTxHash, l1Before });

      const nonce = () => l1.getTransactionCount({ address, blockTag: 'pending' });
      const nonceBefore = await nonce();
      const second = await runExample({ file, key: { suite: 'examples', adapter: name }, fill });
      expect(second.logs.some((line) => line.startsWith('exit sent:'))).equals(false);
      // The first error line is the branch that handles a refusal before sending.
      expect(
        second.errors[0]?.startsWith(refusal),
        'what the second run reported: ' + second.errors.join(' | ')
      ).equals(true);
      expect(await nonce(), 'transactions sent by the second run').equals(nonceBefore);
      expect(await l1BalanceOf(address)).equals(l1Before + BURN_AMOUNT);
    });
  });
});

describe('examples: Plasma', { timeout: CYCLE_TIMEOUT_MS }, () => {
  // The exit that plasma-process-exits.ts pays, burned up front so one checkpoint wait
  // covers it. Its confirm is sent only after plasma-withdraw.ts has been paid: that
  // example's payout processes the whole MATIC queue, so an exit confirmed and ready
  // before then is paid by it, and plasma-process-exits.ts finds the queue empty.
  const PROCESS_EXITS_AMOUNT = 2_000_000n;
  let processExitsBurn: Hash;
  let plasma: PlasmaClient;

  const pol = () => plasma.parent.erc20(getTestEnv().E2E_ADDRESSES_JSON.addresses.PolToken);
  const polBalance = (owner: Address) =>
    erc20BalanceOf({
      client: readers().l1,
      token: getTestEnv().E2E_ADDRESSES_JSON.addresses.PolToken,
      owner
    });

  /** The `ExitStarted` events the withdraw manager logged in a receipt. */
  function startedIn(receipt: TransactionReceipt) {
    const { WithdrawManager } = getTestEnv().E2E_ADDRESSES_JSON.addresses;
    return parseEventLogs({
      abi: withdrawManagerAbi,
      eventName: 'ExitStarted',
      logs: receipt.logs
    }).filter((event) => isAddressEqual(event.address, WithdrawManager));
  }

  /** The `Withdraw` events the withdraw manager logged in a receipt: the exits it paid. */
  function paidIn(receipt: TransactionReceipt) {
    const { WithdrawManager } = getTestEnv().E2E_ADDRESSES_JSON.addresses;
    return parseEventLogs({
      abi: withdrawManagerAbi,
      eventName: 'Withdraw',
      logs: receipt.logs
    }).filter((event) => isAddressEqual(event.address, WithdrawManager));
  }

  async function waitForCheckpointed(burnTxHash: Hash): Promise<void> {
    await pollUntil({
      fn: async () => {
        const status = await pol().getWithdrawStatus({ burnTxHash });
        return !status.exited && status.reason === 'not-confirmed' ? true : undefined;
      },
      pollMs: POLL_MS,
      timeoutMs: CHECKPOINT_TIMEOUT_MS,
      label: 'checkpoint: Plasma burn ' + burnTxHash
    });
  }

  beforeAll(async () => {
    const row = rowNamed('viem');
    const { address } = row;
    const { l2 } = readers();
    plasma = await initPlasma(row);

    // A payout comes out of POL that Plasma deposits left in the deposit manager, and an
    // earlier file may have left none. A reader of these examples has deposited.
    const deposit = 10n ** 15n;
    const nativeBefore = await l2.getBalance({ address });
    await confirmSuccess(await pol().approve(deposit));
    await confirmSuccess(await pol().deposit(deposit, address));
    await waitForStateSync({
      read: () => l2.getBalance({ address }),
      done: (balance) => balance === nativeBefore + deposit,
      label: 'native balance on L2 after the Plasma POL deposit'
    });

    const burn = await confirmSuccess(
      await plasma.child.erc20(NATIVE_TOKEN_CONTRACT).startWithdraw(PROCESS_EXITS_AMOUNT)
    );
    processExitsBurn = hashOf(burn.transactionHash);
  }, CYCLE_TIMEOUT_MS);

  it('plasma-withdraw.ts', async () => {
    const { addresses } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1, l2 } = readers();
    const { address } = keyFor(KEY);
    const fill = {
      'address of the token on Polygon': NATIVE_TOKEN_CONTRACT,
      'address of the token on Ethereum': addresses.PolToken
    };
    const step = (env: Record<string, string>) =>
      runExample({ file: 'plasma-withdraw.ts', key: KEY, env, fill });

    // Run 1 burns, and prints the hash every later run is given.
    const burnRun = await step({});
    const burnTxHash = printedHash({ logs: burnRun.logs, prefix: 'BURN_TX_HASH=' });
    const burnReceipt = await l2.getTransactionReceipt({ hash: burnTxHash });
    expect(burnReceipt).property('status').equals('success');
    expect(isAddressEqual(burnReceipt.from, address)).equals(true);
    // Run 2 confirms, once the burn is checkpointed, and prints the confirm's hash.
    await waitForCheckpointed(burnTxHash);
    const confirmRun = await step({ BURN_TX_HASH: burnTxHash, SEND_CONFIRM: 'yes' });
    const confirmTxHash = printedHash({ logs: confirmRun.logs, prefix: 'CONFIRM_TX_HASH=' });
    const confirmReceipt = await l1.getTransactionReceipt({ hash: confirmTxHash });
    expect(confirmReceipt).property('status').equals('success');
    const [started, ...otherStarts] = startedIn(confirmReceipt);
    if (started === undefined) expect.fail('the confirm queued no exit');
    expect(otherStarts).length(0);
    expect(isAddressEqual(started.args.exitor, address)).equals(true);
    expect(isAddressEqual(started.args.token, addresses.MaticToken)).equals(true);
    expect(started.args).property('amount').equals(AMOUNT);

    // Later runs read the status and do the step it asks for: the payout, once the
    // exit window has ended. The devnet's window is one second, so one wait is enough.
    const polBefore = await polBalance(address);
    let payoutRun: Awaited<ReturnType<typeof step>> | undefined;
    for (let attempt = 0; attempt < 5 && payoutRun === undefined; attempt++) {
      await waitForExitable({
        status: () => pol().getWithdrawStatus({ burnTxHash, confirmTxHash }),
        label: 'plasma-withdraw.ts exit of burn ' + burnTxHash
      });
      const run = await step({ BURN_TX_HASH: burnTxHash, CONFIRM_TX_HASH: confirmTxHash });
      if (run.logs.some((line) => line.startsWith('payout sent:'))) payoutRun = run;
    }
    if (payoutRun === undefined) expect.fail('plasma-withdraw.ts never sent the payout');
    expect(payoutRun.logs).include('payout mined: run again to see the result');
    const payout = await l1.getTransactionReceipt({
      hash: printedHash({ logs: payoutRun.logs, prefix: 'payout sent:' })
    });
    expect(payout).property('status').equals('success');
    // The payout paid the exit that the confirm queued, and the account got its tokens.
    expect(paidIn(payout).map((event) => event.args.exitId)).include(started.args.exitId);
    expect(await polBalance(address)).equals(polBefore + AMOUNT);

    // The last run sees the result.
    const last = await step({ BURN_TX_HASH: burnTxHash, CONFIRM_TX_HASH: confirmTxHash });
    expect(last.logs).include('the withdrawal has been paid out');
    expect(await pol().getWithdrawStatus({ burnTxHash, confirmTxHash })).deep.equals({
      exited: true
    });
  });

  it('plasma-process-exits.ts', async () => {
    const { addresses } = getTestEnv().E2E_ADDRESSES_JSON;
    const { l1 } = readers();
    const { address } = keyFor(KEY);

    // The harness's own exit: confirmed now, after plasma-withdraw.ts has been paid.
    await waitForCheckpointed(processExitsBurn);
    const confirm = await confirmSuccess(await pol().confirmWithdraw(processExitsBurn));
    const confirmTxHash = hashOf(confirm.transactionHash);
    const [started, ...otherStarts] = startedIn(
      await l1.getTransactionReceipt({ hash: confirmTxHash })
    );
    if (started === undefined) expect.fail('the confirm queued no exit');
    expect(otherStarts).length(0);
    expect(isAddressEqual(started.args.exitor, address)).equals(true);
    expect(isAddressEqual(started.args.token, addresses.MaticToken)).equals(true);
    expect(started.args).property('amount').equals(PROCESS_EXITS_AMOUNT);
    const exitId = started.args.exitId;

    const ready = await waitForExitable({
      status: () => pol().getWithdrawStatus({ burnTxHash: processExitsBurn, confirmTxHash }),
      label: 'the exit of burn ' + processExitsBurn
    });
    expect(ready, 'the exit is queued and unpaid before the example runs').deep.equals({
      exited: false,
      reason: 'ready-to-process'
    });
    const polBefore = await polBalance(address);

    const { logs } = await runExample({
      file: 'plasma-process-exits.ts',
      key: KEY,
      fill: { 'address of the token on Ethereum': addresses.MaticToken }
    });

    // The queue holds `MATIC`: a native burn is queued under it, not under POL.
    // The devnet's withdraw manager logs no gas stop, so the example takes its other branch.
    const countLine = logs.find((line) => line.startsWith('no gas stop logged; exits processed:'));
    if (countLine === undefined)
      expect.fail('the example printed no gas-stop line: ' + logs.join(' | '));
    const printedCount = Number(countLine.slice('no gas stop logged; exits processed:'.length));
    const receipt = await l1.getTransactionReceipt({
      hash: printedHash({ logs, prefix: 'process exits sent:' })
    });
    expect(receipt).property('status').equals('success');

    // The receipt's own Withdraw logs hold the exit the harness queued, and as many exits as the example counted.
    const paid = paidIn(receipt);
    expect(
      paid.some(
        (event) =>
          event.args.exitId === exitId &&
          isAddressEqual(event.args.user, address) &&
          isAddressEqual(event.args.token, addresses.MaticToken) &&
          event.args.amount === PROCESS_EXITS_AMOUNT
      ),
      "the Withdraw logs of the example's transaction contain exit " + exitId.toString()
    ).equals(true);
    expect(paid, 'exits paid on chain, against the count the example printed').length(printedCount);

    expect(
      await pol().getWithdrawStatus({ burnTxHash: processExitsBurn, confirmTxHash })
    ).deep.equals({ exited: true });
    expect(await polBalance(address)).equals(polBefore + PROCESS_EXITS_AMOUNT);
  });
});
