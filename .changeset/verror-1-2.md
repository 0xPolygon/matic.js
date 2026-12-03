---
'@polygonlabs/maticjs': patch
---

Raise the minimum `@polygonlabs/verror` dependency to `^1.2.1` so installs pick up its credential redaction for RPC errors

`@polygonlabs/verror` 1.2.1 reduces every URL in a serialised RPC error to its origin, including keys carried in the URL path and WebSocket URLs, never copies request headers or bodies, and keeps request bodies and credential-named response headers out of the messages of ethers v5 and viem errors. It reaches the fetch error nested inside an ethers v5 contract revert and covers more viem error classes. Consumers that already resolve 1.2.1 see no change; consumers whose lockfile pins an earlier version receive it on the next install. The public API is unchanged.
