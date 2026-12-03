/**
 * Regenerates `src/abi/<Contract>.ts` and `src/abi/plasma/<Contract>.ts` from `@polygonlabs/meta` — the
 * published single source of truth for Polygon contract ABIs (the npm face
 * of `0xPolygon/static`). `@polygonlabs/meta` is a build-time (dev)
 * dependency only.
 *
 * Why materialise local files instead of re-exporting meta directly:
 * tsup/rollup-dts cannot inline declarations from meta's `exports`-mapped
 * subpaths, so a pure `export { abi } from '@polygonlabs/meta/abi/...'`
 * publishes a `.d.ts` that references `@polygonlabs/meta` — which consumers
 * never install (it's a dev dep), breaking type resolution at
 * `@polygonlabs/maticjs/abi`. Emitting local `as const` modules keeps the
 * published JS *and* types self-contained with zero runtime dependency,
 * while meta stays the source of truth: this script is the only writer, and
 * CI gates drift via the `codegen-drift-check` script (regenerate, then
 * `git diff --exit-code`), invoked by the shared codegen-drift-check
 * workflow. A meta release is picked up by the meta sync workflow, which
 * reruns this script, so the ABIs cannot silently diverge from their source.
 *
 * The bridge ABIs are byte-identical across networks (only addresses
 * differ, resolved separately via the address index), so each is read from
 * its `mainnet/v1` path and serves mainnet and amoy alike. The staking ABIs
 * are read from `mainnet/v1` too; amoy's StakeManager only adds `drain` and
 * `drainValidatorShares`, which the SDK never calls.
 *
 * The Plasma ABIs are written to `src/abi/plasma/` and exposed at
 * `@polygonlabs/maticjs/plasma/abi`, never through `./abi`: they are
 * Plasma-bridge-only, so keeping them out of the `./abi` barrel means a
 * consumer of the PoS ABIs never loads them, and each carries a `Plasma`
 * prefix on its binding (`PlasmaDepositManagerABI`) so it cannot be mistaken
 * for a PoS contract of the same name. `RootChain` stays in `./abi` because
 * both bridges use it.
 *
 * Why the ABIs are read as JSON and never `import()`ed: the `abi/*` modules
 * are JavaScript, so importing them would execute whatever a freshly
 * published release ships, in the meta sync job that runs this script. The
 * same ABIs are published as plain JSON under `network/*` (each file is
 * `{ "abi": [...] }`), which is data: parsing it runs nothing. The
 * specifiers below stay the `abi/*` names because they are written into each
 * generated file's header and checked elsewhere; the JSON path is derived
 * from them.
 *
 * Run: `pnpm run codegen`. Do not hand-edit anything under `src/abi/`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { renderAbiFile } from './abi-file-format.mjs';

// Local `<Name>ABI` binding → meta subpath module (each exports `abi`).
export const ABIS: Record<string, string> = {
  RootChainManager: '@polygonlabs/meta/abi/mainnet/v1/pos/RootChainManager',
  ChildERC20: '@polygonlabs/meta/abi/mainnet/v1/pos/ChildERC20',
  ChildERC721: '@polygonlabs/meta/abi/mainnet/v1/pos/ChildERC721',
  ChildERC1155: '@polygonlabs/meta/abi/mainnet/v1/pos/ChildERC1155',
  ERC20Predicate: '@polygonlabs/meta/abi/mainnet/v1/pos/ERC20Predicate',
  ERC721Predicate: '@polygonlabs/meta/abi/mainnet/v1/pos/ERC721Predicate',
  ERC1155Predicate: '@polygonlabs/meta/abi/mainnet/v1/pos/ERC1155Predicate',
  EtherPredicate: '@polygonlabs/meta/abi/mainnet/v1/pos/EtherPredicate',
  GasSwapper: '@polygonlabs/meta/abi/mainnet/v1/pos/GasSwapper',
  RootChain: '@polygonlabs/meta/abi/mainnet/v1/plasma/RootChain',
  StakeManager: '@polygonlabs/meta/abi/mainnet/v1/plasma/StakeManager',
  ValidatorShare: '@polygonlabs/meta/abi/mainnet/v1/plasma/ValidatorShare',
  PolToken: '@polygonlabs/meta/abi/mainnet/v1/plasma/PolToken',
  StateReceiver: '@polygonlabs/meta/abi/mainnet/v1/genesis/StateReceiver'
};

// Plasma-bridge ABIs: file name (also the binding without its `Plasma` prefix
// and `ABI` suffix) → meta subpath module. Written under `src/abi/plasma/`,
// each exported as `Plasma${file}ABI`. The file name is not always meta's own
// name: meta's `ERC20PredicateBurnOnly` is the Plasma `ERC20Predicate`.
export const PLASMA_ABIS: Record<string, string> = {
  DepositManager: '@polygonlabs/meta/abi/mainnet/v1/plasma/DepositManager',
  WithdrawManager: '@polygonlabs/meta/abi/mainnet/v1/plasma/WithdrawManager',
  ExitNFT: '@polygonlabs/meta/abi/mainnet/v1/plasma/ExitNFT',
  PriorityQueue: '@polygonlabs/meta/abi/mainnet/v1/plasma/PriorityQueue',
  MRC20: '@polygonlabs/meta/abi/mainnet/v1/plasma/MRC20',
  ChildERC20: '@polygonlabs/meta/abi/mainnet/v1/plasma/ChildERC20',
  ERC20Predicate: '@polygonlabs/meta/abi/mainnet/v1/plasma/ERC20PredicateBurnOnly'
};

const abiDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'abi');
const plasmaAbiDir = join(abiDir, 'plasma');

const ABI_SPECIFIER = /^@polygonlabs\/meta\/abi\/mainnet\/v1\/([^/]+)\/([^/]+)$/;

/**
 * `@polygonlabs/meta/abi/mainnet/v1/<group>/<Name>` (the JS module) →
 * `@polygonlabs/meta/network/mainnet/v1/artifacts/<group>/<Name>.json` (the
 * same ABI as data).
 */
export const metaJsonSpecifier = ({ specifier }: { specifier: string }): string => {
  const match = ABI_SPECIFIER.exec(specifier);
  if (!match) throw new Error(`Not a meta ABI specifier: ${specifier}`);
  return `@polygonlabs/meta/network/mainnet/v1/artifacts/${match[1]}/${match[2]}.json`;
};

/**
 * Reads an ABI from the package's JSON file. `resolveFrom` is where package
 * resolution starts; only a test passes it, to point at a throwaway package.
 */
export const loadAbi = ({
  specifier,
  resolveFrom = import.meta.url
}: {
  specifier: string;
  resolveFrom?: string;
}): readonly unknown[] => {
  const file = createRequire(resolveFrom).resolve(metaJsonSpecifier({ specifier }));
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('abi' in parsed) ||
    !Array.isArray(parsed.abi)
  ) {
    throw new Error(`${file} has no abi array`);
  }
  return parsed.abi;
};

const generate = (): void => {
  mkdirSync(plasmaAbiDir, { recursive: true });

  const indexLines: string[] = [];

  for (const [name, specifier] of Object.entries(ABIS)) {
    writeFileSync(
      join(abiDir, `${name}.ts`),
      renderAbiFile({ specifier, name, abi: loadAbi({ specifier }) })
    );
    indexLines.push(`export { ${name}ABI } from './${name}.js';`);
  }

  writeFileSync(
    join(abiDir, 'index.ts'),
    `// GENERATED — DO NOT EDIT. Regenerate with \`pnpm run codegen\`.\n` +
      `// Barrel for the contract ABIs sourced from \`@polygonlabs/meta\` at\n` +
      `// build time and exposed publicly at \`@polygonlabs/maticjs/abi\`.\n\n` +
      `${indexLines.join('\n')}\n`
  );

  const plasmaIndexLines: string[] = [];

  for (const [file, specifier] of Object.entries(PLASMA_ABIS)) {
    const binding = `Plasma${file}ABI`;
    writeFileSync(
      join(plasmaAbiDir, `${file}.ts`),
      renderAbiFile({ specifier, name: `Plasma${file}`, abi: loadAbi({ specifier }) })
    );
    plasmaIndexLines.push(`export { ${binding} } from './${file}.js';`);
  }

  writeFileSync(
    join(plasmaAbiDir, 'index.ts'),
    `// GENERATED — DO NOT EDIT. Regenerate with \`pnpm run codegen\`.\n` +
      `// Barrel for the Plasma-bridge contract ABIs sourced from \`@polygonlabs/meta\`\n` +
      `// at build time and exposed publicly at \`@polygonlabs/maticjs/plasma/abi\`.\n\n` +
      `${plasmaIndexLines.join('\n')}\n`
  );

  console.log(
    `Generated ${Object.keys(ABIS).length} ABI modules into src/abi/ and ` +
      `${Object.keys(PLASMA_ABIS).length} into src/abi/plasma/ from @polygonlabs/meta.`
  );
};

// Only run when executed as a script, so a test can import the loader without
// regenerating the tree.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  generate();
}
