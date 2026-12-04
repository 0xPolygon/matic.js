// Compiles code blocks exactly as a page holds them. Each block is written as its own file
// into a work directory inside the package, beside a tsconfig.json that extends the
// package's own by a relative path, so the blocks compile with the package's compiler
// settings and resolve imports from the package's node_modules.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Failure } from './report.ts';

import { runNode } from './exec.ts';

export type BlockProgram = {
  code: string;
  // The page that shows the block, as failures name it.
  page: string;
  // The block's file title, or undefined for a block with none.
  title: string | undefined;
};

// One tsc project in the work directory. dir is relative to the work directory ("" for the
// work directory itself). paths maps an import specifier to files relative to the package
// root. takes says whether a block belongs to this project; a block goes to the first
// project that takes it, and the projects compile in the order given.
export type BlockProject = {
  dir: string;
  paths: Readonly<Record<string, readonly string[]>>;
  takes: (code: string) => boolean;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The path from a directory to the package root, with "/" separators and a trailing "/",
// as tsconfig.json files take it on every platform.
const upTo = ({ from, to }: { from: string; to: string }): string =>
  path.relative(from, to).split(path.sep).join('/') + '/';

// Writes the projects and the blocks, runs tsc on each project, removes the work directory,
// and returns one failure per "error TS" line, named by the page that shows the block.
export const compileBlocks = async ({
  programs,
  projects,
  workDir,
  packageRoot,
  tsc
}: {
  programs: readonly BlockProgram[];
  projects: readonly BlockProject[];
  workDir: string;
  packageRoot: string;
  tsc: string;
}): Promise<Failure[]> => {
  const failures: Failure[] = [];
  rmSync(workDir, { recursive: true, force: true });
  for (const project of projects) {
    const dir = path.join(workDir, project.dir);
    mkdirSync(dir, { recursive: true });
    const up = upTo({ from: dir, to: packageRoot });
    const paths = Object.fromEntries(
      Object.entries(project.paths).map(([specifier, files]) => [
        specifier,
        files.map((file) => up + file)
      ])
    );
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        extends: up + 'tsconfig.json',
        compilerOptions: { noEmit: true, baseUrl: '.', paths },
        include: ['*.ts']
      })
    );
  }
  // Block file, as tsc names it below the work directory -> the block.
  const index = new Map<string, BlockProgram>();
  let n = 0;
  for (const program of programs) {
    n += 1;
    const project = projects.find((p) => p.takes(program.code));
    if (project === undefined) {
      failures.push({
        file: program.page,
        rule: 'compile',
        message: (program.title ?? 'untitled block') + ': no compile project takes this block'
      });
      continue;
    }
    const name = 'block-' + String(n).padStart(3, '0') + '.ts';
    writeFileSync(path.join(workDir, project.dir, name), program.code + '\n');
    index.set(project.dir === '' ? name : project.dir + '/' + name, program);
  }
  let output = '';
  for (const project of projects) {
    const result = await runNode({
      script: tsc,
      args: ['-p', path.join(workDir, project.dir, 'tsconfig.json')],
      cwd: packageRoot,
      output: 'capture'
    });
    if (result.exitCode !== 0) output += result.stdout + result.stderr;
  }
  rmSync(workDir, { recursive: true, force: true });
  const below = new RegExp('^.*' + escapeRegExp(path.basename(workDir)) + '/');
  for (const line of output.split('\n').filter((l) => /error TS/.test(l))) {
    const rest = line.replace(below, '');
    const file = /^(.*?block-\d+\.ts)/.exec(rest)?.[1];
    const program = file === undefined ? undefined : index.get(file);
    failures.push(
      program === undefined
        ? { file: path.basename(workDir), rule: 'compile', message: rest }
        : {
            file: program.page,
            rule: 'compile',
            message: (program.title ?? 'untitled block') + ': ' + rest
          }
    );
  }
  return failures;
};
