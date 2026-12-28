import type { SafeFsResult } from "./errors";
import { fail, ok } from "./errors";
import type { NativeStat } from "./platform-adapter";
import { BIONIC_FLAGS } from "./platform-adapter";
import type {
  FileIdentitySnapshot,
  FsUint64,
  RootIdentitySnapshot,
  StableDirectoryIdentity,
} from "./types";
import { readOwnData } from "./validation";

const UINT64_MAX = (1n << 64n) - 1n;
const CANONICAL_UINT64_RE = /^(0|[1-9][0-9]*)$/;

export function isCanonicalUint64(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_UINT64_RE.test(value)) {
    return false;
  }
  try {
    const n = BigInt(value);
    return n >= 0n && n <= UINT64_MAX;
  } catch {
    return false;
  }
}

export function isSafeIntegerInRange(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function freezeStableDirectoryIdentity(
  id: StableDirectoryIdentity,
): StableDirectoryIdentity {
  return Object.freeze({
    kind: "directory" as const,
    type: "directory" as const,
    dev: id.dev,
    ino: id.ino,
    uid: id.uid,
    gid: id.gid,
    mode: id.mode,
  });
}

export function copyStableDirectoryIdentity(
  id: StableDirectoryIdentity,
): StableDirectoryIdentity {
  return freezeStableDirectoryIdentity(id);
}

export function copyFileIdentity(
  id: FileIdentitySnapshot,
): FileIdentitySnapshot {
  return Object.freeze({
    kind: "file" as const,
    type: "regular" as const,
    dev: id.dev,
    ino: id.ino,
    uid: id.uid,
    gid: id.gid,
    mode: id.mode,
    nlink: id.nlink,
    size: id.size,
    mtimeNs: id.mtimeNs,
    ctimeNs: id.ctimeNs,
  });
}

export function copyRootIdentity(
  snapshot: RootIdentitySnapshot,
): RootIdentitySnapshot {
  const chain = Object.freeze(
    snapshot.chain.map((item) => copyStableDirectoryIdentity(item)),
  );
  return Object.freeze({
    rootKey: snapshot.rootKey,
    fsMagic: "0xf2f52010" as const,
    chain,
    terminal: copyStableDirectoryIdentity(snapshot.terminal),
  });
}

export function sameStableDirectory(
  a: StableDirectoryIdentity,
  b: StableDirectoryIdentity,
): boolean {
  return (
    a.kind === b.kind &&
    a.type === b.type &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.mode === b.mode
  );
}

export function sameStableChain(
  a: readonly StableDirectoryIdentity[],
  b: readonly StableDirectoryIdentity[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameStableDirectory(a[i]!, b[i]!)) return false;
  }
  return true;
}

export function sameStableFile(
  a: FileIdentitySnapshot,
  b: FileIdentitySnapshot,
): boolean {
  return (
    a.kind === b.kind &&
    a.type === b.type &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size
  );
}

export function sameFullFile(
  a: FileIdentitySnapshot,
  b: FileIdentitySnapshot,
): boolean {
  return (
    sameStableFile(a, b) &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export function stableIdentityFromNative(
  st: NativeStat,
): SafeFsResult<StableDirectoryIdentity> {
  if (st.type !== BIONIC_FLAGS.S_IFDIR) {
    return fail("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH");
  }
  if (!isCanonicalUint64(st.dev) || !isCanonicalUint64(st.ino)) {
    return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
  }
  return ok(
    freezeStableDirectoryIdentity({
      kind: "directory",
      type: "directory",
      dev: st.dev as FsUint64,
      ino: st.ino as FsUint64,
      uid: st.uid,
      gid: st.gid,
      mode: st.mode & 0o7777,
    }),
  );
}

export function fileIdentityFromNative(
  st: NativeStat,
): SafeFsResult<FileIdentitySnapshot> {
  if (st.type !== BIONIC_FLAGS.S_IFREG) {
    return fail("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH");
  }
  if (
    !isCanonicalUint64(st.dev) ||
    !isCanonicalUint64(st.ino) ||
    !isCanonicalUint64(st.mtimeNs) ||
    !isCanonicalUint64(st.ctimeNs)
  ) {
    return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
  }
  if (
    st.size < 0n ||
    st.size > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
  }
  return ok(
    copyFileIdentity({
      kind: "file",
      type: "regular",
      dev: st.dev as FsUint64,
      ino: st.ino as FsUint64,
      uid: st.uid,
      gid: st.gid,
      mode: st.mode & 0o7777,
      nlink: st.nlink,
      size: Number(st.size),
      mtimeNs: st.mtimeNs as FsUint64,
      ctimeNs: st.ctimeNs as FsUint64,
    }),
  );
}

export function parseStableDirectoryIdentity(
  input: unknown,
): SafeFsResult<StableDirectoryIdentity> {
  try {
    const obj = readOwnData(input, 8);
    if (!obj) return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
    const allowed = new Set([
      "kind",
      "type",
      "dev",
      "ino",
      "uid",
      "gid",
      "mode",
    ]);
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) {
        return fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD");
      }
    }
    if (obj.kind !== "directory" || obj.type !== "directory") {
      return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
    }
    if (!isCanonicalUint64(obj.dev) || !isCanonicalUint64(obj.ino)) {
      return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
    }
    if (
      !isSafeIntegerInRange(obj.uid, 0, 0xffffffff) ||
      !isSafeIntegerInRange(obj.gid, 0, 0xffffffff) ||
      !isSafeIntegerInRange(obj.mode, 0, 0o7777)
    ) {
      return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
    }
    return ok(
      freezeStableDirectoryIdentity({
        kind: "directory",
        type: "directory",
        dev: obj.dev as FsUint64,
        ino: obj.ino as FsUint64,
        uid: obj.uid,
        gid: obj.gid,
        mode: obj.mode,
      }),
    );
  } catch {
    return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
  }
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Reflect.ownKeys(value as object)) {
    const child = (value as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === "object") deepFreeze(child);
  }
  return value;
}
