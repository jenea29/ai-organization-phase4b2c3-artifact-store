import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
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
  DirectoryHandle,
  RootChainBinding,
  StableDirectoryIdentity,
  TempFileProof,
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

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function ensureDirs(rootPath: string): { tmpPath: string; objectsPath: string } {
  const tmpPath = join(rootPath, "tmp");
  const objectsPath = join(rootPath, "objects");
  if (!existsSync(tmpPath)) mkdirSync(tmpPath, { mode: 0o700 });
  if (!existsSync(objectsPath)) mkdirSync(objectsPath, { mode: 0o700 });
  chmodSync(tmpPath, 0o700);
  chmodSync(objectsPath, 0o700);
  return { tmpPath, objectsPath };
}

interface PublishScope {
  readonly tmpPath: string;
  readonly objectsPath: string;
  readonly tmpDir: DirectoryHandle;
  readonly objectsDir: DirectoryHandle;
  readonly expectedRoot: RootChainBinding;
  readonly tmpId: StableDirectoryIdentity;
  readonly objectsId: StableDirectoryIdentity;
  readonly tempName: TempName;
  readonly expectedTemp: TempFileProof;
  readonly blobName: BlobName;
  readonly request: {
    readonly tmpDir: DirectoryHandle;
    readonly objectsDir: DirectoryHandle;
    readonly expectedRoot: RootChainBinding;
    readonly expectedTmpDir: StableDirectoryIdentity;
    readonly expectedObjectsDir: StableDirectoryIdentity;
    readonly tempName: TempName;
    readonly expectedTemp: TempFileProof;
    readonly blobName: BlobName;
  };
}

function makePublishScope(
  c: TestSafeFsContext,
  content = "immutable-blob-data",
  tempName = ".aiorg-tmp-0123456789abcdef",
): PublishScope {
  const { tmpPath, objectsPath } = ensureDirs(c.rootPath);
  const root = c.safeFs.openRoot(c.rootKey);
  if (!root.ok) throw new Error(`root ${root.error.code}`);
  const rootId = c.safeFs.rootIdentity(root.value);
  if (!rootId.ok) throw new Error("rootIdentity");
  const tmp = c.safeFs.openDirectory(root.value, ["tmp"] as never);
  if (!tmp.ok) throw new Error("tmp");
  const objects = c.safeFs.openDirectory(root.value, ["objects"] as never);
  if (!objects.ok) throw new Error("objects");
  const tmpId = c.safeFs.directoryIdentity(tmp.value);
  if (!tmpId.ok) throw new Error("tmpId");
  const objectsId = c.safeFs.directoryIdentity(objects.value);
  if (!objectsId.ok) throw new Error("objectsId");
  const expectedRoot: RootChainBinding = {
    rootKey: rootId.value.rootKey,
    chain: rootId.value.chain,
  };
  const bytes = new Uint8Array(Buffer.from(content));
  const proof = c.safeFs.writeTemporaryFile({
    tmpDir: tmp.value,
    expectedRoot,
    expectedTmpDir: tmpId.value,
    tempName: tempName as TempName,
    bytes,
    maxBytes: Math.max(bytes.byteLength, 1),
  });
  if (!proof.ok) throw new Error(`writeTemp ${proof.error.code}`);
  const blobName = proof.value.sha256;
  return {
    tmpPath,
    objectsPath,
    tmpDir: tmp.value,
    objectsDir: objects.value,
    expectedRoot,
    tmpId: tmpId.value,
    objectsId: objectsId.value,
    tempName: tempName as TempName,
    expectedTemp: proof.value,
    blobName,
    request: {
      tmpDir: tmp.value,
      objectsDir: objects.value,
      expectedRoot,
      expectedTmpDir: tmpId.value,
      expectedObjectsDir: objectsId.value,
      tempName: tempName as TempName,
      expectedTemp: proof.value,
      blobName,
    },
  };
}

function customSafeFs(base: TestSafeFsContext, overrides: Partial<TestSafeFsContext["adapter"]>) {
  const adapter = overrideAdapter(base.adapter, overrides);
  const safeFs = createSafeFsWithRegistry(
    createRootRegistry([base.registration]),
    adapter,
  );
  const c: TestSafeFsContext = { ...base, safeFs, adapter };
  return { c, adapter };
}

describe("publishImmutableBlob happy path and duplicate handling", () => {
  test("publishes immutable blob, verifies post-rename, fsyncs dir, no fd leak", () => {
    const c = ctx("pub-happy");
    const s = makePublishScope(c);
    const before = openFdCount();
    const res = c.safeFs.publishImmutableBlob(s.request);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(openFdCount()).toBe(before);
    const out = res.value;
    expect(out.status).toBe("PUBLISHED");
    expect(out.fsyncObjectsDirOk).toBe(true);
    expect(out.objectsDirIdentity).toEqual(s.objectsId);
    expect(out.rootChain).toEqual(s.expectedRoot.chain);
    expect(out.proof.blobName).toBe(s.blobName);
    expect(out.proof.sha256).toBe(s.blobName);
    expect(out.proof.size).toBe("immutable-blob-data".length);
    expect(out.proof.identity).toMatchObject({
      dev: s.expectedTemp.identity.dev,
      ino: s.expectedTemp.identity.ino,
      uid: process.getuid(),
      gid: process.getgid(),
      mode: 0o600,
      nlink: 1,
      size: "immutable-blob-data".length,
    });
    expect(Object.isFrozen(out)).toBe(true);
    expect(Object.isFrozen(out.proof)).toBe(true);
    expect(Object.isFrozen(out.rootChain)).toBe(true);

    const objectPath = join(s.objectsPath, s.blobName);
    expect(readFileSync(objectPath, "utf8")).toBe("immutable-blob-data");
    expect(lstatSync(objectPath).mode & 0o7777).toBe(0o600);
    expect(existsSync(join(s.tmpPath, s.tempName))).toBe(false);
    // Caller handles remain usable and open.
    expect(c.safeFs.directoryIdentity(s.objectsDir).ok).toBe(true);
  });

  test("existing valid object is classified ALREADY_EXISTS and never overwritten", () => {
    const c = ctx("pub-existing-valid");
    const s = makePublishScope(c);
    const first = c.safeFs.publishImmutableBlob(s.request);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const objectPath = join(s.objectsPath, s.blobName);
    const before = lstatSync(objectPath);

    const secondName = ".aiorg-tmp-fedcba9876543210" as TempName;
    const bytes = new Uint8Array(Buffer.from("immutable-blob-data"));
    const proof2 = c.safeFs.writeTemporaryFile({
      tmpDir: s.tmpDir,
      expectedRoot: s.expectedRoot,
      expectedTmpDir: s.tmpId,
      tempName: secondName,
      bytes,
      maxBytes: bytes.length,
    });
    expect(proof2.ok).toBe(true);
    if (!proof2.ok) return;
    const second = c.safeFs.publishImmutableBlob({
      ...s.request,
      tempName: secondName,
      expectedTemp: proof2.value,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe("SAFE_OBJECT_ALREADY_EXISTS");
      expect(second.error.reason).toBe("OBJECT_ALREADY_EXISTS");
      expect(second.error.sideEffect).toBe("NONE");
    }
    expect(readFileSync(objectPath, "utf8")).toBe("immutable-blob-data");
    expect(lstatSync(objectPath).ino).toBe(before.ino);
    expect(existsSync(join(s.tmpPath, secondName))).toBe(true);
  });
});

describe("publishImmutableBlob target/temp/binding validation", () => {
  test("existing invalid target types produce SAFE_OBJECT_INVALID and preserve evidence", () => {
    const cases: Array<{
      name: string;
      setup: (objectsPath: string, blobName: string) => void;
      reason: string;
    }> = [
      {
        name: "symlink",
        setup: (objectsPath, blobName) => {
          const outside = join(objectsPath, "..", "outside");
          writeFileSync(outside, "x", { mode: 0o600 });
          symlinkSync(outside, join(objectsPath, blobName));
        },
        reason: "SYMLINK_REJECTED",
      },
      {
        name: "directory",
        setup: (objectsPath, blobName) => {
          mkdirSync(join(objectsPath, blobName), { mode: 0o700 });
        },
        reason: "TYPE_MISMATCH",
      },
      {
        name: "mode",
        setup: (objectsPath, blobName) => {
          writeFileSync(join(objectsPath, blobName), "immutable-blob-data", {
            mode: 0o644,
          });
          chmodSync(join(objectsPath, blobName), 0o644);
        },
        reason: "PERMISSION_MISMATCH",
      },
      {
        name: "digest",
        setup: (objectsPath, blobName) => {
          writeFileSync(join(objectsPath, blobName), "wrong-content-here", {
            mode: 0o600,
          });
          chmodSync(join(objectsPath, blobName), 0o600);
        },
        reason: "HASH_MISMATCH",
      },
    ];
    for (const tc of cases) {
      const c = ctx(`pub-invalid-${tc.name}`);
      const s = makePublishScope(c);
      tc.setup(s.objectsPath, s.blobName);
      const targetPath = join(s.objectsPath, s.blobName);
      const before = lstatSync(targetPath);
      const r = c.safeFs.publishImmutableBlob(s.request);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_OBJECT_INVALID");
        expect(r.error.reason).toBe(tc.reason as never);
        expect(r.error.sideEffect).toBe("NONE");
      }
      const after = lstatSync(targetPath);
      expect(after.ino).toBe(before.ino);
      expect(existsSync(join(s.tmpPath, s.tempName))).toBe(true);
    }
  });

  test("missing, corrupted, truncated and forged temp proofs fail before rename", () => {
    const cases: Array<{
      label: string;
      mutate: (s: PublishScope, c: TestSafeFsContext) => {
        request: PublishScope["request"];
      };
      allowed: string[];
    }> = [
      {
        label: "missing",
        mutate: (s) => {
          unlinkSync(join(s.tmpPath, s.tempName));
          return { request: s.request };
        },
        allowed: ["SAFE_NOT_FOUND"],
      },
      {
        label: "corrupt-same-size",
        mutate: (s) => {
          writeFileSync(
            join(s.tmpPath, s.tempName),
            "X".repeat("immutable-blob-data".length),
            { mode: 0o600 },
          );
          return { request: s.request };
        },
        allowed: ["SAFE_HASH_MISMATCH", "SAFE_IDENTITY_MISMATCH"],
      },
      {
        label: "truncated",
        mutate: (s) => {
          writeFileSync(join(s.tmpPath, s.tempName), "short", { mode: 0o600 });
          return { request: s.request };
        },
        allowed: ["SAFE_IDENTITY_MISMATCH", "SAFE_HASH_MISMATCH"],
      },
      {
        label: "forged-ino",
        mutate: (s) => {
          const forged = {
            ...s.expectedTemp,
            identity: { ...s.expectedTemp.identity, ino: "1" },
          };
          return { request: { ...s.request, expectedTemp: forged } };
        },
        allowed: ["SAFE_IDENTITY_MISMATCH", "SAFE_TARGET_CHANGED"],
      },
      {
        label: "forged-hash",
        mutate: (s) => ({
          request: {
            ...s.request,
            blobName: "0".repeat(64) as BlobName,
            expectedTemp: { ...s.expectedTemp, sha256: "0".repeat(64) as BlobName },
          },
        }),
        allowed: ["SAFE_INVALID_REQUEST", "SAFE_HASH_MISMATCH"],
      },
      {
        label: "wrong-temp-name",
        mutate: (s) => ({
          request: {
            ...s.request,
            tempName: ".aiorg-tmp-aaaaaaaaaaaaaaaa" as TempName,
          },
        }),
        allowed: ["SAFE_INVALID_REQUEST", "SAFE_NOT_FOUND"],
      },
    ];
    for (const tc of cases) {
      const c = ctx(`pub-temp-${tc.label}`);
      const s = makePublishScope(c);
      const { request } = tc.mutate(s, c);
      const r = c.safeFs.publishImmutableBlob(request);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(tc.allowed).toContain(r.error.code);
        expect(r.error.sideEffect).toBe("NONE");
      }
      expect(existsSync(join(s.objectsPath, s.blobName))).toBe(false);
    }
  });

  test("binding, request-shape, foreign/closed handle errors are NONE", () => {
    const c = ctx("pub-binding");
    const s = makePublishScope(c);
    const b = s.request;

    for (const req of [
      { ...b, extra: true },
      { ...b, blobName: "../x" },
      { ...b, tempName: "bad-name" },
      { ...b, expectedObjectsDir: { ...b.expectedObjectsDir, ino: "1" } },
      { ...b, expectedTmpDir: { ...b.expectedTmpDir, ino: "1" } },
      { ...b, expectedRoot: { ...b.expectedRoot, rootKey: "wrong" } },
      null,
    ]) {
      const r = c.safeFs.publishImmutableBlob(req as never);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(["SAFE_INVALID_REQUEST", "SAFE_PATH_REJECTED", "SAFE_TARGET_CHANGED"]).toContain(
          r.error.code,
        );
        expect(r.error.sideEffect).toBe("NONE");
      }
    }
    const wrong = c.safeFs.publishImmutableBlob({
      ...b,
      expectedObjectsDir: { ...b.expectedObjectsDir, ino: "1" as never },
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(wrong.error.reason).toBe("TARGET_CHANGED");
    }
    const foreign = ctx("pub-foreign");
    const fr = foreign.safeFs.publishImmutableBlob(b as never);
    expect(fr.ok).toBe(false);
    if (!fr.ok) expect(fr.error.code).toBe("SAFE_HANDLE_INVALID");
    expect(existsSync(join(s.tmpPath, s.tempName))).toBe(true);
    expect(existsSync(join(s.objectsPath, s.blobName))).toBe(false);
  });
});

describe("publishImmutableBlob rename and post-rename failures", () => {
  test("EEXIST race returns OBJECT_ALREADY_EXISTS without overwrite", () => {
    const base = createTestSafeFsContext("pub-eexist");
    contexts.push(base);
    let objectsPath = "";
    let blobName = "";
    const { c } = customSafeFs(base, {
      renameat2(oldDirfd, oldName, newDirfd, newName, flags) {
        if (flags === BIONIC_FLAGS.RENAME_NOREPLACE) {
          blobName = newName;
          writeFileSync(join(objectsPath, newName), "race-winner", {
            mode: 0o600,
          });
        }
        return base.adapter.renameat2(
          oldDirfd,
          oldName,
          newDirfd,
          newName,
          flags,
        );
      },
    });
    const s = makePublishScope(c);
    objectsPath = s.objectsPath;
    blobName = s.blobName;
    const r = c.safeFs.publishImmutableBlob(s.request);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_OBJECT_ALREADY_EXISTS");
      expect(r.error.reason).toBe("OBJECT_ALREADY_EXISTS");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(readFileSync(join(s.objectsPath, blobName), "utf8")).toBe(
      "race-winner",
    );
    expect(existsSync(join(s.tmpPath, s.tempName))).toBe(true);
  });

  test("unsupported rename flags fail closed without fallback and map EXDEV/ENOSPC/perm", () => {
    const cases: Array<[number, string, string]> = [
      [BIONIC_ERRNO.ENOSYS, "SAFE_NO_REPLACE_UNSUPPORTED", "NO_REPLACE_UNSUPPORTED"],
      [BIONIC_ERRNO.EINVAL, "SAFE_NO_REPLACE_UNSUPPORTED", "NO_REPLACE_UNSUPPORTED"],
      [BIONIC_ERRNO.EOPNOTSUPP, "SAFE_NO_REPLACE_UNSUPPORTED", "NO_REPLACE_UNSUPPORTED"],
      [BIONIC_ERRNO.EXDEV, "SAFE_TARGET_CHANGED", "CROSS_DEVICE"],
      [BIONIC_ERRNO.ENOSPC, "SAFE_STORAGE_FULL", "STORAGE_FULL"],
      [BIONIC_ERRNO.EDQUOT, "SAFE_STORAGE_FULL", "STORAGE_FULL"],
      [BIONIC_ERRNO.EACCES, "SAFE_PERMISSION_DENIED", "PERMISSION_DENIED"],
      [BIONIC_ERRNO.EPERM, "SAFE_PERMISSION_DENIED", "PERMISSION_DENIED"],
    ];
    for (const [errno, code, reason] of cases) {
      const base = createTestSafeFsContext(`pub-rename-${errno}`);
      contexts.push(base);
      let calls = 0;
      const { c } = customSafeFs(base, {
        renameat2() {
          calls += 1;
          return { ok: false as const, errno };
        },
      });
      const s = makePublishScope(c);
      const r = c.safeFs.publishImmutableBlob(s.request);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code as never);
        expect(r.error.reason).toBe(reason as never);
        expect(r.error.sideEffect).toBe("NONE");
      }
      expect(calls).toBe(1);
      expect(existsSync(join(s.objectsPath, s.blobName))).toBe(false);
      expect(existsSync(join(s.tmpPath, s.tempName))).toBe(true);
    }
  });

  test("rename EIO before and after effect is UNKNOWN and never success", () => {
    for (const afterEffect of [false, true]) {
      const base = createTestSafeFsContext(`pub-rename-eio-${afterEffect}`);
      contexts.push(base);
      let calls = 0;
      const { c } = customSafeFs(base, {
        renameat2(oldDirfd, oldName, newDirfd, newName, flags) {
          calls += 1;
          if (afterEffect) {
            const real = base.adapter.renameat2(
              oldDirfd,
              oldName,
              newDirfd,
              newName,
              flags,
            );
            if (!real.ok) return real;
          }
          return { ok: false as const, errno: BIONIC_ERRNO.EIO };
        },
      });
      const s = makePublishScope(c);
      const r = c.safeFs.publishImmutableBlob(s.request);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_MUTATION_UNCERTAIN");
        expect(r.error.reason).toBe("MUTATION_UNCERTAIN");
        expect(r.error.sideEffect).toBe("UNKNOWN");
      }
      expect(calls).toBe(1);
      expect(existsSync(join(s.objectsPath, s.blobName))).toBe(afterEffect);
      expect(existsSync(join(s.tmpPath, s.tempName))).toBe(!afterEffect);
    }
  });

  test("objects-dir fsync EIO/ENOSPC/EDQUOT after rename is APPLIED", () => {
    for (const [errno, code, reason] of [
      [BIONIC_ERRNO.EIO, "SAFE_FSYNC_FAILED", "FSYNC_FAILED"],
      [BIONIC_ERRNO.ENOSPC, "SAFE_STORAGE_FULL", "STORAGE_FULL"],
      [BIONIC_ERRNO.EDQUOT, "SAFE_STORAGE_FULL", "STORAGE_FULL"],
    ] as const) {
      const base = createTestSafeFsContext(`pub-fsync-${errno}`);
      contexts.push(base);
      let fsyncCalls = 0;
      const { c } = customSafeFs(base, {
        fsync(fd) {
          fsyncCalls += 1;
          if (fsyncCalls === 3) return { ok: false as const, errno };
          return base.adapter.fsync(fd);
        },
      });
      const s = makePublishScope(c);
      const r = c.safeFs.publishImmutableBlob(s.request);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code);
        expect(r.error.reason).toBe(reason);
        expect(r.error.sideEffect).toBe("APPLIED");
      }
      expect(fsyncCalls).toBe(3);
      expect(existsSync(join(s.objectsPath, s.blobName))).toBe(true);
      expect(existsSync(join(s.tmpPath, s.tempName))).toBe(false);
    }
  });

  test("post-rename open EIO is APPLIED IO error; no success claim", () => {
    const base = createTestSafeFsContext("pub-post-open-eio");
    contexts.push(base);
    let renamed = false;
    let target = "";
    const { c } = customSafeFs(base, {
      renameat2(oldDirfd, oldName, newDirfd, newName, flags) {
        const r = base.adapter.renameat2(
          oldDirfd,
          oldName,
          newDirfd,
          newName,
          flags,
        );
        if (r.ok) {
          renamed = true;
          target = newName;
        }
        return r;
      },
      openat(dirfd, name, flags, mode) {
        if (renamed && name === target) {
          return { ok: false as const, errno: BIONIC_ERRNO.EIO };
        }
        return base.adapter.openat(dirfd, name, flags, mode);
      },
    });
    const s = makePublishScope(c);
    const r = c.safeFs.publishImmutableBlob(s.request);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_IO_ERROR");
      expect(r.error.reason).toBe("IO_ERROR");
      expect(r.error.sideEffect).toBe("APPLIED");
    }
    expect(existsSync(join(s.objectsPath, s.blobName))).toBe(true);
  });

  test("post-rename content mutation is APPLIED hash/identity failure", () => {
    const base = createTestSafeFsContext("pub-post-mutate");
    contexts.push(base);
    let objectsPath = "";
    const { c } = customSafeFs(base, {
      renameat2(oldDirfd, oldName, newDirfd, newName, flags) {
        const r = base.adapter.renameat2(
          oldDirfd,
          oldName,
          newDirfd,
          newName,
          flags,
        );
        if (r.ok) {
          writeFileSync(
            join(objectsPath, newName),
            "X".repeat("immutable-blob-data".length),
            { mode: 0o600 },
          );
        }
        return r;
      },
    });
    const s = makePublishScope(c);
    objectsPath = s.objectsPath;
    const r = c.safeFs.publishImmutableBlob(s.request);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(["SAFE_HASH_MISMATCH", "SAFE_IDENTITY_MISMATCH"]).toContain(
        r.error.code,
      );
      expect(r.error.sideEffect).toBe("APPLIED");
    }
    expect(existsSync(join(s.objectsPath, s.blobName))).toBe(true);
  });

  test("post-rename object inode replacement is APPLIED identity mismatch", () => {
    const base = createTestSafeFsContext("pub-post-replace");
    contexts.push(base);
    let objectsPath = "";
    const { c } = customSafeFs(base, {
      renameat2(oldDirfd, oldName, newDirfd, newName, flags) {
        const r = base.adapter.renameat2(
          oldDirfd,
          oldName,
          newDirfd,
          newName,
          flags,
        );
        if (r.ok) {
          const p = join(objectsPath, newName);
          unlinkSync(p);
          writeFileSync(p, "immutable-blob-data", { mode: 0o600 });
        }
        return r;
      },
    });
    const s = makePublishScope(c);
    objectsPath = s.objectsPath;
    const r = c.safeFs.publishImmutableBlob(s.request);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(["SAFE_IDENTITY_MISMATCH", "SAFE_HARDLINK_REJECTED"]).toContain(
        r.error.code,
      );
      expect(r.error.sideEffect).toBe("APPLIED");
    }
    expect(existsSync(join(s.objectsPath, s.blobName))).toBe(true);
  });

  test("post-rename directory move is detected by chain revalidation APPLIED", () => {
    const base = createTestSafeFsContext("pub-post-move");
    contexts.push(base);
    let objectsPath = "";
    const { c } = customSafeFs(base, {
      renameat2(oldDirfd, oldName, newDirfd, newName, flags) {
        const r = base.adapter.renameat2(
          oldDirfd,
          oldName,
          newDirfd,
          newName,
          flags,
        );
        if (r.ok) {
          renameSync(objectsPath, join(base.rootPath, "objects-moved"));
        }
        return r;
      },
    });
    const s = makePublishScope(c);
    objectsPath = s.objectsPath;
    const r = c.safeFs.publishImmutableBlob(s.request);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(r.error.reason).toBe("TARGET_CHANGED");
      expect(r.error.sideEffect).toBe("APPLIED");
    }
    expect(existsSync(join(base.rootPath, "objects-moved", s.blobName))).toBe(
      true,
    );
    expect(existsSync(join(s.objectsPath, s.blobName))).toBe(false);
  });

  test("temp mode mutation after T2 proof is rejected before rename", () => {
    const c = ctx("pub-temp-mode");
    const s = makePublishScope(c);
    chmodSync(join(s.tmpPath, s.tempName), 0o644);
    const r = c.safeFs.publishImmutableBlob(s.request);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.sideEffect).toBe("NONE");
      expect([
        "SAFE_PERMISSION_MISMATCH",
        "SAFE_IDENTITY_MISMATCH",
      ]).toContain(r.error.code);
    }
    expect(existsSync(join(s.objectsPath, s.blobName))).toBe(false);
  });
});
