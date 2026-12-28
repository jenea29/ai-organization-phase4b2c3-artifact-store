import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BIONIC_ERRNO,
  BIONIC_FLAGS,
} from "../../implementation/storage/safefs/platform-adapter";
import {
  cleanupContext,
  createTestSafeFsContext,
  openFdCount,
  overrideAdapter,
  type TestSafeFsContext,
} from "./helpers";
import { createRootRegistry } from "../../implementation/storage/safefs/registry";
import { createSafeFsWithRegistry } from "../../implementation/storage/safefs/factory";
import type { DirectoryHandle } from "../../implementation/storage/safefs/types";

const contexts: TestSafeFsContext[] = [];

afterEach(() => {
  while (contexts.length > 0) cleanupContext(contexts.pop()!);
});

function ctx(label: string): TestSafeFsContext {
  const c = createTestSafeFsContext(label);
  contexts.push(c);
  return c;
}

function openRootAndDir(c: TestSafeFsContext): {
  root: Parameters<TestSafeFsContext["safeFs"]["openRootDirectory"]>[0];
  dir: DirectoryHandle;
} {
  const rootRes = c.safeFs.openRoot(c.rootKey);
  if (!rootRes.ok) throw new Error("openRoot failed");
  const dirRes = c.safeFs.openRootDirectory(rootRes.value);
  if (!dirRes.ok) throw new Error("openRootDirectory failed");
  return { root: rootRes.value, dir: dirRes.value };
}

describe("Relative directory traversal and directory handles", () => {
  test("openDirectory walks validated segments and exports frozen stable identity", () => {
    const c = ctx("dir-open");
    mkdirSync(join(c.rootPath, "a"), { mode: 0o700 });
    mkdirSync(join(c.rootPath, "a", "b"), { mode: 0o700 });
    const root = c.safeFs.openRoot(c.rootKey);
    expect(root.ok).toBe(true);
    if (!root.ok) return;

    const before = openFdCount();
    const opened = c.safeFs.openDirectory(root.value, ["a", "b"] as never);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const dir = opened.value;
    expect(Object.keys(dir as object)).toEqual([]);

    const ident = c.safeFs.directoryIdentity(dir);
    expect(ident.ok).toBe(true);
    if (!ident.ok) return;
    const st = lstatSync(join(c.rootPath, "a", "b"));
    expect(ident.value).toMatchObject({
      kind: "directory",
      type: "directory",
      dev: String(st.dev),
      ino: String(st.ino),
      uid: st.uid,
      gid: st.gid,
      mode: 0o700,
    });
    expect(Object.isFrozen(ident.value)).toBe(true);
    expect(() => {
      (ident.value as { mode: number }).mode = 0;
    }).toThrow();
    const again = c.safeFs.directoryIdentity(dir);
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.value).not.toBe(ident.value);

    const verify = c.safeFs.verifyDirectoryIdentity(dir, {
      dev: ident.value.dev,
      ino: ident.value.ino,
      uid: ident.value.uid,
      gid: ident.value.gid,
      mode: ident.value.mode,
    });
    expect(verify.ok).toBe(true);
    if (verify.ok) expect(verify.value).toEqual(ident.value);

    const mismatch = c.safeFs.verifyDirectoryIdentity(dir, {
      dev: ident.value.dev,
      ino: String(BigInt(ident.value.ino) + 1n) as never,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(mismatch.error.reason).toBe("TARGET_CHANGED");
    }

    expect(c.safeFs.closeDirectory(dir).ok).toBe(true);
    expect(openFdCount()).toBe(before);
    const closed = c.safeFs.directoryIdentity(dir);
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.code).toBe("SAFE_HANDLE_CLOSED");
  });

  test("stable identity ignores volatile directory changes and supports validation", () => {
    const c = ctx("dir-volatile");
    mkdirSync(join(c.rootPath, "volatile"), { mode: 0o700 });
    const root = c.safeFs.openRoot(c.rootKey);
    if (!root.ok) throw new Error("root");
    const dirRes = c.safeFs.openDirectory(root.value, ["volatile"] as never);
    expect(dirRes.ok).toBe(true);
    if (!dirRes.ok) return;
    const before = c.safeFs.directoryIdentity(dirRes.value);
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    writeFileSync(join(c.rootPath, "volatile", "unrelated"), "x", { mode: 0o600 });
    const after = c.safeFs.directoryIdentity(dirRes.value);
    expect(after.ok).toBe(true);
    if (after.ok) expect(after.value).toEqual(before.value);
    const verify = c.safeFs.verifyDirectoryIdentity(dirRes.value, {
      dev: before.value.dev,
      ino: before.value.ino,
    });
    expect(verify.ok).toBe(true);
  });

  test("openDirectory rejects traversal syntax before syscall and symlink/missing/type/mode", () => {
    const c = ctx("dir-errors");
    mkdirSync(join(c.rootPath, "a"), { mode: 0o700 });
    mkdirSync(join(c.rootPath, "a", "real"), { mode: 0o700 });
    const outside = ctx("dir-outside");
    mkdirSync(join(outside.rootPath, "outside"), { mode: 0o700 });
    symlinkSync(
      join(outside.rootPath, "outside"),
      join(c.rootPath, "a", "link"),
    );
    writeFileSync(join(c.rootPath, "a", "file"), "x", { mode: 0o600 });
    mkdirSync(join(c.rootPath, "wrong-mode"), { mode: 0o700 });
    chmodSync(join(c.rootPath, "wrong-mode"), 0o755);

    const root = c.safeFs.openRoot(c.rootKey);
    if (!root.ok) throw new Error("root");

    for (const bad of ["../a", "/a", [".."], ["."], "a/b", [], [1]]) {
      const r = c.safeFs.openDirectory(root.value, bad as never);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe("SAFE_PATH_REJECTED");
        expect(r.error.sideEffect).toBe("NONE");
      }
    }

    const symlink = c.safeFs.openDirectory(root.value, ["a", "link"] as never);
    expect(symlink.ok).toBe(false);
    if (!symlink.ok) {
      expect(symlink.error.code).toBe("SAFE_SYMLINK_REJECTED");
      expect(symlink.error.reason).toBe("SYMLINK_REJECTED");
      expect(symlink.error.sideEffect).toBe("NONE");
    }

    const missing = c.safeFs.openDirectory(root.value, ["a", "missing"] as never);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("SAFE_NOT_FOUND");
      expect(missing.error.reason).toBe("NOT_FOUND");
    }

    const type = c.safeFs.openDirectory(root.value, ["a", "file"] as never);
    expect(type.ok).toBe(false);
    if (!type.ok) {
      expect(type.error.code).toBe("SAFE_TYPE_MISMATCH");
      expect(type.error.reason).toBe("TYPE_MISMATCH");
    }

    const mode = c.safeFs.openDirectory(root.value, ["wrong-mode"] as never);
    expect(mode.ok).toBe(false);
    if (!mode.ok) {
      expect(mode.error.code).toBe("SAFE_PERMISSION_MISMATCH");
      expect(mode.error.reason).toBe("PERMISSION_MISMATCH");
    }
  });

  test("directory handle remains valid after RootHandle close and revalidates chain", () => {
    const c = ctx("dir-independent");
    mkdirSync(join(c.rootPath, "d"), { mode: 0o700 });
    const root = c.safeFs.openRoot(c.rootKey);
    if (!root.ok) throw new Error("root");
    const opened = c.safeFs.openDirectory(root.value, ["d"] as never);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(c.safeFs.closeRoot(root.value).ok).toBe(true);
    const ident = c.safeFs.directoryIdentity(opened.value);
    expect(ident.ok).toBe(true);
    if (ident.ok) {
      const verify = c.safeFs.verifyDirectoryIdentity(opened.value, {
        dev: ident.value.dev,
        ino: ident.value.ino,
      });
      expect(verify.ok).toBe(true);
    }

    renameSync(join(c.rootPath, "d"), join(c.rootPath, "moved"));
    const verifyAfterMove = c.safeFs.verifyDirectoryIdentity(opened.value, {
      dev: ident.ok ? ident.value.dev : ("0" as never),
      ino: ident.ok ? ident.value.ino : ("0" as never),
    });
    expect(verifyAfterMove.ok).toBe(false);
    if (!verifyAfterMove.ok) {
      expect(verifyAfterMove.error.code).toBe("SAFE_TARGET_CHANGED");
      expect(verifyAfterMove.error.sideEffect).toBe("NONE");
    }
    const fsyncAfterMove = c.safeFs.fsyncDirectory(opened.value);
    expect(fsyncAfterMove.ok).toBe(false);
    if (!fsyncAfterMove.ok) {
      expect(fsyncAfterMove.error.code).toBe("SAFE_TARGET_CHANGED");
    }
  });

  test("verifyDirectoryIdentity rejects malformed expectations without syscall", () => {
    const c = ctx("dir-expect");
    mkdirSync(join(c.rootPath, "d"), { mode: 0o700 });
    const root = c.safeFs.openRoot(c.rootKey);
    if (!root.ok) throw new Error("root");
    const d = c.safeFs.openDirectory(root.value, ["d"] as never);
    if (!d.ok) throw new Error("dir");
    for (const bad of [
      null,
      {},
      { dev: "01", ino: "1" },
      { dev: "1", ino: "1", extra: true },
      { dev: "1", ino: "1", mode: 0o10000 },
      { dev: "1", ino: "1", uid: -1 },
    ]) {
      const r = c.safeFs.verifyDirectoryIdentity(d.value, bad as never);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("SAFE_INVALID_REQUEST");
    }
  });
});

describe("createDirectory and fsyncDirectory", () => {
  test("createDirectory creates exact 0700 exclusive directory and verifies post-state", () => {
    const c = ctx("mkdir-ok");
    const { root, dir } = openRootAndDir(c);
    const created = c.safeFs.createDirectory(dir, "child" as never);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const st = lstatSync(join(c.rootPath, "child"));
    expect(st.isDirectory()).toBe(true);
    expect(st.uid).toBe(process.getuid());
    expect(st.gid).toBe(process.getgid());
    expect(st.mode & 0o7777).toBe(0o700);
    const ident = c.safeFs.directoryIdentity(created.value);
    expect(ident.ok).toBe(true);
    if (ident.ok) {
      expect(ident.value.ino).toBe(String(st.ino));
      const verify = c.safeFs.verifyDirectoryIdentity(created.value, {
        dev: ident.value.dev,
        ino: ident.value.ino,
      });
      expect(verify.ok).toBe(true);
    }

    const nested = c.safeFs.createDirectory(created.value, "nested" as never);
    expect(nested.ok).toBe(true);
    if (nested.ok) {
      const nestedPath = join(c.rootPath, "child", "nested");
      expect(existsSync(nestedPath)).toBe(true);
      expect(lstatSync(nestedPath).mode & 0o7777).toBe(0o700);
    }

    const collision = c.safeFs.createDirectory(dir, "child" as never);
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.error.code).toBe("SAFE_ALREADY_EXISTS");
      expect(collision.error.reason).toBe("ALREADY_EXISTS");
      expect(collision.error.sideEffect).toBe("NONE");
    }
    expect(lstatSync(join(c.rootPath, "child")).ino).toBe(st.ino);
    expect(c.safeFs.closeDirectory(created.value).ok).toBe(true);
    expect(c.safeFs.closeRoot(root).ok).toBe(true);
  });

  test("createDirectory rejects unsafe names and symlink collision without overwrite", () => {
    const c = ctx("mkdir-symlink");
    const outside = ctx("mkdir-symlink-out");
    const { dir } = openRootAndDir(c);
    for (const bad of ["../x", "/x", "a/b", ".hidden", "", 12]) {
      const r = c.safeFs.createDirectory(dir, bad as never);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("SAFE_PATH_REJECTED");
    }
    const target = join(c.rootPath, "target");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync("target", join(c.rootPath, "sym"));
    const collision = c.safeFs.createDirectory(dir, "sym" as never);
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.error.code).toBe("SAFE_ALREADY_EXISTS");
      expect(collision.error.sideEffect).toBe("NONE");
    }
    expect(lstatSync(join(c.rootPath, "sym")).isSymbolicLink()).toBe(true);
    expect(lstatSync(target).isDirectory()).toBe(true);
    void outside;
  });

  test("createDirectory umask stripping owner bits reports APPLIED and leaves evidence", () => {
    const c = ctx("mkdir-umask");
    const { dir } = openRootAndDir(c);
    const oldMask = process.umask(0o777);
    let res: ReturnType<TestSafeFsContext["safeFs"]["createDirectory"]>;
    try {
      res = c.safeFs.createDirectory(dir, "stripped" as never);
    } finally {
      process.umask(oldMask);
    }
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.sideEffect).toBe("APPLIED");
      expect(["SAFE_PERMISSION_DENIED", "SAFE_PERMISSION_MISMATCH"]).toContain(
        res.error.code,
      );
    }
    const p = join(c.rootPath, "stripped");
    expect(existsSync(p)).toBe(true);
    chmodSync(p, 0o700);
  });

  test("ambiguous mkdirat errno is UNKNOWN mutation uncertainty with no retry", () => {
    const base = createTestSafeFsContext("mkdir-ambig");
    contexts.push(base);
    mkdirSync(join(base.rootPath, "future"), { mode: 0o700 });
    let calls = 0;
    const adapter = overrideAdapter(base.adapter, {
      mkdirat(dirfd, name, mode) {
        calls += 1;
        return {
          ok: false as const,
          errno:
            calls === 1 ? BIONIC_ERRNO.ENOSPC : BIONIC_ERRNO.EIO,
        };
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
    const r = safeFs.createDirectory(dir.value, "new" as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_MUTATION_UNCERTAIN");
      expect(r.error.reason).toBe("MUTATION_UNCERTAIN");
      expect(r.error.sideEffect).toBe("UNKNOWN");
    }
    expect(calls).toBe(1);
    expect(existsSync(join(base.rootPath, "new"))).toBe(false);
  });

  test("post-mkdir verification failure is APPLIED and never unlinks the directory", () => {
    const base = createTestSafeFsContext("mkdir-postfail");
    contexts.push(base);
    let created = false;
    const real = base.adapter;
    const adapter = overrideAdapter(real, {
      mkdirat(dirfd, name, mode) {
        const r = real.mkdirat(dirfd, name, mode);
        if (r.ok) created = true;
        return r;
      },
      fstat(fd) {
        const r = real.fstat(fd);
        // First fstat after successful mkdir targets the new child; alter its
        // reported mode once to exercise post-mkdir verification failure.
        if (created && r.ok && (r.value.mode & 0o7777) === 0o700) {
          created = false;
          return {
            ok: true as const,
            value: Object.freeze({ ...r.value, mode: 0o755 }),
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
    const r = safeFs.createDirectory(dir.value, "modefail" as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.sideEffect).toBe("APPLIED");
      expect(r.error.code).toBe("SAFE_PERMISSION_MISMATCH");
    }
    expect(existsSync(join(base.rootPath, "modefail"))).toBe(true);
    expect(lstatSync(join(base.rootPath, "modefail")).mode & 0o7777).toBe(0o700);
  });

  test("fsyncDirectory maps success, EIO, and ENOSPC without durability claim", () => {
    const base = createTestSafeFsContext("fsync-dir");
    contexts.push(base);
    const root = base.safeFs.openRoot(base.rootKey);
    if (!root.ok) throw new Error("root");
    const dir = base.safeFs.openRootDirectory(root.value);
    if (!dir.ok) throw new Error("dir");
    const ok = base.safeFs.fsyncDirectory(dir.value);
    expect(ok).toEqual({ ok: true, value: { fsyncOk: true } });

    const eio = createSafeFsWithRegistry(
      createRootRegistry([base.registration]),
      overrideAdapter(base.adapter, {
        fsync() {
          return { ok: false as const, errno: BIONIC_ERRNO.EIO };
        },
      }),
    );
    const root2 = eio.openRoot(base.rootKey);
    if (!root2.ok) throw new Error("root2");
    const dir2 = eio.openRootDirectory(root2.value);
    if (!dir2.ok) throw new Error("dir2");
    const r2 = eio.fsyncDirectory(dir2.value);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.code).toBe("SAFE_FSYNC_FAILED");
      expect(r2.error.reason).toBe("FSYNC_FAILED");
      expect(r2.error.sideEffect).toBe("NONE");
    }

    for (const errno of [BIONIC_ERRNO.ENOSPC, BIONIC_ERRNO.EDQUOT]) {
      const full = createSafeFsWithRegistry(
        createRootRegistry([base.registration]),
        overrideAdapter(base.adapter, {
          fsync() {
            return { ok: false as const, errno };
          },
        }),
      );
      const root3 = full.openRoot(base.rootKey);
      if (!root3.ok) throw new Error("root3");
      const dir3 = full.openRootDirectory(root3.value);
      if (!dir3.ok) throw new Error("dir3");
      const r3 = full.fsyncDirectory(dir3.value);
      expect(r3.ok).toBe(false);
      if (!r3.ok) {
        expect(r3.error.code).toBe("SAFE_STORAGE_FULL");
        expect(r3.error.reason).toBe("STORAGE_FULL");
        expect(r3.error.sideEffect).toBe("NONE");
      }
    }
  });
});
