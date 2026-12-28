import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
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
import type { TempName } from "../../implementation/storage/safefs/validation";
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

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

interface Scope {
  readonly rootPath: string;
  readonly tmpPath: string;
  readonly tmpDir: StableDirectoryIdentity;
  readonly expectedRoot: RootChainBinding;
  readonly requestBase: {
    readonly tmpDir: NonNullable<ReturnType<TestSafeFsContext["safeFs"]["openRootDirectory"]>["value"]>;
    readonly expectedRoot: RootChainBinding;
    readonly expectedTmpDir: StableDirectoryIdentity;
    readonly tempName: TempName;
    readonly bytes: Uint8Array;
    readonly maxBytes: number;
  };
}

function makeScope(c: TestSafeFsContext, tempName = ".aiorg-tmp-0123456789abcdef"): Scope {
  const tmpPath = join(c.rootPath, "tmp");
  if (!existsSync(tmpPath)) mkdirSync(tmpPath, { mode: 0o700 });
  chmodSync(tmpPath, 0o700);
  const root = c.safeFs.openRoot(c.rootKey);
  if (!root.ok) throw new Error(`root ${root.error.code}`);
  const rootIdentity = c.safeFs.rootIdentity(root.value);
  if (!rootIdentity.ok) throw new Error("rootIdentity");
  const tmpDirHandle = c.safeFs.openDirectory(root.value, ["tmp"] as never);
  if (!tmpDirHandle.ok) throw new Error(`tmp open ${tmpDirHandle.error.code}`);
  const tmpDir = c.safeFs.directoryIdentity(tmpDirHandle.value);
  if (!tmpDir.ok) throw new Error("tmp identity");
  const expectedRoot: RootChainBinding = {
    rootKey: rootIdentity.value.rootKey,
    chain: rootIdentity.value.chain,
  };
  return {
    rootPath: c.rootPath,
    tmpPath,
    tmpDir: tmpDir.value,
    expectedRoot,
    requestBase: {
      tmpDir: tmpDirHandle.value,
      expectedRoot,
      expectedTmpDir: tmpDir.value,
      tempName: tempName as TempName,
      bytes: new Uint8Array(Buffer.from("hello temp")),
      maxBytes: 64,
    },
  };
}

describe("writeTemporaryFile happy path and validation", () => {
  test("writes strict exclusive temp, fsyncs file and dir, returns proof, no fd leak", () => {
    const c = ctx("temp-ok");
    const s = makeScope(c);
    const before = openFdCount();
    const bytes = new Uint8Array(Buffer.from("hello temp"));
    const digest = sha256(bytes);
    const res = c.safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes,
      maxBytes: 10,
      expectedSha256: digest as never,
    });
    expect(openFdCount()).toBe(before);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const proof = res.value;
    expect(proof.kind).toBe("safe-temp-proof-v1");
    expect(proof.tempName).toBe(s.requestBase.tempName);
    expect(proof.tempDirIdentity).toEqual(s.tmpDir);
    expect(proof.sha256).toBe(digest);
    expect(proof.size).toBe(10);
    expect(proof.fsyncFileOk).toBe(true);
    expect(proof.fsyncTempDirOk).toBe(true);
    expect(proof.identity).toMatchObject({
      kind: "file",
      type: "regular",
      uid: process.getuid(),
      gid: process.getgid(),
      mode: 0o600,
      nlink: 1,
      size: 10,
    });
    expect(Object.isFrozen(proof)).toBe(true);
    expect(Object.isFrozen(proof.identity)).toBe(true);
    expect(Object.isFrozen(proof.tempDirIdentity)).toBe(true);

    const p = join(s.tmpPath, s.requestBase.tempName);
    expect(readFileSync(p)).toEqual(Buffer.from(bytes));
    const st = lstatSync(p);
    expect(st.mode & 0o7777).toBe(0o600);
    expect(st.nlink).toBe(1);
  });

  test("empty bytes and exact maxBytes boundary are accepted", () => {
    const c = ctx("temp-empty");
    const s = makeScope(c, ".aiorg-tmp-fedcba9876543210");
    const bytes = new Uint8Array(0);
    const res = c.safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes,
      maxBytes: 0,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.size).toBe(0);
      expect(res.value.sha256).toBe(sha256(bytes));
    }
    const s2 = makeScope(c, ".aiorg-tmp-0123456789abcdef0123456789abcdef");
    const res2 = c.safeFs.writeTemporaryFile({
      ...s2.requestBase,
      bytes: new Uint8Array([1, 2, 3]),
      maxBytes: 3,
    });
    expect(res2.ok).toBe(true);
  });

  test("existing temp or symlink is not overwritten/followed", () => {
    const c = ctx("temp-exists");
    const s = makeScope(c);
    const p = join(s.tmpPath, s.requestBase.tempName);
    writeFileSync(p, "sentinel", { mode: 0o600 });
    chmodSync(p, 0o600);
    const stBefore = lstatSync(p);
    const collision = c.safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes: new Uint8Array(Buffer.from("new")),
      maxBytes: 8,
    });
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.error.code).toBe("SAFE_ALREADY_EXISTS");
      expect(collision.error.reason).toBe("ALREADY_EXISTS");
      expect(collision.error.sideEffect).toBe("NONE");
    }
    expect(readFileSync(p, "utf8")).toBe("sentinel");
    expect(lstatSync(p).ino).toBe(stBefore.ino);

    const s2 = makeScope(c, ".aiorg-tmp-aaaaaaaaaaaaaaaa");
    const outsideTarget = join(s.rootPath, "outside-target");
    writeFileSync(outsideTarget, "outside", { mode: 0o600 });
    const lp = join(s2.tmpPath, s2.requestBase.tempName);
    symlinkSync(outsideTarget, lp);
    const linkRes = c.safeFs.writeTemporaryFile({
      ...s2.requestBase,
      bytes: new Uint8Array(Buffer.from("new")),
      maxBytes: 8,
    });
    expect(linkRes.ok).toBe(false);
    if (!linkRes.ok) {
      expect(["SAFE_ALREADY_EXISTS", "SAFE_SYMLINK_REJECTED"]).toContain(
        linkRes.error.code,
      );
      expect(linkRes.error.sideEffect).toBe("NONE");
    }
    expect(readFileSync(outsideTarget, "utf8")).toBe("outside");
    expect(lstatSync(lp).isSymbolicLink()).toBe(true);
  });

  test("request, limit, name, digest and binding validation fail before create", () => {
    const c = ctx("temp-validation");
    const s = makeScope(c);
    const before = openFdCount();
    const base = s.requestBase;

    const invalidFixtures: Array<Record<string, unknown>> = [
      { ...base, tempName: "bad-name" },
      { ...base, bytes: "not-bytes" },
      { ...base, maxBytes: -1 },
      { ...base, maxBytes: 1.5 },
      { ...base, maxBytes: 64 * 1024 * 1024 + 1 },
      { ...base, bytes: new Uint8Array(5), maxBytes: 4 },
      { ...base, expectedSha256: "A".repeat(64) },
      { ...base, extra: 1 },
      { ...base, expectedTmpDir: { ...base.expectedTmpDir, ino: "1" } },
      { ...base, expectedRoot: { ...base.expectedRoot, rootKey: "wrong" } },
      { ...base, expectedRoot: { ...base.expectedRoot, chain: [] } },
      null,
    ];
    for (const request of invalidFixtures) {
      const r = c.safeFs.writeTemporaryFile(request as never);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.sideEffect).toBe("NONE");
        expect(["SAFE_INVALID_REQUEST", "SAFE_PATH_REJECTED", "SAFE_SIZE_LIMIT", "SAFE_TARGET_CHANGED"]).toContain(
          r.error.code,
        );
      }
    }
    expect(existsSync(join(s.tmpPath, base.tempName))).toBe(false);
    expect(openFdCount()).toBe(before);

    const wrongTmp = c.safeFs.writeTemporaryFile({
      ...base,
      expectedTmpDir: { ...base.expectedTmpDir, ino: "1" as never },
    });
    expect(wrongTmp.ok).toBe(false);
    if (!wrongTmp.ok) {
      expect(wrongTmp.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(wrongTmp.error.reason).toBe("TARGET_CHANGED");
    }
    const foreign = ctx("temp-foreign");
    const fsForeign = foreign.safeFs.writeTemporaryFile(base as never);
    expect(fsForeign.ok).toBe(false);
    if (!fsForeign.ok) expect(fsForeign.error.code).toBe("SAFE_HANDLE_INVALID");
  });
});

describe("writeTemporaryFile fault and side-effect handling", () => {
  test("expected SHA mismatch leaves TEMP_ONLY temp and no proof", () => {
    const c = ctx("temp-hashmismatch");
    const s = makeScope(c);
    const r = c.safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes: new Uint8Array(Buffer.from("abcdef")),
      maxBytes: 8,
      expectedSha256: "0".repeat(64) as never,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_HASH_MISMATCH");
      expect(r.error.reason).toBe("HASH_MISMATCH");
      expect(r.error.sideEffect).toBe("TEMP_ONLY");
    }
    const p = join(s.tmpPath, s.requestBase.tempName);
    expect(readFileSync(p, "utf8")).toBe("abcdef");
  });

  test("short writes and EINTR are completed exactly once with correct digest", () => {
    const baseCtx = createTestSafeFsContext("temp-shortwrite");
    contexts.push(baseCtx);
    const real = baseCtx.adapter;
    let writeCalls = 0;
    let eintrOnce = true;
    const adapter = overrideAdapter(real, {
      write(fd, data) {
        writeCalls += 1;
        if (eintrOnce) {
          eintrOnce = false;
          return { ok: false as const, errno: BIONIC_ERRNO.EINTR };
        }
        const max = Math.min(3, data.byteLength);
        return real.write(fd, data.subarray(0, max));
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([baseCtx.registration]),
      adapter,
    );
    const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter };
    const s = makeScope(c);
    const bytes = new Uint8Array(Buffer.from("short-write-payload"));
    const r = safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes,
      maxBytes: bytes.length,
      expectedSha256: sha256(bytes) as never,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.sha256).toBe(sha256(bytes));
      expect(r.value.size).toBe(bytes.length);
    }
    expect(writeCalls).toBeGreaterThan(3);
    expect(readFileSync(join(s.tmpPath, s.requestBase.tempName))).toEqual(
      Buffer.from(bytes),
    );
  });

  test("write EIO leaves partial TEMP_ONLY and no proof; ENOSPC/EDQUOT map STORAGE_FULL", () => {
    for (const [errno, code, reason] of [
      [BIONIC_ERRNO.EIO, "SAFE_IO_ERROR", "IO_ERROR"],
      [BIONIC_ERRNO.ENOSPC, "SAFE_STORAGE_FULL", "STORAGE_FULL"],
      [BIONIC_ERRNO.EDQUOT, "SAFE_STORAGE_FULL", "STORAGE_FULL"],
    ] as const) {
      const baseCtx = createTestSafeFsContext(`temp-write-${errno}`);
      contexts.push(baseCtx);
      const real = baseCtx.adapter;
      let calls = 0;
      const adapter = overrideAdapter(real, {
        write(fd, data) {
          calls += 1;
          if (calls === 1) return real.write(fd, data.subarray(0, 2));
          return { ok: false as const, errno };
        },
      });
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([baseCtx.registration]),
        adapter,
      );
      const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter };
      const s = makeScope(c);
      const r = safeFs.writeTemporaryFile({
        ...s.requestBase,
        bytes: new Uint8Array(Buffer.from("abcdef")),
        maxBytes: 8,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code);
        expect(r.error.reason).toBe(reason);
        expect(r.error.sideEffect).toBe("TEMP_ONLY");
      }
      expect(calls).toBe(2);
      const p = join(s.tmpPath, s.requestBase.tempName);
      expect(readFileSync(p, "utf8")).toBe("ab");
    }
  });

  test("file fsync EIO/ENOSPC stops before dir fsync and returns TEMP_ONLY", () => {
    for (const [errno, code] of [
      [BIONIC_ERRNO.EIO, "SAFE_FSYNC_FAILED"],
      [BIONIC_ERRNO.ENOSPC, "SAFE_STORAGE_FULL"],
      [BIONIC_ERRNO.EDQUOT, "SAFE_STORAGE_FULL"],
    ] as const) {
      const baseCtx = createTestSafeFsContext(`temp-fsync-file-${errno}`);
      contexts.push(baseCtx);
      const real = baseCtx.adapter;
      let fsyncCalls = 0;
      const adapter = overrideAdapter(real, {
        fsync() {
          fsyncCalls += 1;
          return { ok: false as const, errno };
        },
      });
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([baseCtx.registration]),
        adapter,
      );
      const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter };
      const s = makeScope(c);
      const r = safeFs.writeTemporaryFile({
        ...s.requestBase,
        bytes: new Uint8Array(Buffer.from("abcdef")),
        maxBytes: 8,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code);
        expect(r.error.sideEffect).toBe("TEMP_ONLY");
      }
      expect(fsyncCalls).toBe(1);
      expect(existsSync(join(s.tmpPath, s.requestBase.tempName))).toBe(true);
    }
  });

  test("tmpDir fsync failure returns TEMP_ONLY after both fsync attempts", () => {
    const baseCtx = createTestSafeFsContext("temp-fsync-dir");
    contexts.push(baseCtx);
    const real = baseCtx.adapter;
    let fsyncCalls = 0;
    const adapter2 = overrideAdapter(real, {
      fsync(fd) {
        fsyncCalls += 1;
        if (fsyncCalls === 1) return real.fsync(fd);
        return { ok: false as const, errno: BIONIC_ERRNO.EIO };
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([baseCtx.registration]),
      adapter2,
    );
    const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter: adapter2 };
    const s = makeScope(c);
    const r = safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes: new Uint8Array(Buffer.from("abcdef")),
      maxBytes: 8,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_FSYNC_FAILED");
      expect(r.error.sideEffect).toBe("TEMP_ONLY");
    }
    expect(fsyncCalls).toBe(2);
    expect(existsSync(join(s.tmpPath, s.requestBase.tempName))).toBe(true);
  });

  test("post-write size mutation is identity mismatch TEMP_ONLY", () => {
    const baseCtx = createTestSafeFsContext("temp-postmutate");
    contexts.push(baseCtx);
    const real = baseCtx.adapter;
    let p = "";
    let didMutate = false;
    const adapter = overrideAdapter(real, {
      write(fd, data) {
        const r = real.write(fd, data);
        if (r.ok && !didMutate) {
          didMutate = true;
          writeFileSync(p, "X");
        }
        return r;
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([baseCtx.registration]),
      adapter,
    );
    const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter };
    const s = makeScope(c);
    p = join(s.tmpPath, s.requestBase.tempName);
    const r = safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes: new Uint8Array(Buffer.from("abcdef")),
      maxBytes: 8,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_IDENTITY_MISMATCH");
      expect(r.error.sideEffect).toBe("TEMP_ONLY");
    }
    expect(readFileSync(p, "utf8")).toBe("X");
  });

  test("close failure after fsync is TEMP_ONLY IO error, not success", () => {
    const baseCtx = createTestSafeFsContext("temp-closefail");
    contexts.push(baseCtx);
    const real = baseCtx.adapter;
    let tempFd = -1;
    let failedOnce = false;
    const adapter = overrideAdapter(real, {
      openat(dirfd, name, flags, mode) {
        const r = real.openat(dirfd, name, flags, mode);
        if (
          r.ok &&
          (flags & BIONIC_FLAGS.O_CREAT) !== 0 &&
          (flags & BIONIC_FLAGS.O_EXCL) !== 0
        ) {
          tempFd = r.value;
        }
        return r;
      },
      close(fd) {
        const r = real.close(fd);
        if (fd === tempFd && !failedOnce) {
          failedOnce = true;
          return { ok: false as const, errno: BIONIC_ERRNO.EIO };
        }
        return r;
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([baseCtx.registration]),
      adapter,
    );
    const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter };
    const s = makeScope(c);
    const r = safeFs.writeTemporaryFile({
      ...s.requestBase,
      bytes: new Uint8Array(Buffer.from("abcdef")),
      maxBytes: 8,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_IO_ERROR");
      expect(r.error.reason).toBe("IO_ERROR");
      expect(r.error.sideEffect).toBe("TEMP_ONLY");
    }
    expect(existsSync(join(s.tmpPath, s.requestBase.tempName))).toBe(true);
  });

  test("ambiguous mutating openat create errno is UNKNOWN and never retried", () => {
    for (const errno of [
      BIONIC_ERRNO.EIO,
      BIONIC_ERRNO.ENOSPC,
      BIONIC_ERRNO.EDQUOT,
      BIONIC_ERRNO.EINTR,
    ]) {
      const baseCtx = createTestSafeFsContext(`temp-open-${errno}`);
      contexts.push(baseCtx);
      const real = baseCtx.adapter;
      let createCalls = 0;
      let tempName = "";
      const adapter = overrideAdapter(real, {
        openat(dirfd, name, flags, mode) {
          if (
            (flags & BIONIC_FLAGS.O_CREAT) !== 0 &&
            (flags & BIONIC_FLAGS.O_EXCL) !== 0
          ) {
            createCalls += 1;
            tempName = name;
            return { ok: false as const, errno };
          }
          return real.openat(dirfd, name, flags, mode);
        },
      });
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([baseCtx.registration]),
        adapter,
      );
      const c: TestSafeFsContext = { ...baseCtx, safeFs, adapter };
      const s = makeScope(c);
      const r = safeFs.writeTemporaryFile({
        ...s.requestBase,
        bytes: new Uint8Array(Buffer.from("abcdef")),
        maxBytes: 8,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_MUTATION_UNCERTAIN");
        expect(r.error.reason).toBe("MUTATION_UNCERTAIN");
        expect(r.error.sideEffect).toBe("UNKNOWN");
      }
      expect(createCalls).toBe(1);
      expect(existsSync(join(s.tmpPath, tempName))).toBe(false);
    }
  });
});
