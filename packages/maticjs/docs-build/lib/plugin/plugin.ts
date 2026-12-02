// TypeDoc plugin with five fixes to TypeDoc's model for the reference build, one module each:
//
// - external-property-types: keep the declared name of a third-party type on a property.
// - extends-filter: drop an "extends" entry that leads to no page.
// - code-name-links: link names written as inline code to the URL a JSON map gives.
// - member-layout: lay out the members of class pages and the order of sidebar groups.
// - inline-aliases: expand @inline aliases TypeDoc left as bare names, and mark optional
//   members of inline object types.
//
// TypeDoc loads this file by path from typedoc.json and calls load. The listeners are
// registered in this order on purpose: listeners of one event and one priority run in the
// order they were added, and the fixes depend on that order.
import type { Application } from 'typedoc';

import { ParameterType } from 'typedoc';

import { registerCodeNameLinks } from './code-name-links.ts';
import { registerExtendsFilter } from './extends-filter.ts';
import { registerExternalPropertyTypes } from './external-property-types.ts';
import { registerInlineAliases } from './inline-aliases.ts';
import { registerMemberLayout } from './member-layout.ts';

// The two options this plugin adds, so that getValue returns them typed.
declare module 'typedoc' {
  export interface TypeDocOptionMap {
    memberLayout: string;
    linkCodeNames: string;
  }
}

export const load = (app: Application): void => {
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

  registerExternalPropertyTypes(app);
  registerExtendsFilter(app);
  registerCodeNameLinks(app);
  registerMemberLayout(app);
  registerInlineAliases(app);
};
