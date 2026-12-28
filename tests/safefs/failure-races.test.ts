import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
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
import type { RootKey } from "../../implementation/storage/safefs/types";
import {
  buildChainFromPath,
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

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

describe("Failure and race boundaries", () => {
  test("real cross-process concurrent publication has exactly one winner", async () => {
    const c = ctx("race-publish");
    const tmpPath = join(c.rootPath, "tmp");
    const objectsPath = join(c.rootPath, "objects");
    const controlPath = join(c.rootPath, "control");
    for (const p of [tmpPath, objectsPath, controlPath]) {
      mkdirSync(p, { mode: 0o700 });
      chmodSync(p, 0o700);
    }
    const content = "real-concurrent-publish-content";
    const blobName = sha256(content);
    const workers = [
      { name: ".aiorg-tmp-1111111111111111", tag: "a" },
      { name: ".aiorg-tmp-2222222222222222", tag: "b" },
    ];
    const workerScript = join(import.meta.dir, "publish-worker.ts");
    const procs = workers.map((w) => {
      const ready = join(controlPath, `${w.tag}.ready`);
      const go = join(controlPath, "go");
      const result = join(controlPath, `${w.tag}.result.json`);
      const child = Bun.spawn(
        [
          process.execPath,
          workerScript,
          c.rootPath,
          content,
          w.name,
          ready,
          go,
          result,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      return { ...w, ready, go, result, child };
    });

    const deadline = Date.now() + 10_000;
    while (
      !procs.every((p) => existsSync(p.ready)) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(5);
    }
    if (!procs.every((p) => existsSync(p.ready))) {
      for (const p of procs) p.child.kill();
      throw new Error("workers did not become ready");
    }
    writeFileSync(join(controlPath, "go"), "go");
    await Promise.all(procs.map((p) => p.child.exited));
    const results = procs.map((p) => {
      const r = JSON.parse(readFileSync(p.result, "utf8")) as {
        ok: boolean;
        status?: string;
        blobName?: string;
        code?: string;
        reason?: string;
        sideEffect?: string;
      };
      // Surface child failures and collect stderr if the process failed.
      if (p.child.exitCode !== 0) {
        throw new Error(
          `worker ${p.tag} exit=${p.child.exitCode} stderr=${p.child.stderr}`,
        );
      }
      return { ...p, result: r };
    });

    const winners = results.filter((r) => r.result.ok);
    const losers = results.filter((r) => !r.result.ok);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(1);
    expect(winners[0]!.result).toMatchObject({
      ok: true,
      status: "PUBLISHED",
      blobName,
    });
    expect(losers[0]!.result).toMatchObject({
      ok: false,
      code: "SAFE_OBJECT_ALREADY_EXISTS",
      reason: "OBJECT_ALREADY_EXISTS",
      sideEffect: "NONE",
    });

    const objectPath = join(objectsPath, blobName);
    expect(readFileSync(objectPath, "utf8")).toBe(content);
    expect(lstatSync(objectPath).mode & 0o7777).toBe(0o600);
    const remainingTemps = procs.filter((p) =>
      existsSync(join(tmpPath, p.name)),
    );
    expect(remainingTemps.length).toBe(1);
    expect(remainingTemps[0]!.name).toBe(losers[0]!.name);
  });

  test("parent move between revalidation and mkdirat is detected as APPLIED", () => {
    const base = createTestSafeFsContext("race-mkdir");
    contexts.push(base);
    const parentPath = join(base.rootPath, "parent");
    mkdirSync(parentPath, { mode: 0o700 });
    const movedPath = join(base.rootPath, "moved-parent");
    const { c } = (() => {
      const adapter = overrideAdapter(base.adapter, {
        mkdirat(dirfd, name, mode) {
          renameSync(parentPath, movedPath);
          return base.adapter.mkdirat(dirfd, name, mode);
        },
      });
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([base.registration]),
        adapter,
      );
      return { c: { ...base, safeFs, adapter } as TestSafeFsContext };
    })();
    const root = c.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const parent = c.safeFs.openDirectory(root.value, ["parent"] as never);
    if (!parent.ok) throw new Error("parent");
    const r = c.safeFs.createDirectory(parent.value, "new" as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(r.error.reason).toBe("TARGET_CHANGED");
      expect(r.error.sideEffect).toBe("APPLIED");
    }
    // The mutation landed in the moved directory; caller got APPLIED, not success.
    expect(lstatSync(join(movedPath, "new")).isDirectory()).toBe(true);
  });

  test("parent already moved before createDirectory is rejected NONE", () => {
    const c = ctx("parent-moved");
    mkdirSync(join(c.rootPath, "a"), { mode: 0o700 });
    mkdirSync(join(c.rootPath, "a", "b"), { mode: 0o700 });
    const root = c.safeFs.openRoot(c.rootKey);
    if (!root.ok) throw new Error("root");
    const a = c.safeFs.openDirectory(root.value, ["a"] as never);
    if (!a.ok) throw new Error("a");
    renameSync(join(c.rootPath, "a"), join(c.rootPath, "moved-a"));
    const r = c.safeFs.createDirectory(a.value, "new" as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(existsSync(join(c.rootPath, "moved-a", "new"))).toBe(false);
    expect(existsSync(join(c.rootPath, "a"))).toBe(false);
  });

  test("descriptor exhaustion maps to SAFE_RESOURCE_LIMIT without leaking earlier fds", () => {
    const base = createTestSafeFsContext("emfile");
    contexts.push(base);
    writeFileSync(join(base.rootPath, "file"), "x", { mode: 0o600 });
    mkdirSync(join(base.rootPath, "d"), { mode: 0o700 });
    const real = base.adapter;
    let failName = "file";
    const adapter = overrideAdapter(real, {
      openat(dirfd, name, flags, mode) {
        if (name === failName) {
          return { ok: false as const, errno: BIONIC_ERRNO.EMFILE };
        }
        return real.openat(dirfd, name, flags, mode);
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      adapter,
    );
    const root = safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const dir = safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const before = openFdCount();
    const open = safeFs.openFile(dir.value, "file" as never, "core-file");
    expect(open.ok).toBe(false);
    if (!open.ok) {
      expect(open.error.code).toBe("SAFE_RESOURCE_LIMIT");
      expect(open.error.reason).toBe("RESOURCE_LIMIT");
      expect(open.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
    failName = "d";
    const od = safeFs.openDirectory(root.value, ["d"] as never);
    expect(od.ok).toBe(false);
    if (!od.ok) expect(od.error.code).toBe("SAFE_RESOURCE_LIMIT");
    expect(openFdCount()).toBe(before);
  });

  test("close failure reports NONE error and makes the handle unusable", () => {
    const base = createTestSafeFsContext("close-failure");
    contexts.push(base);
    const real = base.adapter;
    let failClose = false;
    const adapter = overrideAdapter(real, {
      close(fd) {
        const r = real.close(fd);
        if (failClose) {
          failClose = false;
          return { ok: false as const, errno: BIONIC_ERRNO.EIO };
        }
        return r;
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      adapter,
    );
    const root = safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    failClose = true;
    const closed = safeFs.closeRoot(root.value);
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe("SAFE_IO_ERROR");
      expect(closed.error.reason).toBe("IO_ERROR");
      expect(closed.error.sideEffect).toBe("NONE");
    }
    // Even though close failed, the handle is unusable and repeat close is idempotent.
    expect(safeFs.rootIdentity(root.value).ok).toBe(false);
    if (!safeFs.rootIdentity(root.value).ok) {
      expect(safeFs.rootIdentity(root.value).error?.code).toBe(
        "SAFE_HANDLE_CLOSED",
      );
    }
    expect(safeFs.closeRoot(root.value).ok).toBe(true);
  });

  test("error precedence: API shape, handle, then path grammar", () => {
    const c = ctx("precedence");
    mkdirSync(join(c.rootPath, "tmp"), { mode: 0o700 });
    writeFileSync(join(c.rootPath, "tmp", "file"), "x", { mode: 0o600 });
    const root = c.safeFs.openRoot(c.rootKey);
    if (!root.ok) throw new Error("root");
    const dir = c.safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const tmp = c.safeFs.openDirectory(root.value, ["tmp"] as never);
    if (!tmp.ok) throw new Error("tmp");
    const file = c.safeFs.openFile(tmp.value, "file" as never, "core-file");
    if (!file.ok) throw new Error("file");
    const rootId = c.safeFs.rootIdentity(root.value);
    if (!rootId.ok) throw new Error("rootId");
    const dirId = c.safeFs.directoryIdentity(dir.value);
    if (!dirId.ok) throw new Error("dirId");
    const tmpId = c.safeFs.directoryIdentity(tmp.value);
    if (!tmpId.ok) throw new Error("tmpId");
    const validRoot = {
      rootKey: rootId.value.rootKey,
      chain: rootId.value.chain,
    };

    // API/shape validation precedes handle validation.
    const badHash = c.safeFs.hashFile(file.value, {
      limits: { maxBytes: -1 },
    } as never);
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.error.code).toBe("SAFE_INVALID_REQUEST");

    expect(c.safeFs.closeRoot(root.value).ok).toBe(true);
    expect(c.safeFs.closeDirectory(dir.value).ok).toBe(true);
    expect(c.safeFs.closeDirectory(tmp.value).ok).toBe(true);
    expect(c.safeFs.closeFile(file.value).ok).toBe(true);

    // Handle validation precedes path grammar.
    const closedRootPath = c.safeFs.openDirectory(root.value, [".."] as never);
    expect(closedRootPath.ok).toBe(false);
    if (!closedRootPath.ok) {
      expect(closedRootPath.error.code).toBe("SAFE_HANDLE_CLOSED");
    }
    const closedDirName = c.safeFs.createDirectory(dir.value, "../x" as never);
    expect(closedDirName.ok).toBe(false);
    if (!closedDirName.ok) {
      expect(closedDirName.error.code).toBe("SAFE_HANDLE_CLOSED");
    }
    const closedTmpWrite = c.safeFs.writeTemporaryFile({
      tmpDir: tmp.value,
      expectedRoot: validRoot,
      expectedTmpDir: tmpId.value,
      tempName: "bad-name",
      bytes: new Uint8Array(0),
      maxBytes: 0,
    } as never);
    expect(closedTmpWrite.ok).toBe(false);
    if (!closedTmpWrite.ok) {
      expect(closedTmpWrite.error.code).toBe("SAFE_HANDLE_CLOSED");
    }
    const closedObjectsInspect = c.safeFs.inspectImmutableObject({
      objectsDir: tmp.value,
      expectedRoot: validRoot,
      expectedObjectsDir: tmpId.value,
      blobName: "../x",
      maxBytes: 0,
    } as never);
    expect(closedObjectsInspect.ok).toBe(false);
    if (!closedObjectsInspect.ok) {
      expect(closedObjectsInspect.error.code).toBe("SAFE_HANDLE_CLOSED");
    }

    // Nested request shape validation precedes handle validation.
    const malformedNestedWrite = c.safeFs.writeTemporaryFile({
      tmpDir: tmp.value,
      expectedRoot: {},
      expectedTmpDir: {},
      tempName: "bad-name",
      bytes: new Uint8Array(0),
      maxBytes: 0,
    } as never);
    expect(malformedNestedWrite.ok).toBe(false);
    if (!malformedNestedWrite.ok) {
      expect(malformedNestedWrite.error.code).toBe("SAFE_INVALID_REQUEST");
    }
    const malformedNestedInspect = c.safeFs.inspectImmutableObject({
      objectsDir: tmp.value,
      expectedRoot: {},
      expectedObjectsDir: {},
      blobName: "../x",
      maxBytes: 0,
    } as never);
    expect(malformedNestedInspect.ok).toBe(false);
    if (!malformedNestedInspect.ok) {
      expect(malformedNestedInspect.error.code).toBe("SAFE_INVALID_REQUEST");
    }
    const malformedProofPublish = c.safeFs.publishImmutableBlob({
      tmpDir: tmp.value,
      objectsDir: tmp.value,
      expectedRoot: {},
      expectedTmpDir: {},
      expectedObjectsDir: {},
      tempName: "bad-name",
      expectedTemp: {},
      blobName: "../x",
    } as never);
    expect(malformedProofPublish.ok).toBe(false);
    if (!malformedProofPublish.ok) {
      expect(malformedProofPublish.error.code).toBe("SAFE_INVALID_REQUEST");
    }
    void dirId;
  });

  test("openRoot partial chain failure closes every earlier descriptor", () => {
    for (const [errno, code, reason] of [
      [BIONIC_ERRNO.EMFILE, "SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT"],
      [BIONIC_ERRNO.EACCES, "SAFE_PERMISSION_DENIED", "PERMISSION_DENIED"],
      [BIONIC_ERRNO.EIO, "SAFE_IO_ERROR", "IO_ERROR"],
    ] as const) {
      const base = createTestSafeFsContext(`root-partial-${errno}`);
      contexts.push(base);
      const real = base.adapter;
      let failed = false;
      const adapter = overrideAdapter(real, {
        openat(dirfd, name, flags, mode) {
          if (name === "home" && !failed) {
            failed = true;
            return { ok: false as const, errno };
          }
          return real.openat(dirfd, name, flags, mode);
        },
      });
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([base.registration]),
        adapter,
      );
      const before = openFdCount();
      const r = safeFs.openRoot(base.rootKey);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code);
        expect(r.error.reason).toBe(reason);
        expect(r.error.sideEffect).toBe("NONE");
      }
      expect(openFdCount()).toBe(before);
    }
  });

  test("openRoot intermediate close failure does not double-close or leak fds", () => {
    const base = createTestSafeFsContext("root-close-fail");
    contexts.push(base);
    const real = base.adapter;
    const closeCounts = new Map<number, number>();
    let failFirstClose = true;
    const adapter = overrideAdapter(real, {
      close(fd) {
        closeCounts.set(fd, (closeCounts.get(fd) ?? 0) + 1);
        const r = real.close(fd);
        if (failFirstClose) {
          failFirstClose = false;
          return { ok: false as const, errno: BIONIC_ERRNO.EIO };
        }
        return r;
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      adapter,
    );
    const before = openFdCount();
    const r = safeFs.openRoot(base.rootKey);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_IO_ERROR");
      expect(r.error.reason).toBe("IO_ERROR");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
    expect(Math.max(...closeCounts.values())).toBe(1);
  });

  test("real shared FUSE path fixture is rejected before any write (read-only)", () => {
    // Test-only negative-policy fixture descriptor for /storage/emulated/0.
    const sharedChain = buildChainFromPath("/storage/emulated/0");
    const registry = createRootRegistry([
      { key: "test-shared-readonly" as RootKey, components: sharedChain },
    ]);
    const safeFs = createSafeFsWithRegistry(registry, ctx("fuse").adapter);
    const before = openFdCount();
    const r = safeFs.openRoot("test-shared-readonly" as RootKey);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect([
        "SAFE_PERMISSION_DENIED",
        "SAFE_UNSAFE_FS_TYPE",
        "SAFE_ROOT_POLICY_MISMATCH",
      ]).toContain(r.error.code);
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);
  });
});
