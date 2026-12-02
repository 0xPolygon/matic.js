// Small TypeDoc JSON projects for the renderer tests, built in memory: one helper per kind of
// reflection, so a test states only the shape it is about and needs no TypeDoc run.
import type { JSONOutput } from 'typedoc';

import type { PageScope } from '../lib/render/slugs.ts';
import type {
  CommentJson,
  CommentPartJson,
  DeclarationJson,
  GroupJson,
  ParameterJson,
  ProjectJson,
  SignatureJson,
  TypeJson
} from '../lib/typedoc-json.ts';

import { renderReference } from '../lib/render/render.ts';
import { KIND } from '../lib/typedoc-json.ts';

// TypeDoc brands reflection ids so that only its own serializer makes them; the brand has no
// run-time form, so any integer is one. The guard is the one place a plain number becomes an
// id here.
const isReflectionId = (n: number): n is JSONOutput.ReflectionId => Number.isInteger(n);
export const reflectionId = (n: number): JSONOutput.ReflectionId => {
  if (!isReflectionId(n)) throw new Error('not a reflection id: ' + n);
  return n;
};

// Every reflection needs an id that is unique in its project.
let nextId = 1000;
const newId = (): JSONOutput.ReflectionId => reflectionId(nextId++);

export const comment = (...summary: (string | CommentPartJson)[]): CommentJson => ({
  summary: summary.map((p) => (typeof p === 'string' ? { kind: 'text', text: p } : p))
});

// An inline {@link} to a reflection of the project.
export const link = ({ text, target }: { text: string; target: number }): CommentPartJson => ({
  kind: 'inline-tag',
  tag: '@link',
  text,
  target: reflectionId(target)
});

export const intrinsic = (name: string): TypeJson => ({ type: 'intrinsic', name });

// A reference to a reflection of the project (target is its id), to a type of another
// package (externalUrl), or to a standard type (neither).
export const reference = ({
  name,
  target = -1,
  externalUrl,
  typeArguments
}: {
  name: string;
  target?: number;
  externalUrl?: string;
  typeArguments?: TypeJson[];
}): TypeJson => ({
  type: 'reference',
  name,
  target: reflectionId(target),
  ...(externalUrl === undefined ? {} : { externalUrl }),
  ...(typeArguments === undefined ? {} : { typeArguments })
});

export const parameter = ({
  name,
  type,
  optional = false,
  text = 'The ' + name + '.'
}: {
  name: string;
  type: TypeJson;
  optional?: boolean;
  text?: string;
}): ParameterJson => ({
  id: newId(),
  variant: 'param',
  name,
  kind: 32768,
  flags: optional ? { isOptional: true } : {},
  type,
  comment: comment(text)
});

const signature = ({
  name,
  parameters,
  returns,
  text
}: {
  name: string;
  parameters: ParameterJson[];
  returns: TypeJson;
  text: string;
}): SignatureJson => ({
  id: newId(),
  variant: 'signature',
  name,
  kind: 4096,
  flags: {},
  parameters,
  type: returns,
  comment: comment(text)
});

export const property = ({
  name,
  type,
  optional = false,
  text = 'The ' + name + '.'
}: {
  name: string;
  type: TypeJson;
  optional?: boolean;
  text?: string;
}): DeclarationJson => ({
  id: newId(),
  variant: 'declaration',
  name,
  kind: KIND.property,
  flags: optional ? { isOptional: true } : {},
  type,
  comment: comment(text)
});

export const method = ({
  name,
  parameters = [],
  returns = intrinsic('void'),
  text = 'Does ' + name + '.'
}: {
  name: string;
  parameters?: ParameterJson[];
  returns?: TypeJson;
  text?: string;
}): DeclarationJson => ({
  id: newId(),
  variant: 'declaration',
  name,
  kind: KIND.method,
  flags: {},
  signatures: [signature({ name, parameters, returns, text })]
});

export const fn = ({
  name,
  parameters = [],
  returns = intrinsic('void'),
  text = 'Does ' + name + '.'
}: {
  name: string;
  parameters?: ParameterJson[];
  returns?: TypeJson;
  text?: string;
}): DeclarationJson => ({
  id: newId(),
  variant: 'declaration',
  name,
  kind: KIND.function,
  flags: {},
  signatures: [signature({ name, parameters, returns, text })]
});

// A group of a class: its title and the members filed under it, by reflection.
export const group = ({
  title,
  members
}: {
  title: string;
  members: DeclarationJson[];
}): GroupJson => ({ title, children: members.map((m) => m.id) });

const classOrInterface = ({
  kind,
  name,
  children,
  groups,
  text
}: {
  kind: typeof KIND.class | typeof KIND.interface;
  name: string;
  children: DeclarationJson[];
  groups: GroupJson[] | undefined;
  text: string;
}): DeclarationJson => ({
  id: newId(),
  variant: 'declaration',
  name,
  kind,
  flags: {},
  comment: comment(text),
  children,
  // With no groups given, members are filed the way TypeDoc files them on its own.
  groups: groups ?? [
    group({ title: 'Properties', members: children.filter((c) => c.kind === KIND.property) }),
    group({ title: 'Methods', members: children.filter((c) => c.kind === KIND.method) })
  ]
});

export const classDecl = ({
  name,
  children,
  groups,
  text = 'A ' + name + '.'
}: {
  name: string;
  children: DeclarationJson[];
  groups?: GroupJson[];
  text?: string;
}): DeclarationJson => classOrInterface({ kind: KIND.class, name, children, groups, text });

export const interfaceDecl = ({
  name,
  children,
  text = 'A ' + name + '.'
}: {
  name: string;
  children: DeclarationJson[];
  text?: string;
}): DeclarationJson =>
  classOrInterface({ kind: KIND.interface, name, children, groups: undefined, text });

export const typeAlias = ({
  name,
  type,
  text = 'A ' + name + '.'
}: {
  name: string;
  type: TypeJson;
  text?: string;
}): DeclarationJson => ({
  id: newId(),
  variant: 'declaration',
  name,
  kind: KIND.typeAlias,
  flags: {},
  comment: comment(text),
  type
});

export const moduleDecl = ({
  name,
  children
}: {
  name: string;
  children: DeclarationJson[];
}): DeclarationJson => ({
  id: newId(),
  variant: 'declaration',
  name,
  kind: KIND.module,
  flags: {},
  children,
  // Every page must be in a sidebar group: one group holds them all.
  groups: [group({ title: 'Exports', members: children })]
});

export const project = (modules: DeclarationJson[]): ProjectJson => ({
  id: reflectionId(0),
  variant: 'project',
  name: 'fixture',
  kind: KIND.project,
  flags: {},
  schemaVersion: '2.0',
  symbolIdMap: {},
  files: { entries: {}, reflections: {} },
  children: modules
});

export const SLUG_PREFIX = 'ref';

// Renders a project the way the build does, with no example files.
export const render = (p: ProjectJson): ReturnType<typeof renderReference> =>
  renderReference({
    project: p,
    examples: new Map(),
    slugPrefix: SLUG_PREFIX,
    exampleNote: () => undefined,
    generatedNotice: 'NOTICE'
  });

// The text of one rendered page, by its slug without the prefix ("pos/classes/C").
export const page = ({
  rendered,
  slug
}: {
  rendered: ReturnType<typeof renderReference>;
  slug: string;
}): string => {
  const text = rendered.pages.get(SLUG_PREFIX + '/' + slug + '.mdx');
  if (text === undefined)
    throw new Error('no page ' + slug + ' in ' + [...rendered.pages.keys()].join(', '));
  return text;
};

// A page scope over an empty project, for printing a type on its own.
export const emptyScope = (): PageScope => ({
  context: {
    slugPrefix: SLUG_PREFIX,
    modules: [],
    slugById: new Map(),
    anchorById: new Map(),
    nodeById: new Map(),
    inputTypes: new Set(),
    exampleByText: new Map(),
    exampleNote: () => undefined,
    usedIds: new Set(),
    problems: []
  },
  pageSlug: 'page',
  typeParameters: undefined
});
