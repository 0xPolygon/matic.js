/**
 * Reads and validates the artifact `prepare.mjs` wrote. Two callers: the
 * workflow's validation step, which runs before the App token exists, and
 * `open-pr.cjs`, which validates again so the bytes it commits are the bytes
 * it checked.
 */
const {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync
} = require('node:fs');
const { join, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

// A symlink in the artifact would make a read follow it to a file on the
// runner, so only regular files are read. The check and the read use one
// open file descriptor, and O_NOFOLLOW makes the open itself refuse a
// symlink; O_NONBLOCK keeps the open of a FIFO from waiting for a writer.
const readRegular = (path) => {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (err.code === 'ELOOP') throw new Error(`${path} is not a regular file`);
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
};

// O_NOFOLLOW covers only the last path component, so a directory inside the
// artifact that is a symlink is caught by resolving the path and requiring it
// to stay below the artifact's `files` folder.
const readArtifactFile = ({ out, path }) => {
  const root = realpathSync(join(out, 'files'));
  const real = realpathSync(join(out, 'files', path));
  if (!real.startsWith(root + sep)) throw new Error(`${path} resolves outside the artifact`);
  return readRegular(real);
};

// `ref` is the ref the workflow run is on (GITHUB_REF). A master source is
// refused unless it is refs/heads/master, here as well as in `prepare`: this
// runs before the App token is minted and does not trust the artifact's say-so.
const readArtifact = async ({ out, ref }) => {
  const { checkArtifact, checkSourceRef } = await import(
    pathToFileURL(join(__dirname, 'checks.mjs')).href
  );
  const manifest = JSON.parse(readRegular(join(out, 'manifest.json')).toString('utf8'));
  const artifact = checkArtifact({ manifest, readFile: (path) => readArtifactFile({ out, path }) });
  checkSourceRef({ source: artifact.source, ref });
  return artifact;
};

module.exports = { readArtifact };
