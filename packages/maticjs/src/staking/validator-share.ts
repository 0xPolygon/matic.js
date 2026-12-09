/**
 * `ValidatorShare` — delegator-side staking against one validator's
 * share contract. Each validator has its own ValidatorShare proxy
 * (resolve it with `stakeManager.getValidatorContract`), so instances
 * are bound to a caller-supplied address rather than the address index.
 */

import type { Hex, PreparedTx, TxResult } from '../adapter.js';
import type { WriteArgs, WriteName } from '../internal/abi-types.js';
import type { TxOptions } from '../types.js';
import type { StakingContractConfig } from './stake-manager.js';

import { ValidatorShareABI } from '../abi/ValidatorShare.js';
import { StakingReadError, StakingWriteError, withOperation } from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';
import { decodeIntegerArgument } from '../internal/decode.js';
import { pinChainId } from './stake-manager.js';

/**
 * One pending undelegation: the shares it burned and the epoch it was requested in.
 *
 * Returned by {@link ValidatorShare.getUnbondNew} and
 * {@link ValidatorShare.getUnbond}. Use it to tell whether an undelegation
 * can be claimed yet. The contract stores the request epoch, not the unlock
 * epoch: the claim succeeds once `withdrawEpoch` plus the withdrawal delay is
 * no later than the current epoch (read the delay with
 * `stakeManager.getWithdrawalDelay()` and the epoch with
 * `stakeManager.getCurrentEpoch()`), so a UI showing the unlock time must add
 * the delay itself.
 *
 * Example, the whole of `examples/staking-undelegate.ts`:
 *
 * {@includeCode ../../examples/staking-undelegate.ts}
 * @group Undelegate
 */
export interface Unbond {
  /** Number of validator shares burned by the undelegation. */
  shares: bigint;
  /** Epoch the undelegation was requested in, as stored by the contract. */
  withdrawEpoch: bigint;
}

/**
 * A delegator's stake with one validator and the exchange rate it was valued at.
 *
 * Returned by {@link ValidatorShare.getTotalStake}. Use `stake` to show how
 * much a delegator has staked with the validator.
 * @group Delegate
 */
export interface DelegatorStake {
  /** The delegator's stake, in token base units (wei). */
  stake: bigint;
  /** The exchange rate the stake was valued at: the POL delegated to the validator per share, multiplied by a fixed precision so that it is a whole number. The precision is 10^29, or 100 for a validator whose id is below 8. `stake` is the delegator's shares × `rate` ÷ precision. {@link ValidatorShare.getExchangeRate} reads the same rate. */
  rate: bigint;
}

/**
 * What to pass when delegating to a validator.
 *
 * Taken by {@link ValidatorShare.delegate} (POL),
 * {@link ValidatorShare.delegateMatic} (MATIC) and their `prepare` versions.
 * {@link DelegateWithPermitParams} extends it.
 * @group Delegate
 */
export interface DelegateParams {
  /** Amount to delegate, in token base units (wei). */
  amount: bigint;
  /** Minimum number of validator shares you accept; the transaction reverts if fewer would be minted. The contract mints `amount` × precision ÷ rate shares, with the rate and precision described on {@link ValidatorShare.getExchangeRate}: pass that number to accept no change in the rate, or a little less to tolerate a small one. `0n` accepts any number, so it gives no protection if the rate moves before the transaction is mined. */
  minSharesToMint: bigint;
}

/**
 * What to pass when delegating POL with a signed permit instead of an approval.
 *
 * Taken by {@link ValidatorShare.delegateWithPermit} and
 * {@link ValidatorShare.prepareDelegateWithPermit}. Build the permit with
 * `staking.pol.preparePermit`, sign it with your wallet, and get `v`,
 * `r` and `s` from {@link splitSignature}.
 * @group Permit (EIP-2612)
 */
export interface DelegateWithPermitParams extends DelegateParams {
  /** The permit deadline that was signed, in Unix seconds. It must equal the signed message's `deadline`: `message.deadline` of the typed data `preparePermit` returned. */
  deadline: bigint;
  /** The signature's recovery value. Take it from {@link splitSignature}. */
  v: number;
  /** The signature's first 32 bytes as 0x-prefixed hex. Take it from {@link splitSignature}. */
  r: Hex;
  /** The signature's second 32 bytes as 0x-prefixed hex. Take it from {@link splitSignature}. */
  s: Hex;
}

/**
 * What to pass when undelegating from a validator.
 *
 * Taken by {@link ValidatorShare.undelegate} and
 * {@link ValidatorShare.prepareUndelegate}.
 *
 * Example, the whole of `examples/staking-undelegate.ts`:
 *
 * {@includeCode ../../examples/staking-undelegate.ts}
 * @group Undelegate
 */
export interface UndelegateParams {
  /** Amount of stake to undelegate, in token base units (wei). */
  amount: bigint;
  /** Maximum number of validator shares you accept burning; the transaction reverts if more would be burned. The contract burns `amount` × precision ÷ rate shares, with the rate and precision described on {@link ValidatorShare.getExchangeRate}: pass that number to accept no change in the rate, or a little more to tolerate a small one. */
  maxSharesToBurn: bigint;
}

/**
 * Identifies the undelegation to claim.
 *
 * Taken by {@link ValidatorShare.claimUndelegated} and
 * {@link ValidatorShare.prepareClaimUndelegated}.
 *
 * Example, the whole of `examples/staking-undelegate.ts`:
 *
 * {@includeCode ../../examples/staking-undelegate.ts}
 * @group Undelegate
 */
export interface ClaimUndelegatedParams {
  /** The unbond nonce of the undelegation to claim. {@link ValidatorShare.getUnbondNonce} returns the latest one. */
  nonce: bigint;
}

/**
 * One validator's share contract on Ethereum: delegate to that validator, claim rewards, undelegate.
 *
 * You do not create this yourself. You get one from
 * `staking.validatorShare(address)`, where `staking` is a {@link StakingClient}
 * and the address comes from `staking.stakeManager.getValidatorContract`.
 * Before you delegate, approve the stake manager to spend your POL. Example,
 * the whole of `examples/staking-delegate.ts`:
 *
 * {@includeCode ../../examples/staking-delegate.ts}
 *
 * When the SDK detects a problem, a read rejects with `StakingReadError` and
 * a write or `prepare` call with `StakingWriteError`; the specific condition
 * is the error's cause. An error from the wallet, the node or your web3
 * library is rethrown unchanged.
 * @group Contracts
 */
export class ValidatorShare {
  /** Address of the ValidatorShare proxy contract this handle calls. It is the address passed to `StakingClient.validatorShare`. */
  readonly address: Hex;
  private readonly caller: ContractCaller<typeof ValidatorShareABI>;
  private readonly l1ChainId: number;

  constructor(config: Omit<StakingContractConfig, 'getAddress'> & { address: Hex }) {
    const address = config.address;
    this.address = address;
    this.l1ChainId = config.l1ChainId;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: () => Promise.resolve(address),
      abi: ValidatorShareABI,
      isParent: true,
      logger: config.logger
    });
  }

  private async write<N extends WriteName<typeof ValidatorShareABI>>(
    method: N,
    args: WriteArgs<typeof ValidatorShareABI, N>,
    options?: TxOptions
  ): Promise<TxResult> {
    return this.caller.write(method, args, pinChainId(options, this.l1ChainId));
  }

  private async prepare<N extends WriteName<typeof ValidatorShareABI>>(
    method: N,
    args: WriteArgs<typeof ValidatorShareABI, N>,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return this.caller.prepareWrite(method, args, pinChainId(options, this.l1ChainId));
  }

  // --- writes -------------------------------------------------------

  /**
   * Delegates MATIC to this validator.
   *
   * Approve the StakeManager to
   * spend the MATIC first with `staking.matic.approveStakeManager`. To
   * delegate POL, use {@link ValidatorShare.delegate}.
   * @param params - The amount and the minimum shares to mint.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async delegateMatic(params: DelegateParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'delegateMatic',
        mode: 'write',
        contractAddress: this.address,
        method: 'buyVoucher'
      },
      run: () => this.write('buyVoucher', [params.amount, params.minSharesToMint], options)
    });
  }

  /**
   * Builds the unsigned MATIC delegation transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link ValidatorShare.delegateMatic}; it does not estimate gas
   * or contact the wallet.
   * @param params - The amount and the minimum shares to mint.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareDelegateMatic(params: DelegateParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareDelegateMatic',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'buyVoucher'
      },
      run: () => this.prepare('buyVoucher', [params.amount, params.minSharesToMint], options)
    });
  }

  /**
   * Delegates POL to this validator.
   *
   * Approve the StakeManager
   * to spend the POL first with `staking.pol.approveStakeManager`, or
   * use {@link ValidatorShare.delegateWithPermit} to skip the approval. Check
   * the minimum with {@link ValidatorShare.getMinAmount}.
   * @param params - The amount and the minimum shares to mint.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async delegate(params: DelegateParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'delegate',
        mode: 'write',
        contractAddress: this.address,
        method: 'buyVoucherPOL'
      },
      run: () => this.write('buyVoucherPOL', [params.amount, params.minSharesToMint], options)
    });
  }

  /**
   * Builds the unsigned POL delegation transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link ValidatorShare.delegate}; it does not estimate gas
   * or contact the wallet.
   * @param params - The amount and the minimum shares to mint.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareDelegate(params: DelegateParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareDelegate',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'buyVoucherPOL'
      },
      run: () => this.prepare('buyVoucherPOL', [params.amount, params.minSharesToMint], options)
    });
  }

  /**
   * Delegates POL with a signed permit instead of a prior approval.
   *
   * Build the permit with `staking.pol.preparePermit`, sign it with your
   * wallet and split the signature with {@link splitSignature}. Use this only
   * with an externally owned account: a smart-contract wallet's signature
   * fails the token's check on-chain, so approve and call
   * {@link ValidatorShare.delegate} instead.
   * @param params - The amount, the minimum shares to mint, and the signed permit's deadline, v, r and s.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async delegateWithPermit(
    params: DelegateWithPermitParams,
    options?: TxOptions
  ): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'delegateWithPermit',
        mode: 'write',
        contractAddress: this.address,
        method: 'buyVoucherWithPermit'
      },
      run: () => this.write('buyVoucherWithPermit', permitArgs(params), options)
    });
  }

  /**
   * Builds the unsigned permit delegation transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link ValidatorShare.delegateWithPermit}; it does not estimate gas
   * or contact the wallet.
   * @param params - The amount, the minimum shares to mint, and the signed permit's deadline, v, r and s.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareDelegateWithPermit(
    params: DelegateWithPermitParams,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareDelegateWithPermit',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'buyVoucherWithPermit'
      },
      run: () => this.prepare('buyVoucherWithPermit', permitArgs(params), options)
    });
  }

  /**
   * Claims the tokens of an undelegation once its withdrawal delay has passed.
   *
   * The tokens are paid in POL. Check
   * that the delay has passed with {@link ValidatorShare.getUnbondNew} (see
   * {@link Unbond}) before sending.
   * @param params - The unbond nonce of the undelegation to claim.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async claimUndelegated(params: ClaimUndelegatedParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'claimUndelegated',
        mode: 'write',
        contractAddress: this.address,
        method: 'unstakeClaimTokens_newPOL'
      },
      run: () => this.write('unstakeClaimTokens_newPOL', [params.nonce], options)
    });
  }

  /**
   * Builds the unsigned undelegation claim transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link ValidatorShare.claimUndelegated}; it does not estimate gas
   * or contact the wallet.
   * @param params - The unbond nonce of the undelegation to claim.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareClaimUndelegated(
    params: ClaimUndelegatedParams,
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareClaimUndelegated',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'unstakeClaimTokens_newPOL'
      },
      run: () => this.prepare('unstakeClaimTokens_newPOL', [params.nonce], options)
    });
  }

  /**
   * Starts undelegating stake from this validator.
   *
   * The tokens stay
   * locked for the withdrawal delay; afterwards claim them with
   * {@link ValidatorShare.claimUndelegated}, using the nonce from
   * {@link ValidatorShare.getUnbondNonce}.
   *
   * Example, the whole of `examples/staking-undelegate.ts`:
   *
   * {@includeCode ../../examples/staking-undelegate.ts}
   * @param params - The amount to undelegate and the maximum shares to burn.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async undelegate(params: UndelegateParams, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'undelegate',
        mode: 'write',
        contractAddress: this.address,
        method: 'sellVoucher_newPOL'
      },
      run: () => this.write('sellVoucher_newPOL', [params.amount, params.maxSharesToBurn], options)
    });
  }

  /**
   * Builds the unsigned undelegation transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as {@link ValidatorShare.undelegate}; it does not estimate gas
   * or contact the wallet.
   * @param params - The amount to undelegate and the maximum shares to burn.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareUndelegate(params: UndelegateParams, options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareUndelegate',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'sellVoucher_newPOL'
      },
      run: () =>
        this.prepare('sellVoucher_newPOL', [params.amount, params.maxSharesToBurn], options)
    });
  }

  /**
   * Adds your accrued delegation rewards with this validator to your stake.
   *
   * Check the reward with
   * {@link ValidatorShare.getLiquidRewards} first.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async restakeRewards(options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'restakeRewards',
        mode: 'write',
        contractAddress: this.address,
        method: 'restakePOL'
      },
      run: () => this.write('restakePOL', [], options)
    });
  }

  /**
   * Builds the unsigned reward-restake transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It does not estimate gas or contact the wallet.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareRestakeRewards(options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareRestakeRewards',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'restakePOL'
      },
      run: () => this.prepare('restakePOL', [], options)
    });
  }

  /**
   * Withdraws your accrued delegation rewards with this validator to your wallet, paid in POL.
   *
   * Check the reward with
   * {@link ValidatorShare.getLiquidRewards} first.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async withdrawRewards(options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'withdrawRewards',
        mode: 'write',
        contractAddress: this.address,
        method: 'withdrawRewardsPOL'
      },
      run: () => this.write('withdrawRewardsPOL', [], options)
    });
  }

  /**
   * Builds the unsigned reward-withdrawal transaction without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It does not estimate gas or contact the wallet.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the ValidatorShare address as `to` and the encoded call as `data`.
   */
  async prepareWithdrawRewards(options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: {
        operation: 'prepareWithdrawRewards',
        mode: 'prepare',
        contractAddress: this.address,
        method: 'withdrawRewardsPOL'
      },
      run: () => this.prepare('withdrawRewardsPOL', [], options)
    });
  }

  // --- reads --------------------------------------------------------

  /**
   * Reads this validator's current share exchange rate.
   *
   * The rate is the POL delegated to this validator per share, multiplied by
   * a fixed precision so that it is a whole number: tokens = shares × rate ÷
   * precision, and shares = tokens × precision ÷ rate. The precision is
   * 10^29, or 100 for a validator whose id is below 8. A validator with no
   * shares yet has a rate equal to the precision, which is one token per
   * share. Use it to work out `minSharesToMint` for a delegation and
   * `maxSharesToBurn` for an undelegation.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The exchange rate, scaled by the precision described above.
   */
  async getExchangeRate(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getExchangeRate',
        mode: 'read',
        contractAddress: this.address,
        method: 'exchangeRate'
      },
      run: () => this.caller.read('exchangeRate', [], options)
    });
  }

  /**
   * Reads a delegator's unclaimed rewards with this validator.
   *
   * Use it to show pending rewards, or before
   * {@link ValidatorShare.withdrawRewards} or {@link ValidatorShare.restakeRewards}.
   * @param params - `user`: the 0x-prefixed address of the delegator.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The unclaimed rewards, in token base units (wei).
   */
  async getLiquidRewards(params: { user: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getLiquidRewards',
        mode: 'read',
        contractAddress: this.address,
        method: 'getLiquidRewards'
      },
      run: () => this.caller.read('getLiquidRewards', [params.user], options)
    });
  }

  /**
   * Reads the smallest delegation this validator's contract accepts.
   *
   * Check it before calling {@link ValidatorShare.delegate}.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The minimum amount, in token base units (wei).
   */
  async getMinAmount(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getMinAmount',
        mode: 'read',
        contractAddress: this.address,
        method: 'minAmount'
      },
      run: () => this.caller.read('minAmount', [], options)
    });
  }

  /**
   * Reads how many validator shares a delegator holds.
   *
   * This is a share count, not a token amount; for the staked token amount
   * use {@link ValidatorShare.getTotalStake}.
   * @param params - `user`: the 0x-prefixed address of the delegator.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The delegator's share balance.
   */
  async getBalance(params: { user: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getBalance',
        mode: 'read',
        contractAddress: this.address,
        method: 'balanceOf'
      },
      run: () => this.caller.read('balanceOf', [params.user], options)
    });
  }

  /**
   * Reads a delegator's total stake with this validator.
   *
   * Use it to show a delegator what their delegation is worth in POL. The
   * stake changes with the validator's exchange rate, so read it again
   * before you show it.
   * @param params - `user`: the 0x-prefixed address of the delegator.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The delegator's stake and the exchange rate it was valued at.
   */
  async getTotalStake(params: { user: Hex }, options?: TxOptions): Promise<DelegatorStake> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getTotalStake',
        mode: 'read',
        contractAddress: this.address,
        method: 'getTotalStake'
      },
      run: async () => {
        const [stake, rate] = await this.caller.read('getTotalStake', [params.user], options);
        return { stake, rate };
      }
    });
  }

  /**
   * Reads an undelegation that was made outside this SDK, through the contract's earlier undelegate call.
   *
   * Use it when a delegation reverts for an account that undelegated that
   * way: the contract refuses a new delegation, and `restakeRewards`, while
   * this record still holds shares. Undelegations made with {@link ValidatorShare.undelegate} are not
   * here; read those with {@link ValidatorShare.getUnbondNew}.
   * @param params - `user`: the 0x-prefixed address of the delegator.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The stored shares and request epoch.
   */
  async getUnbond(params: { user: Hex }, options?: TxOptions): Promise<Unbond> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getUnbond',
        mode: 'read',
        contractAddress: this.address,
        method: 'unbonds'
      },
      run: async () => {
        const [shares, withdrawEpoch] = await this.caller.read('unbonds', [params.user], options);
        return { shares, withdrawEpoch };
      }
    });
  }

  /**
   * Reads one of a delegator's pending undelegations by its unbond nonce.
   *
   * Use it to check whether an undelegation can be claimed with
   * {@link ValidatorShare.claimUndelegated}; see {@link Unbond} for the rule.
   * @param params - `user`: the 0x-prefixed delegator address; `nonce`: the unbond nonce, for example from {@link ValidatorShare.getUnbondNonce}.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The undelegation's shares and request epoch.
   */
  async getUnbondNew(params: { user: Hex; nonce: bigint }, options?: TxOptions): Promise<Unbond> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getUnbondNew',
        mode: 'read',
        contractAddress: this.address,
        method: 'unbonds_new'
      },
      run: async () => {
        const [shares, withdrawEpoch] = await this.caller.read(
          'unbonds_new',
          [params.user, params.nonce],
          options
        );
        return { shares, withdrawEpoch };
      }
    });
  }

  /**
   * Reads the nonce of a delegator's latest undelegation.
   *
   * Pass it to {@link ValidatorShare.getUnbondNew} or
   * {@link ValidatorShare.claimUndelegated}.
   * @param params - `user`: the 0x-prefixed address of the delegator.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The latest unbond nonce.
   */
  async getUnbondNonce(params: { user: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getUnbondNonce',
        mode: 'read',
        contractAddress: this.address,
        method: 'unbondNonces'
      },
      run: () => this.caller.read('unbondNonces', [params.user], options)
    });
  }

  /**
   * Reads the ID of the validator this ValidatorShare contract belongs to.
   *
   * Use it with the StakeManager methods that take a validator ID.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The validator's ID.
   */
  async getValidatorId(options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: {
        operation: 'getValidatorId',
        mode: 'read',
        contractAddress: this.address,
        method: 'validatorId'
      },
      run: () => this.caller.read('validatorId', [], options)
    });
  }
}

function permitArgs(
  p: DelegateWithPermitParams
): readonly [bigint, bigint, bigint, bigint, Hex, Hex] {
  return [
    p.amount,
    p.minSharesToMint,
    p.deadline,
    decodeIntegerArgument({ value: p.v, field: 'v' }),
    p.r,
    p.s
  ];
}
