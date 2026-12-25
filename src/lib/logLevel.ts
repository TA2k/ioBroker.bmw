/**
 * Helpers to skip expensive log formatting when debug logging is disabled.
 */

/** Logger shape needed to read the configured log level. */
export type LogLevelSource = Pick<ioBroker.Log, 'level'> | null | undefined;

/**
 * Check whether debug (or silly) messages are emitted for this logger.
 *
 * Template literals passed to `log.debug()` are evaluated before the logger can
 * drop them, so expensive formatting such as `JSON.stringify()` of large payloads
 * should only run when this returns true.
 *
 * @param log - Adapter logger (or any object exposing its `level`).
 * @returns True when the log level is `debug` or `silly`.
 */
export function isDebugLogEnabled(log: LogLevelSource): boolean {
  const level = log?.level;
  return level === 'debug' || level === 'silly';
}
