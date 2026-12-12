// logger.ts — a secret-redacting structured logger (per D45 / connector.md §9: secrets never logged).
//
// Every line passes through redaction: registered secret literals (master token, JWT) are replaced
// with `***` before anything reaches stdout/stderr. The frozen connector test greps the child's full
// stdout+stderr and asserts neither the master token nor the JWT ever appears.

export class RedactingLogger {
  #secrets: string[] = [];
  readonly #sink: (line: string) => void;

  constructor(sink: (line: string) => void = (line) => process.stderr.write(`${line}\n`)) {
    this.#sink = sink;
  }

  /** Register a secret literal to redact from all future output. Empty/short values are ignored. */
  addSecret(secret: string | undefined | null): void {
    // Callers may re-register the same secret on every log line (claude-plugin does); keep the list unique so it
    // stays bounded by the number of distinct secrets, not the number of log lines.
    if (typeof secret === "string" && secret.length >= 4 && !this.#secrets.includes(secret)) this.#secrets.push(secret);
  }

  /** Number of distinct registered secrets (tests). */
  secretCount(): number {
    return this.#secrets.length;
  }

  #redact(text: string): string {
    let out = text;
    for (const secret of this.#secrets) {
      // Split/join is safe for arbitrary secret content (no regex metacharacter surprises).
      out = out.split(secret).join("***");
    }
    return out;
  }

  log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ level, event, ...fields });
    this.#sink(this.#redact(line));
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.log("info", event, fields);
  }
  warn(event: string, fields?: Record<string, unknown>): void {
    this.log("warn", event, fields);
  }
  error(event: string, fields?: Record<string, unknown>): void {
    this.log("error", event, fields);
  }
}
