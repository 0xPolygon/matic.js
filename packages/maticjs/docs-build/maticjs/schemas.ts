// The shapes of the tool's JSON files. Each list entry that lets something through carries
// its reason, so a reader of the file can judge whether the entry still holds.
import { z } from 'zod';

import type { MemberLayout } from '../lib/plugin/member-layout.ts';

import { memberLayoutSchema } from '../lib/plugin/member-layout.ts';

const nonEmpty = z.string().regex(/\S/, 'must not be empty');
const reason = z.string().regex(/\S/, 'a reason is required');

// reference-layout.json: the member layout the TypeDoc plugin reads (its schema, with the
// rules of the file, is in lib/plugin/member-layout.ts).
export const referenceLayoutSchema = memberLayoutSchema;
export type ReferenceLayout = MemberLayout;

// A type text a page may show although it names a broad type (unknown, object, any).
export const acknowledgedTypesSchema = z.array(
  z.strictObject({ page: nonEmpty, contains: nonEmpty, reason })
);

// A name the reference hides that a page may still print.
export const hiddenNamesAllowedSchema = z.array(z.strictObject({ name: nonEmpty, reason }));

// An example file a page may show although it is longer than the limit.
export const longExamplesAllowedSchema = z.array(z.strictObject({ file: nonEmpty, reason }));

// A parameter or field whose value comes from an earlier call, and the words its
// description must hold to name that call.
export const originRequiredSchema = z.array(
  z.strictObject({ where: nonEmpty, mustName: nonEmpty })
);
