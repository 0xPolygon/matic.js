// Where each reflection of the reference is shown: the page of an export and the anchor of
// a member on that page. Every link the renderer prints is built from these maps, so a link
// and the page it points at cannot disagree.
import path from 'node:path';

import type { DeclarationJson, KindNumber, ProjectJson } from '../typedoc-json.ts';

import { KIND } from '../typedoc-json.ts';

// The kinds of export that get a page of their own, and the directory of each.
export const PAGE_KINDS: readonly { kind: KindNumber; dir: string }[] = [
  { kind: KIND.class, dir: 'classes' },
  { kind: KIND.interface, dir: 'interfaces' },
  { kind: KIND.function, dir: 'functions' },
  { kind: KIND.typeAlias, dir: 'types' },
  { kind: KIND.variable, dir: 'variables' }
];

// The groups TypeDoc makes on its own. A class whose members are filed only under these
// has no sections of its own.
export const DEFAULT_GROUPS: ReadonlyMap<number, string> = new Map([
  [KIND.constructor, 'Constructors'],
  [KIND.property, 'Properties'],
  [KIND.accessor, 'Accessors'],
  [KIND.method, 'Methods']
]);

export const slugPart = (s: string): string =>
  s.replace(/[^a-zA-Z0-9-_.]+/g, '-').replace(/^-+|-+$/g, '') || 'item';

// The anchor the docs site gives a heading.
export const headingSlug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

// The anchor of a field: camelCase is split into words first, as the site does.
export const propertyId = (name: string): string =>
  'property-' + headingSlug(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2'));

// What one render needs to know about the whole project, and what it collects on the way.
// It is built once per call of renderReference, so two renders share nothing.
export type RenderContext = {
  slugPrefix: string;
  modules: readonly DeclarationJson[];
  // Page id -> slug, without the prefix.
  slugById: ReadonlyMap<number, string>;
  // Member id -> "slug#anchor", for links to "Class.member".
  anchorById: ReadonlyMap<number, string>;
  nodeById: ReadonlyMap<number, DeclarationJson>;
  // The pages of the types a reader builds.
  inputTypes: ReadonlySet<number>;
  // Example files by their trimmed text.
  exampleByText: ReadonlyMap<string, string>;
  exampleNote: (example: { file: string; code: string }) => string | undefined;
  // "slug#id" of every field printed so far: an id may be used once per page.
  usedIds: Set<string>;
  // Every problem is collected and reported together; any problem fails the build.
  problems: string[];
};

// The state of rendering one page. typeParameters holds the type parameters of the
// signature printed last, so a type name that is one of them needs no link.
export type PageScope = {
  context: RenderContext;
  pageSlug: string;
  typeParameters: ReadonlySet<string> | undefined;
};

export const href = ({ context, slug }: { context: RenderContext; slug: string }): string =>
  '/' + path.posix.join(context.slugPrefix, slug);

export const hasSections = (node: DeclarationJson): boolean => {
  const byId = new Map((node.children ?? []).map((m) => [m.id, m]));
  return (node.groups ?? []).some((g) =>
    (g.children ?? []).some((id) => {
      const kind = byId.get(id)?.kind;
      return (kind === undefined ? undefined : DEFAULT_GROUPS.get(kind)) !== g.title;
    })
  );
};

// The modules of the project, and the page of every export that has one.
export const indexPages = (
  project: ProjectJson
): {
  modules: DeclarationJson[];
  slugById: Map<number, string>;
  nodeById: Map<number, DeclarationJson>;
} => {
  const modules = (project.children ?? []).filter((c) => c.kind === KIND.module);
  const slugById = new Map<number, string>();
  const nodeById = new Map<number, DeclarationJson>();
  for (const mod of modules) {
    for (const node of mod.children ?? []) {
      const pk = PAGE_KINDS.find((p) => p.kind === node.kind);
      if (!pk) continue;
      slugById.set(node.id, path.posix.join(slugPart(mod.name), pk.dir, slugPart(node.name)));
      nodeById.set(node.id, node);
    }
  }
  return { modules, slugById, nodeById };
};

// A method, and every member of a class with sections, is under a heading; any other member
// is a field.
export const memberAnchors = ({
  slugById,
  nodeById
}: {
  slugById: ReadonlyMap<number, string>;
  nodeById: ReadonlyMap<number, DeclarationJson>;
}): Map<number, string> => {
  const anchorById = new Map<number, string>();
  for (const [id, node] of nodeById) {
    const sections = hasSections(node);
    for (const m of node.children ?? []) {
      const anchor = m.kind === KIND.method || sections ? headingSlug(m.name) : propertyId(m.name);
      anchorById.set(m.id, String(slugById.get(id)) + '#' + anchor);
    }
  }
  return anchorById;
};

export const problem = ({ scope, message }: { scope: PageScope; message: string }): void => {
  scope.context.problems.push(scope.pageSlug + ': ' + message);
};
