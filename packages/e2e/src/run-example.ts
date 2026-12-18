/**
 * Run one of the example programs in `packages/maticjs/examples/` against the
 * devnet, unchanged, and hand back what it printed.
 *
 * An example is a program: its top-level `await` is its whole run. Importing it
 * under the e2e vitest config therefore runs it, and a throw becomes this
 * function's rejection with the example's own error and line. The rules that
 * point the example at the devnet are in `vitest.e2e.config.ts`; this function
 * sets the environment variables an example reads and the values for its
 * placeholders (see `example-source.ts`).
 *
 * The environment and `console` are process-wide, so only one example can run
 * at a time. A test file runs its examples one after another, and a second
 * concurrent call fails instead of reading the other's variables.
 */
import { format } from 'node:util';

import { vi } from 'vitest';

import type { AdapterName, Suite } from './keys.ts';

import { EXAMPLES_DIR, placeholderEnvName } from './example-source.ts';
import { privateKeyFor } from './keys.ts';
import { getTestEnv } from './test-env.ts';

export interface ExampleOutput {
  /** Each `console.log` call, formatted as one line. */
  logs: string[];
  /** Each `console.error` call, formatted as one line. */
  errors: string[];
}

let running: string | undefined;

/**
 * @param file - The example's path under `packages/maticjs/examples/`, such as `erc20-deposit.ts`.
 * @param key - The (suite × adapter) key the example signs with, as `PRIVATE_KEY`.
 * @param env - Further variables the example reads, such as `BURN_TX_HASH`.
 * @param fill - Devnet values for the example's placeholders, by the text between the angle brackets.
 */
export async function runExample({
  file,
  key,
  env = {},
  fill = {},
  cwd
}: {
  file: string;
  key: { suite: Suite; adapter: AdapterName };
  env?: Record<string, string>;
  fill?: Record<string, string>;
  /** The working directory the example runs in, for one that writes files to it. */
  cwd?: string;
}): Promise<ExampleOutput> {
  if (running !== undefined) {
    throw new Error(`cannot run example ${file}: ${running} is still running`);
  }
  const testEnv = getTestEnv();
  const variables: Record<string, string> = {
    PRIVATE_KEY: privateKeyFor(key),
    ETHEREUM_RPC_URL: testEnv.E2E_L1_RPC_URL,
    POLYGON_RPC_URL: testEnv.E2E_L2_RPC_URL,
    ...env
  };
  for (const [text, value] of Object.entries(fill)) {
    variables[placeholderEnvName(text)] = value;
  }

  const output: ExampleOutput = { logs: [], errors: [] };
  const capture =
    (lines: string[]) =>
    (...args: unknown[]) => {
      const line = format(...args);
      lines.push(line);
      process.stderr.write(`[example ${file}] ${line}\n`);
    };
  const logSpy = vi.spyOn(console, 'log').mockImplementation(capture(output.logs));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(capture(output.errors));
  const previous = Object.fromEntries(
    Object.keys(variables).map((name) => [name, process.env[name]])
  );

  const previousCwd = process.cwd();
  running = file;
  try {
    if (cwd !== undefined) process.chdir(cwd);
    Object.assign(process.env, variables);
    vi.resetModules();
    await import(/* @vite-ignore */ EXAMPLES_DIR + file);
  } finally {
    process.chdir(previousCwd);
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    logSpy.mockRestore();
    errorSpy.mockRestore();
    running = undefined;
  }
  return output;
}
