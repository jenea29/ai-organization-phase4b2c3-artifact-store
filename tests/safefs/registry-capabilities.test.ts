import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CORE_ROOT_KEY,
  createSafeFs,
} from "../../implementation/storage/safefs";
import {
  createBunFfiAdapter,
} from "../../implementation/storage/safefs/platform-adapter";
import {
  createRootRegistry,
  type RootChainComponentSpec,
  type RootRegistration,
} from "../../implementation/storage/safefs/registry";
import { createSafeFsWithRegistry } from "../../implementation/storage/safefs/factory";
import type { RootKey } from "../../implementation/storage/safefs/types";
import {
  buildChainFromPath,
  cleanupContext,
  cleanupTestRoot,
  createTestSafeFsContext,
  makeTestRoot,
  openFdCount,
  overrideAdapter,
  type TestSafeFsContext,
} from "./helpers";

const contexts: TestSafeFsContext[] = [];
const roots: string[] = [];

afterEach(() => {
  while (contexts.length > 0) cleanupContext(contexts.pop()!);
  while (roots.length > 0) cleanupTestRoot(roots.pop()!);
});

function ctx(label: string): TestSafeFsContext {
  const c = createTestSafeFsContext(label);
  contexts.push(c);
  return c;
}

describe("SafeFs capabilities and production entrypoint", () => {
  test("capabilities report is sanitized, fresh, deep-frozen and diagnostic-only", () => {
    const safeFs = createSafeFs();
    const a = safeFs.capabilities();
    expect(a.schema).toBe("safe-fs-capabilities-v1");
    expect(a.platform.os).toBe("android");
    expect(a.platform.apiLevel).toBe(33);
    expect(a.platform.arch).toBe("arm64-v8a");
    expect(a.platform.uid).toBe(process.getuid());
    expect(a.adapter).toBe("bun-ffi");
    expect(a.syscalls.openat2).toBe("HARD_DISABLED_SIGSYS");
    expect(a.syscalls.mountIdDetection).toBe("UNAVAILABLE");
    expect(a.filesystem).toEqual({
      expectedType: "f2fs",
      expectedMagic: "0xf2f52010",
      expectedFsyncMode: "nobarrier",
      sharedFuseRejected: true,
    });
    expect(a.policy).toEqual({ readOnlyDiagnostic: true });
    for (const status of Object.values(a.requiredCapabilities)) {
      expect(status).toBe("CONFIRMED");
    }
    for (const status of Object.values(a.flags)) {
      expect(status).toBe("CONFIRMED");
    }
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.platform)).toBe(true);
    expect(Object.isFrozen(a.requiredCapabilities)).toBe(true);
    expect(Object.isFrozen(a.flags)).toBe(true);
    const json = JSON.stringify(a);
    expect(json).not.toContain("/data");
    expect(json).not.toContain("rootPath");
    expect(json).not.toContain("errno");
    expect(json).not.toContain("fd");

    const b = safeFs.capabilities();
    expect(b).not.toBe(a);
    expect(b.requiredCapabilities).not.toBe(a.requiredCapabilities);
    expect(() => {
      (a.requiredCapabilities as Record<string, string>).openat = "MISSING";
    }).toThrow();
    expect(safeFs.capabilities().requiredCapabilities.openat).toBe("CONFIRMED");
  });

  test("unknown root key is rejected before any filesystem lookup", () => {
    const safeFs = createSafeFs();
    expect(CORE_ROOT_KEY).toBe("core" as never);
    const res = safeFs.openRoot("not-registered" as RootKey);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("SAFE_ROOT_NOT_REGISTERED");
      expect(res.error.reason).toBe("ROOT_NOT_REGISTERED");
      expect(res.error.sideEffect).toBe("NONE");
    }
  });

  test("adapter direct child-relative ABI probe still matches Gate 0", () => {
    const c = ctx("adapter");
    const adapter = createBunFfiAdapter();
    const open = adapter.openat(
      -100,
      c.rootPath,
      0x0 | 0x4000 | 0x8000 | 0x80000,
      0,
    );
    expect(open.ok).toBe(true);
    if (!open.ok) return;
    const fd = open.value;
    const stat = adapter.fstat(fd);
    expect(stat.ok).toBe(true);
    if (stat.ok) {
      expect(stat.value.type).toBe(0x4000);
      expect(stat.value.uid).toBe(process.getuid());
      expect(stat.value.mode & 0o7777).toBe(0o700);
    }
    const fs = adapter.fstatfs(fd);
    expect(fs.ok).toBe(true);
    if (fs.ok) expect(fs.value.magicHex).toBe("0xf2f52010");
    const cl = adapter.fcntl(fd, 1, 0);
    expect(cl.ok && cl.value === 1).toBe(true);
    const closed = adapter.close(fd);
    expect(closed.ok).toBe(true);
  });
});

describe("Registered root open and identity", () => {
  test("openRoot returns an opaque handle and frozen root identity", () => {
    const c = ctx("root-ok");
    const before = openFdCount();
    const opened = c.safeFs.openRoot(c.rootKey);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const handle = opened.value;
    expect(Object.keys(handle as object)).toEqual([]);
    expect(JSON.stringify(handle)).toBe("{}");
    const ident = c.safeFs.rootIdentity(handle);
    expect(ident.ok).toBe(true);
    if (!ident.ok) return;
    const snap = ident.value;
    expect(snap.rootKey).toBe(c.rootKey);
    expect(snap.fsMagic).toBe("0xf2f52010");
    expect(snap.chain.length).toBe(c.registration.components.length);
    const last = snap.chain[snap.chain.length - 1]!;
    expect(snap.terminal).toEqual(last);
    const lst = lstatSync(c.rootPath);
    expect(last.dev).toBe(String(lst.dev));
    expect(last.ino).toBe(String(lst.ino));
    expect(last.uid).toBe(lst.uid);
    expect(last.gid).toBe(lst.gid);
    expect(last.mode).toBe(0o700);
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.chain)).toBe(true);
    expect(Object.isFrozen(snap.chain[0])).toBe(true);

    expect(() => {
      (snap.chain as unknown[]).push({});
    }).toThrow();
    const again = c.safeFs.rootIdentity(handle);
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.value).not.toBe(snap);
      expect(again.value.chain).not.toBe(snap.chain);
    }

    const rootDir = c.safeFs.openRootDirectory(handle);
    expect(rootDir.ok).toBe(true);
    if (rootDir.ok) {
      const c1 = c.safeFs.closeDirectory(rootDir.value);
      expect(c1.ok).toBe(true);
      const c2 = c.safeFs.closeDirectory(rootDir.value);
      expect(c2.ok).toBe(true);
      const afterClose = c.safeFs.closeDirectory(rootDir.value);
      expect(afterClose.ok).toBe(true);
      expect(Object.keys(rootDir.value as object)).toEqual([]);
    }
    expect(c.safeFs.closeRoot(handle).ok).toBe(true);
    expect(c.safeFs.closeRoot(handle).ok).toBe(true);
    const closedIdent = c.safeFs.rootIdentity(handle);
    expect(closedIdent.ok).toBe(false);
    if (!closedIdent.ok) {
      expect(closedIdent.error.code).toBe("SAFE_HANDLE_CLOSED");
      expect(closedIdent.error.reason).toBe("HANDLE_CLOSED");
    }
    const closedDir = c.safeFs.openRootDirectory(handle);
    expect(closedDir.ok).toBe(false);
    if (!closedDir.ok) expect(closedDir.error.code).toBe("SAFE_HANDLE_CLOSED");
    expect(openFdCount()).toBe(before);
  });

  test("foreign and forged handles fail before syscalls", () => {
    const a = ctx("foreign-a");
    const b = ctx("foreign-b");
    const ro = a.safeFs.openRoot(a.rootKey);
    expect(ro.ok).toBe(true);
    if (!ro.ok) return;
    const foreign = b.safeFs.rootIdentity(ro.value);
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) {
      expect(foreign.error.code).toBe("SAFE_HANDLE_INVALID");
      expect(foreign.error.reason).toBe("HANDLE_INVALID");
    }
    const forged = a.safeFs.rootIdentity({} as never);
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.error.code).toBe("SAFE_HANDLE_INVALID");
    const wrongKind = a.safeFs.closeDirectory(ro.value as never);
    expect(wrongKind.ok).toBe(false);
    if (!wrongKind.ok) expect(wrongKind.error.code).toBe("SAFE_HANDLE_INVALID");
  });

  test("missing root returns typed ROOT_NOT_FOUND without creating it", () => {
    const c = ctx("root-missing-parent");
    const missingPath = join(c.rootPath, "not-created");
    const key = "test-missing-root" as RootKey;
    const base = buildChainFromPath(c.rootPath);
    const components: RootChainComponentSpec[] = [
      ...base,
      {
        name: "not-created",
        expectedUid: process.getuid(),
        expectedGid: process.getgid(),
        expectedMode: 0o700,
        expectedType: "directory",
      },
    ];
    const reg: RootRegistration = { key, components };
    const safeFs = createSafeFsWithRegistry(
      createRootRegistry([reg]),
      createBunFfiAdapter(),
    );
    const before = openFdCount();
    const r = safeFs.openRoot(key);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("SAFE_ROOT_NOT_FOUND");
      expect(r.error.reason).toBe("ROOT_NOT_FOUND");
      expect(r.error.sideEffect).toBe("NONE");
    }
    expect(existsSync(missingPath)).toBe(false);
    expect(openFdCount()).toBe(before);
  });

  test("root owner, mode, type and symlink policy mismatches fail closed", () => {
    const c = ctx("root-policy");
    const base = buildChainFromPath(c.rootPath);
    const uid = process.getuid();
    const gid = process.getgid();
    const adapter = createBunFfiAdapter();

    const check = (
      key: string,
      components: readonly RootChainComponentSpec[],
      code: string,
      reason: string,
    ) => {
      const safeFs = createSafeFsWithRegistry(
        createRootRegistry([{ key: key as RootKey, components }]),
        adapter,
      );
      const before = openFdCount();
      const r = safeFs.openRoot(key as RootKey);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(code as never);
        expect(r.error.reason).toBe(reason as never);
        expect(r.error.sideEffect).toBe("NONE");
      }
      expect(openFdCount()).toBe(before);
    };

    const wrongMode = base.map((cpt, i) =>
      i === base.length - 1 ? { ...cpt, expectedMode: 0o755 } : cpt,
    );
    check("test-wrong-mode", wrongMode, "SAFE_ROOT_POLICY_MISMATCH", "ROOT_MODE_MISMATCH");

    const wrongOwner = base.map((cpt, i) =>
      i === base.length - 1 ? { ...cpt, expectedUid: uid + 1 } : cpt,
    );
    check("test-wrong-owner", wrongOwner, "SAFE_ROOT_POLICY_MISMATCH", "ROOT_OWNER_MISMATCH");

    const filePath = join(c.rootPath, "plain-file");
    writeFileSync(filePath, "x", { mode: 0o600 });
    const fileChain = buildChainFromPath(c.rootPath);
    const fileReg = createRootRegistry([
      {
        key: "test-file-root" as RootKey,
        components: [
          ...fileChain,
          {
            name: "plain-file",
            expectedUid: uid,
            expectedGid: gid,
            expectedMode: 0o600,
            expectedType: "directory",
          },
        ],
      },
    ]);
    const fileSafeFs = createSafeFsWithRegistry(fileReg, adapter);
    const fileRes = fileSafeFs.openRoot("test-file-root" as RootKey);
    expect(fileRes.ok).toBe(false);
    if (!fileRes.ok) {
      expect(fileRes.error.code).toBe("SAFE_ROOT_POLICY_MISMATCH");
      expect(fileRes.error.reason).toBe("ROOT_TYPE_MISMATCH");
    }

    const realTarget = join(c.rootPath, "real-target");
    mkdirSync(realTarget, { mode: 0o700 });
    const linkPath = join(c.rootPath, "link-target");
    symlinkSync(realTarget, linkPath);
    const preLink = buildChainFromPath(c.rootPath);
    const linkReg = createRootRegistry([
      {
        key: "test-symlink-root" as RootKey,
        components: [
          ...preLink,
          {
            name: "link-target",
            expectedUid: uid,
            expectedGid: gid,
            expectedMode: 0o700,
            expectedType: "directory",
          },
        ],
      },
    ]);
    const linkSafeFs = createSafeFsWithRegistry(linkReg, adapter);
    const linkRes = linkSafeFs.openRoot("test-symlink-root" as RootKey);
    expect(linkRes.ok).toBe(false);
    if (!linkRes.ok) {
      expect(linkRes.error.code).toBe("SAFE_ROOT_POLICY_MISMATCH");
      expect(linkRes.error.reason).toBe("ROOT_TYPE_MISMATCH");
    }
  });

  test("FUSE/other filesystem policy is rejected and missing capabilities fail closed", () => {
    const c = ctx("root-fs-cap");
    const real = c.adapter;
    const fuseAdapter = overrideAdapter(real, {
      fstatfs: () =>
        Object.freeze({ ok: true as const, value: { magicHex: "0x65735546" } }),
    });
    const fuseSafeFs = createSafeFsWithRegistry(
      createRootRegistry([c.registration]),
      fuseAdapter,
    );
    const fuseRes = fuseSafeFs.openRoot(c.rootKey);
    expect(fuseRes.ok).toBe(false);
    if (!fuseRes.ok) {
      expect(fuseRes.error.code).toBe("SAFE_UNSAFE_FS_TYPE");
      expect(fuseRes.error.reason).toBe("ROOT_FS_TYPE_MISMATCH");
      expect(fuseRes.error.sideEffect).toBe("NONE");
    }

    const missingCapAdapter = overrideAdapter(real, {
      requiredCapabilities: Object.freeze({
        ...real.requiredCapabilities,
        openat: "MISSING" as const,
      }),
    });
    const missingSafeFs = createSafeFsWithRegistry(
      createRootRegistry([c.registration]),
      missingCapAdapter,
    );
    const before = openFdCount();
    const missingRes = missingSafeFs.openRoot(c.rootKey);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error.code).toBe("SAFE_UNSUPPORTED_PLATFORM");
      expect(missingRes.error.reason).toBe("CAPABILITY_MISSING");
      expect(missingRes.error.sideEffect).toBe("NONE");
    }
    expect(openFdCount()).toBe(before);

    const unverifiedAdapter = overrideAdapter(real, {
      flags: Object.freeze({
        ...real.flags,
        oNofollow: "NOT_VERIFIED" as const,
      }),
    });
    const unverifiedSafeFs = createSafeFsWithRegistry(
      createRootRegistry([c.registration]),
      unverifiedAdapter,
    );
    const unverifiedRes = unverifiedSafeFs.openRoot(c.rootKey);
    expect(unverifiedRes.ok).toBe(false);
    if (!unverifiedRes.ok) {
      expect(unverifiedRes.error.code).toBe("SAFE_UNSUPPORTED_PLATFORM");
      expect(unverifiedRes.error.reason).toBe("CAPABILITY_UNVERIFIED");
    }
  });
});
