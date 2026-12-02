import fs from 'node:fs';

import {
  Converter,
  ParameterType,
  ReferenceType,
  ReflectionGroup,
  ReflectionKind,
  ReflectionType
} from 'typedoc';
// TypeDoc plugin with six fixes for the reference build.
//
// 1. Keep the declared name of a third-party type on a property.
//
// TypeDoc converts an interface or class property from its resolved type, not from the
// type written in the source. For a library alias whose resolved type is an anonymous
// object (viem's PublicClient and WalletClient are), that yields an inline type literal
// with every member of the client, and with excludeExternals an empty one, which
// renderers print as "object". When the source names a type from another package, this
// converts the property from that written type instead, so the reference reads
// "PublicClient" and carries the package name.
//
// 2. Drop an "extends" entry that names a type of this package with no page (a base
// interface that is not exported) or is a Pick or Omit of another type. The inherited
// members are already listed on the subtype's page, so the entry would only print a
// name that leads nowhere.
//
// 3. Link names written as inline code. The option linkCodeNames names a JSON file that
// maps a symbol name to a URL (the error classes, whose pages are written by
// generate-error-pages.mjs and are not part of this build). Wherever a comment has that
// name in backticks, the code span becomes a link to the URL. The first sentence of a
// summary is left alone, because renderers use it as plain-text page description.
//
// 4. Lay out the members of a class page. The option memberLayout names a JSON file:
// class name -> { section title: [member names] }, in the order a reader meets them.
// "prefix*" takes every member with that prefix that no section names, in source order.
// The key "@sidebar" orders the symbols inside a sidebar group of a module the same way.
//
// 5. Mark optional members of an object type written inline. Mintlify prints such a type
// as "{ name: type }" and drops the "?", so an optional member reads as required. The
// member is renamed "name?" so the printed type is "{ name?: type }".
//
// 6. Expand an @inline alias that TypeDoc left as a bare name. TypeDoc does not apply
// @inline to an alias that is imported and used inside a type literal, which leaves a
// name with no page (for example "receiver: Hex"). Such a reference is replaced by the
// alias's own type: taken from the alias's reflection when an entry point exports it, and
// read from its declaration in the source file when none does. Members of an object type
// written inline are visited too.
// The build fails when a listed member does not exist or a public member is in no
// section, so a new method cannot appear on a page without a decision about where.
import ts from 'typescript';

export function load(app) {
  app.options.addDeclaration({
    name: 'memberLayout',
    help: 'JSON file: class name -> { section title: [member names] } for class pages.',
    type: ParameterType.Path,
    defaultValue: ''
  });
  app.options.addDeclaration({
    name: 'linkCodeNames',
    help: 'JSON file mapping a symbol name to the URL its inline-code mentions link to.',
    type: ParameterType.Path,
    defaultValue: ''
  });

  // Properties whose written type names a declaration in another package, with the
  // conversion context they were created in (it holds the program and the scope).
  const candidates = [];

  app.converter.on(Converter.EVENT_CREATE_DECLARATION, (context, reflection) => {
    if (!reflection.kindOf(ReflectionKind.Property)) return;
    const declaration = context.getSymbolFromReflection(reflection)?.declarations?.[0];
    const written = declaration && 'type' in declaration ? declaration.type : undefined;
    if (!written || !ts.isTypeReferenceNode(written)) return;
    let symbol = context.checker.getSymbolAtLocation(written.typeName);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias)
      symbol = context.checker.getAliasedSymbol(symbol);
    const file = symbol?.declarations?.[0]?.getSourceFile();
    if (!file || !context.program.isSourceFileFromExternalLibrary(file)) return;
    candidates.push({ reflection, written, context: context.withScope(reflection) });
  });

  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context) => {
    for (const { reflection, written, context: scoped } of candidates.splice(0)) {
      const optional = reflection.flags.isOptional;
      const current = reflection.type;
      // Only when TypeDoc expanded the alias into an anonymous object type.
      const literal =
        current instanceof ReflectionType
          ? current
          : optional && current?.type === 'union'
            ? current.types.find((t) => t instanceof ReflectionType)
            : undefined;
      if (!literal) continue;
      context.project.removeReflection(literal.declaration);
      reflection.type = scoped.converter.convertType(scoped, written);
    }
  });

  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const own = new Set([
      context.project.packageName,
      ...(context.project.children ?? []).map((c) => c.packageName)
    ]);
    for (const reflection of context.project.getReflectionsByKind(
      ReflectionKind.ClassOrInterface
    )) {
      if (!reflection.extendedTypes) continue;
      reflection.extendedTypes = reflection.extendedTypes.filter(
        (t) =>
          !(
            t instanceof ReferenceType &&
            !t.reflection &&
            (own.has(t.package) || ['Pick', 'Omit'].includes(t.name))
          )
      );
      if (reflection.extendedTypes.length === 0) reflection.extendedTypes = undefined;
    }
  });

  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const file = app.options.getValue('linkCodeNames');
    if (!file) return;
    const urls = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))));
    const link = (parts, skipFirstSentence) => {
      let inFirstSentence = skipFirstSentence;
      return parts.map((part) => {
        if (inFirstSentence) {
          if (part.kind === 'text' && /\.(\s|$)/.test(part.text)) inFirstSentence = false;
          return part;
        }
        const name = part.kind === 'code' ? /^`(\w+)`$/.exec(part.text)?.[1] : undefined;
        const url = name && urls.get(name);
        return url ? { kind: 'inline-tag', tag: '@link', text: name, target: url } : part;
      });
    };
    for (const reflection of Object.values(context.project.reflections)) {
      for (const comment of [
        reflection.comment,
        ...(reflection.signatures ?? []).map((sig) => sig.comment)
      ]) {
        if (!comment) continue;
        comment.summary = link(comment.summary, true);
        for (const tag of comment.blockTags) tag.content = link(tag.content, false);
      }
    }
  });

  // Runs after TypeDoc's own grouping (priority -100), so these sections replace it.
  app.converter.on(
    Converter.EVENT_RESOLVE_END,
    (context) => {
      const file = app.options.getValue('memberLayout');
      if (!file) return;
      const layout = JSON.parse(fs.readFileSync(file, 'utf8'));
      // "@sidebar": module name -> { group title: [symbol names] }. The named symbols come
      // first in that sidebar group, in this order; the rest keep TypeDoc's order.
      for (const [moduleName, groups] of Object.entries(layout['@sidebar'] ?? {})) {
        const module = (context.project.children ?? []).find((c) => c.name === moduleName);
        if (!module) throw new Error('memberLayout: no module named ' + moduleName);
        for (const [title, names] of Object.entries(groups)) {
          const group = (module.groups ?? []).find((g) => g.title === title);
          if (!group) throw new Error('memberLayout: ' + moduleName + ' has no group ' + title);
          const rank = (r) => names.indexOf(r.name) + 1 || names.length + 1;
          const absent = names.filter((n) => !group.children.some((r) => r.name === n));
          if (absent.length > 0)
            throw new Error(
              'memberLayout: ' + moduleName + ' / ' + title + ' has no ' + absent.join(', ')
            );
          group.children = group.children
            .map((r, i) => [r, i])
            .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1])
            .map((x) => x[0]);
        }
      }
      for (const [className, sections] of Object.entries(layout)) {
        if (className.startsWith('@')) continue;
        const targets = context.project
          .getReflectionsByKind(ReflectionKind.ClassOrInterface)
          .filter((r) => r.name === className);
        if (targets.length === 0)
          throw new Error('memberLayout: no class or interface named ' + className);
        for (const reflection of targets) {
          const line = (m) => m.sources?.[0]?.line ?? 0;
          const members = [...(reflection.children ?? [])].sort((a, b) => line(a) - line(b));
          const named = new Set(
            Object.values(sections)
              .flat()
              .filter((n) => !n.endsWith('*'))
          );
          const placed = new Set();
          const groups = [];
          for (const [title, names] of Object.entries(sections)) {
            const group = new ReflectionGroup(title, reflection);
            for (const name of names) {
              const matches = name.endsWith('*')
                ? members.filter((m) => m.name.startsWith(name.slice(0, -1)) && !named.has(m.name))
                : members.filter((m) => m.name === name);
              if (matches.length === 0 && !name.endsWith('*')) {
                throw new Error('memberLayout: ' + className + ' has no member ' + name);
              }
              for (const m of matches) {
                if (placed.has(m))
                  throw new Error(
                    'memberLayout: ' + className + '.' + m.name + ' is in two sections'
                  );
                placed.add(m);
                group.children.push(m);
              }
            }
            if (group.children.length > 0) groups.push(group);
          }
          const missing = members.filter((m) => !placed.has(m)).map((m) => m.name);
          if (missing.length > 0) {
            throw new Error(
              'memberLayout: ' + className + ' members in no section: ' + missing.join(', ')
            );
          }
          reflection.groups = groups;
          reflection.children = [...placed];
        }
      }
    },
    -1000
  );

  const inlineAliases = new Map();
  // Collected when resolving begins: by then every alias has its comment, and none has
  // been removed yet by a category that is left out of the build.
  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context) => {
    for (const reflection of context.project.getReflectionsByKind(ReflectionKind.TypeAlias)) {
      if (reflection.comment?.hasModifier('@inline'))
        inlineAliases.set(reflection.name, reflection);
    }
  });
  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const own = new Set([
      context.project.packageName,
      ...(context.project.children ?? []).map((c) => c.packageName)
    ]);
    // In the build that leaves the "Expanded in place" category out, an inline alias has
    // no page whether or not TypeDoc still holds its reflection at this point, so a
    // reference to it is expanded either way.
    const aliasesHaveNoPage = (app.options.getValue('excludeCategories') ?? []).includes(
      'Expanded in place'
    );
    // An inline alias that no entry point exports has no reflection at all. Its type is
    // read from its declaration in the source file the reference names.
    const fromSource = new Map();
    const inlineFromSource = (type) => {
      const id = type.symbolId;
      if (!id?.fileName) return undefined;
      const key = id.fileName + '#' + type.name;
      if (!fromSource.has(key)) {
        let converted;
        for (const program of context.programs) {
          const file = program.getSourceFile(id.fileName);
          const decl = file?.statements.find(
            (s) => ts.isTypeAliasDeclaration(s) && s.name.text === type.name
          );
          if (!decl || !ts.getJSDocTags(decl).some((t) => t.tagName.text === 'inline')) continue;
          context.setActiveProgram(program);
          converted = context.converter.convertType(context.withScope(context.project), decl.type);
          context.setActiveProgram(undefined);
          break;
        }
        fromSource.set(key, converted);
      }
      return fromSource.get(key);
    };
    const expand = (type) => {
      if (!(type instanceof ReferenceType)) return type;
      const alias = inlineAliases.get(type.name);
      // The same alias can have one reflection per entry point that exports it.
      const target = type.reflection;
      if (target) {
        const inline =
          target.kindOf?.(ReflectionKind.TypeAlias) && target.comment?.hasModifier('@inline');
        return aliasesHaveNoPage && inline ? (target.type ?? type) : type;
      }
      if (!own.has(type.package)) return type;
      return alias?.type ?? inlineFromSource(type) ?? type;
      return type;
    };
    // Visit every type that hangs off a reflection, replacing in place.
    const visit = (type, seen) => {
      if (!type || typeof type !== 'object' || seen.has(type)) return;
      seen.add(type);
      for (const key of ['elementType', 'target', 'objectType', 'indexType']) {
        if (type[key] && typeof type[key] === 'object' && 'type' in type[key]) {
          type[key] = expand(type[key]);
          visit(type[key], seen);
        }
      }
      for (const key of ['types', 'typeArguments', 'elements']) {
        if (Array.isArray(type[key]))
          type[key] = type[key].map((t) => (visit(expand(t), seen), expand(t)));
      }
      // An object type written inline: its members are reflections of their own, reached
      // by the loop over every reflection below only when they are registered. Visit them
      // here so a member typed with an inline alias is expanded too.
      for (const child of type.declaration?.children ?? []) {
        if (child.type) {
          child.type = expand(child.type);
          visit(child.type, seen);
        }
      }
    };
    const seen = new Set();
    for (const reflection of Object.values(context.project.reflections)) {
      if (reflection.type) {
        reflection.type = expand(reflection.type);
        visit(reflection.type, seen);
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
}
