/**
 * How the example programs under `packages/maticjs/examples/` are prepared for
 * the devnet. The files on disk never change; `vitest.e2e.config.ts` applies
 * these rules when an example is imported, and `run-example.ts` fills in the
 * values.
 *
 * Each example tells its reader to supply an address or a hash with a literal
 * such as `'0x<address of the token on Ethereum>'`. Here that literal becomes a
 * read of one environment variable per placeholder text, and an unset variable
 * throws, so an example that names a value the test did not supply fails at once
 * with the text it asked for.
 */
import { fileURLToPath } from 'node:url';

/** The examples directory, with a trailing separator so a prefix test cannot match a sibling. */
export const EXAMPLES_DIR = fileURLToPath(new URL('../../maticjs/examples/', import.meta.url));

/** The environment variable that carries the devnet value for a placeholder's text. */
export function placeholderEnvName(text: string): string {
  return `E2E_FILL_${text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')}`;
}

/**
 * A string as a JavaScript string literal that is also safe to embed in generated code:
 * JSON.stringify leaves `<`, `>`, `/` and the line and paragraph separators unescaped,
 * so those five characters become their \u escapes.
 */
function quote(value: string): string {
  return JSON.stringify(value).replace(
    /[<>/\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

const PLACEHOLDER = /(['"])0x<([^<>'"\n]+)>\1/g;

/** Replace every `'0x<text>'` literal with a read of its variable that throws when unset. */
export function fillPlaceholders(code: string): string {
  const filled = code.replace(PLACEHOLDER, (_literal, _quote: string, text: string) => {
    const name = quote(placeholderEnvName(text));
    const message = quote(`no devnet value for placeholder "${text}"`);
    return `(process.env[${name}] || (() => { throw new Error(${message}); })())`;
  });
  // A placeholder in another literal form (a template, a split string) would reach the SDK as a literal.
  if (/0x<[^>\n]*>/.test(filled)) {
    throw new Error('an example holds a 0x<...> placeholder in a form the harness does not fill');
  }
  return filled;
}
