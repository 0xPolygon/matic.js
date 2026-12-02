import type { CompilerOptions, Program } from 'typescript';

// Small inputs for the negative controls of the checks: pages, example blocks, a TypeDoc
// project and example programs, each holding one wrong sentence or call. The tables the
// checks compare them with are read from the real src, so a control fails when the check
// stops catching what the source makes wrong, not when a fixture drifts from the source.
import path from 'node:path';

import { createCompilerHost, createProgram, createSourceFile, ScriptTarget } from 'typescript';

import type { Failure } from '../lib/report.ts';
import type {
  DeclarationJson,
  ParameterJson,
  ProjectJson,
  SignatureJson
} from '../lib/typedoc-json.ts';

import { listFiles, readText } from '../lib/files.ts';
import { FENCE } from '../lib/markdown.ts';
import { KIND } from '../lib/typedoc-json.ts';
import { srcDir } from '../paths.ts';

// The TypeScript files of src the checks read: no tests, no generated ABIs.
export const sourceFiles = (): string[] =>
  listFiles({
    dir: srcDir,
    filter: (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('abi/')
  });

export const readSource = (file: string): string => readText(path.join(srcDir, file));

// The rule ids of a list of failures, sorted, each once.
export const rulesOf = (failures: readonly Failure[]): string[] =>
  [...new Set(failures.map((f) => f.rule))].sort();

// A page as the site holds it: front matter with the title, then the body.
export const mdxPage = ({ title, body }: { title: string; body: string }): string =>
  '---\ntitle: "' + title + '"\n---\n\n' + body + '\n';

// A block titled with a file of examples/, as the pages show an example.
export const exampleBlock = ({ file, code }: { file: string; code: string }): string =>
  FENCE + 'ts examples/' + file + '\n' + code + '\n' + FENCE;

// The options parameter of a method as the renderer writes it.
export const optionsField = ({ method, text }: { method: string; text: string }): string =>
  '<ResponseField name={"options"} id={"' +
  method.toLowerCase() +
  '-options"}>\n  ' +
  text +
  '\n</ResponseField>';

// A TypeDoc project of classes whose methods take parameters with a description. Ids are
// numbered in the order the reflections are made; the checks read names, kinds and comments.
export type FixtureParameter = { name: string; type: string; description: string };
export type FixtureClass = {
  name: string;
  methods: readonly { name: string; parameters: readonly FixtureParameter[] }[];
};

// TypeDoc brands its reflection ids so that a plain number cannot stand for one; the
// checks never read an id, and a fixture has no TypeDoc run to number them, so this one
// helper turns a counter into the branded type.
type ReflectionId = ProjectJson['id'];
const reflectionId = (n: number): ReflectionId => n as ReflectionId;

export const projectOf = (classes: readonly FixtureClass[]): ProjectJson => {
  let id = 0;
  const next = (): ReflectionId => reflectionId((id += 1));
  const parameter = (p: FixtureParameter): ParameterJson => ({
    id: next(),
    name: p.name,
    variant: 'param',
    kind: 32768,
    flags: {},
    comment: { summary: [{ kind: 'text', text: p.description }] },
    type: { type: 'intrinsic', name: p.type }
  });
  const signature = (m: FixtureClass['methods'][number]): SignatureJson => ({
    id: next(),
    name: m.name,
    variant: 'signature',
    kind: 4096,
    flags: {},
    parameters: m.parameters.map(parameter),
    type: { type: 'intrinsic', name: 'void' }
  });
  const method = (m: FixtureClass['methods'][number]): DeclarationJson => ({
    id: next(),
    name: m.name,
    variant: 'declaration',
    kind: KIND.method,
    flags: {},
    signatures: [signature(m)]
  });
  const cls = (c: FixtureClass): DeclarationJson => ({
    id: next(),
    name: c.name,
    variant: 'declaration',
    kind: KIND.class,
    flags: {},
    children: c.methods.map(method)
  });
  return {
    id: reflectionId(0),
    name: 'fixture',
    variant: 'project',
    kind: KIND.project,
    flags: {},
    children: classes.map(cls),
    schemaVersion: '2.0',
    symbolIdMap: {},
    files: { entries: {}, reflections: {} }
  };
};

// One TypeScript program of in-memory files, the paths absolute. No lib and no types: the
// programs declare what they call, so the checker resolves members without reading the
// package or node_modules.
export const programOf = (files: Readonly<Record<string, string>>): Program => {
  const options: CompilerOptions = { noLib: true, types: [], target: ScriptTarget.ES2022 };
  const host = createCompilerHost(options);
  // The host's own readers look on disk; these files exist only here.
  host.fileExists = (file) => file in files;
  host.readFile = (file) => files[file];
  host.getSourceFile = (file) => {
    const text = files[file];
    return text === undefined ? undefined : createSourceFile(file, text, ScriptTarget.ES2022, true);
  };
  return createProgram({ rootNames: Object.keys(files), options, host });
};
