---
'@polygonlabs/maticjs': minor
---

The type of `pos.parent` and `pos.child` is now exported as `TokenHandleFactory`, and the Plasma client's `parent` and `child` as `PlasmaTokenHandleFactory`.

`TokenNamespace`, the previous name of the PoS type, is deprecated and remains an alias of `TokenHandleFactory`, so code that imports it keeps compiling. Use `TokenHandleFactory` in new code.

`PlasmaTokenNamespace` has no alias: the Plasma entry point is new in this release, so no earlier release exports that name.
