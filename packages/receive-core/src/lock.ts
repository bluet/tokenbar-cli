// lock.ts — at most one stream consumer per account on this machine.
//
// The server keeps one live stream per account and a new connection replaces the old one (D45). Two
// consumers sharing one credentials file (two Claude Code sessions, or a session and an OpenClaw
// gateway) would replace each other forever, so the receive loop first takes a lock file in the
// account's state directory. A second consumer on the same file does not dial; each plugin tells whoever
// runs it to give it its own credentials file. A lock held by a dead process is taken over.

import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type LockResult = { readonly ok: true; release(): void } | { readonly ok: false; readonly pid: number };

/** Process-local registry, so two plugin instances in ONE process (tests) also exclude each other. */
const heldHere = new Set<string>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireConsumerLock(stateDir: string): LockResult {
  const path = join(stateDir, "consumer.lock");
  if (heldHere.has(path)) return { ok: false, pid: process.pid };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      const token = randomUUID();
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, token, started_at: new Date().toISOString() }));
      } finally {
        closeSync(fd);
      }
      heldHere.add(path);
      return {
        ok: true,
        release: () => {
          heldHere.delete(path);
          try {
            const cur = JSON.parse(readFileSync(path, "utf8")) as { token?: string };
            if (cur.token === token) rmSync(path, { force: true });
          } catch {
            /* gone */
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let pid = -1;
      try {
        pid = Number((JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown }).pid);
      } catch {
        /* unreadable lock: treat as stale */
      }
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) return { ok: false, pid };
      rmSync(path, { force: true }); // stale (dead pid, our own pid from a previous run, or garbage)
    }
  }
  return { ok: false, pid: -1 };
}
