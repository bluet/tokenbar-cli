// build.ts — bundle the plugin into plain ESM JavaScript for Node (the VMs have Node 22, no Bun).
//
//   bun run packages/claude-plugin/scripts/build.ts [outdir]     (default: packages/claude-plugin/dist)
//
// Each entry is self-contained (the pinned @modelcontextprotocol/sdk and the shared @tokenbar code are
// bundled in), so the installed plugin directory needs nothing but `node`.
import { rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outdir = process.argv[2] ?? join(root, "dist");
rmSync(outdir, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: ["server", "monitor", "cli", "wake"].map((n) => join(root, "src", "entry", `${n}.ts`)),
  outdir,
  target: "node",
  format: "esm",
  splitting: false,
  minify: false,
  sourcemap: "none",
  naming: "[name].js",
  banner: "#!/usr/bin/env node",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const o of result.outputs) console.log(`${o.path} ${o.size} bytes`);
