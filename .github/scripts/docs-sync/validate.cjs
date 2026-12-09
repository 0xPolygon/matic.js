/**
 * Validates the artifact in the directory given as the one argument and exits
 * non-zero with the reason if it is refused. The workflow runs it in a step
 * before the App token is minted, so a refused artifact never meets a token.
 * It prints only the refusal, which names paths of this repository.
 */
const { readArtifact } = require('./artifact.cjs');

const out = process.argv[2];
if (!out) {
  console.error('Usage: node validate.cjs <artifact directory>');
  process.exit(2);
}
readArtifact({ out, ref: process.env.GITHUB_REF }).then(
  ({ version, files }) =>
    console.log(`Artifact for ${version ?? 'master (unreleased)'} is valid: ${files.size} files.`),
  (err) => {
    console.error(`Docs sync refused the artifact: ${err.message}`);
    process.exit(1);
  }
);
