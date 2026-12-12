// entry/cli.ts — process entry for `tokenbar-claude` (bundled to dist/cli.js, run with node).
import { createInterface } from "node:readline/promises";
import { runCli } from "../cli.ts";

const isTTY = process.stdin.isTTY === true && process.stdout.isTTY === true;
const code = await runCli(process.argv.slice(2), {
  isTTY,
  write: (text) => process.stdout.write(text),
  readLine: async (prompt) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(prompt);
    } finally {
      rl.close();
    }
  },
});
process.exit(code);
