---
'@polygonlabs/maticjs': patch
---

Raise the minimum `@polygonlabs/verror` dependency to `^1.2.0` so installs pick up its wider credential redaction for RPC errors

`@polygonlabs/verror` 1.2.0 reduces every URL in a serialised RPC error to its origin, including keys carried in the URL path, never copies request headers or bodies, reaches the fetch error nested inside an ethers v5 contract revert, and covers more viem error classes. Consumers that already resolve 1.2.0 see no change; consumers whose lockfile pins 1.1.x receive it on the next install. The public API is unchanged.
