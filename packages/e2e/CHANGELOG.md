# @polygonlabs/maticjs-e2e

## 0.0.4

### Patch Changes

- [#526](https://github.com/0xPolygon/matic.js/pull/526) [`9344a6d`](https://github.com/0xPolygon/matic.js/commit/9344a6d6060a2bb1a8ea298d3f23dd26a99948fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Runs the example programs that send transactions against the local devnet, unchanged, and checks each one's effect on chain. A guard test fails when an example that sends is neither run nor listed with the reason it cannot run.

## 0.0.3

### Patch Changes

- Updated dependencies [[`0ea9566`](https://github.com/0xPolygon/matic.js/commit/0ea9566f9e77c9d6551110f27b154c51d35a5487), [`5f24e7f`](https://github.com/0xPolygon/matic.js/commit/5f24e7fcc0cdcc9335e8dacfc4cfb856655c6b4d), [`0002c39`](https://github.com/0xPolygon/matic.js/commit/0002c390c19fa953e87c25481688e8d8d3e62479)]:
  - @polygonlabs/maticjs@4.2.0

## 0.0.2

### Patch Changes

- [#503](https://github.com/0xPolygon/matic.js/pull/503) [`68400ed`](https://github.com/0xPolygon/matic.js/commit/68400ed1296eba6925c744f96357ee08ddfb00b9) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Adds a Plasma ERC-20 deposit and withdrawal cycle to the end-to-end test tier, run through the viem, ethers v5 and ethers v6 adapters against the local devnet.

- Updated dependencies [[`c3309c9`](https://github.com/0xPolygon/matic.js/commit/c3309c91e6a99633e6a774359333ed7184499bc5), [`d82bf61`](https://github.com/0xPolygon/matic.js/commit/d82bf6171fab9a9d59358731864df4e8da41cfa4), [`b51c7cc`](https://github.com/0xPolygon/matic.js/commit/b51c7cc489a886b5004ab2b556218b3488d899db), [`39ea665`](https://github.com/0xPolygon/matic.js/commit/39ea66594a280586d7a0436dd409606b653e0b27), [`b5bacc1`](https://github.com/0xPolygon/matic.js/commit/b5bacc16545d2fad12c2b52f35dbbf092dad11ef), [`c4e34dc`](https://github.com/0xPolygon/matic.js/commit/c4e34dcbdeb0479af98ee2e4a4c544d63d03168b), [`f453767`](https://github.com/0xPolygon/matic.js/commit/f4537676a956a2f8b88e707c9169eb042a6296c8)]:
  - @polygonlabs/maticjs@4.1.0

## 0.0.1

### Patch Changes

- [#493](https://github.com/0xPolygon/matic.js/pull/493) [`60647f1`](https://github.com/0xPolygon/matic.js/commit/60647f1ccf1f403c68c246f589d742d2c09ca0cd) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Adds an end-to-end test tier that runs the bridge deposit/exit cycles and staking writes against a local Polygon PoS devnet; opt-in via the `run-e2e` pull-request label or a manual workflow run.
