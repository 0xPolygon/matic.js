// The steps of a build, in the order they must run: a later step reads what an earlier one
// wrote. Each step names the TypeScript entry in steps/ that runs it; an entry takes no
// arguments and reads its locations from paths.ts. The commands of TypeDoc and tsc get their
// file arguments as paths relative to the package root, so what the steps write does not
// depend on where the tool is started from.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type { ExecResult } from './lib/exec.ts';
import type { Step } from './lib/steps.ts';

import { runNode } from './lib/exec.ts';
import { EXCLUDED_CATEGORIES } from './maticjs/site.ts';
import {
  examplesDir,
  nodeEntry,
  outDir,
  outFiles,
  packageRoot,
  siteDir,
  toolRoot,
  typedocConfig
} from './paths.ts';

const rel = (file: string): string => path.relative(packageRoot, file);

// The categories the reference build leaves out: they have pages of their own, made from the
// full build.
const referenceOnlyArgs = [
  ...[...EXCLUDED_CATEGORIES].flatMap((category) => ['--excludeCategories', category]),
  '--linkCodeNames',
  rel(outFiles.errorLinks)
];

const typedocArgs = (json: string): string[] => [
  '--options',
  rel(typedocConfig),
  '--json',
  rel(json)
];

// The file under docs-build/ that runs a step. Node fails the step when the file is missing.
export const stepEntry = (name: string): string => path.join(toolRoot, 'steps', name + '.ts');

const entryStep = ({
  name,
  entry,
  args = []
}: {
  name: string;
  entry: string;
  args?: readonly string[];
}): Step => ({
  name,
  command: ['node', rel(stepEntry(entry)), ...args].join(' '),
  run: () => runNode({ script: stepEntry(entry), args, cwd: packageRoot })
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
    entryStep({ name: 'error-pages', entry: 'error-pages' }),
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
    entryStep({ name: 'advanced-use', entry: 'advanced-use' }),
    // The reference pages and their sidebar groups, as MDX. The reference step clears its own
    // output; `sdk-artifacts` is where the docs platform's own TypeDoc import writes, and
    // pages from that import must not be served beside the ones built here.
    {
      ...entryStep({ name: 'reference-pages', entry: 'reference' }),
      run: async () => {
        await rm(path.join(siteDir, 'sdk-artifacts'), { recursive: true, force: true });
        return runNode({ script: stepEntry('reference'), cwd: packageRoot });
      }
    },
    // The code blocks of the hand-written pages, from the example files.
    entryStep({ name: 'snippets', entry: 'snippets' }),
    // Every code block of every built page, compiled exactly as the page holds it. A block
    // that does not compile on its own fails the build.
    entryStep({ name: 'built-pages', entry: 'built-pages' }),
    // Every transaction hash an example or a page passes to the SDK is shown to come from a
    // receipt.
    entryStep({ name: 'hash-origin', entry: 'hash-origin' }),
    // Every parameter and field of the reference whose name holds "hash" says which receipt
    // the hash comes from.
    entryStep({ name: 'hash-parameters', entry: 'hash-params' }),
    // Every sentence that says which error a call gives, compared with the code.
    entryStep({ name: 'error-sentences', entry: 'error-sentences' }),
    // Every sentence that says which TxOptions fields a method uses, compared with what the
    // code does with its options.
    entryStep({ name: 'option-sentences', entry: 'option-sentences' }),
    // Every sentence about which chain id a write uses or is checked against, tied to facts
    // tested on the source.
    entryStep({ name: 'chain-id-sentences', entry: 'chain-id-sentences' })
  ];
};

// The check of a running preview of the pages. It is not part of a build: it needs a server.
export const servedStep = ({ url }: { url: string }): Step =>
  entryStep({ name: 'served-pages', entry: 'served-pages', args: [url] });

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
