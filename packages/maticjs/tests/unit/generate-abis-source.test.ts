/**
 * Codegen reads the ABIs a release publishes as JSON data. It must never
 * import the package's JavaScript, because the meta sync job runs this script
 * on a version published minutes earlier.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { ABIS, loadAbi, metaJsonSpecifier, PLASMA_ABIS } from '../../scripts/generate-abis.ts';

const abiSpecifier = (group: string, name: string) =>
  `@polygonlabs/meta/abi/mainnet/v1/${group}/${name}`;

describe('generate-abis source files', () => {
  it('derives the JSON path from the module specifier', () => {
    expect(metaJsonSpecifier({ specifier: abiSpecifier('pos', 'RootChainManager') })).equal(
      '@polygonlabs/meta/network/mainnet/v1/artifacts/pos/RootChainManager.json'
    );
    expect(
      metaJsonSpecifier({ specifier: abiSpecifier('plasma', 'ERC20PredicateBurnOnly') })
    ).equal('@polygonlabs/meta/network/mainnet/v1/artifacts/plasma/ERC20PredicateBurnOnly.json');
    expect(metaJsonSpecifier({ specifier: abiSpecifier('genesis', 'StateReceiver') })).equal(
      '@polygonlabs/meta/network/mainnet/v1/artifacts/genesis/StateReceiver.json'
    );
    expect(() => metaJsonSpecifier({ specifier: '@polygonlabs/meta/abi/mainnet/v1/x' })).to.throw(
      /Not a meta ABI specifier/
    );
  });

  it('finds an ABI array in the installed package for every specifier', () => {
    const specifiers = [...Object.values(ABIS), ...Object.values(PLASMA_ABIS)];
    expect(specifiers).to.have.length(21);
    for (const specifier of specifiers) {
      expect(loadAbi({ specifier }), specifier).to.be.an('array').with.length.greaterThan(0);
    }
  });

  describe('against a package whose JavaScript must not run', () => {
    const root = mkdtempSync(join(tmpdir(), 'generate-abis-'));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    const meta = join(root, 'node_modules', '@polygonlabs', 'meta');
    const artifacts = join(meta, 'network', 'mainnet', 'v1', 'artifacts', 'pos');
    mkdirSync(artifacts, { recursive: true });
    mkdirSync(join(meta, 'dist'), { recursive: true });
    writeFileSync(
      join(meta, 'package.json'),
      JSON.stringify({
        name: '@polygonlabs/meta',
        type: 'module',
        exports: { './abi/*': './dist/*.js', './network/*': './network/*' }
      })
    );
    // Importing this module would throw, so loading the ABI through it fails.
    writeFileSync(join(meta, 'dist', 'Good.js'), "throw new Error('package code ran');\n");
    writeFileSync(join(artifacts, 'Good.json'), JSON.stringify({ abi: [{ type: 'fallback' }] }));
    writeFileSync(join(artifacts, 'Bad.json'), JSON.stringify({ abi: 'nope' }));
    const resolveFrom = pathToFileURL(join(root, 'codegen.js')).href;

    it('reads the JSON and runs none of the package code', () => {
      expect(loadAbi({ specifier: abiSpecifier('pos', 'Good'), resolveFrom })).to.deep.equal([
        { type: 'fallback' }
      ]);
    });

    it('refuses a file without an abi array, naming the file', () => {
      expect(() => loadAbi({ specifier: abiSpecifier('pos', 'Bad'), resolveFrom })).to.throw(
        /Bad\.json has no abi array/
      );
    });
  });
});
