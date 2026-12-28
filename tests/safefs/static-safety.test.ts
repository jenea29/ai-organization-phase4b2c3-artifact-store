import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as publicApi from "../../implementation/storage/safefs";
import {
  parseSafeName,
  parseSafeRelativePath,
} from "../../implementation/storage/safefs";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out.sort();
}

describe("SafeFs static safety boundary", () => {
  test("source contains no path-based fs, shell, network, eval or forbidden syscall bindings", () => {
    const dir = join(process.cwd(), "implementation", "storage", "safefs");
    const files = sourceFiles(dir);
    expect(files.length).toBeGreaterThanOrEqual(6);
    const full = files
      .map((p) => `\n// FILE ${p}\n${readFileSync(p, "utf8")}`)
      .join("\n");
    const adapterSource = readFileSync(join(dir, "platform-adapter.ts"), "utf8");
    expect(adapterSource).not.toContain("openat2");
    expect(adapterSource).not.toContain("unlink");
    expect(adapterSource).not.toMatch(/\brenameat\b(?!2)/);

    const forbidden: Array<[string, RegExp]> = [
      ["node:fs import", /from\s+["']node:fs["']/],
      ["fs require", /require\(\s*["'](?:node:)?fs["']\s*\)/],
      ["child_process", /child_process/],
      ["Bun.spawn", /Bun\.spawn/],
      ["network fetch", /\bfetch\s*\(/],
      ["eval", /\beval\s*\(/],
      ["Function constructor", /new\s+Function\s*\(/],
      ["process.env", /process\.env/],
      ["raw syscall", /\bsyscall\s*\(/],
      ["openat2 binding/call", /openat2\s*[:(]\s*(?:\{|args)/],
      ["openat2 property/assignment", /\.openat2\b|\[\s*["']openat2["']\s*\]|\bopenat2\s*=/],
      ["plain renameat binding/call", /\brenameat\s*[:(]|\.renameat\b/],
      ["unlink/unlinkat", /\bunlink(?:at)?\s*\(/],
      ["link/linkat", /\blink(?:at)?\s*[:(]/],
      ["chmod syscall", /\bfchmod(?:at)?\s*[:(]/],
      ["dynamic require", /\brequire\s*\(/],
    ];
    for (const [label, re] of forbidden) {
      expect({ label, matched: re.test(full) }).toEqual({
        label,
        matched: false,
      });
    }

    // Public export surface stays narrow; test registry/adapter/factory internals
    // are never exported from the production entrypoint.
    const keys = Object.keys(publicApi).sort();
    expect(keys).toEqual([
      "CORE_ROOT_KEY",
      "SAFE_FS_ERROR_CODES",
      "SAFE_FS_REASONS",
      "createSafeFs",
      "parseBlobName",
      "parseSafeName",
      "parseSafeRelativePath",
      "parseTempName",
    ]);
    for (const internal of [
      "createRootRegistry",
      "createProductionRootRegistry",
      "createBunFfiAdapter",
      "createSafeFsWithRegistry",
      "SafeFsImpl",
      "readOwnData",
      "parseSafeNameList",
    ]) {
      expect(keys).not.toContain(internal);
    }
  });

  test("path traversal/absolute/repeated-separator vectors are rejected before syscall", () => {
    for (const value of [
      "..",
      "../x",
      "a/../b",
      "a//b",
      "a\\b",
      "/data/data",
      "C:\\x",
      "//server/share",
      "a\u0000b",
      "a\nb",
      "a\rb",
      "%2e%2e",
      "....",
      ".hidden",
      "é",
      "１２",
    ]) {
      const r = parseSafeName(value);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_PATH_REJECTED");
        expect(r.error.sideEffect).toBe("NONE");
      }
    }
    for (const arr of [
      ["a", ""],
      ["a", "."],
      ["a", ".."],
      ["a//b"],
      ["/a"],
      ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
    ]) {
      const r = parseSafeRelativePath(arr);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("SAFE_PATH_REJECTED");
    }
  });
});
