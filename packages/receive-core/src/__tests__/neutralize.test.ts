// neutralize.test.ts — Shared v0.8 output-sink neutralization golden vectors (TS receive-core <-> Python hermes-plugin).
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NEEDS_NEUTRALIZE_RE, neutralize, stripControlsAndAnsi, stripInvisible } from "../neutralize.ts";

interface GoldenFile {
  readonly version: string;
  readonly fast_path_clean: ReadonlyArray<{ readonly name: string; readonly input: string }>;
  readonly neutralize_cases: ReadonlyArray<{ readonly name: string; readonly input: string; readonly expected: string }>;
}

const GOLDEN: GoldenFile = JSON.parse(readFileSync(join(import.meta.dir, "..", "neutralize-golden.json"), "utf8"));

describe("v0.8 output-sink neutralization: fast-path zero-copy", () => {
  for (const tc of GOLDEN.fast_path_clean) {
    it(`fast path untouched: ${tc.name}`, () => {
      expect(NEEDS_NEUTRALIZE_RE.test(tc.input)).toBe(false);
      const out = neutralize(tc.input);
      expect(out).toBe(tc.input);
      expect(Object.is(out, tc.input)).toBe(true);
    });
  }
});

describe("v0.8 output-sink neutralization: shared golden vectors", () => {
  for (const tc of GOLDEN.neutralize_cases) {
    it(`golden vector: ${tc.name}`, () => {
      const out = neutralize(tc.input);
      expect(out).toBe(tc.expected);
      // Idempotency invariant.
      expect(neutralize(out)).toBe(out);
    });
  }

  it("stripControlsAndAnsi keeps LF and TAB while stripping ANSI/OSC/C0/C1", () => {
    expect(stripControlsAndAnsi("\x1b[33mhi\x1b[0m\tthere\n\x00\x07\x85ok")).toBe("hi\tthere\nok");
  });

  it("stripInvisible handles lone surrogates without recombining into Tag code points", () => {
    const hostile = `a\uDB40\u202E\uDC49b`;
    const out = stripInvisible(hostile);
    expect(out).toBe("a\uFFFD\uFFFDb");
    expect(neutralize(hostile)).toBe("a\uFFFD\uFFFDb");
  });
});
