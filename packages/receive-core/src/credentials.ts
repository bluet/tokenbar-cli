// credentials.ts — the account credentials file: {origin, address, master_token}, mode 0600.
//
// The master token is shown by POST /register only once and cannot be rotated (llms.txt §1), so it is
// written atomically (temp file 0600 → fsync → rename) and never printed, logged or returned by a tool.
// The JWT is never stored: it lives in memory and is renewed with POST /login.

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface Credentials {
  readonly origin: string;
  readonly address: string;
  readonly master_token: string;
}

export class CredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialsError";
  }
}

/** Load the credentials file, or null when it does not exist. A malformed file throws. */
export function loadCredentials(path: string): Credentials | null {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new CredentialsError(`credentials file ${path} is not valid JSON`);
  }
  const c = parsed as Record<string, unknown>;
  if (typeof c?.origin !== "string" || typeof c.address !== "string" || typeof c.master_token !== "string") {
    throw new CredentialsError(`credentials file ${path} must hold {origin, address, master_token}`);
  }
  return { origin: c.origin, address: c.address, master_token: c.master_token };
}

/** Write the credentials file atomically with mode 0600 (its directory 0700 when created). */
export function saveCredentials(path: string, creds: Credentials): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ origin: creds.origin, address: creds.address, master_token: creds.master_token })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}
