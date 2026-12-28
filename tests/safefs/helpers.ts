import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  createBunFfiAdapter,
  type PlatformAdapter,
} from "../../implementation/storage/safefs/platform-adapter";
import {
  createRootRegistry,
  type RootChainComponentSpec,
  type RootRegistration,
} from "../../implementation/storage/safefs/registry";
import { createSafeFsWithRegistry } from "../../implementation/storage/safefs/factory";
import type { RootKey } from "../../implementation/storage/safefs/types";

export const WORKSPACE_ROOT = resolve(import.meta.dir, "../..");
export const TEST_TMP_ROOT = join(WORKSPACE_ROOT, "tmp");

export function ensureTestTmp(): void {
  if (!existsSync(TEST_TMP_ROOT)) {
    mkdirSync(TEST_TMP_ROOT, { mode: 0o700 });
  }
  const st = lstatSync(TEST_TMP_ROOT);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error("test tmp root is not a real directory");
  }
  if (st.uid !== process.getuid()) throw new Error("test tmp owner mismatch");
  if ((st.mode & 0o077) !== 0) chmodSync(TEST_TMP_ROOT, 0o700);
}

let rootCounter = 0;

export function makeTestRoot(label: string): string {
  ensureTestTmp();
  rootCounter += 1;
  const prefix = `safefs-${label}-${process.pid}-${rootCounter}-`;
  const root = mkdtempSync(join(TEST_TMP_ROOT, prefix));
  chmodSync(root, 0o700);
  const st = lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error("test root is not a real directory");
  }
  if (!resolve(root).startsWith(TEST_TMP_ROOT + sep)) {
    throw new Error("test root containment failure");
  }
  return root;
}

export function cleanupTestRoot(root: string): void {
  const resolved = resolve(root);
  if (!resolved.startsWith(TEST_TMP_ROOT + sep)) {
    throw new Error("refusing to clean outside test tmp root");
  }
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error("test cleanup target is not a real directory");
    }
    rmSync(resolved, { recursive: true, force: false });
  }
}

export function buildChainFromPath(
  rootPath: string,
): readonly RootChainComponentSpec[] {
  const resolved = resolve(rootPath);
  if (!resolved.startsWith("/")) throw new Error("absolute path required");
  const parts = resolved.split("/").filter((part) => part.length > 0);
  const specs: RootChainComponentSpec[] = [];
  const rootStat = lstatSync("/");
  specs.push({
    name: null,
    expectedUid: rootStat.uid,
    expectedGid: rootStat.gid,
    expectedMode: rootStat.mode & 0o7777,
    expectedType: "directory",
  });
  let cur = "/";
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`fixture chain component is not a real directory: ${cur}`);
    }
    specs.push({
      name: part,
      expectedUid: st.uid,
      expectedGid: st.gid,
      expectedMode: st.mode & 0o7777,
      expectedType: "directory",
    });
  }
  return Object.freeze(specs);
}

export function makeTestRegistration(
  rootPath: string,
  key?: RootKey,
): RootRegistration {
  const rootKey =
    key ??
    (`test-root-${process.pid}-${++rootCounter}-${Date.now()}` as RootKey);
  return {
    key: rootKey,
    components: buildChainFromPath(rootPath),
  };
}

export interface TestSafeFsContext {
  readonly rootPath: string;
  readonly rootKey: RootKey;
  readonly registration: RootRegistration;
  readonly adapter: PlatformAdapter;
  readonly safeFs: ReturnType<typeof createSafeFsWithRegistry>;
}

export function createTestSafeFsContext(
  label: string,
  adapter?: PlatformAdapter,
): TestSafeFsContext {
  const rootPath = makeTestRoot(label);
  const registration = makeTestRegistration(rootPath);
  const realAdapter = adapter ?? createBunFfiAdapter();
  const registry = createRootRegistry([registration]);
  const safeFs = createSafeFsWithRegistry(registry, realAdapter);
  return {
    rootPath,
    rootKey: registration.key,
    registration,
    adapter: realAdapter,
    safeFs,
  };
}

export function cleanupContext(ctx: TestSafeFsContext): void {
  cleanupTestRoot(ctx.rootPath);
}

export function overrideAdapter(
  base: PlatformAdapter,
  overrides: Partial<PlatformAdapter>,
): PlatformAdapter {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return (overrides as Record<PropertyKey, unknown>)[prop];
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, prop) {
      return prop in overrides || prop in target;
    },
  });
}

export function openFdCount(): number {
  return readdirSync("/proc/self/fd").length;
}

export function withTempCwd<T>(fn: (dir: string) => T): T {
  const dir = makeTestRoot("cwd");
  try {
    return fn(dir);
  } finally {
    cleanupTestRoot(dir);
  }
}
