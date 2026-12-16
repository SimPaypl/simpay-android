/**
 * One line of JSON per event.
 *
 * Callers pass named fields, never whole requests, headers or bodies, so tokens, keys,
 * signatures and BLIK codes cannot end up here by accident.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
}

export const consoleLogger: Logger = {
  info: (event, fields) => console.log(JSON.stringify({ level: "info", event, ...fields })),
  warn: (event, fields) => console.warn(JSON.stringify({ level: "warn", event, ...fields })),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {} };
