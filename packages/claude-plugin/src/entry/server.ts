// entry/server.ts — process entry for the MCP server (bundled to dist/server.js, run with node).
// stdout carries the MCP protocol only; logs go to stderr with secrets redacted.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createPlugin } from "../plugin.ts";

const plugin = await createPlugin();
await plugin.server.connect(new StdioServerTransport());
await plugin.start();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await plugin.stop().catch(() => undefined);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.stdin.on("close", shutdown);
