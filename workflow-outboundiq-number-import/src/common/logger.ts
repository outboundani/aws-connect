export type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
  CRITICAL: 50,
};

export interface LogContext {
  request_id?: string;
  component?: string;
  handler?: string;
  environment?: string;
  [key: string]: unknown;
}

/**
 * Minimal structured JSON logger for Lambda. Every line is a single JSON object
 * so CloudWatch Logs Insights can query on the correlation fields.
 */
export class Logger {
  readonly #context: LogContext;
  readonly #threshold: number;

  constructor(context: LogContext = {}) {
    this.#context = {
      component: process.env.COMPONENT_NAME,
      handler: process.env.HANDLER_NAME,
      environment: process.env.ENVIRONMENT,
      ...context,
    };
    const level = (process.env.LOG_LEVEL as LogLevel) ?? "INFO";
    this.#threshold = LEVEL_WEIGHT[level] ?? LEVEL_WEIGHT.INFO;
  }

  /** Returns a new logger that merges additional context fields. */
  child(extra: LogContext): Logger {
    return new Logger({ ...this.#context, ...extra });
  }

  debug(message: string, extra?: LogContext): void {
    this.#emit("DEBUG", message, extra);
  }

  info(message: string, extra?: LogContext): void {
    this.#emit("INFO", message, extra);
  }

  warning(message: string, extra?: LogContext): void {
    this.#emit("WARNING", message, extra);
  }

  error(message: string, extra?: LogContext): void {
    this.#emit("ERROR", message, extra);
  }

  #emit(level: LogLevel, message: string, extra?: LogContext): void {
    if (LEVEL_WEIGHT[level] < this.#threshold) {
      return;
    }
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...this.#context,
      ...extra,
    };
    const line = JSON.stringify(entry);
    if (level === "ERROR" || level === "CRITICAL") {
      console.error(line);
    } else if (level === "WARNING") {
      console.warn(line);
    } else {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  }
}
