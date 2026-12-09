// Structural logger contract used everywhere inside `@polygonlabs/maticjs`.
//
// Why structural (not nominal)?
//   The SDK is published to consumers who already own a logger — `pino`,
//   `@polygonlabs/logger`, `winston`, a test stub, whatever. We must not force
//   them to install another logging dep just to call us, and we must not
//   force them to wrap their existing instance in an adapter. Defining
//   `Logger` as a plain TypeScript interface means *any* object with these
//   five methods can be passed in directly — a `pino.Logger` instance
//   satisfies it without an `as Logger` cast.
//
// Why pino-shaped (`(obj, msg)` not `(msg, obj)`)?
//   pino's call convention is `logger.info({ key: value }, 'msg')`, and
//   most pino-derived loggers in the wild (`@polygonlabs/logger`, custom
//   wrappers) match it. Adopting the same shape means a `pino.Logger`
//   instance plugs in with zero glue. The legacy `console.log`-style
//   `info('msg', { ... })` shape is deliberately *not* supported here —
//   it encourages string concatenation over structured fields, which is
//   the opposite of what production observability needs.
//
// Why no `child()` method?
//   The SDK has a single, shallow logging context — there is no nesting deep
//   enough to justify per-call-site child loggers. Consumers that want to
//   attach request/job/correlation IDs to every SDK log line do it on their
//   own logger before passing it in; we just call the methods we're given.
//
// Why zero runtime imports?
//   Importing `pino` or `@polygonlabs/logger` here would defeat the point —
//   every consumer would transitively pull in pino. The interface and the
//   no-op default must compile to a tiny TS-only file with no runtime cost.
/**
 * The logging interface the SDK writes its events to.
 *
 * You pass any object with these five methods as `logger` in
 * `POSClient.init`; a pino logger fits as it is, with no wrapper. Without
 * one, the SDK logs nothing. Pass one when you want to see the SDK's debug
 * lines for each contract call and its warnings, such as a proof API
 * failure it recovered from by building the exit payload locally.
 *
 * Every method takes an object of fields first and an optional message
 * second, in pino's `(obj, msg)` order. The SDK calls two of them: `debug`
 * for each contract call it makes, with `contract` (the address), `method`,
 * `args` and, for a write, `chainId`; and `warn` for a failure it recovered
 * from, with the error under `err`. The other three exist so that any pino
 * logger fits.
 *
 * Example, the whole of `examples/custom-logger.ts`:
 *
 * {@includeCode ../examples/custom-logger.ts}
 * @group Logging
 */
export interface Logger {
  /**
   * Logs an event at trace level.
   * @param obj Structured fields describing the event.
   * @param msg Short human-readable message for the event.
   */
  trace(obj: object, msg?: string): void;
  /**
   * Logs an event at debug level. The SDK uses it for each contract read
   * and write it makes.
   * @param obj Structured fields describing the event, such as the contract address and method.
   * @param msg Short human-readable message for the event.
   */
  debug(obj: object, msg?: string): void;
  /**
   * Logs an event at info level.
   * @param obj Structured fields describing the event.
   * @param msg Short human-readable message for the event.
   */
  info(obj: object, msg?: string): void;
  /**
   * Logs an event at warn level. The SDK uses it for failures it recovers
   * from on its own.
   * @param obj Structured fields describing the event; an error is under `err`.
   * @param msg Short human-readable message for the event.
   */
  warn(obj: object, msg?: string): void;
  /**
   * Logs an event at error level.
   * @param obj Structured fields describing the event.
   * @param msg Short human-readable message for the event.
   */
  error(obj: object, msg?: string): void;
}

/**
 * Default `Logger` used when a consumer does not pass one in. Every method
 * is a no-op so the SDK never writes to stdout/stderr by accident — the
 * consumer must explicitly opt into logging by injecting their own logger.
 * @hidden
 */
export const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
};
