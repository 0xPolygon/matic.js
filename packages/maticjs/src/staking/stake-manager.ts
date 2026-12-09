/**
 * `StakeManager` — validator-side staking writes and protocol reads,
 * bound to the live StakeManager **proxy** (never the implementation:
 * state lives behind the proxy, and the implementation address changes
 * on every upgrade).
 *
 * Every method takes a params object so a missing or reordered field
 * is a compile error. That matters most for `stakeFor`, whose five
 * on-chain arguments include two adjacent `bytes`/`bool` slots that a
 * positional call can silently swap or drop.
 */

import type { Adapter, Hex, PreparedTx, TxResult } from '../adapter.js';
import type { WriteArgs, WriteName } from '../internal/abi-types.js';
import type { Logger } from '../logger.js';
import type { TxOptions } from '../types.js';

import { StakeManagerABI } from '../abi/StakeManager.js';
import {
  AddressLookupError,
  StakingReadError,
  StakingWriteError,
  withOperation
} from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';

/**
 * Wiring every staking contract wrapper receives from `StakingClient`.
 * Internal: consumers obtain wrappers from `StakingClient.init`.
 */
export interface StakingContractConfig {
  adapter: Adapter;
  /** Resolves the contract address; re-reads the address index so TTL refreshes are picked up. */
  getAddress: () => Promise<Hex>;
  logger: Logger;
  /** Parent chain id every write is pinned to unless the caller overrides `chainId`. */
  l1ChainId: number;
}

/**
 * Pin a write to the network's parent chain. The adapters refuse to
 * broadcast when the wallet's chain differs from `chainId`, so a wallet
 * left on Polygon cannot send a staking tx to the wrong network. A
 * caller-supplied `chainId` still wins (forks, custom deployments).
 */
export function pinChainId(options: TxOptions | undefined, l1ChainId: number): TxOptions {
  return { ...options, chainId: options?.chainId ?? l1ChainId };
}

/**
 * Fixed gas added to `unstake`'s multiplied estimate. `_unstake` writes
 * `validatorStateChanges[currentEpoch + 1]`, two storage slots. If a
 * checkpoint advances the epoch between `eth_estimateGas` and inclusion,
 * and another validator already unstaked in the earlier epoch, execution
 * writes two fresh slots the estimate never saw, and the 1.15 multiplier
 * cannot cover that. Under Amsterdam pricing each fresh slot costs
 * 97,920 more than the already-warm write the estimate priced, so the
 * race costs 2 × 97,920 = 195,840; the 1.25 safety factor on that, rounded,
 * gives 250,000. Before Amsterdam the delta is only 34,200, so this
 * over-provisions there; unused gas is refunded.
 */
export const UNSTAKE_GAS_HEADROOM = 250_000n;

/**
 * The details StakeManager stores for one validator.
 *
 * Returned by {@link StakeManager.getValidator}. Use it to show a
 * validator's stake, rewards, signer and status, or to find its
 * ValidatorShare contract. Amounts are in token base units (wei).
 * @group Find a validator
 */
export interface ValidatorInfo {
  /** The validator's own stake, in token base units (wei). */
  amount: bigint;
  /** The validator's reward as stored by StakeManager, in token base units (wei). */
  reward: bigint;
  /** Epoch in which the validator became active. */
  activationEpoch: bigint;
  /** Epoch in which the validator was deactivated (unstaked); 0 while it has not been. */
  deactivationEpoch: bigint;
  /** A value the StakeManager contract stores for the validator. The contract's source only ever writes 0 to it. */
  jailTime: bigint;
  /** Address of the validator's signer key. */
  signer: Hex;
  /** Address of the validator's ValidatorShare contract. Pass it to `StakingClient.validatorShare`. */
  contractAddress: Hex;
  /** The validator's status as a number: `0n` inactive, `1n` active, `2n` locked, `3n` unstaked. */
  status: bigint;
  /** The validator's commission rate: the percentage of its delegators' rewards that the validator keeps, a whole number from `0n` to `100n`. */
  commissionRate: bigint;
  /** Epoch of the validator's last commission rate change. */
  lastCommissionUpdate: bigint;
  /** Rewards accrued to the validator's delegators, in token base units (wei). */
  delegatorsReward: bigint;
  /** Total stake delegated to the validator, in token base units (wei). */
  delegatedAmount: bigint;
  /** The network's reward-per-stake counter as it stood when this validator's rewards were last settled, multiplied by 10^25. The rewards the validator has earned since then are (the counter now − this value) × its stake ÷ 10^25. Most applications read `reward` and `delegatorsReward` instead. */
  initialRewardPerStake: bigint;
}

/**
 * What to pass when staking as a new validator.
 *
 * Taken by {@link StakeManager.stakeFor} (stakes POL),
 * {@link StakeManager.stakeForMatic} (stakes MATIC) and their `prepare`
 * versions. All five fields are required.
 *
 * Example, the whole of `examples/staking-validator.ts`:
 *
 * {@includeCode ../../examples/staking-validator.ts}
 * @group Run a validator
 */
export interface StakeForParams {
  /** Address that will own the validator NFT (0x-prefixed). */
  user: Hex;
  /** Amount to stake, in token base units (wei). The contract rejects less than the minimum deposit; read it with {@link StakeManager.getMinDeposit}. */
  amount: bigint;
  /** Heimdall fee to deposit along with the stake, in token base units (wei): the first balance the validator has on Heimdall to pay for its node's transactions there; see {@link StakeManager.topUpHeimdallFee}. The contract rejects less than the minimum; read it with {@link StakeManager.getMinHeimdallFee}. */
  heimdallFee: bigint;
  /** Whether the validator accepts delegation from other accounts. */
  acceptDelegation: boolean;
  /** Public key of the validator's signer, as 0x-prefixed hex of exactly 64 bytes (130 characters with `0x`): the uncompressed public key without its leading `04` byte. It is passed to the contract unchanged, and the contract rejects any other length, so a compressed key or a 65-byte key reverts. From a 65-byte uncompressed key (`0x04…`) take `'0x' + key.slice(4)`. The contract also rejects a key whose address is, or has ever been, a validator's signer. */
  signerPubkey: Hex;
}

/**
 * What to pass when moving delegated stake from one validator to another.
 *
 * Taken by {@link StakeManager.migrateDelegation} and
 * {@link StakeManager.prepareMigrateDelegation}.
 *
 * Example, the whole of `examples/staking-migrate-delegation.ts`:
 *
 * {@includeCode ../../examples/staking-migrate-delegation.ts}
 * @group Delegate
 */
export interface MigrateDelegationParams {
  /** ID of the validator the stake is delegated to now. */
  fromValidatorId: bigint;
  /** ID of the validator to move the stake to. It must be 8 or higher: the contract rejects a move to validators 1 to 7. */
  toValidatorId: bigint;
  /** Amount of delegated stake to move, in token base units (wei). */
  amount: bigint;
}

/**
 * What to pass when a validator adds to its own stake.
 *
 * Taken by {@link StakeManager.restake} and {@link StakeManager.prepareRestake}.
 *
 * Example, the whole of `examples/staking-validator.ts`:
 *
 * {@includeCode ../../examples/staking-validator.ts}
 * @group Run a validator
 */
export interface RestakeParams {
  /** ID of the validator whose stake grows. The contract rejects a validator that has unstaked. */
  validatorId: bigint;
  /** Amount of POL to add to the stake, in token base units (wei). It may be `0n` when `stakeRewards` is `true`. */
  amount: bigint;
  /** Whether to add the validator's accrued rewards to the stake as well. */
  stakeRewards: boolean;
}

// `heimdallFee`, not `amount`: the same name `stakeFor` uses for this
// quantity, so a fee can't be mistaken for (or swapped with) a stake
// amount at a call site.
/**
 * What to pass when topping up an account's Heimdall fee balance.
 *
 * Taken by {@link StakeManager.topUpHeimdallFee} and
 * {@link StakeManager.prepareTopUpHeimdallFee}.
 *
 * Example, the whole of `examples/staking-validator.ts`:
 *
 * {@includeCode ../../examples/staking-validator.ts}
 * @group Run a validator
 */
export interface TopUpHeimdallFeeParams {
  /** Address whose Heimdall fee balance is topped up (0x-prefixed). */
  user: Hex;
  /** Fee amount to add, in token base units (wei). The contract rejects less than the minimum; read it with {@link StakeManager.getMinHeimdallFee}. */
  heimdallFee: bigint;
}

/**
 * Identifies one validator by its ID.
 *
 * Taken by the StakeManager methods that act on or read a single validator,
 * such as {@link StakeManager.getValidator}, {@link StakeManager.unstake},
 * {@link StakeManager.claimUnstaked} and
 * {@link StakeManager.withdrawValidatorRewards}. Look up a validator's ID with
 * {@link StakeManager.getValidatorId}.
 * @group Find a validator
 */
export interface ValidatorIdParams {
  /** The validator's ID, as assigned by StakeManager. */
  validatorId: bigint;
}

/**
 * What to pass when a validator changes its commission rate.
 *
 * Taken by {@link StakeManager.updateCommissionRate} and
 * {@link StakeManager.prepareUpdateCommissionRate}.
 *
 * Example, the whole of `examples/staking-validator-settings.ts`:
 *
 * {@includeCode ../../examples/staking-validator-settings.ts}
 * @group Run a validator
 */
export interface UpdateCommissionRateParams {
  /** ID of the validator whose commission rate changes. */
  validatorId: bigint;
  /** The new commission rate: the percentage of its delegators' rewards that the validator keeps, a whole number from `0n` to `100n` (`5n` is 5%). The contract rejects a higher value. It also rejects a change made fewer epochs after the previous change than the withdrawal delay ({@link StakeManager.getWithdrawalDelay}). The value in force is `ValidatorInfo.commissionRate`. */
  commissionRate: bigint;
}

/**
 * What to pass when a validator changes its signer key.
 *
 * Taken by {@link StakeManager.updateSigner} and
 * {@link StakeManager.prepareUpdateSigner}.
 *
 * Example, the whole of `examples/staking-validator-settings.ts`:
 *
 * {@includeCode ../../examples/staking-validator-settings.ts}
 * @group Run a validator
 */
export interface UpdateSignerParams {
  /** ID of the validator whose signer changes. */
  validatorId: bigint;
  /** Public key of the new signer, as 0x-prefixed hex of exactly 64 bytes (130 characters with `0x`): the uncompressed public key without its leading `04` byte. It is passed to the contract unchanged, and the contract rejects any other length, so a compressed key or a 65-byte key reverts. From a 65-byte uncompressed key (`0x04…`) take `'0x' + key.slice(4)`. The contract also rejects a key whose address is, or has ever been, a validator's signer. The contract also limits how often a validator may change its signer, and rejects a change made too soon after the previous one. */
  signerPubkey: Hex;
}

function stakeForArgs(p: StakeForParams): readonly [Hex, bigint, bigint, boolean, Hex] {
  return [p.user, p.amount, p.heimdallFee, p.acceptDelegation, p.signerPubkey];
}

/**
 * The StakeManager contract on Ethereum: look up validators and protocol values, and run a validator.
 *
 * You do not create this yourself. You get it from `staking.stakeManager`,
 * where `staking` is a {@link StakingClient}. Delegators use it to find a
 * validator and its share contract; validators use it to stake, restake,
 * unstake, claim, withdraw rewards and update their commission or signer.
 * Example, the whole of `examples/staking-read.ts`:
 *
 * {@includeCode ../../examples/staking-read.ts}
 *
 * When the SDK detects a problem, a read rejects with `StakingReadError`, a
 * write or `prepare` call with `StakingWriteError`, and `getAddress` with
 * `AddressLookupError`; the specific condition is the error's cause. An
 * error from the wallet, the node or your web3 library is rethrown unchanged.
 * @group Contracts
 */
export class StakeManager {
  private readonly caller: ContractCaller<typeof StakeManagerABI>;
  private readonly l1ChainId: number;

  constructor(config: StakingContractConfig) {
    this.l1ChainId = config.l1ChainId;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: config.getAddress,
      abi: StakeManagerABI,
      isParent: true,
      logger: config.logger
    });
  }

  /**
   * Returns the address of the StakeManager contract the client is using.
   *
   * Useful when another tool needs the StakeManager address, for example as
   * the spender of a token approval made outside this SDK.
   * @returns The 0x-prefixed address of the StakeManager contract.
   */
  async getAddress(): Promise<Hex> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getAddress', mode: 'read' },
      run: () => this.caller.getContractAddress()
    });
  }

  private async write<N extends WriteName<typeof StakeManagerABI>>(
    method: N,
    args: WriteArgs<typeof StakeManagerABI, N>,
    options?: TxOptions,
    gasHeadroom?: bigint
  ): Promise<TxResult> {
    return this.caller.write(method, args, pinChainId(options, this.l1ChainId), { gasHeadroom });
  }

  private async prepare<N extends WriteName<typeof StakeManagerABI>>(
    method: N,
    args: WriteArgs<typeof StakeManagerABI, N>,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return this.caller.prepareWrite(method, args, pinChainId(options, this.l1ChainId));
  }

  // --- writes -------------------------------------------------------

  /**
   * Moves delegated stake from one validator to another.
   *
   * Send it from the delegator's wallet.
   *
   * Example, the whole of `examples/staking-migrate-delegation.ts`:
   *
   * {@includeCode ../../examples/staking-migrate-delegation.ts}
   * @param params - The source and destination validator IDs and the amount to move.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async migrateDelegation(params: MigrateDelegationParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'migrateDelegation', mode: 'write', method: 'migrateDelegation' },
      run: () =>
        this.write(
          'migrateDelegation',
          [params.fromValidatorId, params.toValidatorId, params.amount],
          options
        )
    });
  }

  /**
   * Builds the unsigned delegation-migration transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.migrateDelegation}; it does not estimate gas
   * or contact the wallet.
   * @param params - The source and destination validator IDs and the amount to move.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareMigrateDelegation(
    params: MigrateDelegationParams,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareMigrateDelegation', mode: 'prepare', method: 'migrateDelegation' },
      run: () =>
        this.prepare(
          'migrateDelegation',
          [params.fromValidatorId, params.toValidatorId, params.amount],
          options
        )
    });
  }

  /**
   * Adds POL to a validator's own stake, optionally adding its accrued rewards too.
   *
   * The StakeManager
   * pulls the POL from your wallet, so approve it first with
   * `staking.pol.approveStakeManager`.
   * @param params - The validator ID, the amount to add and whether to restake rewards.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async restake(params: RestakeParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'restake', mode: 'write', method: 'restakePOL' },
      run: () =>
        this.write('restakePOL', [params.validatorId, params.amount, params.stakeRewards], options)
    });
  }

  /**
   * Builds the unsigned restake transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.restake}; it does not estimate gas
   * or contact the wallet.
   * @param params - The validator ID, the amount to add and whether to restake rewards.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareRestake(params: RestakeParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareRestake', mode: 'prepare', method: 'restakePOL' },
      run: () =>
        this.prepare(
          'restakePOL',
          [params.validatorId, params.amount, params.stakeRewards],
          options
        )
    });
  }

  /**
   * Withdraws a validator's accrued rewards, paid in POL.
   *
   * Send it from the wallet that owns the validator; the contract refuses any
   * other sender. It pays the validator's own rewards (`reward` in
   * {@link ValidatorInfo}) to that wallet. Rewards stay in the contract until
   * the validator collects them with this call, adds them to its stake with
   * {@link StakeManager.restake}, or unstakes, which pays them out. Delegators
   * collect theirs with {@link ValidatorShare.withdrawRewards}.
   * @param params - The ID of the validator whose rewards to withdraw.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async withdrawValidatorRewards(
    params: ValidatorIdParams,
    options?: TxOptions
  ): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'withdrawValidatorRewards', mode: 'write', method: 'withdrawRewardsPOL' },
      run: () => this.write('withdrawRewardsPOL', [params.validatorId], options)
    });
  }

  /**
   * Builds the unsigned validator-reward withdrawal transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.withdrawValidatorRewards}; it does not estimate gas
   * or contact the wallet.
   * @param params - The ID of the validator whose rewards to withdraw.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareWithdrawValidatorRewards(
    params: ValidatorIdParams,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareWithdrawValidatorRewards',
        mode: 'prepare',
        method: 'withdrawRewardsPOL'
      },
      run: () => this.prepare('withdrawRewardsPOL', [params.validatorId], options)
    });
  }

  /**
   * Adds to an account's Heimdall fee balance.
   *
   * The Heimdall fee is a balance the validator's account keeps on Heimdall, the chain on which Polygon's validators coordinate, to pay for the transactions the validator's node sends there.
   * A validator deposits a first amount when it stakes ({@link StakeManager.stakeFor});
   * call this when that balance runs low. Any wallet can top up any account:
   * the POL is taken from the sender, so approve the StakeManager first with
   * `staking.pol.approveStakeManager`. The amount must be at least
   * {@link StakeManager.getMinHeimdallFee}.
   * @param params - The account to top up and the fee amount.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async topUpHeimdallFee(params: TopUpHeimdallFeeParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'topUpHeimdallFee', mode: 'write', method: 'topUpForFee' },
      run: () => this.write('topUpForFee', [params.user, params.heimdallFee], options)
    });
  }

  /**
   * Builds the unsigned Heimdall fee top-up transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.topUpHeimdallFee}; it does not estimate gas
   * or contact the wallet.
   * @param params - The account to top up and the fee amount.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareTopUpHeimdallFee(
    params: TopUpHeimdallFeeParams,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareTopUpHeimdallFee', mode: 'prepare', method: 'topUpForFee' },
      run: () => this.prepare('topUpForFee', [params.user, params.heimdallFee], options)
    });
  }

  /**
   * Starts a validator's exit from the validator set.
   *
   * Once the withdrawal delay has passed (see
   * {@link StakeManager.getWithdrawalDelay}), claim the stake with
   * {@link StakeManager.claimUnstaked}. The estimated gas limit gets 250,000
   * extra gas, because a checkpoint landing between estimation and inclusion
   * can make the call write storage the estimate did not see. Unused gas is
   * refunded, but the wallet must hold enough ETH for the full limit when
   * sending. An explicit `gasLimit` is used as given.
   * @param params - The ID of the validator to unstake.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async unstake(params: ValidatorIdParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'unstake', mode: 'write', method: 'unstakePOL' },
      run: () => this.write('unstakePOL', [params.validatorId], options, UNSTAKE_GAS_HEADROOM)
    });
  }

  /**
   * Builds the unsigned unstake transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.unstake}; it does not estimate gas
   * or contact the wallet.
   * The extra gas that {@link StakeManager.unstake} adds is not part of a
   * prepared transaction; the wallet that sends it sets the gas limit.
   * @param params - The ID of the validator to unstake.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareUnstake(params: ValidatorIdParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareUnstake', mode: 'prepare', method: 'unstakePOL' },
      run: () => this.prepare('unstakePOL', [params.validatorId], options)
    });
  }

  /**
   * Claims an unstaked validator's stake, paid in POL, once the withdrawal delay has passed.
   *
   * Call it after {@link StakeManager.unstake}, once the withdrawal delay has passed.
   * @param params - The ID of the unstaked validator.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async claimUnstaked(params: ValidatorIdParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'claimUnstaked', mode: 'write', method: 'unstakeClaimPOL' },
      run: () => this.write('unstakeClaimPOL', [params.validatorId], options)
    });
  }

  /**
   * Builds the unsigned unstaked-stake claim transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.claimUnstaked}; it does not estimate gas
   * or contact the wallet.
   * @param params - The ID of the unstaked validator.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareClaimUnstaked(params: ValidatorIdParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareClaimUnstaked', mode: 'prepare', method: 'unstakeClaimPOL' },
      run: () => this.prepare('unstakeClaimPOL', [params.validatorId], options)
    });
  }

  /**
   * Stakes MATIC to register a new validator.
   *
   * The StakeManager pulls the MATIC from your wallet, so
   * approve it first with `staking.matic.approveStakeManager`. To stake
   * POL, use {@link StakeManager.stakeFor}.
   * @param params - The validator owner, stake amount, Heimdall fee, delegation flag and signer public key.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async stakeForMatic(params: StakeForParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'stakeForMatic', mode: 'write', method: 'stakeFor' },
      run: () => this.write('stakeFor', stakeForArgs(params), options)
    });
  }

  /**
   * Builds the unsigned MATIC validator-stake transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.stakeForMatic}; it does not estimate gas
   * or contact the wallet.
   * @param params - The validator owner, stake amount, Heimdall fee, delegation flag and signer public key.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareStakeForMatic(params: StakeForParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareStakeForMatic', mode: 'prepare', method: 'stakeFor' },
      run: () => this.prepare('stakeFor', stakeForArgs(params), options)
    });
  }

  /**
   * Stakes POL to register a new validator.
   *
   * The StakeManager pulls the POL from your wallet, so
   * approve it first with `staking.pol.approveStakeManager`. Check
   * {@link StakeManager.getMinDeposit} and {@link StakeManager.getMinHeimdallFee}
   * for the minimum amounts.
   *
   * Example, the whole of `examples/staking-validator.ts`, which also restakes and tops up the Heimdall fee:
   *
   * {@includeCode ../../examples/staking-validator.ts}
   * @param params - The validator owner, stake amount, Heimdall fee, delegation flag and signer public key.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async stakeFor(params: StakeForParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'stakeFor', mode: 'write', method: 'stakeForPOL' },
      run: () => this.write('stakeForPOL', stakeForArgs(params), options)
    });
  }

  /**
   * Builds the unsigned POL validator-stake transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.stakeFor}; it does not estimate gas
   * or contact the wallet.
   * @param params - The validator owner, stake amount, Heimdall fee, delegation flag and signer public key.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareStakeFor(params: StakeForParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareStakeFor', mode: 'prepare', method: 'stakeForPOL' },
      run: () => this.prepare('stakeForPOL', stakeForArgs(params), options)
    });
  }

  /**
   * Changes the commission rate a validator charges its delegators.
   *
   * Send it from the validator's wallet.
   * @param params - The validator ID and the new commission rate.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async updateCommissionRate(
    params: UpdateCommissionRateParams,
    options?: TxOptions
  ): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'updateCommissionRate', mode: 'write', method: 'updateCommissionRate' },
      run: () =>
        this.write('updateCommissionRate', [params.validatorId, params.commissionRate], options)
    });
  }

  /**
   * Builds the unsigned commission-rate update transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.updateCommissionRate}; it does not estimate gas
   * or contact the wallet.
   * @param params - The validator ID and the new commission rate.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareUpdateCommissionRate(
    params: UpdateCommissionRateParams,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareUpdateCommissionRate',
        mode: 'prepare',
        method: 'updateCommissionRate'
      },
      run: () =>
        this.prepare('updateCommissionRate', [params.validatorId, params.commissionRate], options)
    });
  }

  /**
   * Changes a validator's signer key.
   *
   * The signer is the key the validator's node signs with; it is separate
   * from the wallet that owns the validator. Call this when the node gets a
   * new signing key. Send it from the wallet that owns the
   * validator; the contract refuses any other sender.
   * @param params - The validator ID and the new signer's public key.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async updateSigner(params: UpdateSignerParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'updateSigner', mode: 'write', method: 'updateSigner' },
      run: () => this.write('updateSigner', [params.validatorId, params.signerPubkey], options)
    });
  }

  /**
   * Builds the unsigned signer update transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link StakeManager.updateSigner}; it does not estimate gas
   * or contact the wallet.
   * @param params - The validator ID and the new signer's public key.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the StakeManager address as `to` and the encoded call as `data`.
   */
  async prepareUpdateSigner(params: UpdateSignerParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareUpdateSigner', mode: 'prepare', method: 'updateSigner' },
      run: () => this.prepare('updateSigner', [params.validatorId, params.signerPubkey], options)
    });
  }

  // --- reads --------------------------------------------------------

  /**
   * Reads the details StakeManager stores for one validator.
   *
   * Use it to show a validator's stake, rewards, signer, commission and
   * status, or to get its ValidatorShare address.
   * @param params - The validator's ID.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The validator's stored details.
   */
  async getValidator(params: ValidatorIdParams, options?: TxOptions): Promise<ValidatorInfo> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getValidator', mode: 'read', method: 'validators' },
      run: async () => {
        const t = await this.caller.read('validators', [params.validatorId], options);
        return {
          amount: t[0],
          reward: t[1],
          activationEpoch: t[2],
          deactivationEpoch: t[3],
          jailTime: t[4],
          signer: t[5],
          contractAddress: t[6],
          status: t[7],
          commissionRate: t[8],
          lastCommissionUpdate: t[9],
          delegatorsReward: t[10],
          delegatedAmount: t[11],
          initialRewardPerStake: t[12]
        };
      }
    });
  }

  /**
   * Reads the address of a validator's ValidatorShare contract.
   *
   * Pass the result to {@link StakingClient.validatorShare} to delegate to
   * that validator or read your delegation.
   * @param params - The validator's ID.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The 0x-prefixed address of the validator's ValidatorShare contract.
   */
  async getValidatorContract(params: ValidatorIdParams, options?: TxOptions): Promise<Hex> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getValidatorContract', mode: 'read', method: 'getValidatorContract' },
      run: () => this.caller.read('getValidatorContract', [params.validatorId], options)
    });
  }

  /**
   * Reads the ID of the validator owned by an address.
   *
   * The address must be the owner of the validator NFT, not the validator's
   * signer key. Use the ID with the other StakeManager methods.
   * @param params - `user`: the 0x-prefixed address that owns the validator NFT.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The validator's ID.
   */
  async getValidatorId(params: { user: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getValidatorId', mode: 'read', method: 'getValidatorId' },
      run: () => this.caller.read('getValidatorId', [params.user], options)
    });
  }

  /**
   * Reads the total stake delegated to a validator.
   *
   * Use it to show how much delegators have staked with a validator, without
   * reading the validator's whole record.
   * @param params - The validator's ID.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The delegated amount, in token base units (wei).
   */
  async getDelegatedAmount(params: ValidatorIdParams, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getDelegatedAmount', mode: 'read', method: 'delegatedAmount' },
      run: () => this.caller.read('delegatedAmount', [params.validatorId], options)
    });
  }

  /**
   * Reads a validator's own stake.
   *
   * Use it to show what the validator itself has staked; the stake of its
   * delegators is {@link StakeManager.getDelegatedAmount}.
   * @param params - The validator's ID.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The validator's stake, in token base units (wei).
   */
  async getValidatorStake(params: ValidatorIdParams, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getValidatorStake', mode: 'read', method: 'validatorStake' },
      run: () => this.caller.read('validatorStake', [params.validatorId], options)
    });
  }

  /**
   * Reads the minimum stake for registering a validator.
   *
   * Check it before calling {@link StakeManager.stakeFor}.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The minimum deposit, in token base units (wei).
   */
  async getMinDeposit(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getMinDeposit', mode: 'read', method: 'minDeposit' },
      run: () => this.caller.read('minDeposit', [], options)
    });
  }

  /**
   * Reads the minimum Heimdall fee.
   *
   * Check it before staking or topping up the fee with
   * {@link StakeManager.topUpHeimdallFee}.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The minimum fee, in token base units (wei).
   */
  async getMinHeimdallFee(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getMinHeimdallFee', mode: 'read', method: 'minHeimdallFee' },
      run: () => this.caller.read('minHeimdallFee', [], options)
    });
  }

  /**
   * Reads how many epochs unstaked or undelegated tokens stay locked before they can be claimed.
   *
   * Add it to the epoch of an unstake or undelegation and compare with
   * {@link StakeManager.getCurrentEpoch} to know when a claim can succeed.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The withdrawal delay, in epochs.
   */
  async getWithdrawalDelay(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getWithdrawalDelay', mode: 'read', method: 'WITHDRAWAL_DELAY' },
      run: () => this.caller.read('WITHDRAWAL_DELAY', [], options)
    });
  }

  /**
   * Reads the reward StakeManager pays out per checkpoint.
   *
   * Use it to estimate staking rewards: this amount is shared among the
   * validators that signed a checkpoint, and their delegators, in proportion
   * to stake. Governance can change it.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The checkpoint reward, in token base units (wei).
   */
  async getCheckpointReward(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getCheckpointReward', mode: 'read', method: 'CHECKPOINT_REWARD' },
      run: () => this.caller.read('CHECKPOINT_REWARD', [], options)
    });
  }

  /**
   * Reads whether governance has locked the StakeManager contract.
   *
   * While it is locked, staking as a new validator (`stakeFor`,
   * `stakeForMatic`), `restake` and `topUpHeimdallFee` revert. Check it before
   * sending one of those; if it answers `true`, wait until governance unlocks
   * the contract. The other StakeManager calls are not affected.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns `true` while those calls are refused.
   */
  async isLocked(options?: TxOptions): Promise<boolean> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'isLocked', mode: 'read', method: 'locked' },
      run: () => this.caller.read('locked', [], options)
    });
  }

  /**
   * Reads the current staking epoch.
   *
   * Compare it with an unbond's or validator's epoch plus
   * {@link StakeManager.getWithdrawalDelay} to know whether a claim can succeed.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The current epoch number.
   */
  async getCurrentEpoch(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getCurrentEpoch', mode: 'read', method: 'currentEpoch' },
      run: () => this.caller.read('currentEpoch', [], options)
    });
  }

  /**
   * Reads the total stake of the current validator set.
   *
   * Use it to show the size of the network's stake, or to work out what
   * share of it one validator holds. It counts the validators' own stake and
   * the stake delegated to them.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The total stake, in token base units (wei).
   */
  async getTotalStaked(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getTotalStaked', mode: 'read', method: 'currentValidatorSetTotalStake' },
      run: () => this.caller.read('currentValidatorSetTotalStake', [], options)
    });
  }
}
