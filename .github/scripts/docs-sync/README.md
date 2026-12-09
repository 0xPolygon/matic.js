# Docs sync

`packages/maticjs/docs/reference/` holds the generated Matic.js docs (`docs-build` writes them) plus the
hand-written pages beside them. The docs site lives in a different, internal repository,
`0xPolygon/new-polygon-docs` (Mintlify; a merge to `main` deploys to production), so a release of
`@polygonlabs/maticjs` did not reach the site until someone copied the files by hand. The workflow
`.github/workflows/docs-sync.yml` does the copy and opens a **draft pull request** in the docs
repository for a person to review.

## What it copies

From the tag of the released version, `@polygonlabs/maticjs@X.Y.Z`:

| From `packages/maticjs/docs/reference/` | To the docs repository                                                     |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `tools/matic-js/**`                     | `tools/matic-js/**`                                                        |
| `snippets/matic-js/**`                  | `snippets/matic-js/**`                                                     |
| `docs.json`                             | the `pages` list of the one group named `Matic.js` in the docs `docs.json` |

Both folders are wholly owned by the sync: a file on the docs repository's `main` below either folder that
the new set lacks is deleted in the same commit, whatever its extension. Nothing outside the two folders and
that one `pages` list changes; redirects and every other `docs.json` entry stay byte for byte as they are.

The group's new pages are the pages of the generated `Matic.js` group followed by the generated
`API reference` group as one object. The hand-written page "Migrate from 3.x"
(`tools/matic-js/migrate-from-3x.mdx`) is listed by hand in the generated `docs.json`, so the whole folder is
copied.

## When it runs

- A push of a tag matching `@polygonlabs/maticjs@*`.
- A daily run, a backstop for a tag run that failed. A day with nothing new ends green.
- `workflow_dispatch`, with an optional exact `target_version` and a `dry_run` flag.

With no `target_version` the target is the highest **stable** `@polygonlabs/maticjs@X.Y.Z` tag. Prereleases are
ignored, and the order tags were pushed in does not matter, so a late patch of an older line cannot move the
docs backwards. An explicit `target_version` must be an exact stable version that has a tag; it may be older
than the highest, because it is a person's decision.

A dry run uses the branch `docs/matic-js-sync-dryrun` and a `[dry run]` title. Close its pull request and
delete the branch afterwards; the script never does.

## What runs where

Two jobs. `prepare` handles files of this repository and holds no token for the docs repository; `open-pr`
holds the token.

- `prepare` has `contents: read` and no secret. It runs `prepare.mjs`, which resolves the target, reads the
  files **from the tag's git objects** (not the working tree), refuses a symlink, a submodule or any file
  below the two folders that is not `.mdx`, computes the navigation from the tag's `docs.json`, runs the same
  checks as `open-pr`, and writes an artifact: `manifest.json` (version, tag, the tag's commit, the
  navigation, the file list) and the files. It runs none of the files' code and makes no network call.
- `open-pr` names the `docs-sync` environment, so the App secrets reach it and no other job. It checks out the
  run's own commit, so the scripts that validate the artifact are the reviewed ones, downloads the artifact,
  validates it, and only then mints the App token (for `0xPolygon/new-polygon-docs` only, `contents: write`
  and `pull-requests: write`) and calls the API. It installs nothing.

If either secret is missing, `open-pr` fails with a message naming `DOCS_SYNC_BOT_APP_ID` and
`DOCS_SYNC_BOT_APP_PRIVATE_KEY`.

## Trust boundary

The matic.js repository is **public**, so its Actions logs are public. The docs repository is not. `open-pr.cjs`
therefore prints counts and paths of this repository only, never a path, a file, a diff or the `docs.json`
of the docs repository.

`open-pr.cjs` treats the artifact as hostile, because it is only as trustworthy as the actions that built it:

- Every path must match `tools/matic-js/` or `snippets/matic-js/` followed by an `.mdx` file name made of
  letters, digits, `_`, `-` and `.` (no segment starts with a dot), at most 200 characters. At most 1000 files,
  512 KiB each, 8 MiB together; each file valid UTF-8 with no NUL byte.
- Each file is read through one file descriptor opened with `O_NOFOLLOW`, after its resolved path is required
  to stay inside the artifact's `files/` folder, so a symlink cannot read a file from the runner.
- The version must be `X.Y.Z`, the tag `@polygonlabs/maticjs@<version>`, the commit a 40-hex id.
- The navigation may hold page paths below `tools/matic-js/` and groups with only the keys `group`, `pages`
  and `expanded`; every page it names must exist in the file set.
- The docs repository's `docs.json` must survive a parse and stringify (2-space JSON, final newline)
  unchanged before it is rewritten, and must hold exactly one group named `Matic.js`; otherwise the run fails
  and a person decides.
- The title and body are rendered by `render.mjs` from the validated version, commit and counts. Nothing from
  the artifact is copied into them.

What is **not** checked is the MDX itself: a compromised `prepare` job could still put arbitrary MDX into the
two folders. The control is the draft pull request in the docs repository, which merges only through its
normal review.

## How the commit is made

The docs repository requires signed commits, so the commit is made with the GraphQL `createCommitOnBranch`
mutation: GitHub signs it as the App, and no key lives in the workflow. It is built on a temporary branch
`<branch>-staging-<random>` created at the head of `main`, then the bot branch is created or moved to it in
one step. Pointing the bot branch at `main` first would, for a moment, make the pull request's head reachable
from `main`, which GitHub treats as merged: the pull request would close. The temporary branch is the only
branch the script deletes.

| Branch and pull request                                  | Action                                                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main` already holds this version (nothing differs)      | Nothing; the run ends green and logs a line.                                                                                                                               |
| No branch                                                | Build the commit, create `docs/matic-js-sync` at it, open a draft pull request, request review from `product-applications`.                                                |
| Bot-only, one commit on the current `main`, same content | Nothing.                                                                                                                                                                   |
| Bot-only, anything differs (newer release, `main` moved) | Build a new commit on the current `main`, move the branch to it (the move fails and leaves the branch as it was if it was pushed to meanwhile), update the title and body. |
| Not bot-only (a person pushed to it)                     | Nothing, with a warning naming it.                                                                                                                                         |
| Pull request closed without merging                      | Nothing, with a warning. Delete the branch to resume syncing.                                                                                                              |

"Bot-only" means the branch is at most one commit ahead of `main` and every commit is authored by the App. The
script never merges, approves, marks ready or comments. A failed review request (a missing team, a missing
permission) is a warning and does not undo the pull request.

## One-time setup (a person with admin rights does this)

1. **GitHub App.** Create or reuse a GitHub App owned by the organisation and install it on **both**
   `0xPolygon/matic.js` and `0xPolygon/new-polygon-docs`. Repository permissions: **Contents** read and write,
   **Pull requests** read and write. Add organisation permission **Members** read if the review request to the
   `product-applications` team logs a warning.
2. **Environment.** In `0xPolygon/matic.js`, create the environment `docs-sync` and limit its deployment
   branches and tags to `master` and the release tags `@polygonlabs/maticjs@*`. The job names the environment,
   so a run from any other ref cannot reach the secrets.
3. **Secrets.** In that environment set `DOCS_SYNC_BOT_APP_ID` (the App's id) and
   `DOCS_SYNC_BOT_APP_PRIVATE_KEY` (a generated private key, PEM).
4. **Prove it.** Dispatch the workflow from `master` with `dry_run` enabled. A `[dry run]` draft pull request
   appears in the docs repository from `docs/matic-js-sync-dryrun`. Close it and delete the branch.

## Running prepare locally

```sh
node .github/scripts/docs-sync/prepare.mjs --out "$(mktemp -d)"
```

In a clone that has the tags. It reads git objects only and changes nothing in the working tree; `--target
X.Y.Z` pins a version and `--help` lists the options. The unit tests are in
`packages/maticjs/tests/unit/docs-sync-*.test.ts`.
