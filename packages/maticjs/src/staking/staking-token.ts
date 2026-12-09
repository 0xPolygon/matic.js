/**
 * `StakingToken` — the MATIC and POL ERC-20s as the staking flows use
 * them: balance, allowance and approval against the StakeManager proxy
 * (the contract that pulls tokens on delegate/stake), plus the POL
 * EIP-2612 permit helpers.
 *
 * Both tokens share one ABI: the ERC-20 surface (`approve`,
 * `balanceOf`, `allowance`) has identical selectors on MATIC and POL,
 * and the permit-only functions are only ever called when
 * `supportsPermit` is true.
 */

import type { Hex, PreparedTx, TxResult } from '../adapter.js';
import type { TxOptions } from '../types.js';
import type { PermitTypedData } from './permit.js';
import type { StakingContractConfig } from './stake-manager.js';

import { PolTokenABI } from '../abi/PolToken.js';
import { MAX_AMOUNT } from '../constant.js';
import {
  AddressLookupError,
  BridgeEventDecodeFailedError,
  PermitError,
  PermitNotSupportedError,
  StakingReadError,
  StakingWriteError,
  withOperation
} from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';
import { buildPermitTypedData } from './permit.js';
import { pinChainId } from './stake-manager.js';

/** Permit lifetime when the caller does not pass one; matches the 3.x staking plugin. */
const DEFAULT_PERMIT_TTL_SECONDS = 1800;

/**
 * What to pass when building POL permit typed data.
 *
 * Taken by {@link StakingToken.preparePermit} (on `staking.pol`). Only
 * `owner` and `value` are required.
 * @group Permit (EIP-2612)
 */
export interface PreparePermitParams {
  /** Address of the token holder who will sign the permit (0x-prefixed). */
  owner: Hex;
  /** Amount the permit allows the spender to spend, in token base units (wei); for delegation, the amount you will delegate. */
  value: bigint;
  /** Address allowed to spend the tokens. Defaults to the StakeManager proxy, which is what pulls tokens on delegation. */
  spender?: Hex;
  /** Unix time in seconds after which the permit expires. Defaults to 30 minutes from now. */
  deadline?: bigint;
}

function toChainIdNumber(id: bigint): number {
  if (id > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BridgeEventDecodeFailedError('eip712Domain chainId exceeds the safe integer range', {
      info: {
        field: 'eip712Domain.chainId'
      }
    });
  }
  return Number(id);
}

/**
 * The POL or MATIC token on Ethereum, for what staking needs: balance, approval and permit.
 *
 * You do not create this yourself. You get it from `staking.pol` or
 * `staking.matic`, where `staking` is a {@link StakingClient}. Before staking or
 * delegating, approve the stake manager to spend your tokens. Example, the
 * whole of `examples/staking-delegate.ts`:
 *
 * {@includeCode ../../examples/staking-delegate.ts}
 *
 * When the SDK detects a problem, a read rejects with `StakingReadError`, an
 * approval or its `prepare` version with `StakingWriteError`, `preparePermit`
 * with `PermitError`, and `getAddress` with `AddressLookupError`; the
 * specific condition is the error's cause. An error from the wallet, the node
 * or your web3 library is rethrown unchanged.
 * @group Contracts
 */
export class StakingToken {
  /** Whether this token supports EIP-2612 permits. It is `true` for `pol` and `false` for `matic`; check it before calling `preparePermit` or `getNonce`. */
  readonly supportsPermit: boolean;
  private readonly caller: ContractCaller<typeof PolTokenABI>;
  private readonly l1ChainId: number;
  private readonly getStakeManagerAddress: () => Promise<Hex>;
  private readonly tokenLabel: string;

  constructor(
    config: StakingContractConfig & {
      getStakeManagerAddress: () => Promise<Hex>;
      supportsPermit: boolean;
      /** Names the token in error messages and `info`. */
      tokenLabel: string;
    }
  ) {
    this.supportsPermit = config.supportsPermit;
    this.l1ChainId = config.l1ChainId;
    this.getStakeManagerAddress = config.getStakeManagerAddress;
    this.tokenLabel = config.tokenLabel;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: config.getAddress,
      abi: PolTokenABI,
      isParent: true,
      logger: config.logger
    });
  }

  /**
   * Returns the address of this token contract as the client currently resolves it.
   *
   * Use it when another tool needs the token's address, for example to show
   * the token in a wallet or a block explorer.
   * @returns The 0x-prefixed token address on Ethereum (Sepolia on amoy).
   */
  async getAddress(): Promise<Hex> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getAddress', mode: 'read' },
      run: () => this.caller.getContractAddress()
    });
  }

  private assertPermit(method: string): void {
    if (!this.supportsPermit) {
      throw new PermitNotSupportedError(`${this.tokenLabel} does not implement EIP-2612 permit`, {
        info: {
          token: this.tokenLabel,
          method
        }
      });
    }
  }

  // --- writes -------------------------------------------------------

  /**
   * Approves the StakeManager to spend an amount of this token from your wallet.
   *
   * Send it before staking or delegating, so the contracts can pull the
   * tokens. The spender is always the StakeManager contract, so you pass only
   * the amount. Check the allowance already granted with
   * {@link StakingToken.getAllowanceForStakeManager}.
   * @param params - `amount`: the allowance to set, in token base units (wei).
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async approveStakeManager(params: { amount: bigint }, options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'approveStakeManager', mode: 'write', method: 'approve' },
      run: async () => {
        const spender = await this.getStakeManagerAddress();
        return this.caller.write(
          'approve',
          [spender, params.amount],
          pinChainId(options, this.l1ChainId)
        );
      }
    });
  }

  /**
   * Builds the unsigned StakeManager approval without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer. It takes the same params as
   * {@link StakingToken.approveStakeManager}; it does not estimate gas or
   * contact the wallet.
   * @param params - `amount`: the allowance to set, in token base units (wei).
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the token address as `to` and the encoded `approve` call as `data`.
   */
  async prepareApproveStakeManager(
    params: { amount: bigint },
    options?: TxOptions
  ): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareApproveStakeManager', mode: 'prepare', method: 'approve' },
      run: async () => {
        const spender = await this.getStakeManagerAddress();
        return this.caller.prepareWrite(
          'approve',
          [spender, params.amount],
          pinChainId(options, this.l1ChainId)
        );
      }
    });
  }

  /**
   * Approves the StakeManager to spend an unlimited amount of this token from your wallet.
   *
   * It approves the largest possible amount, so later stakes and
   * delegations need no further approval. To approve an exact amount, use
   * {@link StakingToken.approveStakeManager}.
   * @param options - Optional transaction overrides such as `gasLimit`, fees, `nonce` or `from`. `chainId` defaults to Ethereum's (Sepolia's on amoy), so the send is refused if the wallet is on another chain.
   * @returns The broadcast transaction: `hash` is available at once and `confirmed()` waits for the receipt.
   */
  async approveMaxForStakeManager(options?: TxOptions): Promise<TxResult> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'approveMaxForStakeManager', mode: 'write', method: 'approve' },
      run: () => this.approveStakeManager({ amount: MAX_AMOUNT }, options)
    });
  }

  /**
   * Builds the unsigned unlimited StakeManager approval without sending it.
   *
   * Use it to send through a smart-contract wallet, a batch or another
   * signer; it does not estimate gas or contact the wallet.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction: the token address as `to` and the encoded `approve` call as `data`.
   */
  async prepareApproveMaxForStakeManager(options?: TxOptions): Promise<PreparedTx> {
    return withOperation({
      error: StakingWriteError,
      info: { operation: 'prepareApproveMaxForStakeManager', mode: 'prepare', method: 'approve' },
      run: () => this.prepareApproveStakeManager({ amount: MAX_AMOUNT }, options)
    });
  }

  // --- reads --------------------------------------------------------

  /**
   * Reads an address's balance of this token.
   *
   * Use it to check that a wallet holds enough tokens before staking or delegating.
   * @param params - `user`: the 0x-prefixed address to check.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The balance, in token base units (wei).
   */
  async getBalance(params: { user: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getBalance', mode: 'read', method: 'balanceOf' },
      run: () => this.caller.read('balanceOf', [params.user], options)
    });
  }

  /**
   * Reads how much of this token the StakeManager may currently spend for an owner.
   *
   * Compare it with the amount you plan to stake or delegate to decide
   * whether an approval is needed first.
   * @param params - `owner`: the 0x-prefixed address of the token holder.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The allowance, in token base units (wei).
   */
  async getAllowanceForStakeManager(params: { owner: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getAllowanceForStakeManager', mode: 'read', method: 'allowance' },
      run: async () => {
        const spender = await this.getStakeManagerAddress();
        return this.caller.read('allowance', [params.owner, spender], options);
      }
    });
  }

  /**
   * Reads an owner's current EIP-2612 permit nonce on the POL token.
   *
   * {@link StakingToken.preparePermit} reads the nonce for you; call this only
   * if you build or check permits yourself. On `matic`, rejects with a
   * `StakingReadError` caused by `PermitNotSupportedError`.
   * @param params - `owner`: the 0x-prefixed address of the token holder.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns The nonce the owner's next permit must use.
   */
  async getNonce(params: { owner: Hex }, options?: TxOptions): Promise<bigint> {
    return withOperation({
      error: StakingReadError,
      info: { operation: 'getNonce', mode: 'read', method: 'nonces' },
      run: async () => {
        this.assertPermit('getNonce');
        return this.caller.read('nonces', [params.owner], options);
      }
    });
  }

  // The domain is read from the token's `eip712Domain()` rather than
  // hardcoded, so a token upgrade that changes name or version cannot
  // silently produce signatures the contract rejects.
  /**
   * Builds the EIP-712 typed data for a POL permit, for you to sign with your own wallet.
   *
   * Use it to delegate POL without a separate approval transaction: sign the
   * result with your wallet client, split the signature with
   * {@link splitSignature}, and pass the parts with the message's `deadline`
   * to `ValidatorShare.delegateWithPermit`. The SDK never signs. The domain
   * and the owner's nonce are read from the token. Use the permit path only
   * with an externally owned account; for a smart-contract wallet, approve
   * with {@link StakingToken.approveStakeManager} and call
   * `ValidatorShare.delegate` instead. On `matic`, rejects with a
   * `PermitError` caused by `PermitNotSupportedError`.
   * @param params - The owner, the amount, and optionally the spender and deadline.
   * @param options - Optional read settings; only `blockTag` is used.
   * @returns Typed data ready to pass to your wallet's sign-typed-data method.
   */
  async preparePermit(params: PreparePermitParams, options?: TxOptions): Promise<PermitTypedData> {
    return withOperation({
      error: PermitError,
      info: { operation: 'preparePermit', mode: 'prepare' },
      run: async () => {
        this.assertPermit('preparePermit');
        const [domain, nonce, spender] = await Promise.all([
          this.caller.read('eip712Domain', [], options),
          this.caller.read('nonces', [params.owner], options),
          params.spender === undefined
            ? this.getStakeManagerAddress()
            : Promise.resolve(params.spender)
        ]);
        // Outputs: [fields, name, version, chainId, verifyingContract, salt, extensions]
        const [, name, version, chainId, verifyingContract] = domain;
        const deadline =
          params.deadline ?? BigInt(Math.floor(Date.now() / 1000) + DEFAULT_PERMIT_TTL_SECONDS);
        return buildPermitTypedData({
          domain: {
            name,
            version,
            chainId: toChainIdNumber(chainId),
            verifyingContract
          },
          owner: params.owner,
          spender,
          value: params.value,
          nonce,
          deadline
        });
      }
    });
  }
}
