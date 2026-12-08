export type Logger = {
  info(msg: string, fields?: object): void
  warn(msg: string, fields?: object): void
  error(msg: string, fields?: object): void
  debug(msg: string, fields?: object): void
  child(fields: object): Logger
}

/** One JSON object per line. Callers pass identifiers and codes, never content, prompts or secrets. */
export function createLogger(base: object, debug: boolean, write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Logger {
  const entry = (level: string, msg: string, fields?: object) =>
    write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...base, ...fields }))
  return {
    info: (msg, fields) => entry('info', msg, fields),
    warn: (msg, fields) => entry('warn', msg, fields),
    error: (msg, fields) => entry('error', msg, fields),
    debug: (msg, fields) => {
      if (debug) entry('debug', msg, fields)
    },
    child: (fields) => createLogger({ ...base, ...fields }, debug, write),
  }
}

/**
 * Libraries log through `console`. Their strings and error names are kept; other objects are dropped, because they can
 * hold message content.
 */
export function captureConsole(log: Logger): void {
  const forward =
    (level: 'info' | 'warn' | 'error' | 'debug') =>
    (...args: unknown[]) => {
      const msg = args.filter((arg) => typeof arg === 'string').join(' ')
      const error = args.find((arg) => arg instanceof Error)
      log[level](msg, error ? { error: { name: error.name, message: error.message } } : undefined)
    }
  console.log = forward('info')
  console.info = forward('info')
  console.warn = forward('warn')
  console.error = forward('error')
  console.debug = forward('debug')
}
