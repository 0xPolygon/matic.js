// Lay out the members of a class page. The option memberLayout names a JSON file:
// class name -> { section title: [member names] }, in the order a reader meets them.
// "prefix*" takes every member with that prefix that no section names, in source order.
// The key "@sidebar" orders the symbols inside a sidebar group of a module the same way.
//
// The build fails when a listed member does not exist or a public member is in no section,
// so a new method cannot appear on a page without a decision about where.
import type { Application, ProjectReflection } from 'typedoc';

import { Converter, DeclarationReflection, ReflectionGroup, ReflectionKind } from 'typedoc';
import { z } from 'zod';

import { readJson } from '../files.ts';

const nonEmpty = z.string().regex(/\S/, 'must not be empty');

// The layout file. "@sidebar" maps a module name to group titles and the symbols listed
// first in each group; every other key is a class or interface name whose members it sorts
// into sections. The two kinds of key are split before they are checked, so an error names
// the field as "sidebar.<module>..." or "classes.<class>...".
export const memberLayoutSchema = z
  .record(z.string(), z.unknown())
  .transform((raw) => {
    const { '@sidebar': sidebar = {}, ...classes } = raw;
    return { sidebar, classes };
  })
  .pipe(
    z.strictObject({
      sidebar: z.record(z.string(), z.record(z.string(), z.array(nonEmpty))),
      classes: z.record(
        z.string().regex(/^[^@]/, 'unknown key; only @sidebar may start with "@"'),
        z.record(z.string(), z.array(nonEmpty))
      )
    })
  );
export type MemberLayout = z.infer<typeof memberLayoutSchema>;

export interface PlannedSection<T> {
  title: string;
  members: T[];
}

// Sorts the members of one class into its sections. members must be in source order: a
// "prefix*" entry takes its matches in that order. Sections that end up empty are left
// out. Throws when a listed member does not exist, when a member falls in two sections, and
// when a member falls in none.
export const planSections = <T extends { name: string }>({
  className,
  members,
  sections
}: {
  className: string;
  members: readonly T[];
  sections: Readonly<Record<string, readonly string[]>>;
}): PlannedSection<T>[] => {
  const named = new Set(
    Object.values(sections)
      .flat()
      .filter((n) => !n.endsWith('*'))
  );
  const placed = new Set<T>();
  const planned: PlannedSection<T>[] = [];
  for (const [title, names] of Object.entries(sections)) {
    const section: PlannedSection<T> = { title, members: [] };
    for (const name of names) {
      const matches = name.endsWith('*')
        ? members.filter((m) => m.name.startsWith(name.slice(0, -1)) && !named.has(m.name))
        : members.filter((m) => m.name === name);
      if (matches.length === 0 && !name.endsWith('*')) {
        throw new Error('memberLayout: ' + className + ' has no member ' + name);
      }
      for (const m of matches) {
        if (placed.has(m))
          throw new Error('memberLayout: ' + className + '.' + m.name + ' is in two sections');
        placed.add(m);
        section.members.push(m);
      }
    }
    if (section.members.length > 0) planned.push(section);
  }
  const missing = members.filter((m) => !placed.has(m)).map((m) => m.name);
  if (missing.length > 0) {
    throw new Error('memberLayout: ' + className + ' members in no section: ' + missing.join(', '));
  }
  return planned;
};

// Puts the named symbols first in each listed sidebar group, in the listed order; the rest
// keep TypeDoc's order.
const orderSidebar = ({
  project,
  sidebar
}: {
  project: ProjectReflection;
  sidebar: MemberLayout['sidebar'];
}): void => {
  for (const [moduleName, groups] of Object.entries(sidebar)) {
    const module = (project.children ?? []).find((c) => c.name === moduleName);
    if (!module) throw new Error('memberLayout: no module named ' + moduleName);
    for (const [title, names] of Object.entries(groups)) {
      const group = (module.groups ?? []).find((g) => g.title === title);
      if (!group) throw new Error('memberLayout: ' + moduleName + ' has no group ' + title);
      const rank = (name: string): number => names.indexOf(name) + 1 || names.length + 1;
      const absent = names.filter((n) => !group.children.some((r) => r.name === n));
      if (absent.length > 0)
        throw new Error(
          'memberLayout: ' + moduleName + ' / ' + title + ' has no ' + absent.join(', ')
        );
      group.children = group.children
        .map((r, i) => ({ r, i }))
        .sort((a, b) => rank(a.r.name) - rank(b.r.name) || a.i - b.i)
        .map((x) => x.r);
    }
  }
};

const applyClassLayout = ({
  project,
  classes
}: {
  project: ProjectReflection;
  classes: MemberLayout['classes'];
}): void => {
  for (const [className, sections] of Object.entries(classes)) {
    const targets = project
      .getReflectionsByKind(ReflectionKind.ClassOrInterface)
      .filter((r): r is DeclarationReflection => r instanceof DeclarationReflection)
      .filter((r) => r.name === className);
    if (targets.length === 0)
      throw new Error('memberLayout: no class or interface named ' + className);
    for (const reflection of targets) {
      const line = (m: DeclarationReflection): number => m.sources?.[0]?.line ?? 0;
      const members = [...(reflection.children ?? [])].sort((a, b) => line(a) - line(b));
      const planned = planSections({ className, members, sections });
      reflection.groups = planned.map((section) => {
        const group = new ReflectionGroup(section.title, reflection);
        group.children.push(...section.members);
        return group;
      });
      reflection.children = planned.flatMap((section) => section.members);
    }
  }
};

export const registerMemberLayout = (app: Application): void => {
  // Runs after TypeDoc's own grouping (priority -100), so these sections replace it.
  app.converter.on(
    Converter.EVENT_RESOLVE_END,
    (context) => {
      const file = app.options.getValue('memberLayout');
      if (!file) return;
      const layout = readJson({ file, schema: memberLayoutSchema });
      orderSidebar({ project: context.project, sidebar: layout.sidebar });
      applyClassLayout({ project: context.project, classes: layout.classes });
    },
    -1000
  );
};
