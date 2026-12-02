// Drop an "extends" entry that names a type of this package with no page (a base interface
// that is not exported) or is a Pick or Omit of another type. The inherited members are
// already listed on the subtype's page, so the entry would only print a name that leads
// nowhere.
import type { Application, ProjectReflection } from 'typedoc';

import { Converter, DeclarationReflection, ReferenceType, ReflectionKind } from 'typedoc';

// Whether a reference's package is the documented package. The modules of an entry-point
// build carry no package name of their own, so once the project has modules a reference
// whose package TypeDoc could not tell counts as the documented package too.
export const ownPackageTest = (
  project: ProjectReflection
): ((pkg: string | undefined) => boolean) => {
  const hasModules = (project.children ?? []).length > 0;
  return (pkg) => pkg === project.packageName || (pkg === undefined && hasModules);
};

export const registerExtendsFilter = (app: Application): void => {
  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const isOwn = ownPackageTest(context.project);
    for (const reflection of context.project.getReflectionsByKind(
      ReflectionKind.ClassOrInterface
    )) {
      if (!(reflection instanceof DeclarationReflection) || !reflection.extendedTypes) continue;
      const kept = reflection.extendedTypes.filter(
        (t) =>
          !(
            t instanceof ReferenceType &&
            !t.reflection &&
            (isOwn(t.package) || ['Pick', 'Omit'].includes(t.name))
          )
      );
      reflection.extendedTypes = kept.length === 0 ? undefined : kept;
    }
  });
};
