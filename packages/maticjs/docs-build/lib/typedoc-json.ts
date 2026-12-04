// The TypeDoc JSON the tool reads, typed with TypeDoc's own JSONOutput. Only types are
// imported from typedoc: reading the JSON needs no TypeDoc code at run time.
import type { JSONOutput } from 'typedoc';

import { z } from 'zod';

import { readJson } from './files.ts';

export type ProjectJson = JSONOutput.ProjectReflection;
export type DeclarationJson = JSONOutput.DeclarationReflection;
export type SignatureJson = JSONOutput.SignatureReflection;
export type ParameterJson = JSONOutput.ParameterReflection;
export type TypeParameterJson = JSONOutput.TypeParameterReflection;
export type ReflectionJson =
  | ProjectJson
  | DeclarationJson
  | SignatureJson
  | ParameterJson
  | TypeParameterJson;
export type TypeJson = JSONOutput.SomeType;
export type CommentJson = JSONOutput.Comment;
export type CommentPartJson = JSONOutput.CommentDisplayPart;
export type GroupJson = JSONOutput.ReflectionGroup;
export type KindNumber = JSONOutput.Reflection['kind'];
// The value of a literal type: a string, a number, a boolean, null or a bigint as text.
export type LiteralValue = JSONOutput.LiteralType['value'];

// TypeDoc's ReflectionKind values. TypeDoc declares them as an enum, which a type-only
// import cannot read at run time; `satisfies` makes the compiler check each number against
// that enum.
export const KIND = {
  project: 1,
  module: 2,
  namespace: 4,
  enum: 8,
  variable: 32,
  function: 64,
  class: 128,
  interface: 256,
  constructor: 512,
  property: 1024,
  method: 2048,
  accessor: 262144,
  typeAlias: 2097152
} as const satisfies Record<string, KindNumber>;

// The JSON a pinned TypeDoc writes is trusted to have TypeDoc's shape; what is checked is
// that the file is a TypeDoc project of the schema version these types describe.
const typedocProjectSchema = z.custom<ProjectJson>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    'variant' in value &&
    value.variant === 'project' &&
    'schemaVersion' in value &&
    value.schemaVersion === '2.0',
  { message: 'not a TypeDoc project of JSON schema version 2.0' }
);

export const readTypedocProject = (file: string): ProjectJson =>
  readJson({ file, schema: typedocProjectSchema });

// The summary of a comment as plain text: every part's text, white space collapsed.
export const commentText = (comment: CommentJson | undefined): string =>
  (comment?.summary ?? [])
    .map((part) => part.text)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

// The types nested in a type, in the order TypeDoc writes them.
const typesIn = (type: TypeJson): TypeJson[] => {
  switch (type.type) {
    case 'array':
    case 'optional':
    case 'rest':
      return [type.elementType];
    case 'conditional':
      return [type.checkType, type.extendsType, type.trueType, type.falseType];
    case 'indexedAccess':
      return [type.objectType, type.indexType];
    case 'inferred':
      return type.constraint ? [type.constraint] : [];
    case 'intersection':
    case 'union':
      return type.types;
    case 'mapped':
      return [type.parameterType, type.templateType, ...(type.nameType ? [type.nameType] : [])];
    case 'namedTupleMember':
      return [type.element];
    case 'predicate':
      return type.targetType ? [type.targetType] : [];
    case 'query':
      return [type.queryType];
    case 'reference':
      return type.typeArguments ?? [];
    case 'templateLiteral':
      return type.tail.map(([t]) => t);
    case 'tuple':
      return type.elements ?? [];
    case 'typeOperator':
      return [type.target];
    default:
      return [];
  }
};

// The reflections declared inside a type: the object literals of reflection types.
const declarationsIn = (type: TypeJson | undefined): DeclarationJson[] => {
  if (!type) return [];
  const own = type.type === 'reflection' ? [type.declaration] : [];
  return [...own, ...typesIn(type).flatMap(declarationsIn)];
};

// The reflections directly below one reflection: members, signatures, parameters, type
// parameters, and the object literals declared in its types.
export const childReflections = (node: ReflectionJson): ReflectionJson[] => {
  switch (node.variant) {
    case 'project':
      return [...(node.children ?? [])];
    case 'declaration':
      return [
        ...(node.children ?? []),
        ...(node.signatures ?? []),
        ...(node.indexSignatures ?? []),
        ...(node.getSignature ? [node.getSignature] : []),
        ...(node.setSignature ? [node.setSignature] : []),
        ...(node.typeParameters ?? []),
        ...declarationsIn(node.type)
      ];
    case 'signature':
      return [
        ...(node.typeParameters ?? []),
        ...(node.parameters ?? []),
        ...declarationsIn(node.type)
      ];
    case 'param':
      return declarationsIn(node.type);
    case 'typeParam':
      return [...declarationsIn(node.type), ...declarationsIn(node.default)];
    default:
      return [];
  }
};

// Visits every reflection below and including root, depth first, parents before children.
// visit returns the context its children are visited with (for example the name of the
// class a member belongs to).
export const walkReflections = <C>({
  root,
  context,
  visit
}: {
  root: ReflectionJson;
  context: C;
  visit: (at: { node: ReflectionJson; context: C }) => C;
}): void => {
  const step = (at: { node: ReflectionJson; context: C }): void => {
    const inner = visit(at);
    for (const child of childReflections(at.node)) step({ node: child, context: inner });
  };
  step({ node: root, context });
};

// Every reflection of a project by its id.
export const reflectionsById = (project: ProjectJson): Map<number, ReflectionJson> => {
  const byId = new Map<number, ReflectionJson>();
  walkReflections({
    root: project,
    context: undefined,
    visit: ({ node }) => {
      byId.set(node.id, node);
      return undefined;
    }
  });
  return byId;
};
