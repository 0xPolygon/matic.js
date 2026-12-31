import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import { L1_CHAIN_ID, L2_CHAIN_ID } from '../../src/networks.ts';
import { createAddressFetcher, trustedPredicates } from '../../src/services/address-service.ts';

interface NetworkInfo {
  Main: {
    ChainId: number;
    POSContracts: Record<string, string>;
    Contracts: { Tokens: { MaticToken: string }; [key: string]: unknown };
  };
  Matic: { ChainId: number };
}

// Read the package's raw network JSON rather than importing its generated
// `info` modules: this test runs on pull requests that bump the package,
// and importing would execute the new release's JavaScript in a job that
// holds secrets. Reading data does not. The `info` modules are the same
// JSON, so the contract pinned below is unchanged.
const require = createRequire(import.meta.url);
function readInfo(path: string): NetworkInfo {
  return JSON.parse(readFileSync(require.resolve(`@polygonlabs/meta/network/${path}`), 'utf8'));
}
const mainnetInfo = readInfo('mainnet/v1/index.json');
const amoyInfo = readInfo('testnet/amoy/index.json');

/**
 * Pins the address-index parsing contract against `@polygonlabs/meta`'s
 * `network/` JSON files — the SAME files the live CDN serves (both live in
 * the `0xPolygon/static` repo). This is the fixture layer of the go-live
 * fix for the Cluster-1 blocker: the 1.0 rewrite shipped a parser for
 * a FLAT index shape that never existed on the wire, so `POSClient.init`
 * failed on both networks. The parser must read the legacy NESTED
 * maticjs layout, selecting the exact Proxy entries the 0.x SDK read.
 *
 * The companion live test (`tests/live/live-cdn.live.test.ts`)
 * asserts the real CDN still serves this shape.
 */

/** Drive the module-private parser through the public override path. */
async function parseVia(raw: unknown): Promise<Record<string, unknown>> {
  const fetcher = createAddressFetcher({
    network: 'mainnet',
    initial: raw as never
  });
  return (await fetcher.get()) as unknown as Record<string, unknown>;
}

describe('parseAddressIndex — nested CDN shape (meta snapshot fixtures)', () => {
  it('extracts the mainnet Proxy entries the legacy SDK read', async () => {
    const out = await parseVia(mainnetInfo);
    const pos = mainnetInfo.Main.POSContracts;
    expect(out).property('RootChainManager').equals(pos.RootChainManagerProxy);
    expect(out).property('ERC20Predicate').equals(pos.ERC20PredicateProxy);
    expect(out).property('ERC721Predicate').equals(pos.ERC721PredicateProxy);
    expect(out).property('ERC1155Predicate').equals(pos.ERC1155PredicateProxy);
    expect(out).property('EtherPredicate').equals(pos.EtherPredicateProxy);
    expect(out).property('RootChain').equals(mainnetInfo.Main.Contracts.RootChainProxy);
    expect(out).property('GasSwapper').equals(pos.GasSwapper);
    expect(out).property('MintableERC1155Predicate').equals(pos.MintableERC1155PredicateProxy);
  });

  it('extracts the mintable ERC-20 / ERC-721 predicate proxies on both networks', async () => {
    for (const info of [mainnetInfo, amoyInfo]) {
      const out = await parseVia(info);
      const pos = info.Main.POSContracts;
      expect(out).property('MintableERC20Predicate').equals(pos.MintableERC20PredicateProxy);
      expect(out).property('MintableERC721Predicate').equals(pos.MintableERC721PredicateProxy);
    }
  });

  it('accepts the optional USDC proxy from the nested index and trusts only that proxy', async () => {
    const info = structuredClone(mainnetInfo);
    const pos = info.Main.POSContracts;
    pos.USDCBridgePredicateProxy = '0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb';
    pos.USDCBridgePredicate = '0xCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCc';
    const out = await parseVia(info);
    expect(out).property('USDCBridgePredicate').equals(pos.USDCBridgePredicateProxy);
    expect(trustedPredicates(out as never)).to.include(pos.USDCBridgePredicateProxy);
    expect(trustedPredicates(out as never)).not.to.include(pos.USDCBridgePredicate);
  });

  it('the trusted spender set is every predicate proxy the index publishes, and nothing else', async () => {
    const out = await parseVia(mainnetInfo);
    const pos = mainnetInfo.Main.POSContracts;
    const trusted = trustedPredicates(out as never);
    expect([...trusted].sort()).deep.equals(
      [
        pos.ERC20PredicateProxy,
        pos.ERC721PredicateProxy,
        pos.ERC1155PredicateProxy,
        pos.EtherPredicateProxy,
        pos.MintableERC20PredicateProxy,
        pos.MintableERC721PredicateProxy,
        pos.MintableERC1155PredicateProxy
      ].sort()
    );
  });

  it('the pinned chain ids match the index for each network', () => {
    expect(L1_CHAIN_ID.mainnet).equals(Number(mainnetInfo.Main.ChainId));
    expect(L2_CHAIN_ID.mainnet).equals(Number(mainnetInfo.Matic.ChainId));
    expect(L1_CHAIN_ID.amoy).equals(Number(amoyInfo.Main.ChainId));
    expect(L2_CHAIN_ID.amoy).equals(Number(amoyInfo.Matic.ChainId));
  });

  it('extracts the staking addresses from the proxy and token entries', async () => {
    for (const info of [mainnetInfo, amoyInfo]) {
      const out = await parseVia(info);
      const contracts = info.Main.Contracts as unknown as Record<string, unknown>;
      expect(out).property('StakeManager').equals(contracts.StakeManagerProxy);
      expect(out.StakeManager).not.equals(contracts.StakeManager);
      expect(out).property('MaticToken').equals(info.Main.Contracts.Tokens.MaticToken);
      expect(out).property('PolToken').equals(contracts.PolygonEcosystemToken);
    }
  });

  it('extracts the amoy entries — GasSwapper absent, mintable predicate present', async () => {
    const out = await parseVia(amoyInfo);
    const pos = amoyInfo.Main.POSContracts;
    expect(out).property('RootChainManager').equals(pos.RootChainManagerProxy);
    expect(out).property('RootChain').equals(amoyInfo.Main.Contracts.RootChainProxy);
    expect(out).not.property('GasSwapper');
    expect(out).property('MintableERC1155Predicate').equals(pos.MintableERC1155PredicateProxy);
  });

  it('never selects an implementation entry over its Proxy twin', async () => {
    const out = await parseVia(mainnetInfo);
    const pos = mainnetInfo.Main.POSContracts as unknown as Record<string, string>;
    // The nested index carries implementation twins next to every proxy;
    // wiring one would send approvals to an inert delegation target.
    expect(out.RootChainManager).not.equals(pos.RootChainManager);
    expect(out.ERC20Predicate).not.equals(pos.ERC20Predicate);
    expect(out.RootChain).not.equals(
      (mainnetInfo.Main.Contracts as unknown as Record<string, string>).RootChain
    );
  });

  it('throws a path-precise typed error when a Proxy entry is missing', async () => {
    const broken = structuredClone(mainnetInfo) as unknown as {
      Main: { POSContracts: Record<string, unknown> };
    };
    delete broken.Main.POSContracts.RootChainManagerProxy;
    const err = await parseVia(broken).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).not.equals(null);
    expect(err).property('name').equals('BridgeEventDecodeFailedError');
    expect((err as Error).message).contains('Main.POSContracts.RootChainManagerProxy');
  });

  it('still accepts the flat NetworkAddresses shape (override / pre-flattened mirror)', async () => {
    const flat = {
      RootChainManager: '0x1111111111111111111111111111111111111111',
      ERC20Predicate: '0x2222222222222222222222222222222222222222',
      USDCBridgePredicate: '0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb',
      ERC721Predicate: '0x3333333333333333333333333333333333333333',
      ERC1155Predicate: '0x4444444444444444444444444444444444444444',
      EtherPredicate: '0x5555555555555555555555555555555555555555',
      RootChain: '0x6666666666666666666666666666666666666666'
    };
    const out = await parseVia(flat);
    expect(out).deep.equals(flat);
  });
});

const PLASMA_FLAT_KEYS = ['DepositManager', 'WithdrawManager', 'PlasmaERC20Predicate', 'ExitNFT'];

describe('parseAddressIndex — the bridge parser reads no Plasma key', () => {
  it('returns no Plasma key for the nested fixture on both networks', async () => {
    for (const info of [mainnetInfo, amoyInfo]) {
      const out = await parseVia(info);
      for (const key of PLASMA_FLAT_KEYS) expect(out).not.property(key);
    }
  });

  it('drops the Plasma keys a flat object carries', async () => {
    const out = await parseVia({
      RootChainManager: '0x1111111111111111111111111111111111111111',
      ERC20Predicate: '0x2222222222222222222222222222222222222222',
      ERC721Predicate: '0x3333333333333333333333333333333333333333',
      ERC1155Predicate: '0x4444444444444444444444444444444444444444',
      EtherPredicate: '0x5555555555555555555555555555555555555555',
      RootChain: '0x6666666666666666666666666666666666666666',
      DepositManager: '0x7777777777777777777777777777777777777777',
      WithdrawManager: '0x8888888888888888888888888888888888888888',
      PlasmaERC20Predicate: '0x9999999999999999999999999999999999999999',
      ExitNFT: '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa'
    });
    for (const key of PLASMA_FLAT_KEYS) expect(out).not.property(key);
    expect(out).property('RootChainManager').equals('0x1111111111111111111111111111111111111111');
  });

  it('still parses a nested index that lacks the Plasma entries', async () => {
    const copy = structuredClone(mainnetInfo);
    const contracts: Record<string, unknown> = copy.Main.Contracts;
    for (const key of ['DepositManagerProxy', 'WithdrawManagerProxy', 'ERC20Predicate', 'ExitNFT'])
      delete contracts[key];
    const out = await parseVia(copy);
    expect(out)
      .property('RootChainManager')
      .equals(mainnetInfo.Main.POSContracts.RootChainManagerProxy);
  });
});
