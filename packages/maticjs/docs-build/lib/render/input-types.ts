// Which types does a reader build? A type is one when it is the type of a parameter
// somewhere, or of a property of such a type. Only on those pages is "required" printed
// beside a field: on a type the reader only reads, every field is simply there.
import type { DeclarationJson, SignatureJson, TypeJson } from '../typedoc-json.ts';

import { KIND } from '../typedoc-json.ts';

// The ids of the reflections a type refers to, added to out. It follows the element of an
// array, the parts of a union, intersection or tuple, the arguments of a reference, the
// operand of a type operator, an indexed access, and the members and signature parameters
// of an object type; the other kinds of type are not followed.
const addReferences = ({ type, out }: { type: TypeJson | undefined; out: Set<number> }): void => {
  if (!type) return;
  const each = (types: readonly TypeJson[] | undefined): void => {
    for (const t of types ?? []) addReferences({ type: t, out });
  };
  switch (type.type) {
    case 'reference':
      if (typeof type.target === 'number') out.add(type.target);
      each(type.typeArguments);
      return;
    case 'array':
    case 'optional':
    case 'rest':
      addReferences({ type: type.elementType, out });
      return;
    case 'typeOperator':
      addReferences({ type: type.target, out });
      return;
    case 'indexedAccess':
      addReferences({ type: type.objectType, out });
      addReferences({ type: type.indexType, out });
      return;
    case 'union':
    case 'intersection':
      each(type.types);
      return;
    case 'tuple':
      each(type.elements);
      return;
    case 'reflection':
      for (const child of type.declaration.children ?? []) addReferences({ type: child.type, out });
      for (const sig of type.declaration.signatures ?? [])
        for (const p of sig.parameters ?? []) addReferences({ type: p.type, out });
      return;
    default:
      return;
  }
};

const eachSignature = ({
  node,
  visit
}: {
  node: DeclarationJson;
  visit: (sig: SignatureJson) => void;
}): void => {
  for (const sig of node.signatures ?? []) visit(sig);
  for (const child of node.children ?? []) eachSignature({ node: child, visit });
};

export const inputTypesOf = ({
  modules,
  nodeById
}: {
  modules: readonly DeclarationJson[];
  nodeById: ReadonlyMap<number, DeclarationJson>;
}): Set<number> => {
  const inputTypes = new Set<number>();
  // A Set visits the entries added while it is iterated, so this runs to the closure.
  const queue = new Set<number>();
  for (const mod of modules)
    eachSignature({
      node: mod,
      visit: (sig) => {
        for (const p of sig.parameters ?? []) addReferences({ type: p.type, out: queue });
      }
    });
  for (const id of queue) {
    const node = nodeById.get(id);
    if (!node || inputTypes.has(id)) continue;
    inputTypes.add(id);
    for (const child of node.children ?? [])
      if (child.kind === KIND.property) addReferences({ type: child.type, out: queue });
    if (node.type) addReferences({ type: node.type, out: queue });
  }
  return inputTypes;
};
