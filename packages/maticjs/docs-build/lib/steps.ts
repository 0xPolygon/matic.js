// Runs the steps of a build in order. A later step reads what an earlier one wrote, so the
// first step that fails ends the run: going on would report failures that are only echoes
// of the first.

export type StepOutcome = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};

export type Step = {
  name: string;
  // The command as a person would type it, printed when the step fails.
  command: string;
  run: () => Promise<StepOutcome>;
};

export type StepFailure = {
  step: string;
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};

export type StepsResult = { ok: true } | { ok: false; failure: StepFailure };

export const runSteps = async ({ steps }: { steps: readonly Step[] }): Promise<StepsResult> => {
  for (const step of steps) {
    const { exitCode, signal } = await step.run();
    if (exitCode !== 0)
      return { ok: false, failure: { step: step.name, command: step.command, exitCode, signal } };
  }
  return { ok: true };
};
