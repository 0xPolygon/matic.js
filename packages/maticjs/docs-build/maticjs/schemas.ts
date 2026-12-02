// The shapes of the tool's JSON files. Each list entry that lets something through carries
// its reason, so a reader of the file can judge whether the entry still holds.
import { z } from 'zod';

const nonEmpty = z.string().regex(/\S/, 'must not be empty');
const reason = z.string().regex(/\S/, 'a reason is required');

// Section title -> member names, in order. A name ending in "*" takes every member that
// starts with the rest of it and is named in no other section.
const sectionsSchema = z.record(z.string(), z.array(nonEmpty));

// The sidebar: module name -> group title -> the symbols listed first in that group.
const sidebarSchema = z.record(z.string(), z.record(z.string(), z.array(nonEmpty)));

// reference-layout.json: "@sidebar" orders the sidebar groups; every other key is a class
// or interface name whose members it sorts into sections. The two kinds of key are split
// before they are checked, so each is read as its own type; an error names the field as
// "sidebar.<module>..." or "classes.<class>...". No class key may start with "@".
export const referenceLayoutSchema = z
  .record(z.string(), z.unknown())
  .transform((raw) => {
    const { '@sidebar': sidebar = {}, ...classes } = raw;
    return { sidebar, classes };
  })
  .pipe(
    z.strictObject({
      sidebar: sidebarSchema,
      classes: z.record(
        z.string().regex(/^[^@]/, 'unknown key; only @sidebar may start with "@"'),
        sectionsSchema
      )
    })
  );
export type ReferenceLayout = z.infer<typeof referenceLayoutSchema>;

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
