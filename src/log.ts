export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(module: string): Logger;
}

function format(level: LogLevel, module: string, msg: string, meta?: Record<string, unknown>): string {
  return JSON.stringify({
    ts: new Date().toISOString(),
    level,
    module,
    msg,
    ...meta,
  });
}

function makeLogger(module: string): Logger {
  return {
    debug: (msg, meta) => console.log(format('debug', module, msg, meta)),
    info: (msg, meta) => console.log(format('info', module, msg, meta)),
    warn: (msg, meta) => console.error(format('warn', module, msg, meta)),
    error: (msg, meta) => console.error(format('error', module, msg, meta)),
    child: (sub) => makeLogger(`${module}.${sub}`),
  };
}

export const rootLogger: Logger = makeLogger('cc-server');
