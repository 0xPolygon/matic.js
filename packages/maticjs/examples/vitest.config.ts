// Runs the read-only examples. They import the package by its public names, which this
// maps to the source, exactly as examples/tsconfig.json does for the compiler.
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const src = (path: string) => fileURLToPath(new URL('../src/' + path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@polygonlabs\/maticjs\/viem$/, replacement: src('adapters/viem.ts') },
      { find: /^@polygonlabs\/maticjs\/ethers-v6$/, replacement: src('adapters/ethers-v6.ts') },
      { find: /^@polygonlabs\/maticjs\/plasma$/, replacement: src('plasma/index.ts') },
      { find: /^@polygonlabs\/maticjs\/staking$/, replacement: src('staking/index.ts') },
      { find: /^@polygonlabs\/maticjs$/, replacement: src('index.ts') }
    ]
  },
  test: { environment: 'node', include: ['examples/readonly.run.ts'] }
});
