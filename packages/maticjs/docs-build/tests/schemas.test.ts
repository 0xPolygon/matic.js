import { describe, expect, it } from 'vitest';

import { readJson } from '../lib/files.ts';
import {
  acknowledgedTypesSchema,
  hiddenNamesAllowedSchema,
  longExamplesAllowedSchema,
  originRequiredSchema,
  referenceLayoutSchema
} from '../maticjs/schemas.ts';
import { configFiles } from '../paths.ts';

describe('schemas', () => {
  it('the five committed files parse', () => {
    const layout = readJson({ file: configFiles.referenceLayout, schema: referenceLayoutSchema });
    expect(Object.keys(layout.sidebar)).length.greaterThan(0);
    expect(Object.keys(layout.classes)).length.greaterThan(0);
    expect(
      readJson({ file: configFiles.acknowledgedTypes, schema: acknowledgedTypesSchema })
    ).length.greaterThan(0);
    expect(
      readJson({ file: configFiles.hiddenNamesAllowed, schema: hiddenNamesAllowedSchema })
    ).length.greaterThan(0);
    expect(
      readJson({ file: configFiles.longExamplesAllowed, schema: longExamplesAllowedSchema })
    ).length.greaterThan(0);
    expect(
      readJson({ file: configFiles.originRequired, schema: originRequiredSchema })
    ).length.greaterThan(0);
  });

  it('an entry with no reason does not parse', () => {
    expect(acknowledgedTypesSchema.safeParse([{ page: 'p', contains: 'c' }]))
      .property('success')
      .equal(false);
    expect(hiddenNamesAllowedSchema.safeParse([{ name: 'StateSynced' }]))
      .property('success')
      .equal(false);
    expect(longExamplesAllowedSchema.safeParse([{ file: 'send-safely.ts', reason: ' ' }]))
      .property('success')
      .equal(false);
  });

  it('a layout key starting with "@" other than "@sidebar" does not parse', () => {
    expect(referenceLayoutSchema.safeParse({ '@sidbar': {} }))
      .property('success')
      .equal(false);
  });
});
