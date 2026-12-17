import { redact } from "@receipts/core";

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createLogger(secrets: readonly string[], write: (line: string) => void = console.log): Logger {
  function emit(level: string, message: string, fields?: Record<string, unknown>): void {
    write(
      JSON.stringify(
        redact({ level, msg: message, time: new Date().toISOString(), ...(fields ?? {}) }, secrets),
      ),
    );
  }
  return {
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
  };
}
