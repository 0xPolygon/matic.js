# docs-build

The tool that writes the API reference of `@polygonlabs/maticjs` and checks every page a
reader can see against the source code. Its readers are developers who use the SDK; its
users are the maintainers of this package.

## Purpose

The tool reads the package source through TypeDoc and writes MDX pages for the docs site
under `docs/reference/`: one page per exported class, interface, type and function, the
error catalog with a detail page for each error class that has more to say than its catalog row, the sidebar groups in `docs/reference/docs.json`,
and the code snippets that the hand-written guide pages import. It then checks the built
pages, the hand-written pages and the example programs in `examples/` against the code.

The pages are rendered here, and not by the docs platform's own TypeDoc import, because
that import cannot collapse a section, cuts a type at 80 characters, prints "required"
beside every property (including properties of types a reader only reads), and drops type
parameters from signature lines. A page rendered here is plain MDX, so a local preview and
a hosted build show the same thing. The reasons are kept beside the code in
`lib/render/render.ts`.

The checks exist because documentation that disagrees with the code is worse than none: a
reader acts on it. Each check turns one kind of disagreement into a build failure that
names the file to change and the rule it breaks.

## The pipeline

`pipeline.ts` lists the steps of a build in the order they run. Each step is a command; the
first that fails stops the build. `lib/` is generic and knows nothing about this package;
`maticjs/` holds what is specific to it; `steps/` holds one entry per step, which reads its
inputs, calls `lib/` or `maticjs/`, prints failures and sets the exit code.

```mermaid
flowchart TD
  src[src/ and examples/] --> full[typedoc-full<br/>out/typedoc.full.json]
  full --> errors[error-pages<br/>error catalog, error pages,<br/>out/error-links.json]
  errors --> compile[examples-compile<br/>tsc on examples/]
  compile --> ref[typedoc-reference<br/>out/typedoc.reference.json]
  ref --> adv[advanced-use]
  adv --> pages[reference-pages<br/>reference MDX, docs.json groups,<br/>out/input-type-pages.json]
  pages --> snip[snippets<br/>docs/reference/snippets/]
  snip --> built[built-pages]
  built --> origin[hash-origin]
  origin --> params[hash-parameters]
  params --> errs[error-sentences]
  errs --> opts[option-sentences]
  opts --> chain[chain-id-sentences]
  chain -. docs:check only .-> drift[drift check: git status]
```

Why the order is what it is:

- **Two TypeDoc builds.** `typedoc-full` documents every export, the error classes
  included; it feeds the error pages and the checks that need the whole package.
  `typedoc-reference` leaves out the error categories (`EXCLUDED_CATEGORIES` in
  `maticjs/site.ts`), because errors have pages of their own, and links mentions of an
  error class to its page. Both builds read `typedoc.json`, which loads the plugin in
  `lib/plugin/` to fix TypeDoc's model before the JSON is written.
- **Error pages come first.** The reference build links every mention of an error class in
  inline code to that error's page, through `out/error-links.json`, which the error-pages
  step writes. The error-pages step also writes `examples/generated/find-errors.ts`, so the
  example compile that follows covers the code those pages show.
- **Examples compile before the reference pages are written.** A page quotes example files
  word for word; an example that does not compile must stop the build before it reaches a
  reference page.
- **The checks run on the built pages.** A reader sees the page as built, with its snippets
  expanded, so that is what the sentence and code checks read.

| Step                 | Entry                                      | Reads                                                               | Writes                                                                                             |
| -------------------- | ------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `typedoc-full`       | TypeDoc with `typedoc.json` and the plugin | `src/`, `maticjs/reference-layout.json`                             | `out/typedoc.full.json`                                                                            |
| `error-pages`        | `steps/error-pages.ts`                     | `out/typedoc.full.json`                                             | the error catalog and error pages, `examples/generated/find-errors.ts`, `out/error-links.json`     |
| `examples-compile`   | `tsc -p`                                   | `examples/tsconfig.json`, `examples/ethers-v5/tsconfig.json`        | nothing                                                                                            |
| `typedoc-reference`  | TypeDoc with `typedoc.json` and the plugin | `src/`, `maticjs/reference-layout.json`, `out/error-links.json`     | `out/typedoc.reference.json`                                                                       |
| `advanced-use`       | `steps/advanced-use.ts`                    | the example programs, `maticjs/reference-layout.json`               | nothing                                                                                            |
| `reference-pages`    | `steps/reference.ts`                       | `out/typedoc.reference.json`, `examples/`                           | the reference pages, the sidebar groups in `docs/reference/docs.json`, `out/input-type-pages.json` |
| `snippets`           | `steps/snippets.ts`                        | every page, `examples/`                                             | `docs/reference/snippets/`                                                                         |
| `built-pages`        | `steps/built-pages.ts`                     | every page, both TypeDoc JSON files                                 | nothing (compiles in `.as-built/`)                                                                 |
| `hash-origin`        | `steps/hash-origin.ts`                     | `examples/`, every page, `src/`, `out/typedoc.full.json`            | nothing                                                                                            |
| `hash-parameters`    | `steps/hash-params.ts`                     | `out/typedoc.reference.json`, `maticjs/checks/origin-required.json` | `out/hash-parameters.txt`                                                                          |
| `error-sentences`    | `steps/error-sentences.ts`                 | `src/`, every page, `examples/`                                     | `out/error-table.txt`, `out/options-table.txt`                                                     |
| `option-sentences`   | `steps/option-sentences.ts`                | `src/`, every page                                                  | `out/options-by-method.txt`                                                                        |
| `chain-id-sentences` | `steps/chain-id-sentences.ts`              | `src/`, every page                                                  | `out/chain-id-table.txt`                                                                           |

The error-pages, reference and snippets steps each delete their output directory before
they write, so a page or snippet the source stops producing does not stay behind.

## The checks

Every step except `reference-pages` reports a failure as `Failure { file, rule, message }`
(`lib/report.ts`), printed as `file: [rule] message`. The `reference-pages` step reports the
renderer's problems as `page: message` lines, with no rule, after a count (`N problems:`).
Any failure gives the step, and the build, a nonzero exit code.

### Build steps

| Check                                                                                                   | What it refuses                                                                                                                                                                                                                                                                                        | The defect it exists to stop                                                                                                         | What it cannot see                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `examples-compile`                                                                                      | An example file that does not type-check against the package source.                                                                                                                                                                                                                                   | An example a reader copies that does not compile.                                                                                    | Whether the example does the right thing when run.                                                                                                                                |
| `advanced-use` (`maticjs/checks/advanced-use.ts`)                                                       | An example whose first comment is not marked "Advanced:" that calls a member the layout files under a collapsed Advanced group.                                                                                                                                                                        | An everyday example that leads the reader into an Advanced group, introduced as one most applications never call.                    | Calls in prose; only the example programs are read.                                                                                                                               |
| `built-pages` (`maticjs/checks/built-pages.ts`)                                                         | A block titled `examples/<file>` that is not that file word for word; a program block (a file title or an import) that does not compile on its own, exactly as the page holds it; an untitled TypeScript block that is not a signature; a JSON sample that does not parse; any rule of the next table. | A code block that does not compile as shown, or that has drifted from the example it claims to be.                                   | What the docs platform does to the MDX when it renders it; that is `docs:check-served`.                                                                                           |
| `hash-origin` (`maticjs/checks/hash-origin.ts`)                                                         | A transaction hash passed to an SDK method that the code block does not show coming from a receipt's `transactionHash`; `x.hash` is never accepted. In prose and in the doc comments (`/** */`) of the source, a call written as `method(hash)` or `method(tx.hash)`.                                  | A transaction hash taken from the write result and not the receipt. After a re-send with a higher fee the first hash is never mined. | Methods with no parameter or field named for a hash (the list is read from the declarations), and the methods of `Adapter`, which a reader does not call.                         |
| `hash-parameters` (`maticjs/checks/hash-params.ts`)                                                     | A parameter or field whose name holds "hash" with a description that names no receipt; a parameter listed in `origin-required.json` whose description lacks the words that name the call it comes from; a listed name the reference does not have.                                                     | A parameter description that leaves the reader to guess where a value comes from.                                                    | Parameters missing from `origin-required.json`: which values need an origin is a judgement.                                                                                       |
| `error-sentences` (`maticjs/checks/error-sentences.ts`, table in `error-table.ts`)                      | A sentence that says a call gives an error and names an SDK error class, where the class is not the method's operation error, or is a condition error not stated as a cause.                                                                                                                           | A sentence that names the wrong error for a call.                                                                                    | Sentences with no word of giving an error, or no SDK error class name; the class comments of `src/errors.ts` and the error pages made from them, which describe the error itself. |
| `option-sentences` (`maticjs/checks/option-sentences.ts`, `option-families.ts`, `options-by-method.ts`) | A statement about which `TxOptions` fields a method or a family of methods uses that differs from what the code does with its options; a sending method whose options parameter does not state it; an options sentence no rule covers; a method whose options go somewhere the analysis cannot follow. | A sentence that names options a method does not use, or leaves out ones it does.                                                     | Sentences with none of the trigger words (options, overrides, a `TxOptions` field together with a word of use).                                                                   |
| `chain-id-sentences` (`maticjs/checks/chain-id-sentences.ts`, `chain-id-facts.ts`)                      | A fact about chain ids that does not hold on the source, every sentence that rests on it, and any sentence about chain ids that no rule matches.                                                                                                                                                       | A sentence about chain ids that the code does not bear out.                                                                          | Sentences with none of the trigger words ("chain id", `chainId`, "IDs", "another chain" and the like).                                                                            |

### Built-page rules

`maticjs/checks/built-page-rules.ts` holds the text scans the `built-pages` step runs on
every page, one named rule each, so a test can run one rule alone.

| Rule                                      | What it refuses                                                                                                                           | The defect it exists to stop                                                                                                     |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `stale-sentence`                          | Sentences on a fixed list, and `LogNotFoundInReceiptError` or `StateSyncedEventNotFoundError` named in prose without the word "reverted". | A sentence known to be wrong about what a status read or a reverted transaction gives, written into a page again.                |
| `author-note`                             | Text about what was read, compared or checked when the page was written.                                                                  | A note to the author left on a page meant for a reader.                                                                          |
| `hash-phrase`                             | Phrasings that tell the reader to keep or pass the hash a write returned.                                                                 | The hash of the write result, in prose.                                                                                          |
| `comment-fragment`                        | A comment line that starts a sentence with a lower-case word that is not a name in the code.                                              | A comment broken by an edit.                                                                                                     |
| `long-example`                            | An example shown on a page longer than `MAX_EXAMPLE_LINES`, unless `long-examples-allowed.json` lists it.                                 | An example too long to follow.                                                                                                   |
| `hidden-name`                             | A name the reference hides, in inline code or link text, unless `hidden-names-allowed.json` lists it.                                     | A name that leads to no page.                                                                                                    |
| `raw-tag`                                 | A TypeDoc tag the renderer did not resolve.                                                                                               | Source markup shown to the reader.                                                                                               |
| `escape-in-code`                          | A backslash escape inside inline code.                                                                                                    | A backslash printed on the page.                                                                                                 |
| `duplicate-id`                            | Two elements with one id.                                                                                                                 | A link that lands on the wrong element.                                                                                          |
| `send-note-missing`                       | An example that sends, waits and keeps no record without the note of `maticjs/send-note.ts` directly after it.                            | An example that does not tell the reader it sends on every run, or how to find a transaction still pending when a wait gives up. |
| `hash-not-printed`                        | An example that waits on `x.confirmed()` without printing `x.hash` first.                                                                 | The send note promising a hash the example does not print.                                                                       |
| `transaction-count`, `rerun-text-missing` | An example made to be run again without the text above it on the transaction count and on a run started while a transaction is pending.   | A second transaction sent by running an example again.                                                                           |
| `only-send-request`                       | A sentence that pairs a rejection with "nothing was sent" without saying the rejection answered the only send request.                    | "Nothing was sent" claimed where a transaction may have gone out.                                                                |

### Outside the build

| Check                                                                                     | Where it runs             | What it refuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The defect it exists to stop                                                                                                                                       |
| ----------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nothing was sent (`maticjs/checks/nothing-was-sent.ts`, `tests/nothing-was-sent.test.ts`) | The vitest run            | The `nothingWasSent` function of `examples/send-safely.ts` and `refusedBeforeSending` of `examples/catch-error.ts`, taken from the files as written and given the errors the installed viem throws against a stubbed node, answering true where a transaction may have gone out.                                                                                                                                                                                                                                               | "Nothing was sent" claimed where a transaction may have gone out. It covers the cases in its table, with viem; other libraries' errors are not run.                |
| Served pages (`maticjs/checks/served-pages.ts`)                                           | `docs:check-served <url>` | The HTML a preview of the site serves: the code-block rules again, exactly as served; a "required" pill on a type the reader does not build; a heading that names a TypeScript kind; an Advanced section that is not collapsed; a type printed as a bare `object`, `any`, `unknown` or `{}` that `acknowledged-types.json` does not list, or a type cut short; duplicate ids; escapes shown as text; internal links to a page or id that is not served; the hash and send-note rules. The rule ids are in the module's header. | What the docs platform does to the MDX: ids it adds, links it resolves, escapes it prints. A type printed as a bare `object` or `unknown` without a stated reason. |

## How to run

Use the Node version in the repository's `.nvmrc`; the tool is TypeScript that Node runs
as it is. Run every command from `packages/maticjs` after `pnpm install --frozen-lockfile`
at the repository root.

The tool is written to run unchanged on macOS, Linux and Windows: it starts every program
without a shell, builds every path with `paths.ts`, and expects LF line endings. CI runs it
on Linux only.

```sh
pnpm run docs:build          # every step; writes the pages
pnpm run docs:check          # docs:build, then fails if the pages differ from the commit
pnpm run docs:check-served http://localhost:3000   # the served check against a preview
node docs-build/steps/built-pages.ts               # one step alone, after a build
pnpm exec vitest run docs-build                    # the tool's tests
```

`docs:check-served` needs a running preview of the site in `docs/reference/`, started with
the docs platform's own preview command; pass the URL it serves. When nothing answers at
that URL, it prints one line naming the URL and the cause and exits nonzero. It saves every page it
fetched under `out/served/` and lists, without failing, sentences with words that often
mark a maintainer's note, for a person to read.

A step run alone reads what earlier steps left in `out/`, so run a full build first. The
step entries are the files under `steps/`; `pipeline.ts` shows which entry each step name
runs.

## How to add a check

1. Write the check as a module under `maticjs/checks/` (or `lib/` if it knows nothing
   about this package) that takes data and returns `Failure[]`. It does not read the
   command line, print or exit. Every failure names the file a reader must change and a
   rule id.
2. Write a step entry under `steps/` that takes no arguments, reads its locations from
   `paths.ts`, calls the check, prints the failures with `printFailures` and sets the exit
   code.
3. Add the step to `buildSteps()` in `pipeline.ts`, after the steps whose output it reads,
   and add its name to the order in `tests/pipeline.test.ts`.
4. Write a test under `tests/` that gives the check the wrong input and expects the
   failure. A check that has never failed has not been shown to work.

A rule that scans built pages is one entry in the `builtPageRules` table of
`maticjs/checks/built-page-rules.ts`, with an `id` and a `check` function; it needs no step
of its own.

## How to add a layout entry or an acknowledged entry

Every JSON file of the tool is read through `readJson` (`lib/files.ts`) with a Zod schema
from `maticjs/schemas.ts`, so a malformed entry fails the step that reads it with the file
and field named.

- **`maticjs/reference-layout.json`**: the sections of each class page and the order of
  symbols in each sidebar group. A key is a class or interface name mapping a section title
  to member names, in the order a reader meets them; `"prefix*"` takes every remaining
  member with that prefix. The key `@sidebar` maps a module to its groups. A listed member
  that does not exist fails the build, and so does a public member in no section, so a new
  method cannot reach a page without a decision about where it goes. The schema and its
  rules are in `lib/plugin/member-layout.ts`.
- **`maticjs/checks/acknowledged-types.json`**: `{ page, contains, reason }`, a type text a
  page may show although it names a broad type.
- **`maticjs/checks/hidden-names-allowed.json`**: `{ name, reason }`, a hidden name a page
  may print.
- **`maticjs/checks/long-examples-allowed.json`**: `{ file, reason }`, an example a page
  may show although it is longer than the limit.
- **`maticjs/checks/origin-required.json`**: `{ where, mustName }`, a parameter or field
  whose value comes from an earlier call, and the words its description must hold.

Every entry that lets something through carries a reason, and the reason must be one a
reader of the page would accept: it says what the page tells the reader instead, not why
the check was inconvenient. An entry without a reason fails the schema.

## How to upgrade TypeDoc safely

TypeDoc is pinned to an exact version in `packages/maticjs/package.json`, because the
pages are compared byte for byte with the commit and any TypeDoc release can change its
output. Upgrade it alone, in its own commit:

1. Change the version, run `pnpm install`, then `pnpm run typecheck`. The tool reads
   TypeDoc's JSON through the `JSONOutput` types (`lib/typedoc-json.ts`), and checks its
   kind numbers against TypeDoc's `ReflectionKind` with `satisfies`; a changed JSON shape
   or kind fails here first.
2. Run `pnpm run docs:build`. The plugin (`lib/plugin/`) hooks TypeDoc's converter events
   and changes its model; a changed event or model API fails the type check or this build. The renderer
   fails loudly on a kind of type it does not know (`lib/render/type-tokens.ts`) rather
   than printing it as `unknown`.
3. Read the page diff (`git diff -- docs/reference examples/generated`). Every changed line
   must be one you would make by hand; a change you cannot explain is a defect of the
   upgrade.
4. Run `pnpm run docs:check` and the tests, and commit the version change with the pages
   it produces.

## Determinism

The generated pages are committed, and `docs:check` (also run by the package's
`codegen-drift-check` script in CI) fails when a build changes them. That works only if the
same source gives the same bytes on every machine, so the tool keeps these rules:

- Every directory listing is sorted (`listFiles` in `lib/files.ts`), by code unit, not by
  locale. Where text is sorted by a locale, the locale is pinned.
- Every location comes from `paths.ts`, resolved from the tool's own directory; nothing
  depends on the working directory, and no absolute path is written into a page.
- No date or time is written into a page.
- Files the pages copy bytes from, and the pages themselves, have LF line endings, set in
  the repository's `.gitattributes`, so a checkout on any platform gives the same bytes.
- Prettier does not format the generated pages or `examples/generated/`
  (`.prettierignore`); formatting would change bytes the check compares.

A generated page is never edited by hand. Change the source comment, an example, a layout
entry or the renderer, then rebuild and commit the result.

## What `out/` holds

`out/` is ignored by git and rewritten by every build. The JSON files are inputs of later
steps; the tables are written for people to read when a check fails.

| File                     | Written by           | Read by                                                     | Read it when                                                             |
| ------------------------ | -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `typedoc.full.json`      | `typedoc-full`       | error pages, `built-pages`, `hash-origin`, the served check |                                                                          |
| `typedoc.reference.json` | `typedoc-reference`  | the renderer, `built-pages`, `hash-parameters`              |                                                                          |
| `error-links.json`       | `error-pages`        | the plugin                                                  |                                                                          |
| `input-type-pages.json`  | `reference-pages`    | the served check                                            | a "required" pill is refused                                             |
| `hash-parameters.txt`    | `hash-parameters`    | people                                                      | a hash parameter's description is refused                                |
| `error-table.txt`        | `error-sentences`    | people                                                      | an error sentence fails: the wrapper and condition errors of each method |
| `options-table.txt`      | `error-sentences`    | people                                                      | a sentence that says only `blockTag` is used fails                       |
| `options-by-method.txt`  | `option-sentences`   | people                                                      | an option sentence fails: the fields each method uses                    |
| `chain-id-table.txt`     | `chain-id-sentences` | people                                                      | a chain-id sentence or fact fails                                        |
| `served/`                | the served check     | people                                                      | a served page fails: the HTML as fetched                                 |

The compile checks write their programs to `.as-built/` and `.as-served/` in the package
root, ignored by git and deleted when the compile ends. They sit in the package root, not
in `out/`, so that the projects written into them extend the package's `tsconfig.json` by a
relative path and resolve packages from its `node_modules`.

## What does not ship

The npm package publishes only the files listed under `files` in `package.json`: the
built `dist/`, the changelog, the upgrade guide and the third-party notices, plus the README, LICENSE and `package.json`, which npm always includes. This tool, `out/`, the work directories, the
generated pages and the examples stay in the repository.
