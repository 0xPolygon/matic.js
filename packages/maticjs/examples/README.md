# Examples

Small, complete programs that use the package the way an application does: every import
is a public specifier (`@polygonlabs/maticjs`, `/viem`, `/ethers-v6`, `/ethers-v5`,
`/plasma`, `/staking`), never a path into `src`.

They are the only source of example code in the reference. A JSDoc comment or a
documentation page shows a whole file with `{@includeCode ../examples/<file>.ts}`, so no
page holds hand-copied code and every block a reader copies is a program that compiles.

## Rules for a file

- It is complete on its own: its imports, the creation of the client and of every value
  it uses. It imports nothing from another example.
- Its first comment says what it does and whether it sends a transaction.
- It has no `#region` markers: a page always shows the whole file.

## Checks

- `pnpm run typecheck:examples` compiles every file here against the package source. A
  type error fails the build.
- `pnpm run examples:run` runs the read-only ones (`readonly.run.ts` lists them) against
  the RPC endpoints in `ETHEREUM_RPC_URL` and `POLYGON_RPC_URL`. It sends no transaction.
  The others need a funded wallet or a transaction hash of your own and are compiled only.
- The documentation build compiles every code block of every built page again, one block
  at a time, exactly as the page shows it.
