// Keep the declared name of a third-party type on a property.
//
// TypeDoc converts an interface or class property from its resolved type, not from the
// type written in the source. For a library alias whose resolved type is an anonymous
// object (viem's PublicClient and WalletClient are), that yields an inline type literal
// with every member of the client, and with excludeExternals an empty one, which
// renderers print as "object". When the source names a type from another package, this
// converts the property from that written type instead, so the reference reads
// "PublicClient" and carries the package name.
import type { Application, Context, DeclarationReflection } from 'typedoc';
import type { Declaration, Node, TypeReferenceNode } from 'typescript';

import { Converter, ReflectionKind, ReflectionType, UnionType } from 'typedoc';
import { isTypeReferenceNode, SymbolFlags } from 'typescript';

interface Candidate {
  reflection: DeclarationReflection;
  written: TypeReferenceNode;
  // The conversion context the property was created in: it holds the program and the scope.
  context: Context;
}

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && 'kind' in value && typeof value.kind === 'number';

// The type node written on a declaration, of whatever declaration kind carries one.
const writtenType = (declaration: Declaration | undefined): Node | undefined => {
  if (!declaration || !('type' in declaration)) return undefined;
  return isNode(declaration.type) ? declaration.type : undefined;
};

export const registerExternalPropertyTypes = (app: Application): void => {
  const candidates: Candidate[] = [];

  app.converter.on(Converter.EVENT_CREATE_DECLARATION, (context, reflection) => {
    if (!reflection.kindOf(ReflectionKind.Property)) return;
    const written = writtenType(context.getSymbolFromReflection(reflection)?.declarations?.[0]);
    if (!written || !isTypeReferenceNode(written)) return;
    let symbol = context.checker.getSymbolAtLocation(written.typeName);
    if (symbol && (symbol.flags & SymbolFlags.Alias) !== 0)
      symbol = context.checker.getAliasedSymbol(symbol);
    const file = symbol?.declarations?.[0]?.getSourceFile();
    if (!file || !context.program.isSourceFileFromExternalLibrary(file)) return;
    candidates.push({ reflection, written, context: context.withScope(reflection) });
  });

  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context) => {
    for (const { reflection, written, context: scoped } of candidates.splice(0)) {
      const current = reflection.type;
      // Only when TypeDoc expanded the alias into an anonymous object type.
      const literal =
        current instanceof ReflectionType
          ? current
          : reflection.flags.isOptional && current instanceof UnionType
            ? current.types.find((t): t is ReflectionType => t instanceof ReflectionType)
            : undefined;
      if (!literal) continue;
      context.project.removeReflection(literal.declaration);
      reflection.type = scoped.converter.convertType(scoped, written);
    }
  });
};
