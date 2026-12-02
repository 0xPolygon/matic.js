// The one shape of a check's failure. Every failure names the file a reader must change and
// the rule it breaks, so a failed build says where to look without reading the check.

export type Failure = {
  // The file or page at fault, relative to the package or the site.
  file: string;
  // A short, stable name of the rule, such as "hash-phrase".
  rule: string;
  message: string;
};

export const formatFailure = (failure: Failure): string =>
  failure.file + ': [' + failure.rule + '] ' + failure.message;

// The same failure can be found twice (a page reached by two routes); it is printed once,
// in the order it was first found.
export const distinctFailures = (failures: readonly Failure[]): string[] => [
  ...new Set(failures.map(formatFailure))
];

// Writes each distinct failure through write and returns how many there were. write is
// passed in so that only the step entries decide where output goes.
export const printFailures = ({
  failures,
  write
}: {
  failures: readonly Failure[];
  write: (line: string) => void;
}): number => {
  const lines = distinctFailures(failures);
  for (const line of lines) write(line);
  return lines.length;
};

// Any failure fails the build.
export const exitCodeFor = (failures: readonly Failure[]): number => (failures.length > 0 ? 1 : 0);
