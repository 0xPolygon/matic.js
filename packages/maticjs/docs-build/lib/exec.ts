// Starts a Node script or git as a child process, with no shell, so arguments reach the
// program exactly as given on every platform. A nonzero exit is a result, not an exception:
// the caller decides what a failure means and how to report it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export type ExecResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

// 'inherit' streams the child's output to this process's output; 'capture' returns it.
export type ExecOutput = 'inherit' | 'capture';

const run = ({
  command,
  args,
  cwd,
  output
}: {
  command: string;
  args: readonly string[];
  cwd: string;
  output: ExecOutput;
}): Promise<ExecResult> =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      stdio: output === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    // A program that cannot be started gives no exit code; it is reported like a failed run
    // so that one code path handles every failure.
    child.on('error', (err) => {
      resolve({ exitCode: null, signal: null, stdout, stderr: stderr + err.message + '\n' });
    });
    child.on('close', (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr });
    });
  });

export const runNode = ({
  script,
  args = [],
  cwd,
  output = 'inherit'
}: {
  script: string;
  args?: readonly string[];
  cwd: string;
  output?: ExecOutput;
}): Promise<ExecResult> => run({ command: process.execPath, args: [script, ...args], cwd, output });

export const runGit = ({
  args,
  cwd,
  output = 'capture'
}: {
  args: readonly string[];
  cwd: string;
  output?: ExecOutput;
}): Promise<ExecResult> => run({ command: 'git', args, cwd, output });

// A step that has been converted to TypeScript starts its entry; until then it starts the
// script it replaces, with the arguments that script takes. One function holds that choice,
// so the pipeline lists each step once.
export const runEntryOrLegacy = ({
  entry,
  legacy,
  cwd,
  output = 'inherit'
}: {
  entry?: { script: string; args?: readonly string[] };
  legacy: { script: string; args: readonly string[] };
  cwd: string;
  output?: ExecOutput;
}): Promise<ExecResult> => {
  const chosen = entry !== undefined && existsSync(entry.script) ? entry : legacy;
  return runNode({ script: chosen.script, args: chosen.args ?? [], cwd, output });
};
