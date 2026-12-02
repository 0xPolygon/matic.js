// The one command of the documentation tool:
//   node docs-build/run.ts build | check | check-served <url>
// This is the only file that reads the command line.
import { runGit } from './lib/exec.ts';
import { runSteps } from './lib/steps.ts';
import { packageRoot } from './paths.ts';
import { buildSteps, checkDrift, createOutDir, servedStep } from './pipeline.ts';

const usage = 'Usage: node docs-build/run.ts build | check | check-served <url>';

const describeEnd = ({
  exitCode,
  signal
}: {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}): string => (signal === null ? 'exit ' + String(exitCode) : 'signal ' + signal);

const main = async (): Promise<number> => {
  const [mode, url, ...rest] = process.argv.slice(2);
  const known =
    (mode === 'build' || mode === 'check') && url === undefined
      ? true
      : mode === 'check-served' && url !== undefined && rest.length === 0;
  if (!known) {
    console.error(usage);
    return 2;
  }
  const steps = mode === 'check-served' && url !== undefined ? [servedStep({ url })] : buildSteps();
  await createOutDir();
  const result = await runSteps({ steps });
  if (!result.ok) {
    const { step, command, exitCode, signal } = result.failure;
    console.error('step ' + step + ' failed: ' + describeEnd({ exitCode, signal }));
    console.error(command);
    return 1;
  }
  if (mode === 'check') {
    const drift = await checkDrift({
      git: (args) => runGit({ args, cwd: packageRoot })
    });
    if (!drift.ok) {
      console.error(drift.message);
      return 1;
    }
    console.log(drift.message);
  }
  return 0;
};

process.exitCode = await main();
