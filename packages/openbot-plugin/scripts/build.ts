// build.ts — bundle the OpenBot waker into one plain ESM JavaScript file for Node.
//
//   bun run packages/openbot-plugin/scripts/build.ts [outdir]     (default: packages/openbot-plugin/dist)
//
// The output (dist/wake.js) is self-contained: @tokenbar/receive-core is bundled in and nothing else is needed, so
// any machine with Node 22 or later runs `node dist/wake.js` with no install step.
import { rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outdir = process.argv[2] ?? join(root, "dist");
rmSync(outdir, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [join(root, "src", "wake.ts")],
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
