import { describe, expect, test } from "bun:test";
import {
  SAFE_FS_ERROR_CODES,
  SAFE_FS_REASONS,
  parseBlobName,
  parseSafeName,
  parseSafeRelativePath,
  parseTempName,
} from "../../implementation/storage/safefs";
import { makeSafeFsError } from "../../implementation/storage/safefs/errors";

describe("SafeFs closed error model", () => {
  test("code and reason vocabularies are frozen and complete", () => {
    expect(Object.isFrozen(SAFE_FS_ERROR_CODES)).toBe(true);
    expect(Object.isFrozen(SAFE_FS_REASONS)).toBe(true);
    expect(SAFE_FS_ERROR_CODES.length).toBe(32);
    expect(new Set(SAFE_FS_ERROR_CODES).size).toBe(32);
    expect(SAFE_FS_ERROR_CODES).toContain("SAFE_OBJECT_INVALID");
    expect(SAFE_FS_ERROR_CODES).toContain("SAFE_MUTATION_UNCERTAIN");
    expect(SAFE_FS_REASONS).toContain("SYMLINK_REJECTED");
    expect(SAFE_FS_REASONS).toContain("SIZE_LIMIT_EXCEEDED");
    expect(SAFE_FS_REASONS).toContain("NO_REPLACE_UNSUPPORTED");
  });

  test("errors are static, closed and sanitized", () => {
    const secret = "/data/private/canary-payload-9393";
    const error = makeSafeFsError("SAFE_IO_ERROR", "IO_ERROR", "NONE");
    expect(error).toEqual({
      code: "SAFE_IO_ERROR",
      reason: "IO_ERROR",
      sideEffect: "NONE",
      message: "Safe filesystem I/O failed.",
    });
    expect(Object.isFrozen(error)).toBe(true);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(Object.keys(error).sort()).toEqual([
      "code",
      "message",
      "reason",
      "sideEffect",
    ]);
    expect(() =>
      makeSafeFsError("NOT_A_CODE" as never, "UNEXPECTED", "NONE"),
    ).toThrow();
    expect(() =>
      makeSafeFsError("SAFE_IO_ERROR", "NOT_A_REASON" as never, "NONE"),
    ).toThrow();
    expect(() =>
      makeSafeFsError("SAFE_IO_ERROR", "IO_ERROR", "MAYBE" as never),
    ).toThrow();
  });
});

describe("SafeFs pure name/path validation", () => {
  test("SafeName accepts exact ASCII allowlist and colon vector", () => {
    for (const value of [
      "a",
      "a:b",
      "store-0123456789abcdef0123456789abcdef",
      "A.b_c-9:Z",
      "x".repeat(100),
    ]) {
      const result = parseSafeName(value);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe(value as never);
    }
  });

  test("SafeName rejects traversal, absolute, control, non-ASCII and overlong input", () => {
    const bad: unknown[] = [
      "",
      ".",
      "..",
      "../x",
      "/data",
      "a/b",
      "a\\b",
      "a\nb",
      "a b",
      "a\u0000b",
      ".hidden",
      ".aiorg-tmp-0123456789abcdef",
      "é",
      "１２３",
      "x".repeat(101),
      123,
      null,
      undefined,
      {},
      [],
      Symbol("s"),
    ];
    for (const value of bad) {
      const result = parseSafeName(value);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("SAFE_PATH_REJECTED");
        expect(result.error.sideEffect).toBe("NONE");
        expect(Object.isFrozen(result.error)).toBe(true);
      }
    }
  });

  test("SafeRelativePath accepts only 1..8 exact array segments", () => {
    const okPath = ["a:b", "store-0123456789abcdef0123456789abcdef"];
    const result = parseSafeRelativePath(okPath);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Array.from(result.value)).toEqual(okPath);
      expect(Object.isFrozen(result.value)).toBe(true);
    }

    const bad: unknown[] = [
      [],
      "a/b",
      "/a",
      ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
      [""],
      ["."],
      [".."],
      ["a/b"],
      ["a", 1],
      [".aiorg-tmp-0123456789abcdef"],
      new Array(1),
    ];
    for (const value of bad) {
      const r = parseSafeRelativePath(value);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_PATH_REJECTED");
        expect(r.error.sideEffect).toBe("NONE");
      }
    }
  });

  test("SafeRelativePath rejects accessors, extra properties, symbols and throwing proxies", () => {
    const withGetter = ["ok"];
    Object.defineProperty(withGetter, "0", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("canary-getter");
      },
    });
    const withExtra = Object.assign(["ok"], { extra: 1 });
    const withSymbol = ["ok"] as unknown as Record<PropertyKey, unknown>;
    withSymbol[Symbol("s")] = 1;
    const throwingProxy = new Proxy(["ok"], {
      getOwnPropertyDescriptor() {
        throw new Error("canary-proxy");
      },
      ownKeys() {
        throw new Error("canary-proxy");
      },
    });

    for (const value of [withGetter, withExtra, withSymbol, throwingProxy]) {
      let r: ReturnType<typeof parseSafeRelativePath>;
      expect(() => {
        r = parseSafeRelativePath(value);
      }).not.toThrow();
      expect(r!.ok).toBe(false);
      if (!r!.ok) {
        expect(r!.error.code).toBe("SAFE_PATH_REJECTED");
        expect(r!.error.sideEffect).toBe("NONE");
        expect(r!.error.message).not.toContain("canary");
      }
    }
  });

  test("TempName grammar is strict", () => {
    for (const value of [
      ".aiorg-tmp-0123456789abcdef",
      ".aiorg-tmp-0123456789abcdef0123456789abcdef",
    ]) {
      const r = parseTempName(value);
      expect(r.ok).toBe(true);
    }
    for (const value of [
      "aiorg-tmp-0123456789abcdef",
      ".aiorg-tmp-0123456789abcde",
      ".aiorg-tmp-0123456789abcdef0123456789abcdef0",
      ".aiorg-tmp-0123456789ABCDEF",
      ".aiorg-tmp-0123456789abcdef/x",
      "../.aiorg-tmp-0123456789abcdef",
      "",
      1,
    ]) {
      const r = parseTempName(value);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("SAFE_PATH_REJECTED");
    }
  });

  test("BlobName grammar is strict lowercase SHA-256 hex", () => {
    const good = "a".repeat(64);
    const r = parseBlobName(good);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe(good as never);
    for (const value of [
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
      "0x" + "a".repeat(62),
      "../" + "a".repeat(61),
      "",
      null,
    ]) {
      const bad = parseBlobName(value);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe("SAFE_PATH_REJECTED");
    }
  });
});
