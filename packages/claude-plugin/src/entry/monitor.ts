// entry/monitor.ts — process entry for the monitor fallback (bundled to dist/monitor.js, run with node).
//
//   node "${CLAUDE_PLUGIN_ROOT}/dist/monitor.js" "${CLAUDE_PLUGIN_DATA}"
//
// Finds the account's state directory the same way the MCP server does: TOKENBAR_CREDENTIALS when the
// session's environment has it, else <data dir>/credentials.json, where the data dir is the argument
// (when Claude Code expanded it), else CLAUDE_PLUGIN_DATA, else the pointer file the MCP server writes
// next to this bundle. Prints one content-free line per event (nothing when the plugin option wake is
// channel; see monitor.ts); never opens a network connection.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { envValue, stateDirFor } from "../config.ts";
import { runMonitor } from "../monitor.ts";

function dataDir(): string | undefined {
  const arg = process.argv[2];
  if (arg && arg.trim() && !arg.includes("${")) return arg.trim();
  const fromEnv = envValue(process.env, "CLAUDE_PLUGIN_DATA");
  if (fromEnv) return fromEnv;
  const pointer = join(dirname(fileURLToPath(import.meta.url)), "..", ".tokenbar-data-dir");
  if (existsSync(pointer)) return readFileSync(pointer, "utf8").trim() || undefined;
  return undefined;
}

function resolveStateDir(): string | undefined {
  const creds = envValue(process.env, "TOKENBAR_CREDENTIALS");
  if (creds) return stateDirFor(creds);
  const data = dataDir();
  return data ? stateDirFor(join(data, "credentials.json")) : undefined;
}

const write = (line: string) => process.stdout.write(`${line}\n`);
let stateDir = resolveStateDir();
if (stateDir) {
  runMonitor(stateDir, write);
} else {
  // The MCP server writes the pointer on its first start; wait for it rather than exit.
  const timer = setInterval(() => {
    stateDir = resolveStateDir();
    if (stateDir) {
      clearInterval(timer);
      runMonitor(stateDir, write);
    }
  }, 2_000);
}
