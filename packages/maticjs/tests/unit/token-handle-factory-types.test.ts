import { describe, expectTypeOf, it } from 'vitest';

import type { POSClient, TokenHandleFactory, TokenNamespace } from '../../src/index.ts';
import type {
  PlasmaChildERC20,
  PlasmaClient,
  PlasmaParentERC20,
  PlasmaTokenHandleFactory
} from '../../src/plasma/index.ts';

/**
 * Compile-time proofs, checked by `tsc` (test files are in the typecheck
 * project): `pos.parent` and `pos.child` are the exported
 * `TokenHandleFactory`, the deprecated `TokenNamespace` stays the same type
 * so code written against it keeps compiling, and the Plasma `parent` and
 * `child` are the exported `PlasmaTokenHandleFactory` of their token type.
 */
describe('token handle factory types', () => {
  it('types pos.parent and pos.child as TokenHandleFactory', () => {
    expectTypeOf<POSClient['parent']>().toEqualTypeOf<TokenHandleFactory>();
    expectTypeOf<POSClient['child']>().toEqualTypeOf<TokenHandleFactory>();
  });

  it('keeps the deprecated TokenNamespace as the same type', () => {
    expectTypeOf<TokenNamespace>().toEqualTypeOf<TokenHandleFactory>();
    expectTypeOf<POSClient['parent']>().toExtend<TokenNamespace>();
    expectTypeOf<POSClient['child']>().toExtend<TokenNamespace>();
  });

  it('types the Plasma parent and child as PlasmaTokenHandleFactory', () => {
    expectTypeOf<PlasmaClient['parent']>().toEqualTypeOf<
      PlasmaTokenHandleFactory<PlasmaParentERC20>
    >();
    expectTypeOf<PlasmaClient['child']>().toEqualTypeOf<
      PlasmaTokenHandleFactory<PlasmaChildERC20>
    >();
  });
});
