// The sidebar groups of the reference pages, and their place in the site's navigation.
import path from 'node:path';

import type { DeclarationJson } from '../typedoc-json.ts';

export type PageGroup = { group: string; expanded?: true; pages: string[] };
export type ModuleGroup = { group: string; expanded?: true; pages: (string | PageGroup)[] };

// One group per module, holding the module's own groups in their order. The first module
// and its first group are open, so the entry point (the client a reader creates) is visible
// without a click. Every other group starts collapsed. A module with one group lists its
// pages directly. Every page must be in a group.
export const sidebarNavigation = ({
  modules,
  slugById,
  slugPrefix
}: {
  modules: readonly DeclarationJson[];
  slugById: ReadonlyMap<number, string>;
  slugPrefix: string;
}): ModuleGroup[] => {
  const pagePath = (slug: string): string => path.posix.join(slugPrefix, slug);
  const navigation = modules
    .map((mod, m): { group: string; expanded?: true; pages: PageGroup[] } => ({
      group: mod.name,
      ...(m === 0 ? { expanded: true as const } : {}),
      pages: (mod.groups ?? [])
        .map((g) => ({
          group: g.title,
          pages: (g.children ?? []).flatMap((id) => {
            const slug = slugById.get(id);
            return slug === undefined ? [] : [pagePath(slug)];
          })
        }))
        .filter((g) => g.pages.length > 0)
        .map(
          (g, i): PageGroup =>
            m === 0 && i === 0 ? { group: g.group, expanded: true, pages: g.pages } : g
        )
    }))
    .map((mod): ModuleGroup => {
      const [only] = mod.pages;
      return mod.pages.length === 1 && only ? { group: mod.group, pages: only.pages } : mod;
    });
  const listed = new Set(
    navigation.flatMap((m) => m.pages.flatMap((g) => (typeof g === 'string' ? [g] : g.pages)))
  );
  for (const slug of slugById.values())
    if (!listed.has(pagePath(slug))) throw new Error(slug + ': page is in no sidebar group');
  return navigation;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The site's navigation with the group "API reference" holding the generated groups. Pages
// listed by hand in that group (the Errors page) stay, after the generated groups. Every
// other key keeps its value and its place, so the file changes only where the groups are.
export const placeNavigation = ({
  docs,
  navigation
}: {
  docs: Record<string, unknown>;
  navigation: readonly ModuleGroup[];
}): Record<string, unknown> => {
  let placed = false;
  const place = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(place);
    if (!isRecord(n)) return n;
    if (n.group === 'API reference') {
      placed = true;
      const byHand = Array.isArray(n.pages)
        ? n.pages.filter((p): p is string => typeof p === 'string')
        : [];
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(n))
        if (key !== 'expanded' && key !== 'sdk') out[key] = value;
      out.pages = [...navigation, ...byHand];
      return out;
    }
    return Object.fromEntries(Object.entries(n).map(([key, value]) => [key, place(value)]));
  };
  const result = Object.fromEntries(
    Object.entries(docs).map(([key, value]) => [key, key === 'navigation' ? place(value) : value])
  );
  if (!placed) throw new Error('docs.json has no group named "API reference"');
  return result;
};
