// hook-runner.ts — the Node {@link HookRunner} for the receiver hook (screen.ts), used by the Claude Code plugin.
//
// Deliberately NOT exported from the package index: the OpenClaw plugin runs hooks through the host's own
// process runner (runtime.system.runCommandWithTimeout), so its bundle never imports node:child_process.
// The child gets exactly the given environment (no inheritance), the event on stdin, and its own process
// group, so a timeout or an output overflow kills the hook and everything it started. stderr is discarded:
// a hook may echo the body there, and nothing here logs it.

import { spawn } from "node:child_process";
import type { HookRun, HookRunner } from "./screen.ts";

export const nodeHookRunner: HookRunner = (argv, o) =>
  new Promise<HookRun>((resolve) => {
    const [cmd, ...args] = argv;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd!, args, { env: { ...o.env }, stdio: ["pipe", "pipe", "ignore"], detached: true });
    } catch {
      resolve({ code: null, stdout: "", timedOut: false, overflow: false });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, o.timeoutMs);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), timedOut, overflow });
    };
    child.stdout!.on("data", (b: Buffer) => {
      bytes += b.length;
      if (bytes > o.maxStdoutBytes) {
        if (!overflow) {
          overflow = true;
          killGroup();
        }
        return;
      }
      chunks.push(b);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
    // A hook may exit without reading stdin; a broken pipe is not a failure of ours.
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(o.input);
  });
