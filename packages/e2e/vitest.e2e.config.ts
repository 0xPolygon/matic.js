/**
 * The only vitest config in this package. There is no `test` script, so the
 * root `pnpm test` (`pnpm -r --if-present run test`) never runs the e2e
 * tier; it runs only through `pnpm run e2e` or `test:e2e`.
 *
 * # Which SDK the tests import
 *
 * The tests import the SDK's BUILT dist through its public entry points,
 * the same files a consumer installs (`scripts/run-e2e.sh` builds it
 * first). That needs one piece of help. The built adapters import their
 * web3 library by its bare name: `/viem` imports `viem`, and both
 * `/ethers-v5` and `/ethers-v6` import `ethers`. In a consumer's install,
 * `ethers` is whichever major they chose. Here, the SDK is a workspace
 * symlink, so Node would resolve `ethers` from `packages/maticjs`, where it
 * is ethers 6, and the ethers v5 adapter would get the wrong major.
 *
 * `consumerPeerResolution` resolves those bare imports the way a consumer's
 * install would, from this package: `ethers` imported by the ethers v5
 * adapter becomes this package's `ethers-v5` (ethers 5), and every other
 * `viem` / `ethers` import becomes this package's copy. The test code's own
 * imports of those libraries resolve to the same files, so the test and the
 * SDK share one instance of each library. The resolved files are loaded by
 * Node directly, not transformed.
 *
 * The rewrite keys on the importing FILE, so it only works while the bundler
 * keeps `import 'ethers'` inside the ethers v5 adapter's own entry file. If a
 * build ever hoisted it into a shared chunk, the v5 adapter would silently
 * run on ethers 6 and every ethers-v5 row would test the wrong library.
 * `assertEthersImportsStayInAdapterEntries` fails the run at config time,
 * before any test, if any other built file imports `ethers`.
 *
 * # The example programs
 *
 * `exampleRedirects` is what lets the programs in `packages/maticjs/examples/`
 * run on the devnet without a change to any of them (see `src/run-example.ts`).
 * It applies only to files under that directory, and has three rules: the
 * client entries resolve to shims that add the devnet's addresses and chain
 * ids, `viem/chains` resolves to the devnet's chains, and a placeholder
 * literal becomes a read of a variable the test sets. Everything else an
 * example imports resolves as the tests' own imports do.
 *
 * # Run order and timeouts
 *
 * Files run one at a time (`fileParallelism: false`) in a fixed order. Rows
 * inside a file may run concurrently: each (suite × adapter) has its own key.
 * The validator file runs last because its writes act on the devnet's only
 * validator: if one ever stopped block production, every file after it
 * would fail too.
 */
import type { Plugin } from 'vitest/config';
import type { TestSpecification } from 'vitest/node';

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';

import { EXAMPLES_DIR, fillPlaceholders } from './src/example-source.ts';

const FILE_ORDER = [
  'tx-result.e2e.test.ts',
  'bigint-roundtrip.e2e.test.ts',
  'adapter-parity.e2e.test.ts',
  'bridge-erc20.e2e.test.ts',
  'bridge-erc721.e2e.test.ts',
  'bridge-erc1155.e2e.test.ts',
  'bridge-ether.e2e.test.ts',
  'plasma-erc20.e2e.test.ts',
  'examples-bridge.e2e.test.ts',
  'staking-writes.e2e.test.ts',
  'staking-delegation.e2e.test.ts',
  'staking-validator.e2e.test.ts'
];

class ExplicitOrderSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const rank = (file: TestSpecification) => {
      const index = FILE_ORDER.findIndex((name) => file.moduleId.endsWith(name));
      return index === -1 ? FILE_ORDER.length : index;
    };
    return [...files].sort((a, b) => rank(a) - rank(b) || a.moduleId.localeCompare(b.moduleId));
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    return files;
  }
}

/** Resolve a specifier as Node would from this package, to a file path. */
const resolveHere = (specifier: string) => fileURLToPath(import.meta.resolve(specifier));

const PEERS = /^(viem|ethers|ethers-v5)(\/.*)?$/;

/** A static or dynamic import of `ethers` or an `ethers/...` subpath. */
const ETHERS_IMPORT = /\b(?:from|import)\s*\(?\s*['"]ethers(?:\/[^'"]*)?['"]/;

/**
 * Fail unless `ethers` is imported only by the two ethers adapter entry
 * files, and the v5 entry does import it (so the rewrite below has
 * something to rewrite). See "Which SDK the tests import" above.
 */
function assertEthersImportsStayInAdapterEntries({
  sdkDist,
  ethersV5Entry,
  ethersV6Entry
}: {
  sdkDist: string;
  ethersV5Entry: string;
  ethersV6Entry: string;
}): void {
  const importers = readdirSync(sdkDist, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js'))
    .map((file) => join(sdkDist, file))
    .filter((file) => ETHERS_IMPORT.test(readFileSync(file, 'utf8')));
  const fix = 'The ethers v5 adapter would run on ethers 6; see vitest.e2e.config.ts.';
  if (!importers.includes(ethersV5Entry)) {
    throw new Error(
      `${relative(sdkDist, ethersV5Entry)} no longer imports \`ethers\` itself. ${fix}`
    );
  }
  const stray = importers.filter((file) => file !== ethersV5Entry && file !== ethersV6Entry);
  if (stray.length > 0) {
    throw new Error(
      `built SDK files other than the ethers adapter entries import \`ethers\`: ` +
        `${stray.map((file) => relative(sdkDist, file)).join(', ')}. ${fix}`
    );
  }
}

function consumerPeerResolution(): Plugin {
  const sdkEntry = resolveHere('@polygonlabs/maticjs');
  if (!existsSync(sdkEntry)) {
    throw new Error(
      `${sdkEntry} does not exist: build the SDK first (pnpm --filter @polygonlabs/maticjs run build)`
    );
  }
  const sdkDist = dirname(sdkEntry) + sep;
  const ethersV5Adapter = resolveHere('@polygonlabs/maticjs/ethers-v5');
  assertEthersImportsStayInAdapterEntries({
    sdkDist,
    ethersV5Entry: ethersV5Adapter,
    ethersV6Entry: resolveHere('@polygonlabs/maticjs/ethers-v6')
  });
  return {
    name: 'maticjs-e2e-consumer-peer-resolution',
    enforce: 'pre',
    resolveId(source, importer) {
      const match = PEERS.exec(source);
      if (!match || !importer) return null;
      const fromSdk = importer.startsWith(sdkDist);
      const fromTests = !importer.includes(`${sep}node_modules${sep}`) && !fromSdk;
      if (!fromSdk && !fromTests) return null;
      const specifier =
        importer === ethersV5Adapter && match[1] === 'ethers'
          ? `ethers-v5${match[2] ?? ''}`
          : source;
      return { id: resolveHere(specifier), external: true };
    }
  };
}

const exampleEntry = (name: string) =>
  fileURLToPath(new URL(`./src/example-entry/${name}.ts`, import.meta.url));

const EXAMPLE_SHIMS: Record<string, string> = {
  '@polygonlabs/maticjs': exampleEntry('pos'),
  '@polygonlabs/maticjs/plasma': exampleEntry('plasma'),
  '@polygonlabs/maticjs/staking': exampleEntry('staking')
};

function exampleRedirects(): Plugin {
  const ethersV5Examples = `${EXAMPLES_DIR}ethers-v5${sep}`;
  return {
    name: 'maticjs-e2e-example-redirects',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer?.startsWith(EXAMPLES_DIR)) return null;
      // prepare-and-send.ts sends from its own wallet client, which must be built for the
      // devnet's chain id; every other example builds its clients for the real chains, and
      // the SDK's pinned chain ids are what makes that work.
      if (source === 'viem/chains' && importer === `${EXAMPLES_DIR}prepare-and-send.ts`) {
        return exampleEntry('chains');
      }
      const shim = EXAMPLE_SHIMS[source];
      if (shim !== undefined) return shim;
      // Any other entry of the SDK is the built one, as the tests import it.
      if (source.startsWith('@polygonlabs/maticjs/')) {
        return resolveHere(source);
      }
      // The ethers v5 example imports the ethers 5 API.
      if (importer.startsWith(ethersV5Examples) && /^ethers(\/.*)?$/.test(source)) {
        return { id: resolveHere(`ethers-v5${source.slice('ethers'.length)}`), external: true };
      }
      return null;
    },
    transform(code, id) {
      return id.startsWith(EXAMPLES_DIR) ? { code: fillPlaceholders(code), map: null } : null;
    }
  };
}

export default defineConfig({
  plugins: [exampleRedirects(), consumerPeerResolution()],
  test: {
    include: ['test/**/*.e2e.test.ts'],
    pool: 'forks',
    fileParallelism: false,
    hookTimeout: 300_000,
    testTimeout: 900_000,
    sequence: {
      sequencer: ExplicitOrderSequencer,
      shuffle: false
    }
  }
});
