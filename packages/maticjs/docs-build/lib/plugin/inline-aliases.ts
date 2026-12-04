// Two fixes that run over every type of the model at the end of resolving:
//
// Expand an @inline alias that TypeDoc left as a bare name. TypeDoc does not apply @inline
// to an alias that is imported and used inside a type literal, which leaves a name with no
// page (for example "receiver: Hex"). Such a reference is replaced by the alias's own type:
// taken from the alias's reflection when an entry point exports it, and read from its
// declaration in the source file when none does. Members of an object type written inline
// are visited too.
//
// Mark optional members of an object type written inline. Mintlify prints such a type as
// "{ name: type }" and drops the "?", so an optional member reads as required. The member is
// renamed "name?" so the printed type is "{ name?: type }".
import type { Application, Context, SomeType } from 'typedoc';
import type { TypeAliasDeclaration } from 'typescript';

import {
  ArrayType,
  Converter,
  DeclarationReflection,
  IndexedAccessType,
  IntersectionType,
  OptionalType,
  ParameterReflection,
  ReferenceType,
  ReflectionKind,
  ReflectionType,
  RestType,
  SignatureReflection,
  TupleType,
  TypeOperatorType,
  TypeParameterReflection,
  UnionType
} from 'typedoc';
import { getJSDocTags, isTypeAliasDeclaration } from 'typescript';

import { ownPackageTest } from './extends-filter.ts';

// The type of an @inline alias that no entry point exports, read from its declaration in
// the file the reference names. Converted once per file and name.
const sourceAliasReader = (context: Context): ((type: ReferenceType) => SomeType | undefined) => {
  const converted = new Map<string, SomeType | undefined>();
  return (type) => {
    const fileName = type.symbolId?.fileName;
    if (!fileName) return undefined;
    const key = fileName + '#' + type.name;
    if (!converted.has(key)) {
      let result: SomeType | undefined;
      for (const program of context.programs) {
        const decl = program
          .getSourceFile(fileName)
          ?.statements.find(
            (s): s is TypeAliasDeclaration => isTypeAliasDeclaration(s) && s.name.text === type.name
          );
        if (!decl || !getJSDocTags(decl).some((t) => t.tagName.text === 'inline')) continue;
        context.setActiveProgram(program);
        result = context.converter.convertType(context.withScope(context.project), decl.type);
        context.setActiveProgram(undefined);
        break;
      }
      converted.set(key, result);
    }
    return converted.get(key);
  };
};

// Replaces, in place, every type reachable from type through the members that hold types
// (element, operand, index, union and tuple members, type arguments, and the members of an
// object type written inline), with what expand gives for it.
const visitTypes = ({
  type,
  expand,
  seen
}: {
  type: SomeType;
  expand: (type: SomeType) => SomeType;
  seen: Set<SomeType>;
}): void => {
  if (seen.has(type)) return;
  seen.add(type);
  const replace = (inner: SomeType): SomeType => {
    const expanded = expand(inner);
    visitTypes({ type: expanded, expand, seen });
    return expanded;
  };
  if (type instanceof ArrayType || type instanceof OptionalType || type instanceof RestType) {
    type.elementType = replace(type.elementType);
  } else if (type instanceof TypeOperatorType) {
    type.target = replace(type.target);
  } else if (type instanceof IndexedAccessType) {
    type.objectType = replace(type.objectType);
    type.indexType = replace(type.indexType);
  } else if (type instanceof UnionType || type instanceof IntersectionType) {
    type.types = type.types.map(replace);
  } else if (type instanceof ReferenceType) {
    if (type.typeArguments) type.typeArguments = type.typeArguments.map(replace);
  } else if (type instanceof TupleType) {
    type.elements = type.elements.map(replace);
  } else if (type instanceof ReflectionType) {
    // Its members are reflections of their own, reached by the loop over every reflection
    // only when they are registered. Visit them here so a member typed with an inline alias
    // is expanded too.
    for (const child of type.declaration.children ?? []) {
      if (child.type) child.type = replace(child.type);
    }
  }
};

export const registerInlineAliases = (app: Application): void => {
  const inlineAliases = new Map<string, DeclarationReflection>();
  // Collected when resolving begins: by then every alias has its comment, and none has been
  // removed yet by a category that is left out of the build.
  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context) => {
    for (const reflection of context.project.getReflectionsByKind(ReflectionKind.TypeAlias)) {
      if (reflection instanceof DeclarationReflection && reflection.comment?.hasModifier('@inline'))
        inlineAliases.set(reflection.name, reflection);
    }
  });

  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const isOwn = ownPackageTest(context.project);
    // In the build that leaves the "Expanded in place" category out, an inline alias has no
    // page whether or not TypeDoc still holds its reflection at this point, so a reference to
    // it is expanded either way.
    const aliasesHaveNoPage = app.options
      .getValue('excludeCategories')
      .includes('Expanded in place');
    const fromSource = sourceAliasReader(context);
    const expand = (type: SomeType): SomeType => {
      if (!(type instanceof ReferenceType)) return type;
      // The same alias can have one reflection per entry point that exports it.
      const target = type.reflection;
      if (target) {
        const inline =
          target instanceof DeclarationReflection &&
          target.kindOf(ReflectionKind.TypeAlias) &&
          target.comment?.hasModifier('@inline') === true;
        return aliasesHaveNoPage && inline ? (target.type ?? type) : type;
      }
      if (!isOwn(type.package)) return type;
      return inlineAliases.get(type.name)?.type ?? fromSource(type) ?? type;
    };

    const seen = new Set<SomeType>();
    for (const reflection of Object.values(context.project.reflections)) {
      if (
        (reflection instanceof DeclarationReflection ||
          reflection instanceof ParameterReflection ||
          reflection instanceof SignatureReflection ||
          reflection instanceof TypeParameterReflection) &&
        reflection.type
      ) {
        const expanded = expand(reflection.type);
        reflection.type = expanded;
        visitTypes({ type: expanded, expand, seen });
      }
      if (
        reflection.kindOf(ReflectionKind.Property) &&
        reflection.parent?.kindOf(ReflectionKind.TypeLiteral) &&
        reflection.flags.isOptional &&
        !reflection.name.endsWith('?')
      ) {
        reflection.name += '?';
      }
    }
  });
};
