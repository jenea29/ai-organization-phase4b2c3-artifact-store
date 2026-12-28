import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  symlinkSync,
  writeFileSync,
  writeSync,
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
} from "../../implementation/storage/safefs/types";
import type { BlobName } from "../../implementation/storage/safefs/validation";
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

interface ObjectScope {
  readonly objectsPath: string;
  readonly objectsDir: DirectoryHandle;
  readonly objectsId: StableDirectoryIdentity;
  readonly expectedRoot: RootChainBinding;
  readonly baseRequest: {
    readonly objectsDir: DirectoryHandle;
    readonly expectedRoot: RootChainBinding;
    readonly expectedObjectsDir: StableDirectoryIdentity;
    readonly blobName: BlobName;
    readonly maxBytes: number;
  };
}

function makeObjectScope(
  c: TestSafeFsContext,
  content = "immutable-object-content",
): ObjectScope {
  const objectsPath = join(c.rootPath, "objects");
  if (!existsSync(objectsPath)) mkdirSync(objectsPath, { mode: 0o700 });
  chmodSync(objectsPath, 0o700);
  const root = c.safeFs.openRoot(c.rootKey);
  if (!root.ok) throw new Error("root");
  const rootId = c.safeFs.rootIdentity(root.value);
  if (!rootId.ok) throw new Error("rootIdentity");
  const objects = c.safeFs.openDirectory(root.value, ["objects"] as never);
  if (!objects.ok) throw new Error("objects dir");
  const objectsId = c.safeFs.directoryIdentity(objects.value);
  if (!objectsId.ok) throw new Error("objects id");
  const expectedRoot: RootChainBinding = {
    rootKey: rootId.value.rootKey,
    chain: rootId.value.chain,
  };
  return {
    objectsPath,
    objectsDir: objects.value,
    objectsId: objectsId.value,
    expectedRoot,
    baseRequest: {
      objectsDir: objects.value,
      expectedRoot,
      expectedObjectsDir: objectsId.value,
      blobName: sha256(content) as BlobName,
      maxBytes: 1024,
    },
  };
}

function writeObject(
  s: ObjectScope,
  content: string,
  mode = 0o600,
  blobName?: string,
): string {
  const name = blobName ?? sha256(content);
  const p = join(s.objectsPath, name);
  writeFileSync(p, content, { mode });
  chmodSync(p, mode);
  return p;
}

describe("inspectImmutableObject state and validation", () => {
  test("ABSENT and PRESENT_VERIFIED paths, frozen proof and no fd leak", () => {
    const c = ctx("inspect-ok");
    const s = makeObjectScope(c);
    const before = openFdCount();
    const absent = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: sha256("does-not-exist") as BlobName,
    });
    expect(absent.ok).toBe(true);
    if (absent.ok) {
      expect(absent.value).toEqual({
        state: "ABSENT",
        blobName: sha256("does-not-exist"),
      });
      expect(Object.isFrozen(absent.value)).toBe(true);
    }

    const content = "immutable-object-content";
    const p = writeObject(s, content, 0o600);
    const st = lstatSync(p);
    const present = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      expectedSize: content.length,
    });
    expect(present.ok).toBe(true);
    if (present.ok) {
      expect(present.value.state).toBe("PRESENT_VERIFIED");
      if (present.value.state === "PRESENT_VERIFIED") {
        const proof = present.value.proof;
        expect(proof.blobName).toBe(sha256(content));
        expect(proof.sha256).toBe(sha256(content));
        expect(proof.size).toBe(content.length);
        expect(proof.identity).toMatchObject({
          dev: String(st.dev),
          ino: String(st.ino),
          mode: 0o600,
          nlink: 1,
          size: content.length,
          uid: process.getuid(),
          gid: process.getgid(),
        });
        expect(Object.isFrozen(proof)).toBe(true);
        expect(Object.isFrozen(proof.identity)).toBe(true);
      }
    }

    const content2 = "readonly-blob";
    writeObject(s, content2, 0o400);
    const readOnly = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: sha256(content2) as BlobName,
    });
    expect(readOnly.ok).toBe(true);
    if (readOnly.ok) expect(readOnly.value.state).toBe("PRESENT_VERIFIED");
    expect(openFdCount()).toBe(before);
  });

  test("request, limit, expectedSize and binding validation fail closed", () => {
    const c = ctx("inspect-validation");
    const s = makeObjectScope(c);
    const b = s.baseRequest;
    const bad: Array<Record<string, unknown>> = [
      { ...b, blobName: "../x" },
      { ...b, maxBytes: -1 },
      { ...b, maxBytes: 64 * 1024 * 1024 + 1 },
      { ...b, expectedSize: -1 },
      { ...b, expectedSize: 1.5 },
      { ...b, extra: true },
      { ...b, expectedObjectsDir: { ...b.expectedObjectsDir, ino: "1" } },
      { ...b, expectedRoot: { ...b.expectedRoot, rootKey: "wrong" } },
      null,
    ];
    const before = openFdCount();
    for (const request of bad) {
      const r = c.safeFs.inspectImmutableObject(request as never);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.sideEffect).toBe("NONE");
        expect(["SAFE_INVALID_REQUEST", "SAFE_PATH_REJECTED", "SAFE_TARGET_CHANGED"]).toContain(
          r.error.code,
        );
      }
    }
    const wrong = c.safeFs.inspectImmutableObject({
      ...b,
      expectedObjectsDir: { ...b.expectedObjectsDir, ino: "1" as never },
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(wrong.error.reason).toBe("TARGET_CHANGED");
    }
    const foreign = ctx("inspect-foreign");
    const fr = foreign.safeFs.inspectImmutableObject(b as never);
    expect(fr.ok).toBe(false);
    if (!fr.ok) expect(fr.error.code).toBe("SAFE_HANDLE_INVALID");
    expect(openFdCount()).toBe(before);
  });
});

describe("inspectImmutableObject existing-target precedence", () => {
  test("symlink, directory, mode, owner, nlink, digest and size are OBJECT_INVALID", () => {
    const c = ctx("inspect-invalid");
    const s = makeObjectScope(c);

    const symName = sha256("sym-target") as BlobName;
    const outside = join(c.rootPath, "outside");
    writeFileSync(outside, "outside", { mode: 0o600 });
    symlinkSync(outside, join(s.objectsPath, symName));
    const sym = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: symName,
    });
    expect(sym.ok).toBe(false);
    if (!sym.ok) {
      expect(sym.error.code).toBe("SAFE_OBJECT_INVALID");
      expect(sym.error.reason).toBe("SYMLINK_REJECTED");
      expect(sym.error.sideEffect).toBe("NONE");
    }

    const dirName = sha256("directory-object") as BlobName;
    mkdirSync(join(s.objectsPath, dirName), { mode: 0o700 });
    const dir = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: dirName,
    });
    expect(dir.ok).toBe(false);
    if (!dir.ok) {
      expect(dir.error.code).toBe("SAFE_OBJECT_INVALID");
      expect(dir.error.reason).toBe("TYPE_MISMATCH");
    }

    const modeName = sha256("mode-wrong") as BlobName;
    writeObject(s, "mode-wrong", 0o644, modeName);
    const mode = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: modeName,
    });
    expect(mode.ok).toBe(false);
    if (!mode.ok) {
      expect(mode.error.code).toBe("SAFE_OBJECT_INVALID");
      expect(mode.error.reason).toBe("PERMISSION_MISMATCH");
    }

    const hashName = sha256("expected-content") as BlobName;
    writeObject(s, "different-content", 0o600, hashName);
    const hash = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: hashName,
    });
    expect(hash.ok).toBe(false);
    if (!hash.ok) {
      expect(hash.error.code).toBe("SAFE_OBJECT_INVALID");
      expect(hash.error.reason).toBe("HASH_MISMATCH");
      expect(hash.error.code).not.toBe("SAFE_HASH_MISMATCH");
    }

    const sizeContent = "ten-bytes!";
    const sizeName = sha256(sizeContent) as BlobName;
    writeObject(s, sizeContent, 0o600, sizeName);
    const tooLarge = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: sizeName,
      maxBytes: 3,
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.error.code).toBe("SAFE_OBJECT_INVALID");
      expect(tooLarge.error.reason).toBe("SIZE_LIMIT_EXCEEDED");
    }
    const wrongExpectedSize = c.safeFs.inspectImmutableObject({
      ...s.baseRequest,
      blobName: sizeName,
      expectedSize: 9,
    });
    expect(wrongExpectedSize.ok).toBe(false);
    if (!wrongExpectedSize.ok) {
      expect(wrongExpectedSize.error.code).toBe("SAFE_OBJECT_INVALID");
      expect(wrongExpectedSize.error.reason).toBe("SIZE_LIMIT_EXCEEDED");
    }
  });

  test("owner/type/nlink mismatches are mapped through fault-injected fstat", () => {
    const base = createTestSafeFsContext("inspect-fault-fstat");
    contexts.push(base);
    const real = base.adapter;
    const content = "fault-fstat-content";
    const name = sha256(content) as BlobName;
    const tmpObjects = join(base.rootPath, "objects");
    mkdirSync(tmpObjects, { mode: 0o700 });
    writeFileSync(join(tmpObjects, name), content, { mode: 0o600 });

    for (const [field, value, reason] of [
      ["uid", process.getuid() + 1, "OWNER_MISMATCH"],
      ["nlink", 2, "HARDLINK_REJECTED"],
    ] as const) {
      let statSeen = 0;
      const adapter = overrideAdapter(real, {
        fstat(fd) {
          const r = real.fstat(fd);
          statSeen += 1;
          if (r.ok && r.value.type === BIONIC_FLAGS.S_IFREG && statSeen > 1) {
            // The first regular fstat is the target; others are safe to alter too.
          }
          if (r.ok && r.value.type === BIONIC_FLAGS.S_IFREG) {
            return {
              ok: true as const,
              value: Object.freeze({ ...r.value, [field]: value }),
            };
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
      const ri = safeFs.rootIdentity(root.value);
      if (!ri.ok) throw new Error("ri");
      const od = safeFs.openDirectory(root.value, ["objects"] as never);
      if (!od.ok) throw new Error("od");
      const oi = safeFs.directoryIdentity(od.value);
      if (!oi.ok) throw new Error("oi");
      const r = safeFs.inspectImmutableObject({
        objectsDir: od.value,
        expectedRoot: { rootKey: ri.value.rootKey, chain: ri.value.chain },
        expectedObjectsDir: oi.value,
        blobName: name,
        maxBytes: 1024,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_OBJECT_INVALID");
        expect(r.error.reason).toBe(reason);
        expect(r.error.sideEffect).toBe("NONE");
      }
    }
  });

  test("open-stage EACCES/EIO remain operational errors and read EIO is SAFE_IO_ERROR", () => {
    const base = createTestSafeFsContext("inspect-operational");
    contexts.push(base);
    const content = "operational-error-object";
    const name = sha256(content) as BlobName;
    const objectsPath = join(base.rootPath, "objects");
    mkdirSync(objectsPath, { mode: 0o700 });
    writeFileSync(join(objectsPath, name), content, { mode: 0o600 });

    const real = base.adapter;
    for (const [errno, code, reason] of [
      [BIONIC_ERRNO.EACCES, "SAFE_PERMISSION_DENIED", "PERMISSION_DENIED"],
      [BIONIC_ERRNO.EIO, "SAFE_IO_ERROR", "IO_ERROR"],
    ] as const) {
      const adapter = overrideAdapter(real, {
        openat(dirfd, fileName, flags, mode) {
          if (fileName === name) {
            return { ok: false as const, errno };
          }
          return real.openat(dirfd, fileName, flags, mode);
        },
      });
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([base.registration]),
        adapter,
      );
      const root = safeFs.openRoot(base.rootKey);
      if (!root.ok) throw new Error("root");
      const ri = safeFs.rootIdentity(root.value);
      if (!ri.ok) throw new Error("ri");
      const od = safeFs.openDirectory(root.value, ["objects"] as never);
      if (!od.ok) throw new Error("od");
      const oi = safeFs.directoryIdentity(od.value);
      if (!oi.ok) throw new Error("oi");
      const r = safeFs.inspectImmutableObject({
        objectsDir: od.value,
        expectedRoot: { rootKey: ri.value.rootKey, chain: ri.value.chain },
        expectedObjectsDir: oi.value,
        blobName: name,
        maxBytes: 1024,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code);
        expect(r.error.reason).toBe(reason);
        expect(r.error.sideEffect).toBe("NONE");
      }
    }

    const readIo = overrideAdapter(real, {
      pread() {
        return { ok: false as const, errno: BIONIC_ERRNO.EIO };
      },
    });
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      readIo,
    );
    const root = safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const ri = safeFs.rootIdentity(root.value);
    if (!ri.ok) throw new Error("ri");
    const od = safeFs.openDirectory(root.value, ["objects"] as never);
    if (!od.ok) throw new Error("od");
    const oi = safeFs.directoryIdentity(od.value);
    if (!oi.ok) throw new Error("oi");
    const r = safeFs.inspectImmutableObject({
      objectsDir: od.value,
      expectedRoot: { rootKey: ri.value.rootKey, chain: ri.value.chain },
      expectedObjectsDir: oi.value,
      blobName: name,
      maxBytes: 1024,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_IO_ERROR");
      expect(r.error.reason).toBe("IO_ERROR");
    }
  });

  test("in-place mutation during inspect never returns PRESENT_VERIFIED", () => {
    const base = createTestSafeFsContext("inspect-mutate");
    contexts.push(base);
    const content = "AAAAAA";
    const name = sha256(content) as BlobName;
    const objectsPath = join(base.rootPath, "objects");
    mkdirSync(objectsPath, { mode: 0o700 });
    const p = join(objectsPath, name);
    writeFileSync(p, content, { mode: 0o600 });
    const real = base.adapter;
    let mutated = false;
    const adapter = overrideAdapter(real, {
      pread(fd, buffer, offset) {
        const r = real.pread(fd, buffer, offset);
        if (!mutated && r.ok && r.value > 0) {
          mutated = true;
          const w = openSync(p, "r+");
          try {
            writeSync(w, Buffer.from("BBBBBB"), 0, 6, 0);
          } finally {
            closeSync(w);
          }
        }
        return r;
      },
    });
    // Use real fstat timestamps? If the mutation lands in the same timestamp
    // tick, digest verification (name hash) must still reject it.
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      adapter,
    );
    const root = safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const ri = safeFs.rootIdentity(root.value);
    if (!ri.ok) throw new Error("ri");
    const od = safeFs.openDirectory(root.value, ["objects"] as never);
    if (!od.ok) throw new Error("od");
    const oi = safeFs.directoryIdentity(od.value);
    if (!oi.ok) throw new Error("oi");
    const r = safeFs.inspectImmutableObject({
      objectsDir: od.value,
      expectedRoot: { rootKey: ri.value.rootKey, chain: ri.value.chain },
      expectedObjectsDir: oi.value,
      blobName: name,
      maxBytes: 1024,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(["SAFE_IDENTITY_MISMATCH", "SAFE_OBJECT_INVALID"]).toContain(
        r.error.code,
      );
    }
  });
});
