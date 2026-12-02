// Every location the documentation tool reads or writes, resolved from this file's own
// directory. Steps take no arguments and read their locations here, so the tool behaves the
// same whatever directory it is started from.
import { createRequire } from 'node:module';
import path from 'node:path';

export const toolRoot = import.meta.dirname;
export const packageRoot = path.resolve(toolRoot, '..');

export const srcDir = path.join(packageRoot, 'src');
export const examplesDir = path.join(packageRoot, 'examples');
// The example file the error pages write, so that typecheck:examples compiles what they show.
export const findErrorsExample = path.join(examplesDir, 'generated', 'find-errors.ts');
// The root of the docs site: the generated pages and the sidebar in docs.json live here.
export const siteDir = path.join(packageRoot, 'docs', 'reference');
export const docsJson = path.join(siteDir, 'docs.json');
// Work directories of the compile checks. They stay in the package root because the
// projects written there extend the package's tsconfig.json by a relative path and resolve
// packages from the package's node_modules.
export const asBuiltDir = path.join(packageRoot, '.as-built');
export const asServedDir = path.join(packageRoot, '.as-served');

// Intermediates of a build. Ignored by git; the tables are for people to read.
export const outDir = path.join(toolRoot, 'out');
export const outFiles = {
  typedocFull: path.join(outDir, 'typedoc.full.json'),
  typedocReference: path.join(outDir, 'typedoc.reference.json'),
  errorLinks: path.join(outDir, 'error-links.json'),
  inputTypePages: path.join(outDir, 'input-type-pages.json'),
  hashParameters: path.join(outDir, 'hash-parameters.txt'),
  errorTable: path.join(outDir, 'error-table.txt'),
  optionsTable: path.join(outDir, 'options-table.txt'),
  optionsByMethod: path.join(outDir, 'options-by-method.txt'),
  chainIdTable: path.join(outDir, 'chain-id-table.txt'),
  served: path.join(outDir, 'served')
};

export const typedocConfig = path.join(toolRoot, 'typedoc.json');
export const configFiles = {
  referenceLayout: path.join(toolRoot, 'maticjs', 'reference-layout.json'),
  acknowledgedTypes: path.join(toolRoot, 'maticjs', 'checks', 'acknowledged-types.json'),
  hiddenNamesAllowed: path.join(toolRoot, 'maticjs', 'checks', 'hidden-names-allowed.json'),
  longExamplesAllowed: path.join(toolRoot, 'maticjs', 'checks', 'long-examples-allowed.json'),
  originRequired: path.join(toolRoot, 'maticjs', 'checks', 'origin-required.json')
};

// The JavaScript entries of the package's own TypeScript and TypeDoc, run with the current
// Node. The command shims a package manager installs are not JavaScript and do not run on
// every platform.
const require = createRequire(import.meta.url);
export const typescriptDir = path.dirname(require.resolve('typescript/package.json'));
export const nodeEntry = {
  typedoc: path.join(path.dirname(require.resolve('typedoc/package.json')), 'bin', 'typedoc'),
  tsc: require.resolve('typescript/bin/tsc')
};
