/**
 * One list of paths for both copies of the meta-sync allowlist. `prepare.mjs`
 * and `open-pr.cjs` keep their own copy on purpose, so a rule changed in one
 * and missed in the other has to fail a test.
 */
const ABI = 'packages/maticjs/src/abi';

export const ALLOWED_PATHS = [
  'packages/maticjs/package.json',
  'pnpm-lock.yaml',
  '.changeset/meta-sync-1-2-1.md',
  `${ABI}/ChildERC20.ts`,
  `${ABI}/plasma/X.ts`
];

export const REFUSED_PATHS = [
  '.github/workflows/evil.yml',
  `${ABI}/plasma/sub/X.ts`,
  `${ABI}/other/X.ts`,
  `${ABI}/plasma/X.js`,
  `${ABI}/../X.ts`,
  `${ABI}/.X.ts`,
  `${ABI}/plasma/.X.ts`
];
