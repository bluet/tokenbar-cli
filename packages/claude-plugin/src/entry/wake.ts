// entry/wake.ts — process entry for the session-CLI waker (bundled to dist/wake.js, run with node).
//
//   node dist/wake.js [--events message,held,table] [--timeout S] -- <command> <args…>
//
// Run it under a supervisor (systemd, launchd, tmux). Logs (and the command's own output) go to stderr with
// secrets redacted. Exit 1 when another process holds the account's consumer lock or there is no account, 2 on
// bad arguments, 0 after SIGTERM / SIGINT.
import { startWaker } from "../wake.ts";

const started = await startWaker(process.argv.slice(2), { env: process.env, log: (line) => process.stderr.write(`${line}\n`) });
if (!started.ok) {
  process.stderr.write(`tokenbar-wake: ${started.message}\n`);
  process.exit(started.code);
}
const shutdown = async () => {
  await started.stop().catch(() => undefined);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
