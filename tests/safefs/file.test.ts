import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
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

function openRootDir(c: TestSafeFsContext) {
  const root = c.safeFs.openRoot(c.rootKey);
  if (!root.ok) throw new Error("openRoot");
  const dir = c.safeFs.openRootDirectory(root.value);
  if (!dir.ok) throw new Error("openRootDirectory");
  return { root: root.value, dir: dir.value };
}

const SHA_EMPTY = sha256("");
const SHA_ABC = sha256("abc");

describe("ReadOnlyFileHandle open, policy and identity verification", () => {
  test("openFile verifies same-fd identity and supports both file classes/modes", () => {
    const c = ctx("file-open");
    writeFileSync(join(c.rootPath, "core.bin"), "abc", { mode: 0o600 });
    chmodSync(join(c.rootPath, "core.bin"), 0o600);
    writeFileSync(join(c.rootPath, "blob400.bin"), "abc", { mode: 0o400 });
    chmodSync(join(c.rootPath, "blob400.bin"), 0o400);
    writeFileSync(join(c.rootPath, "blob600.bin"), "abc", { mode: 0o600 });
    chmodSync(join(c.rootPath, "blob600.bin"), 0o600);
    const { dir } = openRootDir(c);
    const before = openFdCount();

    const core = c.safeFs.openFile(dir, "core.bin" as never, "core-file");
    expect(core.ok).toBe(true);
    if (!core.ok) return;
    const st = lstatSync(join(c.rootPath, "core.bin"));
    const verify = c.safeFs.verifyFileIdentity(core.value, {
      dev: String(st.dev) as never,
      ino: String(st.ino) as never,
      uid: st.uid,
      gid: st.gid,
      mode: 0o600,
      nlink: 1,
      size: 3,
    });
    expect(verify.ok).toBe(true);
    if (verify.ok) {
      expect(verify.value).toMatchObject({
        kind: "file",
        type: "regular",
        dev: String(st.dev),
        ino: String(st.ino),
        uid: st.uid,
        gid: st.gid,
        mode: 0o600,
        nlink: 1,
        size: 3,
      });
      expect(Object.isFrozen(verify.value)).toBe(true);
    }
    const mismatch = c.safeFs.verifyFileIdentity(core.value, {
      dev: String(st.dev) as never,
      ino: String(st.ino) as never,
      size: 4,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe("SAFE_IDENTITY_MISMATCH");
      expect(mismatch.error.reason).toBe("IDENTITY_MISMATCH");
    }
    const link = c.safeFs.verifyLinkCount(core.value);
    expect(link.ok).toBe(true);
    if (link.ok) expect(link.value.nlink).toBe(1);
    expect(c.safeFs.closeFile(core.value).ok).toBe(true);
    expect(c.safeFs.closeFile(core.value).ok).toBe(true);
    expect(c.safeFs.verifyLinkCount(core.value).ok).toBe(false);
    if (!c.safeFs.verifyLinkCount(core.value).ok) {
      expect(c.safeFs.verifyLinkCount(core.value).error?.code).toBe(
        "SAFE_HANDLE_CLOSED",
      );
    }

    for (const name of ["blob400.bin", "blob600.bin"]) {
      const r = c.safeFs.openFile(dir, name as never, "immutable-blob");
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(c.safeFs.closeFile(r.value).ok).toBe(true);
      }
    }
    expect(openFdCount()).toBe(before);
  });

  test("openFile rejects symlink, directory, special FIFO, bad mode and bad class", () => {
    const c = ctx("file-reject");
    writeFileSync(join(c.rootPath, "target"), "x", { mode: 0o600 });
    chmodSync(join(c.rootPath, "target"), 0o600);
    symlinkSync("target", join(c.rootPath, "link"));
    const sub = join(c.rootPath, "dir");
    mkdirSync(sub, { mode: 0o700 });
    writeFileSync(join(c.rootPath, "0644"), "x", { mode: 0o600 });
    chmodSync(join(c.rootPath, "0644"), 0o644);
    writeFileSync(join(c.rootPath, "0600"), "x", { mode: 0o600 });
    const fifoPath = join(c.rootPath, "fifo");
    const mkfifo = Bun.spawnSync([
      "python3",
      "-c",
      "import os,sys; os.mkfifo(sys.argv[1], 0o600)",
      fifoPath,
    ]);
    expect(mkfifo.exitCode).toBe(0);
    const { dir } = openRootDir(c);

    const link = c.safeFs.openFile(dir, "link" as never, "core-file");
    expect(link.ok).toBe(false);
    if (!link.ok) {
      expect(link.error.code).toBe("SAFE_SYMLINK_REJECTED");
      expect(link.error.reason).toBe("SYMLINK_REJECTED");
    }
    const directory = c.safeFs.openFile(dir, "dir" as never, "core-file");
    expect(directory.ok).toBe(false);
    if (!directory.ok) {
      expect(directory.error.code).toBe("SAFE_TYPE_MISMATCH");
      expect(directory.error.reason).toBe("TYPE_MISMATCH");
    }
    const fifo = c.safeFs.openFile(dir, "fifo" as never, "core-file");
    expect(fifo.ok).toBe(false);
    if (!fifo.ok) {
      expect(fifo.error.code).toBe("SAFE_TYPE_MISMATCH");
    }
    const badMode = c.safeFs.openFile(dir, "0644" as never, "core-file");
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) {
      expect(badMode.error.code).toBe("SAFE_PERMISSION_MISMATCH");
      expect(badMode.error.reason).toBe("PERMISSION_MISMATCH");
    }
    const coreFrom0400 = c.safeFs.openFile(dir, "0600" as never, "bogus" as never);
    expect(coreFrom0400.ok).toBe(false);
    if (!coreFrom0400.ok) expect(coreFrom0400.error.code).toBe("SAFE_INVALID_REQUEST");
    const missing = c.safeFs.openFile(dir, "missing" as never, "core-file");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("SAFE_NOT_FOUND");
  });

  test("nlink != 1 is rejected on open and verifyLinkCount (fault-injected; E2E blocked)", () => {
    const base = createTestSafeFsContext("file-hardlink");
    contexts.push(base);
    writeFileSync(join(base.rootPath, "f"), "abc", { mode: 0o600 });
    const real = base.adapter;
    const adapter = overrideAdapter(real, {
      fstat(fd) {
        const r = real.fstat(fd);
        if (r.ok && r.value.type === BIONIC_FLAGS.S_IFREG) {
          return {
            ok: true as const,
            value: Object.freeze({ ...r.value, nlink: 2 }),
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
    const dir = safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const open = safeFs.openFile(dir.value, "f" as never, "core-file");
    expect(open.ok).toBe(false);
    if (!open.ok) {
      expect(open.error.code).toBe("SAFE_HARDLINK_REJECTED");
      expect(open.error.reason).toBe("HARDLINK_REJECTED");
    }

    // Toggle nlink only after the open-time fstat succeeds.
    let regularStats = 0;
    const adapter2 = overrideAdapter(real, {
      fstat(fd) {
        const r = real.fstat(fd);
        if (r.ok && r.value.type === BIONIC_FLAGS.S_IFREG) {
          regularStats += 1;
          if (regularStats >= 2) {
            return {
              ok: true as const,
              value: Object.freeze({ ...r.value, nlink: 2 }),
            };
          }
        }
        return r;
      },
    });
    const safeFs2 = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      adapter2,
    );
    const root2 = safeFs2.openRoot(base.rootKey);
    if (!root2.ok) throw new Error("root2");
    const dir2 = safeFs2.openRootDirectory(root2.value);
    if (!dir2.ok) throw new Error("dir2");
    const open2 = safeFs2.openFile(dir2.value, "f" as never, "core-file");
    expect(open2.ok).toBe(true);
    if (open2.ok) {
      const link = safeFs2.verifyLinkCount(open2.value);
      expect(link.ok).toBe(false);
      if (!link.ok) {
        expect(link.error.code).toBe("SAFE_HARDLINK_REJECTED");
        expect(link.error.reason).toBe("HARDLINK_REJECTED");
      }
    }
  });

  test("chmod after open is observed by verifyFileIdentity and hash pre/post policy", () => {
    const c = ctx("file-chmod");
    writeFileSync(join(c.rootPath, "f"), "abc", { mode: 0o600 });
    const { dir } = openRootDir(c);
    const open = c.safeFs.openFile(dir, "f" as never, "core-file");
    if (!open.ok) throw new Error("open");
    chmodSync(join(c.rootPath, "f"), 0o644);
    const verify = c.safeFs.verifyFileIdentity(open.value, {
      dev: "1" as never,
      ino: "1" as never,
    });
    expect(verify.ok).toBe(false);
    if (!verify.ok) expect(verify.error.code).toBe("SAFE_PERMISSION_MISMATCH");
    const hash = c.safeFs.hashFile(open.value, { limits: { maxBytes: 16 } });
    expect(hash.ok).toBe(false);
    if (!hash.ok) expect(hash.error.code).toBe("SAFE_PERMISSION_MISMATCH");
  });
});

describe("Bounded hashFile/readFile semantics", () => {
  test("known-answer hash/read, limits, expected digest and owned bytes", () => {
    const c = ctx("hash-ok");
    writeFileSync(join(c.rootPath, "abc"), "abc", { mode: 0o600 });
    writeFileSync(join(c.rootPath, "empty"), "", { mode: 0o600 });
    writeFileSync(join(c.rootPath, "blob"), "abc", { mode: 0o400 });
    const { dir } = openRootDir(c);
    const open = (name: string, cls: "core-file" | "immutable-blob") => {
      const r = c.safeFs.openFile(dir, name as never, cls);
      if (!r.ok) throw new Error(`open ${name} ${r.error.code}`);
      return r.value;
    };

    const f = open("abc", "core-file");
    const h = c.safeFs.hashFile(f, {
      limits: { maxBytes: 3 },
      expected: { sha256: SHA_ABC as never, size: 3 },
    });
    expect(h.ok).toBe(true);
    if (h.ok) {
      expect(h.value.sha256).toBe(SHA_ABC);
      expect(h.value.size).toBe(3);
      expect(h.value.identity.size).toBe(3);
    }
    const wrongDigest = c.safeFs.hashFile(f, {
      limits: { maxBytes: 3 },
      expected: { sha256: SHA_EMPTY as never },
    });
    expect(wrongDigest.ok).toBe(false);
    if (!wrongDigest.ok) {
      expect(wrongDigest.error.code).toBe("SAFE_HASH_MISMATCH");
      expect(wrongDigest.error.reason).toBe("HASH_MISMATCH");
    }
    const wrongSize = c.safeFs.hashFile(f, {
      limits: { maxBytes: 3 },
      expected: { sha256: SHA_ABC as never, size: 2 },
    });
    expect(wrongSize.ok).toBe(false);
    if (!wrongSize.ok) expect(wrongSize.error.code).toBe("SAFE_HASH_MISMATCH");

    const r = c.safeFs.readFile(f, {
      limits: { maxBytes: 3 },
      expected: { sha256: SHA_ABC as never, size: 3 },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Array.from(r.value.bytes)).toEqual([97, 98, 99]);
      expect(r.value.digest.sha256).toBe(SHA_ABC);
      r.value.bytes[0] = 0;
      const again = c.safeFs.readFile(f, { limits: { maxBytes: 3 } });
      expect(again.ok).toBe(true);
      if (again.ok) expect(Array.from(again.value.bytes)).toEqual([97, 98, 99]);
    }

    const tooSmall = c.safeFs.hashFile(f, { limits: { maxBytes: 2 } });
    expect(tooSmall.ok).toBe(false);
    if (!tooSmall.ok) {
      expect(tooSmall.error.code).toBe("SAFE_SIZE_LIMIT");
      expect(tooSmall.error.reason).toBe("SIZE_LIMIT_EXCEEDED");
    }

    const empty = open("empty", "core-file");
    const eh = c.safeFs.hashFile(empty, { limits: { maxBytes: 0 } });
    expect(eh.ok).toBe(true);
    if (eh.ok) {
      expect(eh.value.sha256).toBe(SHA_EMPTY);
      expect(eh.value.size).toBe(0);
    }
    const er = c.safeFs.readFile(empty, { limits: { maxBytes: 0 } });
    expect(er.ok).toBe(true);
    if (er.ok) expect(er.value.bytes.byteLength).toBe(0);

    const blob = open("blob", "immutable-blob");
    const needExpected = c.safeFs.readFile(blob, { limits: { maxBytes: 8 } });
    expect(needExpected.ok).toBe(false);
    if (!needExpected.ok) {
      expect(needExpected.error.code).toBe("SAFE_INVALID_REQUEST");
      expect(needExpected.error.reason).toBe("INVALID_DIGEST");
    }
    const blobRead = c.safeFs.readFile(blob, {
      limits: { maxBytes: 8 },
      expected: { sha256: SHA_ABC as never },
    });
    expect(blobRead.ok).toBe(true);

    for (const options of [
      { limits: { maxBytes: -1 } },
      { limits: { maxBytes: 1.5 } },
      { limits: { maxBytes: NaN } },
      { limits: { maxBytes: 64 * 1024 * 1024 + 1 } },
      { limits: { maxBytes: "3" } },
      { limits: {} },
      { limits: { maxBytes: 3 }, expected: { sha256: "A".repeat(64) } },
      { limits: { maxBytes: 3 }, expected: { sha256: "a".repeat(64), size: -1 } },
      { limits: { maxBytes: 3 }, extra: true },
      null,
    ]) {
      const bad = c.safeFs.hashFile(f, options as never);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe("SAFE_INVALID_REQUEST");
    }
  });

  test("multi-chunk file and short-read/EINTR loops produce exact digest", () => {
    const base = createTestSafeFsContext("hash-chunks");
    contexts.push(base);
    const payload = Buffer.alloc(200_123);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    writeFileSync(join(base.rootPath, "big"), payload, { mode: 0o600 });
    const expected = sha256(payload);
    const real = base.adapter;
    let preadCalls = 0;
    const adapter = overrideAdapter(real, {
      pread(fd, buffer, offset) {
        preadCalls += 1;
        if (preadCalls === 1) {
          return { ok: false as const, errno: BIONIC_ERRNO.EINTR };
        }
        const size = Math.min(3, buffer.byteLength);
        const tmp = Buffer.alloc(size);
        const r = real.pread(fd, tmp, offset);
        if (!r.ok) return r;
        buffer.set(tmp.subarray(0, r.value));
        return { ok: true as const, value: r.value };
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
    const f = safeFs.openFile(dir.value, "big" as never, "core-file");
    if (!f.ok) throw new Error("open");
    const h = safeFs.hashFile(f.value, {
      limits: { maxBytes: payload.length },
      expected: { sha256: expected as never, size: payload.length },
    });
    expect(h.ok).toBe(true);
    if (h.ok) {
      expect(h.value.sha256).toBe(expected);
      expect(h.value.size).toBe(payload.length);
    }
    expect(preadCalls).toBeGreaterThan(3);
  });

  test("pread EIO returns SAFE_IO_ERROR and no verified bytes", () => {
    const base = createTestSafeFsContext("hash-eio");
    contexts.push(base);
    writeFileSync(join(base.rootPath, "f"), "abc", { mode: 0o600 });
    const real = base.adapter;
    const adapter = overrideAdapter(real, {
      pread() {
        return { ok: false as const, errno: BIONIC_ERRNO.EIO };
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
    const f = safeFs.openFile(dir.value, "f" as never, "core-file");
    if (!f.ok) throw new Error("open");
    const h = safeFs.hashFile(f.value, { limits: { maxBytes: 8 } });
    expect(h.ok).toBe(false);
    if (!h.ok) {
      expect(h.error.code).toBe("SAFE_IO_ERROR");
      expect(h.error.reason).toBe("IO_ERROR");
      expect(h.error.sideEffect).toBe("NONE");
    }
    const r = safeFs.readFile(f.value, { limits: { maxBytes: 8 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("SAFE_IO_ERROR");
  });

  test("same-size mutation during hash/read is detected without expected digest", () => {
    const base = createTestSafeFsContext("hash-mutate");
    contexts.push(base);
    const p = join(base.rootPath, "f");
    writeFileSync(p, "AAAAAA", { mode: 0o600 });
    const real = base.adapter;
    let mutated = false;
    const adapter = overrideAdapter(real, {
      pread(fd, buffer, offset) {
        const result = real.pread(fd, buffer, offset);
        if (!mutated && result.ok && result.value > 0) {
          mutated = true;
          const fdw = openSync(p, "r+");
          try {
            writeSync(fdw, Buffer.from("BBBBBB"), 0, 6, 0);
          } finally {
            closeSync(fdw);
          }
        }
        return result;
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
    const f = safeFs.openFile(dir.value, "f" as never, "core-file");
    if (!f.ok) throw new Error("open");
    const h = safeFs.hashFile(f.value, { limits: { maxBytes: 16 } });
    expect(h.ok).toBe(false);
    if (!h.ok) {
      expect(h.error.code).toBe("SAFE_IDENTITY_MISMATCH");
      expect(h.error.reason).toBe("IDENTITY_MISMATCH");
      expect(h.error.sideEffect).toBe("NONE");
    }
    writeFileSync(p, "AAAAAA", { mode: 0o600 });
    mutated = false;
    const r = safeFs.readFile(f.value, { limits: { maxBytes: 16 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("SAFE_IDENTITY_MISMATCH");
  });

  test("path replacement leaves opened fd unlinked and is rejected by nlink policy", () => {
    const c = ctx("file-replace");
    const p = join(c.rootPath, "f");
    writeFileSync(p, "abc", { mode: 0o600 });
    const { dir } = openRootDir(c);
    const f = c.safeFs.openFile(dir, "f" as never, "core-file");
    if (!f.ok) throw new Error("open");
    const replacement = join(c.rootPath, "new");
    writeFileSync(replacement, "zzz", { mode: 0o600 });
    renameSync(replacement, p);
    // The opened fd still refers to the old inode, now with nlink=0.
    // Policy must reject it and must never return bytes from the new path.
    const h = c.safeFs.hashFile(f.value, { limits: { maxBytes: 16 } });
    expect(h.ok).toBe(false);
    if (!h.ok) {
      expect(h.error.code).toBe("SAFE_HARDLINK_REJECTED");
      expect(h.error.reason).toBe("HARDLINK_REJECTED");
    }
    const r = c.safeFs.readFile(f.value, { limits: { maxBytes: 16 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("SAFE_HARDLINK_REJECTED");
    expect(Buffer.from(readFileSync(p)).toString()).toBe("zzz");
  });

  test("closed/foreign handles fail and malformed options do not leak canaries", () => {
    const a = ctx("file-handle-a");
    const b = ctx("file-handle-b");
    writeFileSync(join(a.rootPath, "f"), "abc", { mode: 0o600 });
    const { dir } = openRootDir(a);
    const f = a.safeFs.openFile(dir, "f" as never, "core-file");
    if (!f.ok) throw new Error("open");
    const foreign = b.safeFs.hashFile(f.value, { limits: { maxBytes: 8 } });
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.error.code).toBe("SAFE_HANDLE_INVALID");
    const wrong = a.safeFs.closeRoot(f.value as never);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error.code).toBe("SAFE_HANDLE_INVALID");
    const canary = "/data/canary-path-9911";
    const bad = a.safeFs.hashFile(f.value, {
      limits: { maxBytes: 8 },
      expected: { sha256: canary },
    } as never);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe("SAFE_INVALID_REQUEST");
      expect(JSON.stringify(bad.error)).not.toContain(canary);
      expect(bad.error.message).not.toContain("canary");
    }
    expect(a.safeFs.closeFile(f.value).ok).toBe(true);
    const closed = a.safeFs.hashFile(f.value, { limits: { maxBytes: 8 } });
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.code).toBe("SAFE_HANDLE_CLOSED");
  });
});
