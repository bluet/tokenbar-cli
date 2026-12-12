// build.ts — bundle the plugin into one ESM file for the OpenClaw gateway (Node; no Bun at runtime).
//
//   bun run packages/openclaw-plugin/scripts/build.ts [outdir]     (default: packages/openclaw-plugin/dist)
//
// Run it from the repo root: the bundle's module comments are relative to the working directory, and the
// committed-bundle test builds from there. The shared @tokenbar code is bundled in; OpenClaw itself
// (`openclaw/*`) stays external because the host provides it.
import { rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outdir = process.argv[2] ?? join(root, "dist");
rmSync(outdir, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [join(root, "index.ts")],
  outdir,
  target: "node",
  format: "esm",
  splitting: false,
  minify: false,
  sourcemap: "none",
  naming: "[name].js",
  external: ["openclaw", "openclaw/*"],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const o of result.outputs) console.log(`${o.path} ${o.size} bytes`);
