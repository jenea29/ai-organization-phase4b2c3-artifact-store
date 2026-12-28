import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BIONIC_ERRNO,
  BIONIC_FLAGS,
} from "../../implementation/storage/safefs/platform-adapter";
import { createRootRegistry } from "../../implementation/storage/safefs/registry";
import { createSafeFsWithRegistry } from "../../implementation/storage/safefs/factory";
import type {
  RootChainBinding,
  StableDirectoryIdentity,
} from "../../implementation/storage/safefs/types";
import type {
  BlobName,
  TempName,
} from "../../implementation/storage/safefs/validation";
import {
  cleanupContext,
  createTestSafeFsContext,
  openFdCount,
  overrideAdapter,
  type TestSafeFsContext,
} from "./helpers";

const contexts: TestSafeFsContext[] = [];

afterEach(() => {
  while (contexts.length > 0) cleanupContext(contexts.pop()!);
});

function ctx(label: string): TestSafeFsContext {
  const c = createTestSafeFsContext(label);
  contexts.push(c);
  return c;
}

function custom(
  base: TestSafeFsContext,
  overrides: Partial<TestSafeFsContext["adapter"]>,
): TestSafeFsContext {
  const adapter = overrideAdapter(base.adapter, overrides);
  const safeFs = createSafeFsWithRegistry(
    createRootRegistry([base.registration]),
    adapter,
  );
  return { ...base, safeFs, adapter };
}

describe("Unexpected-exception side effects and descriptor cleanup", () => {
  test("createDirectory exception from mkdirat itself is UNKNOWN, not NONE", () => {
    const base = createTestSafeFsContext("exc-mkdir-throw");
    contexts.push(base);
    const c = custom(base, {
      mkdirat(dirfd, name, mode) {
        base.adapter.mkdirat(dirfd, name, mode);
        throw new Error("injected mkdir exception");
      },
    });
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const dir = c.safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const before = openFdCount();
    const r = c.safeFs.createDirectory(dir.value, "made" as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_MUTATION_UNCERTAIN");
      expect(r.error.reason).toBe("MUTATION_UNCERTAIN");
      expect(r.error.sideEffect).toBe("UNKNOWN");
    }
    expect(existsSync(join(base.rootPath, "made"))).toBe(true);
    expect(openFdCount()).toBe(before);
  });

  test("createDirectory exception after confirmed mkdir is APPLIED and closes child fd", () => {
    const base = createTestSafeFsContext("exc-mkdir-applied");
    contexts.push(base);
    let created = false;
    let threw = false;
    const c = custom(base, {
      mkdirat(dirfd, name, mode) {
        const r = base.adapter.mkdirat(dirfd, name, mode);
        if (r.ok) created = true;
        return r;
      },
      fstat(fd) {
        if (created && !threw) {
          threw = true;
          throw new Error("injected post-mkdir fstat exception");
        }
        return base.adapter.fstat(fd);
      },
    });
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const dir = c.safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const before = openFdCount();
    const r = c.safeFs.createDirectory(dir.value, "made2" as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_INTERNAL_ERROR");
      expect(r.error.reason).toBe("UNEXPECTED");
      expect(r.error.sideEffect).toBe("APPLIED");
    }
    expect(existsSync(join(base.rootPath, "made2"))).toBe(true);
    expect(openFdCount()).toBe(before);
  });

  test("openRootDirectory exception after open closes its fd and returns NONE", () => {
    const base = createTestSafeFsContext("exc-rootdir");
    contexts.push(base);
    let dotOpened = false;
    const c = custom(base, {
      openat(dirfd, name, flags, mode) {
        const r = base.adapter.openat(dirfd, name, flags, mode);
        if (r.ok && name === ".") dotOpened = true;
        return r;
      },
      fstat(fd) {
        if (dotOpened) {
          dotOpened = false;
          throw new Error("injected rootdir fstat exception");
        }
        return base.adapter.fstat(fd);
      },
    });
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const before = openFdCount();
    const r = c.safeFs.openRootDirectory(root.value);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_INTERNAL_ERROR");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
  });

  test("openDirectory exception closes the acquired child fd", () => {
    const base = createTestSafeFsContext("exc-opendir");
    contexts.push(base);
    mkdirSync(join(base.rootPath, "d"), { mode: 0o700 });
    let dOpened = false;
    const c = custom(base, {
      openat(dirfd, name, flags, mode) {
        const r = base.adapter.openat(dirfd, name, flags, mode);
        if (r.ok && name === "d" && (flags & BIONIC_FLAGS.O_DIRECTORY) !== 0) {
          dOpened = true;
        }
        return r;
      },
      fstat(fd) {
        if (dOpened) {
          dOpened = false;
          throw new Error("injected opendir fstat exception");
        }
        return base.adapter.fstat(fd);
      },
    });
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const before = openFdCount();
    const r = c.safeFs.openDirectory(root.value, ["d"] as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_INTERNAL_ERROR");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
  });

  test("openFile exception closes the acquired file fd", () => {
    const base = createTestSafeFsContext("exc-openfile");
    contexts.push(base);
    writeFileSync(join(base.rootPath, "f"), "x", { mode: 0o600 });
    let fOpened = false;
    const c = custom(base, {
      openat(dirfd, name, flags, mode) {
        const r = base.adapter.openat(dirfd, name, flags, mode);
        if (r.ok && name === "f") fOpened = true;
        return r;
      },
      fstat(fd) {
        if (fOpened) {
          fOpened = false;
          throw new Error("injected openfile fstat exception");
        }
        return base.adapter.fstat(fd);
      },
    });
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const dir = c.safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const before = openFdCount();
    const r = c.safeFs.openFile(dir.value, "f" as never, "core-file");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_INTERNAL_ERROR");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
  });

  test("openRoot exception mid-chain closes earlier ancestors", () => {
    const base = createTestSafeFsContext("exc-rootchain");
    contexts.push(base);
    let threw = false;
    const c = custom(base, {
      openat(dirfd, name, flags, mode) {
        if (name === "com.termux" && !threw) {
          threw = true;
          throw new Error("injected rootchain exception");
        }
        return base.adapter.openat(dirfd, name, flags, mode);
      },
    });
    const before = openFdCount();
    const r = c.safeFs.openRoot(base.rootKey);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_INTERNAL_ERROR");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
  });

  test("writeTemporaryFile exception during mutating openat is UNKNOWN and closes returned fd", () => {
    for (const createEffect of [false, true]) {
      const base = createTestSafeFsContext(`exc-temp-${createEffect}`);
      contexts.push(base);
      const tmpPath = join(base.rootPath, "tmp");
      mkdirSync(tmpPath, { mode: 0o700 });
      const c = custom(base, {
        openat(dirfd, name, flags, mode) {
          if (
            (flags & BIONIC_FLAGS.O_CREAT) !== 0 &&
            (flags & BIONIC_FLAGS.O_EXCL) !== 0
          ) {
            if (createEffect) {
              const r = base.adapter.openat(dirfd, name, flags, mode);
              if (r.ok) base.adapter.close(r.value);
            }
            throw new Error("injected temp create exception");
          }
          return base.adapter.openat(dirfd, name, flags, mode);
        },
      });
      const root = c.safeFs.openRoot(base.rootKey);
      if (!root.ok) throw new Error("root");
      const rootId = c.safeFs.rootIdentity(root.value);
      if (!rootId.ok) throw new Error("rootId");
      const tmp = c.safeFs.openDirectory(root.value, ["tmp"] as never);
      if (!tmp.ok) throw new Error("tmp");
      const tmpId = c.safeFs.directoryIdentity(tmp.value);
      if (!tmpId.ok) throw new Error("tmpId");
      const before = openFdCount();
      const r = c.safeFs.writeTemporaryFile({
        tmpDir: tmp.value,
        expectedRoot: {
          rootKey: rootId.value.rootKey,
          chain: rootId.value.chain,
        },
        expectedTmpDir: tmpId.value,
        tempName: ".aiorg-tmp-0123456789abcdef" as TempName,
        bytes: new Uint8Array(Buffer.from("abc")),
        maxBytes: 3,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_MUTATION_UNCERTAIN");
        expect(r.error.reason).toBe("MUTATION_UNCERTAIN");
        expect(r.error.sideEffect).toBe("UNKNOWN");
      }
      expect(openFdCount()).toBe(before);
      expect(
        existsSync(join(tmpPath, ".aiorg-tmp-0123456789abcdef")),
      ).toBe(createEffect);
    }
  });

  test("writeTemporaryFile detects tmpDir move before returning proof", () => {
    const base = createTestSafeFsContext("exc-temp-move");
    contexts.push(base);
    const tmpPath = join(base.rootPath, "tmp");
    const movedPath = join(base.rootPath, "tmp-moved");
    mkdirSync(tmpPath, { mode: 0o700 });
    let moved = false;
    const c = custom(base, {
      write(fd, data) {
        const r = base.adapter.write(fd, data);
        if (r.ok && !moved) {
          moved = true;
          renameSync(tmpPath, movedPath);
        }
        return r;
      },
    });
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const rootId = c.safeFs.rootIdentity(root.value);
    if (!rootId.ok) throw new Error("rootId");
    const tmp = c.safeFs.openDirectory(root.value, ["tmp"] as never);
    if (!tmp.ok) throw new Error("tmp");
    const tmpId = c.safeFs.directoryIdentity(tmp.value);
    if (!tmpId.ok) throw new Error("tmpId");
    const before = openFdCount();
    const r = c.safeFs.writeTemporaryFile({
      tmpDir: tmp.value,
      expectedRoot: {
        rootKey: rootId.value.rootKey,
        chain: rootId.value.chain,
      },
      expectedTmpDir: tmpId.value,
      tempName: ".aiorg-tmp-aaaaaaaaaaaaaaaa" as TempName,
      bytes: new Uint8Array(Buffer.from("abc")),
      maxBytes: 3,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(r.error.reason).toBe("TARGET_CHANGED");
      expect(r.error.sideEffect).toBe("TEMP_ONLY");
    }
    expect(existsSync(join(movedPath, ".aiorg-tmp-aaaaaaaaaaaaaaaa"))).toBe(true);
    expect(openFdCount()).toBe(before);
  });

  test("capabilities() catches a throwing/malformed adapter without leaking exceptions", () => {
    const base = createTestSafeFsContext("exc-caps");
    contexts.push(base);
    const c = custom(base, {
      getuid() {
        throw new Error("injected getuid exception");
      },
    });
    let caps: ReturnType<TestSafeFsContext["safeFs"]["capabilities"]> | undefined;
    expect(() => {
      caps = c.safeFs.capabilities();
    }).not.toThrow();
    expect(caps!.adapter).toBe("unavailable");
    expect(caps!.platform.uid).toBe(0);
    for (const status of Object.values(caps!.requiredCapabilities)) {
      expect(status).toBe("MISSING");
    }
    expect(Object.isFrozen(caps!)).toBe(true);
  });
});
