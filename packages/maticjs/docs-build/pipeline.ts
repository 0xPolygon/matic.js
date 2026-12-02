// The steps of a build, in the order they must run: a later step reads what an earlier one
// wrote. Each step names the TypeScript entry that runs it and, until that entry exists, the
// script it replaces. Every argument is derived from paths.ts, as a path relative to the
// package root, so the pages and tables the steps write do not depend on where the tool is
// started from.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type { ExecResult } from './lib/exec.ts';
import type { Step } from './lib/steps.ts';

import { runEntryOrLegacy, runNode } from './lib/exec.ts';
import { REFERENCE_SLUG_PREFIX } from './maticjs/site.ts';
import {
  configFiles,
  examplesDir,
  findErrorsExample,
  nodeEntry,
  outDir,
  outFiles,
  packageRoot,
  siteDir,
  toolRoot,
  typedocConfig,
  typescriptDir
} from './paths.ts';

const rel = (file: string): string => path.relative(packageRoot, file);
const inTool = (...parts: string[]): string => path.join(toolRoot, ...parts);

const site = rel(siteDir);
const tsDir = typescriptDir;
const pkg = '.';

// The categories the reference build leaves out: they have pages of their own, made from the
// full build.
const referenceOnlyArgs = [
  '--excludeCategories',
  'Checking errors',
  '--excludeCategories',
  'Operation errors',
  '--excludeCategories',
  'Condition errors',
  '--excludeCategories',
  'Error details',
  '--excludeCategories',
  'Expanded in place',
  '--linkCodeNames',
  rel(outFiles.errorLinks)
];

const typedocArgs = (json: string): string[] => [
  '--options',
  rel(typedocConfig),
  '--json',
  rel(json)
];

// A step whose entry is in steps/ once it has been converted.
const convertedStep = ({
  name,
  entry,
  legacyScript,
  legacyArgs,
  entryArgs = []
}: {
  name: string;
  entry: string;
  legacyScript: string;
  legacyArgs: readonly string[];
  entryArgs?: readonly string[];
}): Step => ({
  name,
  command: ['node', 'docs-build/' + entry, ...entryArgs].join(' '),
  run: () =>
    runEntryOrLegacy({
      entry: { script: inTool(entry), args: entryArgs },
      legacy: { script: inTool(legacyScript), args: legacyArgs },
      cwd: packageRoot
    })
});

// Runs commands one after the other and gives the result of the first that fails.
const inSequence = async (
  runs: readonly (() => Promise<ExecResult>)[]
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }> => {
  let last: ExecResult = { exitCode: 0, signal: null, stdout: '', stderr: '' };
  for (const run of runs) {
    last = await run();
    if (last.exitCode !== 0) return last;
  }
  return last;
};

export const createOutDir = async (): Promise<void> => {
  await mkdir(outDir, { recursive: true });
};

export const buildSteps = (): Step[] => {
  const exampleProjects = [
    path.join(examplesDir, 'tsconfig.json'),
    path.join(examplesDir, 'ethers-v5', 'tsconfig.json')
  ];
  const reference = rel(outFiles.typedocReference);
  const full = rel(outFiles.typedocFull);
  return [
    // Every export, error classes included: input of the error pages.
    {
      name: 'typedoc-full',
      command: ['node', rel(nodeEntry.typedoc), ...typedocArgs(outFiles.typedocFull)].join(' '),
      run: () =>
        runNode({
          script: nodeEntry.typedoc,
          args: typedocArgs(outFiles.typedocFull),
          cwd: packageRoot
        })
    },
    // The error catalog tables, the per-error detail pages, the name -> URL map of the
    // errors, and the snippets those pages show as a compilable example file.
    convertedStep({
      name: 'error-pages',
      entry: 'steps/error-pages.ts',
      legacyScript: 'generate-error-pages.mjs',
      legacyArgs: [full, site, rel(outFiles.errorLinks), rel(findErrorsExample)]
    }),
    // Every example file compiles against the package source with the package's own compiler
    // settings.
    {
      name: 'examples-compile',
      command: exampleProjects
        .map((project) => ['node', rel(nodeEntry.tsc), '-p', rel(project)].join(' '))
        .join(' && '),
      run: () =>
        inSequence(
          exampleProjects.map(
            (project) => () =>
              runNode({ script: nodeEntry.tsc, args: ['-p', rel(project)], cwd: packageRoot })
          )
        )
    },
    // The reference build: the same without the error area and without the small aliases that
    // are expanded where they are used, with mentions of an error class linked to its page.
    {
      name: 'typedoc-reference',
      command: [
        'node',
        rel(nodeEntry.typedoc),
        ...typedocArgs(outFiles.typedocReference),
        ...referenceOnlyArgs
      ].join(' '),
      run: () =>
        runNode({
          script: nodeEntry.typedoc,
          args: [...typedocArgs(outFiles.typedocReference), ...referenceOnlyArgs],
          cwd: packageRoot
        })
    },
    // No everyday example may call a member the reference files under an Advanced group.
    convertedStep({
      name: 'advanced-use',
      entry: 'steps/advanced-use.ts',
      legacyScript: 'checks/check-advanced-use.mjs',
      legacyArgs: [pkg, rel(configFiles.referenceLayout), tsDir]
    }),
    // The reference pages and their sidebar groups, as MDX. The old pages go first so that a
    // page the source stopped producing does not stay behind.
    {
      name: 'reference-pages',
      command: ['node', 'docs-build/steps/reference.ts'].join(' '),
      run: async () => {
        await rm(path.join(siteDir, 'sdk-artifacts'), { recursive: true, force: true });
        return runEntryOrLegacy({
          entry: { script: inTool('steps', 'reference.ts') },
          legacy: {
            script: inTool('render-reference.mjs'),
            args: [reference, site, REFERENCE_SLUG_PREFIX, rel(examplesDir)]
          },
          cwd: packageRoot
        });
      }
    },
    // The code blocks of the hand-written pages, from the example files.
    convertedStep({
      name: 'snippets',
      entry: 'steps/snippets.ts',
      legacyScript: 'generate-example-snippets.mjs',
      legacyArgs: [rel(examplesDir), site]
    }),
    // Every code block of every built page, compiled exactly as the page holds it. A block
    // that does not compile on its own fails the build.
    convertedStep({
      name: 'built-pages',
      entry: 'steps/built-pages.ts',
      legacyScript: 'checks/check-built.mjs',
      legacyArgs: [site, pkg, nodeEntry.tsc, reference, full]
    }),
    // Every transaction hash an example or a page passes to the SDK is shown to come from a
    // receipt.
    convertedStep({
      name: 'hash-origin',
      entry: 'steps/hash-origin.ts',
      legacyScript: 'checks/check-hash-origin.mjs',
      legacyArgs: [site, pkg, full, tsDir]
    }),
    // The "nothing was sent" test of examples/send-safely.ts, given the errors the installed
    // viem throws against a fake node.
    {
      name: 'nothing-was-sent',
      command: 'node docs-build/checks/test-nothing-was-sent.mjs',
      run: () =>
        runNode({
          script: inTool('checks', 'test-nothing-was-sent.mjs'),
          args: [
            rel(path.join(examplesDir, 'send-safely.ts')),
            pkg,
            tsDir,
            rel(path.join(examplesDir, 'catch-error.ts'))
          ],
          cwd: packageRoot
        })
    },
    // Every parameter and field of the reference whose name holds "hash" says which receipt
    // the hash comes from.
    convertedStep({
      name: 'hash-parameters',
      entry: 'steps/hash-params.ts',
      legacyScript: 'checks/check-hash-params.mjs',
      legacyArgs: [reference, rel(outFiles.hashParameters)]
    }),
    // Every sentence that says which error a call gives, compared with the code.
    convertedStep({
      name: 'error-sentences',
      entry: 'steps/error-sentences.ts',
      legacyScript: 'checks/check-error-sentences.mjs',
      legacyArgs: [pkg, tsDir, site, rel(outFiles.errorTable), rel(outFiles.optionsTable)]
    }),
    // Every sentence that says which TxOptions fields a method uses, compared with what the
    // code does with its options.
    convertedStep({
      name: 'option-sentences',
      entry: 'steps/option-sentences.ts',
      legacyScript: 'checks/check-option-sentences.mjs',
      legacyArgs: [pkg, tsDir, site, rel(outFiles.optionsByMethod)]
    }),
    // Every sentence about which chain id a write uses or is checked against, tied to facts
    // tested on the source.
    convertedStep({
      name: 'chain-id-sentences',
      entry: 'steps/chain-id-sentences.ts',
      legacyScript: 'checks/check-chain-id-sentences.mjs',
      legacyArgs: [pkg, tsDir, site, rel(outFiles.chainIdTable)]
    })
  ];
};

// The check of a running preview of the pages. It is not part of a build: it needs a server.
export const servedStep = ({ url }: { url: string }): Step =>
  convertedStep({
    name: 'served-pages',
    entry: 'steps/served-pages.ts',
    legacyScript: 'checks/check-served.mjs',
    legacyArgs: [url],
    entryArgs: [url]
  });

export type GitRunner = (args: readonly string[]) => Promise<ExecResult>;

export type DriftResult = { ok: true; message: string } | { ok: false; message: string };

// The pages are committed, so a source change that is not followed by a rebuild shows up as
// a difference between the rebuilt pages and the committed ones.
export const checkDrift = async ({ git }: { git: GitRunner }): Promise<DriftResult> => {
  const generated = [rel(siteDir), rel(path.join(examplesDir, 'generated'))];
  const status = await git(['status', '--porcelain', '--', ...generated]);
  const changes = status.stdout.replace(/\n+$/, '');
  if (status.exitCode !== 0 || changes !== '') {
    const stat = await git(['--no-pager', 'diff', '--stat', '--', ...generated]);
    return {
      ok: false,
      message: [
        'The committed API reference differs from what the source generates.',
        "Run 'pnpm --filter @polygonlabs/maticjs run docs:build' and commit the result.",
        status.exitCode !== 0 ? status.stderr.replace(/\n+$/, '') : changes,
        stat.stdout.replace(/\n+$/, '')
      ].join('\n')
    };
  }
  return { ok: true, message: 'The committed API reference matches the source.' };
};
