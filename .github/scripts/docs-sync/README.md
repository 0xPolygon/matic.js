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

With no `target_version` the target is the highest **stable** `@polygonlabs/maticjs@X.Y.Z` tag **whose commit is
on `origin/master`** (`git merge-base --is-ancestor`). Prereleases are ignored, and the order tags were pushed
in does not matter, so a late patch of an older line cannot move the docs backwards. A stray tag on an
unmerged commit (`@polygonlabs/maticjs@99.0.0`, say) is skipped, and an explicit `target_version` whose tag is
not on `origin/master` fails the run. An explicit `target_version` must be an exact stable version that has
a tag; it may be older than the highest, because it is a person's decision.

`source=master` exists so a docs-only change needs no release: it syncs the docs at the current tip of `origin/master` and labels the pull request as unreleased, and the person who dispatches it confirms that master holds no API change that is not yet published. A tag push and the daily run stay release-only, and `source=master` is refused unless the run is on `refs/heads/master`, in `prepare` and again in the validation step before the App token.

A dry run uses the branch `docs/matic-js-sync-dryrun` and a `[dry run]` title, and it requests no review. Close
its pull request and delete the branch afterwards; the script never does.

## What runs where

Two jobs. `prepare` handles files of this repository and holds no token for the docs repository; `open-pr`
holds the token.

- `prepare` has `contents: read` and no secret. It runs `prepare.mjs`, which resolves the target, reads the
  files **from the tag's git objects** (not the working tree), refuses a symlink, a submodule or any file
  below the two folders that is not `.mdx`, computes the navigation from the tag's `docs.json`, runs the same
  checks as `open-pr` (see "Trust boundary"), and writes an artifact: `manifest.json` (version, tag, the tag's commit, the
  navigation, the file list) and the files. It runs none of the files' code and makes no network call.
- `open-pr` names the `docs-sync` environment, so the App secrets reach it and no other job. It checks out the
  run's own commit, so the scripts that validate the artifact are the reviewed ones, downloads the artifact
  and validates it in a step of its own (`validate.cjs`), and only then mints the App token (for
  `0xPolygon/new-polygon-docs` only, `contents: write` and `pull-requests: write`). `open-pr.cjs` validates
  once more before its first write, so the bytes it commits are the bytes it checked. It installs nothing.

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
- Page content outside code is read against a narrow deny-list: `<script`, `<iframe`, `<object`, `<embed`,
  `<meta`, `<link`, `<base` and `<style` tags; any line that starts with `export`; `javascript:`, `vbscript:`
  and `data:` URLs in links, `href` and `src`; `on<event>=` attributes in tags; `import(`. The only `{ }`
  expressions allowed are an MDX comment (`{/* ... */}`) and a literal (a string, a number, `true`, `false`
  or `null`), which are the only ones the generated pages hold. An `import` line is allowed only in a page, and
  only as `import Name from '/snippets/matic-js/....mdx'`; in a snippet there is no import outside a code fence.
  "Code" means fenced blocks and inline code, read as CommonMark reads them: a backtick fence whose info
  string holds a backtick is not a fence, and inside a tag or a `{ }` expression a backtick is not code, so
  it cannot hide an attribute. The message names the path and line, never the line's text. This is a list of
  what the generator never writes, not a sanitiser, and it does not read a fence line inside a multi-line
  attribute, a scheme hidden by an entity or a tab, `<form action>`, `<animate values>` or `<img title=">"
onerror=...>`; the review is the control for everything else.
- A `docs.json` that is not valid JSON fails with a fixed message, not the parser's, because the parser quotes
  the text around the error and the docs repository is private.
- The title and body are rendered by `render.mjs` from the validated version, commit and counts. Nothing from
  the artifact is copied into them.

The deny-list does not make the MDX safe: a compromised `prepare` job could still put MDX the list does not name
into the two folders. The control is the draft pull request in the docs repository, which merges only through
its normal review.

`prepare` treats the tag as the root of trust, and a tag can be pushed on any commit by anyone who may push
tags. A tag-push run uses the workflow and scripts **of the tag's own commit**, so a check inside those scripts
cannot stop a hostile tag: whoever controls the commit controls the check. The controls are outside the
code. The tag ruleset (creation restricted to the release App) decides who can create a release tag, and the
`docs-sync` environment (deployment refs `master` and the release tags only, administrator bypass off) decides
which refs can reach the secrets; see "Required settings before the first run". The check that the tag's commit
is on `origin/master` guards the scheduled and manual runs, which run the scripts of `master`, against choosing
a stray tag.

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
| Not bot-only (a person pushed to it)                     | Nothing; the run **fails** and says that a person must merge or discard the commits, or delete the branch.                                                                 |
| Pull request of this branch closed or merged             | Nothing; the run **fails** and says that a person must delete the branch.                                                                                                  |
| Bot-only, no pull request (a run died after the branch)  | Finish the job: update the branch if it differs, open the pull request.                                                                                                    |

"Bot-only" means the branch is at most one commit ahead of `main` and every commit is authored by the App **and verified**
(signed by GitHub, which `createCommitOnBranch` does; an author name alone can be put on any commit). A
pull request counts as the branch's own only when its head commit is the branch's current head: the list of
pull requests for a branch name also returns every earlier, merged one, and those must not decide what happens
to a branch that has since been recreated. Every case that leaves the branch alone fails the run, so a day on
which the docs stopped syncing is never green. The script never merges, approves, marks ready or comments. A
failed review request (a missing team, a missing permission) is a warning and does not undo the pull request;
a dry run requests none.

## Required settings before the first run

An organisation admin makes these settings. This pull request does not, and the workflow is only as safe as
they are.

- **Tag ruleset** on `refs/tags/@polygonlabs/maticjs@*` in `0xPolygon/matic.js` that restricts creation,
  update and deletion, with only the changeset release App allowed to bypass. Without it anyone who can push
  tags can start a run on a commit of their choice, with the scripts of that commit. This ruleset and the
  environment below are the control; the `origin/master` check in `prepare` only keeps the scheduled and manual
  runs, which use the scripts of `master`, from choosing a stray tag.
- **The `docs-sync` environment**, created **before this pull request merges**, with deployment refs limited
  to the branch `master` and the tags `@polygonlabs/maticjs@*` only, and administrator bypass off. A job that
  names an environment that does not exist creates it with no protection, so create it first.
- **Both secrets only in that environment**, `DOCS_SYNC_BOT_APP_ID` and `DOCS_SYNC_BOT_APP_PRIVATE_KEY`: not
  repository secrets, not organisation secrets.
- **A rule on `0xPolygon/new-polygon-docs` `main`** requiring a pull request, which the App is not allowed to
  bypass, ideally. The App then can open a draft pull request and nothing more, and a person's review is the
  only way a sync reaches production.

## One-time setup

1. **GitHub App.** Create a **dedicated** GitHub App for this workflow, owned by the organisation, and install
   it on `0xPolygon/new-polygon-docs` **only**. Repository permissions: **Contents** read and write and **Pull
   requests** read and write, and nothing else. It is not installed on `0xPolygon/matic.js`: `prepare` reads
   this repository with the workflow's own read-only token, and the token step requests the one repository
   `new-polygon-docs`. Add organisation permission **Members** read only if the review request to the
   `product-applications` team logs a warning (and add `permission-members: read` to the token step).
2. **Environment and secrets.** As under "Required settings before the first run": create `docs-sync`, then set
   the two secrets in it. The App's id is `DOCS_SYNC_BOT_APP_ID`; a generated private key, PEM, is
   `DOCS_SYNC_BOT_APP_PRIVATE_KEY`.
3. **Prove it.** Dispatch the workflow from `master` with `dry_run` enabled. A `[dry run]` draft pull request
   appears in the docs repository from `docs/matic-js-sync-dryrun`. Close it and delete the branch.

## Running prepare locally

```sh
node .github/scripts/docs-sync/prepare.mjs --out "$(mktemp -d)"
```

In a clone that has the tags and `origin/master` (`--base-ref REF` names another ref). It reads git objects only and changes nothing in the working tree; `--target
X.Y.Z` pins a version and `--help` lists the options. The unit tests are in
`packages/maticjs/tests/unit/docs-sync-*.test.ts`.
