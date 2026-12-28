import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC_DIR = join(import.meta.dir, "..", "src");

const FORBIDDEN_PATTERNS: Array<[string, RegExp]> = [
  ["node builtin import", /from\s+["']node:/],
  ["bare fs import", /from\s+["'](fs|fs\/promises|child_process|net|http|https|worker_threads)["']/],
  ["require()", /\brequire\s*\(/],
  ["node fs/process APIs", /\b(readFile|writeFile|appendFile|openSync|execSync|spawnSync|child_process)\b/],
  ["Bun runtime/exec APIs", /\bBun\s*\.\s*(spawn|spawnSync|\$|file|write|open|serve)\b/],
  ["eval/new Function", /\b(eval\s*\(|new\s+Function\s*\()/],
  ["network fetch", /\bfetch\s*\(/],
  ["process.env", /process\.env/],
  ["OpenCode plugin API", /@opencode|ctx\.(tool|storage|session|shell|event|rpc|plugin)\b/],
  ["JSON.stringify in diagnostics", /JSON\.stringify/],
];

describe("Static safety scan of production source", () => {
  const files = readdirSync(SRC_DIR)
    .filter((name) => name.endsWith(".ts"))
    .sort();

  test("source directory contains expected modules", () => {
    expect(files).toEqual([
      "index.ts",
      "permissions.ts",
      "scheduler.ts",
      "types.ts",
      "validation.ts",
    ]);
  });

  test("production source has no fs/exec/network/plugin imports or JSON.stringify", () => {
    for (const file of files) {
      const text = readFileSync(join(SRC_DIR, file), "utf8");
      for (const [label, pattern] of FORBIDDEN_PATTERNS) {
        expect({ file, label, match: pattern.test(text) }).toEqual({
          file,
          label,
          match: false,
        });
      }
    }
  });

  test("all production imports are relative modules only", () => {
    for (const file of files) {
      const text = readFileSync(join(SRC_DIR, file), "utf8");
      const imports = Array.from(text.matchAll(/from\s+["']([^"']+)["']/g)).map(
        (m) => m[1],
      );
      for (const spec of imports) {
        expect(spec!.startsWith("./")).toBe(true);
      }
    }
  });
});
