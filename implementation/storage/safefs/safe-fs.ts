import { createHash } from "node:crypto";
import {
  fail,
  makeSafeFsError,
  ok,
  type SafeFsError,
  type SafeFsResult,
} from "./errors";
import {
  BIONIC_ERRNO,
  BIONIC_FLAGS,
  type CapabilityStatus,
  type PlatformAdapter,
  type RequiredCapabilityName,
} from "./platform-adapter";
import type {
  RootRegistration,
  RootRegistry,
} from "./registry";
import {
  copyFileIdentity,
  copyRootIdentity,
  copyStableDirectoryIdentity,
  deepFreeze,
  fileIdentityFromNative,
  freezeStableDirectoryIdentity,
  isCanonicalUint64,
  isSafeIntegerInRange,
  parseStableDirectoryIdentity,
  sameFullFile,
  sameStableFile,
  sameStableDirectory,
  sameStableChain,
  stableIdentityFromNative,
} from "./shapes";
import type {
  DirectoryHandle,
  DirectoryIdentityExpectation,
  FileClass,
  FileDigest,
  FileIdentityExpectation,
  FileIdentitySnapshot,
  FsyncResult,
  HashOptions,
  ImmutableObjectProof,
  InspectObjectRequest,
  ObjectInspection,
  PlatformCapabilityReport,
  PublishBlobOutcome,
  PublishBlobRequest,
  ReadOnlyFileHandle,
  ReadOptions,
  RootChainBinding,
  RootHandle,
  RootIdentitySnapshot,
  RootKey,
  SafeFs,
  StableDirectoryIdentity,
  TempFileProof,
  VerifiedFileBytes,
  WriteTempRequest,
} from "./types";
import {
  parseBlobName,
  parseSafeName,
  parseSafeRelativePath,
  parseTempName,
  readOwnData,
  type BlobName,
  type SafeName,
  type SafeRelativePath,
  type TempName,
} from "./validation";

type AdapterFlagName =
  | "oCreat"
  | "oExcl"
  | "oNofollow"
  | "oDirectory"
  | "oCloexec"
  | "oNonblock";

interface RootState {
  readonly kind: "root";
  closed: boolean;
  readonly fd: number;
  readonly rootKey: RootKey;
  readonly snapshot: RootIdentitySnapshot;
  readonly registration: RootRegistration;
}

interface DirectoryState {
  readonly kind: "directory";
  closed: boolean;
  readonly fd: number;
  readonly rootKey: RootKey;
  readonly registration: RootRegistration;
  readonly rootSnapshot: RootIdentitySnapshot;
  readonly segments: readonly SafeName[];
  readonly pathIdentities: readonly StableDirectoryIdentity[];
  readonly identity: StableDirectoryIdentity;
}

interface FileState {
  readonly kind: "file";
  closed: boolean;
  readonly fd: number;
  readonly fileClass: FileClass;
  readonly identity: FileIdentitySnapshot;
}

type WalkRootResult =
  | {
      readonly ok: true;
      readonly fd: number;
      readonly chain: readonly StableDirectoryIdentity[];
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> };

function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

const PRODUCTION_CAPABILITY_NAMES: readonly RequiredCapabilityName[] = [
  "openat",
  "read",
  "write",
  "pread",
  "close",
  "fstat",
  "fstatfs",
  "mkdirat",
  "renameat2",
  "fsync",
  "flock",
  "fcntl",
];

const DIRECTORY_OPEN_FLAGS =
  BIONIC_FLAGS.O_RDONLY |
  BIONIC_FLAGS.O_DIRECTORY |
  BIONIC_FLAGS.O_NOFOLLOW |
  BIONIC_FLAGS.O_CLOEXEC;

function mapDirectoryOpenError(errno: number): SafeFsError {
  if (errno === BIONIC_ERRNO.ENOENT) {
    return makeSafeFsError("SAFE_NOT_FOUND", "NOT_FOUND", "NONE");
  }
  if (errno === BIONIC_ERRNO.ELOOP) {
    return makeSafeFsError("SAFE_SYMLINK_REJECTED", "SYMLINK_REJECTED", "NONE");
  }
  if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
    return makeSafeFsError("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH", "NONE");
  }
  if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
    return makeSafeFsError("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED", "NONE");
  }
  if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
    return makeSafeFsError("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT", "NONE");
  }
  if (errno === BIONIC_ERRNO.ENAMETOOLONG) {
    return makeSafeFsError("SAFE_PATH_REJECTED", "INVALID_SEGMENT", "NONE");
  }
  if (errno === BIONIC_ERRNO.EINVAL) {
    return makeSafeFsError(
      "SAFE_UNSUPPORTED_PLATFORM",
      "CAPABILITY_UNVERIFIED",
      "NONE",
    );
  }
  return makeSafeFsError("SAFE_IO_ERROR", "IO_ERROR", "NONE");
}

function mapMkdirError(errno: number): SafeFsError {
  if (errno === BIONIC_ERRNO.EEXIST) {
    return makeSafeFsError("SAFE_ALREADY_EXISTS", "ALREADY_EXISTS", "NONE");
  }
  if (errno === BIONIC_ERRNO.ELOOP) {
    return makeSafeFsError("SAFE_SYMLINK_REJECTED", "SYMLINK_REJECTED", "NONE");
  }
  if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
    return makeSafeFsError("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH", "NONE");
  }
  if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
    return makeSafeFsError("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED", "NONE");
  }
  if (errno === BIONIC_ERRNO.ENAMETOOLONG) {
    return makeSafeFsError("SAFE_PATH_REJECTED", "INVALID_SEGMENT", "NONE");
  }
  if (errno === BIONIC_ERRNO.EINVAL) {
    return makeSafeFsError(
      "SAFE_UNSUPPORTED_PLATFORM",
      "CAPABILITY_UNVERIFIED",
      "NONE",
    );
  }
  if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
    return makeSafeFsError("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT", "NONE");
  }
  return makeSafeFsError(
    "SAFE_MUTATION_UNCERTAIN",
    "MUTATION_UNCERTAIN",
    "UNKNOWN",
  );
}

function revalidationOpenFailure(errno: number): SafeFsResult<never> {
  if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
    return fail("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT");
  }
  if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
    return fail("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED");
  }
  if (
    errno === BIONIC_ERRNO.ENOENT ||
    errno === BIONIC_ERRNO.ELOOP ||
    errno === BIONIC_ERRNO.ENOTDIR ||
    errno === BIONIC_ERRNO.EISDIR
  ) {
    return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
  }
  return fail("SAFE_IO_ERROR", "IO_ERROR");
}

function revalidationRootFailure(error: SafeFsError): SafeFsResult<never> {
  if (
    error.code === "SAFE_RESOURCE_LIMIT" ||
    error.code === "SAFE_IO_ERROR" ||
    error.code === "SAFE_UNSUPPORTED_PLATFORM" ||
    error.code === "SAFE_PERMISSION_DENIED"
  ) {
    return Object.freeze({ ok: false as const, error });
  }
  return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
}

function mapFsyncError(errno: number): SafeFsError {
  if (errno === BIONIC_ERRNO.ENOSPC || errno === BIONIC_ERRNO.EDQUOT) {
    return makeSafeFsError("SAFE_STORAGE_FULL", "STORAGE_FULL", "NONE");
  }
  return makeSafeFsError("SAFE_FSYNC_FAILED", "FSYNC_FAILED", "NONE");
}

function withSideEffect(
  error: SafeFsError,
  sideEffect: SafeFsError["sideEffect"],
): SafeFsError {
  return makeSafeFsError(error.code, error.reason, sideEffect);
}

function parseDirectoryExpectation(input: unknown):
  | {
      readonly ok: true;
      readonly value: {
        readonly dev: string;
        readonly ino: string;
        readonly uid?: number;
        readonly gid?: number;
        readonly mode?: number;
      };
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 5);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set(["dev", "ino", "uid", "gid", "mode"]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  if (!isCanonicalUint64(obj.dev) || !isCanonicalUint64(obj.ino)) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  if (
    (obj.uid !== undefined &&
      !isSafeIntegerInRange(obj.uid, 0, 0xffffffff)) ||
    (obj.gid !== undefined &&
      !isSafeIntegerInRange(obj.gid, 0, 0xffffffff)) ||
    (obj.mode !== undefined && !isSafeIntegerInRange(obj.mode, 0, 0o7777))
  ) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  return {
    ok: true,
    value: {
      dev: obj.dev,
      ino: obj.ino,
      ...(obj.uid !== undefined ? { uid: obj.uid as number } : {}),
      ...(obj.gid !== undefined ? { gid: obj.gid as number } : {}),
      ...(obj.mode !== undefined ? { mode: obj.mode as number } : {}),
    },
  };
}

const HARD_MAX_BYTES = 64 * 1024 * 1024;

function mapFileOpenError(errno: number): SafeFsError {
  if (errno === BIONIC_ERRNO.ENOENT) {
    return makeSafeFsError("SAFE_NOT_FOUND", "NOT_FOUND", "NONE");
  }
  if (errno === BIONIC_ERRNO.ELOOP) {
    return makeSafeFsError("SAFE_SYMLINK_REJECTED", "SYMLINK_REJECTED", "NONE");
  }
  if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
    return makeSafeFsError("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH", "NONE");
  }
  if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
    return makeSafeFsError("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED", "NONE");
  }
  if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
    return makeSafeFsError("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT", "NONE");
  }
  if (errno === BIONIC_ERRNO.ENAMETOOLONG) {
    return makeSafeFsError("SAFE_PATH_REJECTED", "INVALID_SEGMENT", "NONE");
  }
  if (errno === BIONIC_ERRNO.EINVAL) {
    return makeSafeFsError(
      "SAFE_UNSUPPORTED_PLATFORM",
      "CAPABILITY_UNVERIFIED",
      "NONE",
    );
  }
  return makeSafeFsError("SAFE_IO_ERROR", "IO_ERROR", "NONE");
}

function parseFileExpectation(input: unknown):
  | {
      readonly ok: true;
      readonly value: {
        readonly dev: string;
        readonly ino: string;
        readonly uid?: number;
        readonly gid?: number;
        readonly mode?: number;
        readonly nlink?: number;
        readonly size?: number;
      };
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 7);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set([
    "dev",
    "ino",
    "uid",
    "gid",
    "mode",
    "nlink",
    "size",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  if (!isCanonicalUint64(obj.dev) || !isCanonicalUint64(obj.ino)) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  if (
    (obj.uid !== undefined &&
      !isSafeIntegerInRange(obj.uid, 0, 0xffffffff)) ||
    (obj.gid !== undefined &&
      !isSafeIntegerInRange(obj.gid, 0, 0xffffffff)) ||
    (obj.mode !== undefined && !isSafeIntegerInRange(obj.mode, 0, 0o7777)) ||
    (obj.nlink !== undefined &&
      !isSafeIntegerInRange(obj.nlink, 0, 0xffffffff)) ||
    (obj.size !== undefined &&
      !isSafeIntegerInRange(obj.size, 0, Number.MAX_SAFE_INTEGER))
  ) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  return {
    ok: true,
    value: {
      dev: obj.dev,
      ino: obj.ino,
      ...(obj.uid !== undefined ? { uid: obj.uid as number } : {}),
      ...(obj.gid !== undefined ? { gid: obj.gid as number } : {}),
      ...(obj.mode !== undefined ? { mode: obj.mode as number } : {}),
      ...(obj.nlink !== undefined ? { nlink: obj.nlink as number } : {}),
      ...(obj.size !== undefined ? { size: obj.size as number } : {}),
    },
  };
}

function parseHashOptions(input: unknown):
  | {
      readonly ok: true;
      readonly value: {
        readonly maxBytes: number;
        readonly expected?: {
          readonly sha256: BlobName;
          readonly size?: number;
        };
      };
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 2);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  for (const key of Object.keys(obj)) {
    if (key !== "limits" && key !== "expected") {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  const limits = readOwnData(obj.limits, 1);
  if (!limits) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_LIMIT"),
    };
  }
  for (const key of Object.keys(limits)) {
    if (key !== "maxBytes") {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  if (
    !isSafeIntegerInRange(limits.maxBytes, 0, HARD_MAX_BYTES)
  ) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_LIMIT"),
    };
  }
  const maxBytes = limits.maxBytes;
  if (obj.expected === undefined) {
    return { ok: true, value: { maxBytes } };
  }
  const exp = readOwnData(obj.expected, 2);
  if (!exp) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_DIGEST"),
    };
  }
  for (const key of Object.keys(exp)) {
    if (key !== "sha256" && key !== "size") {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  const digest = parseBlobName(exp.sha256);
  if (!digest.ok) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_DIGEST"),
    };
  }
  if (
    exp.size !== undefined &&
    !isSafeIntegerInRange(exp.size, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_DIGEST"),
    };
  }
  return {
    ok: true,
    value: {
      maxBytes,
      expected: {
        sha256: digest.value,
        ...(exp.size !== undefined ? { size: exp.size as number } : {}),
      },
    },
  };
}

function parseRootChainBindingInput(input: unknown):
  | { readonly ok: true; readonly value: RootChainBinding }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 2);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  for (const key of Object.keys(obj)) {
    if (key !== "rootKey" && key !== "chain") {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  if (typeof obj.rootKey !== "string" || obj.rootKey.length === 0) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_ROOT_KEY") };
  }
  const chainRaw = obj.chain;
  if (!Array.isArray(chainRaw) || chainRaw.length < 1 || chainRaw.length > 64) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  if (Object.getPrototypeOf(chainRaw) !== Array.prototype) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const ownKeys = Reflect.ownKeys(chainRaw);
  if (ownKeys.length !== chainRaw.length + 1) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const chain: StableDirectoryIdentity[] = [];
  for (let i = 0; i < chainRaw.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(chainRaw, String(i));
    if (!desc || !("value" in desc) || desc.enumerable !== true) {
      return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
    }
    const parsed = parseStableDirectoryIdentity(desc.value);
    if (!parsed.ok) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
      };
    }
    chain.push(parsed.value);
  }
  return {
    ok: true,
    value: {
      rootKey: obj.rootKey as RootKey,
      chain: Object.freeze(chain),
    },
  };
}

function parseWriteTempRequestShape(input: unknown):
  | {
      readonly ok: true;
      readonly value: {
        readonly tmpDir: unknown;
        readonly expectedRoot: unknown;
        readonly expectedTmpDir: unknown;
        readonly tempName: unknown;
        readonly bytes: Uint8Array;
        readonly maxBytes: number;
        readonly expectedSha256?: unknown;
      };
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 7);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set([
    "tmpDir",
    "expectedRoot",
    "expectedTmpDir",
    "tempName",
    "bytes",
    "maxBytes",
    "expectedSha256",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  for (const required of [
    "tmpDir",
    "expectedRoot",
    "expectedTmpDir",
    "tempName",
    "bytes",
    "maxBytes",
  ]) {
    if (!Object.prototype.hasOwnProperty.call(obj, required)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
      };
    }
  }
  if (!(obj.bytes instanceof Uint8Array)) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const bytes = new Uint8Array(obj.bytes);
  if (!isSafeIntegerInRange(obj.maxBytes, 0, HARD_MAX_BYTES)) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_LIMIT"),
    };
  }
  if (bytes.byteLength > obj.maxBytes) {
    return { ok: false, result: fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED") };
  }
  return {
    ok: true,
    value: {
      tmpDir: obj.tmpDir,
      expectedRoot: obj.expectedRoot,
      expectedTmpDir: obj.expectedTmpDir,
      tempName: obj.tempName,
      bytes,
      maxBytes: obj.maxBytes,
      ...(obj.expectedSha256 !== undefined
        ? { expectedSha256: obj.expectedSha256 }
        : {}),
    },
  };
}

function parseInspectObjectRequestShape(input: unknown):
  | {
      readonly ok: true;
      readonly value: {
        readonly objectsDir: unknown;
        readonly expectedRoot: unknown;
        readonly expectedObjectsDir: unknown;
        readonly blobName: unknown;
        readonly maxBytes: number;
        readonly expectedSize?: number;
      };
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 6);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set([
    "objectsDir",
    "expectedRoot",
    "expectedObjectsDir",
    "blobName",
    "maxBytes",
    "expectedSize",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  for (const required of [
    "objectsDir",
    "expectedRoot",
    "expectedObjectsDir",
    "blobName",
    "maxBytes",
  ]) {
    if (!Object.prototype.hasOwnProperty.call(obj, required)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
      };
    }
  }
  if (!isSafeIntegerInRange(obj.maxBytes, 0, HARD_MAX_BYTES)) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_LIMIT"),
    };
  }
  if (
    obj.expectedSize !== undefined &&
    !isSafeIntegerInRange(obj.expectedSize, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_LIMIT"),
    };
  }
  return {
    ok: true,
    value: {
      objectsDir: obj.objectsDir,
      expectedRoot: obj.expectedRoot,
      expectedObjectsDir: obj.expectedObjectsDir,
      blobName: obj.blobName,
      maxBytes: obj.maxBytes,
      ...(obj.expectedSize !== undefined
        ? { expectedSize: obj.expectedSize as number }
        : {}),
    },
  };
}

function inspectPolicyReason(
  snapshot: FileIdentitySnapshot,
  maxBytes: number,
  expectedSize: number | undefined,
  uid: number,
  gid: number,
): SafeFsError["reason"] | null {
  if (snapshot.nlink !== 1) return "HARDLINK_REJECTED";
  if (snapshot.uid !== uid || snapshot.gid !== gid) return "OWNER_MISMATCH";
  if (snapshot.mode !== 0o400 && snapshot.mode !== 0o600) {
    return "PERMISSION_MISMATCH";
  }
  if (snapshot.size > maxBytes) return "SIZE_LIMIT_EXCEEDED";
  if (expectedSize !== undefined && snapshot.size !== expectedSize) {
    return "SIZE_LIMIT_EXCEEDED";
  }
  return null;
}

function parseFileIdentitySnapshotInput(input: unknown):
  | { readonly ok: true; readonly value: FileIdentitySnapshot }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 12);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set([
    "kind",
    "type",
    "dev",
    "ino",
    "uid",
    "gid",
    "mode",
    "nlink",
    "size",
    "mtimeNs",
    "ctimeNs",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  for (const required of allowed) {
    if (!Object.prototype.hasOwnProperty.call(obj, required)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
      };
    }
  }
  if (
    obj.kind !== "file" ||
    obj.type !== "regular" ||
    !isCanonicalUint64(obj.dev) ||
    !isCanonicalUint64(obj.ino) ||
    !isCanonicalUint64(obj.mtimeNs) ||
    !isCanonicalUint64(obj.ctimeNs) ||
    !isSafeIntegerInRange(obj.uid, 0, 0xffffffff) ||
    !isSafeIntegerInRange(obj.gid, 0, 0xffffffff) ||
    !isSafeIntegerInRange(obj.mode, 0, 0o7777) ||
    !isSafeIntegerInRange(obj.nlink, 0, 0xffffffff) ||
    !isSafeIntegerInRange(obj.size, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  return {
    ok: true,
    value: copyFileIdentity({
      kind: "file",
      type: "regular",
      dev: obj.dev as never,
      ino: obj.ino as never,
      uid: obj.uid,
      gid: obj.gid,
      mode: obj.mode,
      nlink: obj.nlink,
      size: obj.size,
      mtimeNs: obj.mtimeNs as never,
      ctimeNs: obj.ctimeNs as never,
    }),
  };
}

function parseTempFileProofInput(input: unknown):
  | { readonly ok: true; readonly value: TempFileProof }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 9);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set([
    "kind",
    "tempName",
    "tempDirIdentity",
    "identity",
    "sha256",
    "size",
    "fsyncFileOk",
    "fsyncTempDirOk",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  for (const required of allowed) {
    if (!Object.prototype.hasOwnProperty.call(obj, required)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
      };
    }
  }
  if (
    obj.kind !== "safe-temp-proof-v1" ||
    obj.fsyncFileOk !== true ||
    obj.fsyncTempDirOk !== true
  ) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const tempName = parseTempName(obj.tempName);
  if (!tempName.ok) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_TEMP_NAME"),
    };
  }
  const dirId = parseStableDirectoryIdentity(obj.tempDirIdentity);
  if (!dirId.ok) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const identity = parseFileIdentitySnapshotInput(obj.identity);
  if (!identity.ok) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
    };
  }
  const digest = parseBlobName(obj.sha256);
  if (!digest.ok) {
    return {
      ok: false,
      result: fail("SAFE_INVALID_REQUEST", "INVALID_DIGEST"),
    };
  }
  if (!isSafeIntegerInRange(obj.size, 0, HARD_MAX_BYTES)) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_LIMIT") };
  }
  if (
    identity.value.size !== obj.size ||
    identity.value.mode !== 0o600 ||
    identity.value.nlink !== 1
  ) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  return {
    ok: true,
    value: deepFreeze({
      kind: "safe-temp-proof-v1" as const,
      tempName: tempName.value,
      tempDirIdentity: dirId.value,
      identity: identity.value,
      sha256: digest.value,
      size: obj.size,
      fsyncFileOk: true as const,
      fsyncTempDirOk: true as const,
    }),
  };
}

function parsePublishBlobRequestShape(input: unknown):
  | {
      readonly ok: true;
      readonly value: {
        readonly tmpDir: unknown;
        readonly objectsDir: unknown;
        readonly expectedRoot: unknown;
        readonly expectedTmpDir: unknown;
        readonly expectedObjectsDir: unknown;
        readonly tempName: unknown;
        readonly expectedTemp: unknown;
        readonly blobName: unknown;
      };
    }
  | { readonly ok: false; readonly result: SafeFsResult<never> } {
  const obj = readOwnData(input, 8);
  if (!obj) {
    return { ok: false, result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT") };
  }
  const allowed = new Set([
    "tmpDir",
    "objectsDir",
    "expectedRoot",
    "expectedTmpDir",
    "expectedObjectsDir",
    "tempName",
    "expectedTemp",
    "blobName",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "UNKNOWN_FIELD"),
      };
    }
  }
  for (const required of allowed) {
    if (!Object.prototype.hasOwnProperty.call(obj, required)) {
      return {
        ok: false,
        result: fail("SAFE_INVALID_REQUEST", "INVALID_INPUT"),
      };
    }
  }
  return {
    ok: true,
    value: {
      tmpDir: obj.tmpDir,
      objectsDir: obj.objectsDir,
      expectedRoot: obj.expectedRoot,
      expectedTmpDir: obj.expectedTmpDir,
      expectedObjectsDir: obj.expectedObjectsDir,
      tempName: obj.tempName,
      expectedTemp: obj.expectedTemp,
      blobName: obj.blobName,
    },
  };
}

function sameIdentityExceptSize(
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
    a.nlink === b.nlink
  );
}

export class SafeFsImpl implements SafeFs {
  private readonly registry: RootRegistry;
  private readonly adapter: PlatformAdapter;
  private readonly rootHandles = new WeakMap<object, RootState>();
  private readonly directoryHandles = new WeakMap<object, DirectoryState>();
  private readonly fileHandles = new WeakMap<object, FileState>();

  constructor(registry: RootRegistry, adapter: PlatformAdapter) {
    this.registry = registry;
    this.adapter = adapter;
  }

  capabilities(): PlatformCapabilityReport {
    const statusOf = (value: unknown): CapabilityStatus =>
      value === "CONFIRMED" ||
      value === "NOT_VERIFIED" ||
      value === "MISSING"
        ? value
        : "MISSING";
    const build = (
      adapterKind: PlatformCapabilityReport["adapter"],
      capabilityValues: Partial<Record<RequiredCapabilityName, unknown>>,
      flagValues: Partial<
        Record<
          "oCreat" | "oExcl" | "oNofollow" | "oDirectory" | "oCloexec" | "oNonblock",
          unknown
        >
      >,
      uid: number,
    ): PlatformCapabilityReport => {
      const requiredCapabilities = {} as Record<
        RequiredCapabilityName,
        CapabilityStatus
      >;
      for (const name of PRODUCTION_CAPABILITY_NAMES) {
        requiredCapabilities[name] = statusOf(capabilityValues[name]);
      }
      const flags = {
        oCreat: statusOf(flagValues.oCreat),
        oExcl: statusOf(flagValues.oExcl),
        oNofollow: statusOf(flagValues.oNofollow),
        oDirectory: statusOf(flagValues.oDirectory),
        oCloexec: statusOf(flagValues.oCloexec),
        oNonblock: statusOf(flagValues.oNonblock),
      };
      return deepFreeze({
        schema: "safe-fs-capabilities-v1" as const,
        platform: {
          os: "android" as const,
          apiLevel: 33,
          arch: "arm64-v8a" as const,
          uid: Number.isSafeInteger(uid) && uid >= 0 ? uid : 0,
        },
        adapter: adapterKind,
        requiredCapabilities: Object.freeze(requiredCapabilities),
        flags: Object.freeze(flags),
        syscalls: Object.freeze({
          openat2: "HARD_DISABLED_SIGSYS" as const,
          mountIdDetection: "UNAVAILABLE" as const,
        }),
        filesystem: Object.freeze({
          expectedType: "f2fs" as const,
          expectedMagic: "0xf2f52010" as const,
          expectedFsyncMode: "nobarrier" as const,
          sharedFuseRejected: true as const,
        }),
        policy: Object.freeze({ readOnlyDiagnostic: true as const }),
      });
    };
    try {
      const kind = this.adapter.adapterKind;
      const adapterKind =
        kind === "bun-ffi" || kind === "native" || kind === "unavailable"
          ? kind
          : "unavailable";
      return build(
        adapterKind,
        this.adapter.requiredCapabilities,
        this.adapter.flags,
        this.adapter.getuid(),
      );
    } catch {
      return build("unavailable", {}, {}, 0);
    }
  }

  private capabilityError(
    capabilities: readonly RequiredCapabilityName[],
    flags: readonly AdapterFlagName[] = [],
  ): SafeFsError | null {
    if (this.adapter.adapterKind === "unavailable") {
      return makeSafeFsError(
        "SAFE_UNSUPPORTED_PLATFORM",
        "CAPABILITY_MISSING",
        "NONE",
      );
    }
    for (const cap of capabilities) {
      const state = this.adapter.requiredCapabilities[cap];
      if (state === "CONFIRMED") continue;
      return makeSafeFsError(
        "SAFE_UNSUPPORTED_PLATFORM",
        state === "MISSING" ? "CAPABILITY_MISSING" : "CAPABILITY_UNVERIFIED",
        "NONE",
      );
    }
    for (const flag of flags) {
      const state = this.adapter.flags[flag];
      if (state === "CONFIRMED") continue;
      return makeSafeFsError(
        "SAFE_UNSUPPORTED_PLATFORM",
        state === "MISSING" ? "CAPABILITY_MISSING" : "CAPABILITY_UNVERIFIED",
        "NONE",
      );
    }
    return null;
  }

  private unsupportedResult<T>(error: SafeFsError): SafeFsResult<T> {
    return Object.freeze({ ok: false as const, error });
  }

  private closeAdapters(fds: readonly number[]): boolean {
    let allOk = true;
    for (const fd of fds) {
      try {
        const res = this.adapter.close(fd);
        if (!res.ok) allOk = false;
      } catch {
        allOk = false;
      }
    }
    return allOk;
  }

  private verifyCloexec(fd: number): boolean {
    const result = this.adapter.fcntl(
      fd,
      BIONIC_FLAGS.F_GETFD,
      0,
    );
    return (
      result.ok &&
      (result.value & BIONIC_FLAGS.FD_CLOEXEC) === BIONIC_FLAGS.FD_CLOEXEC
    );
  }

  private directoryOpenFailure(
    dirfd: number,
    name: string,
    errno: number,
  ): SafeFsError {
    if (errno === BIONIC_ERRNO.ENOTDIR) {
      // O_DIRECTORY|O_NOFOLLOW on a symlink returns ENOTDIR on Linux.
      // Re-open with O_PATH|O_NOFOLLOW solely to classify the already-failed
      // read-only lookup; this never authorizes the path.
      const diagnostic = this.adapter.openat(
        dirfd,
        name,
        BIONIC_FLAGS.O_PATH |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (diagnostic.ok) {
        const diagFd = diagnostic.value;
        try {
          if (!this.verifyCloexec(diagFd)) {
            return makeSafeFsError(
              "SAFE_UNSUPPORTED_PLATFORM",
              "CAPABILITY_UNVERIFIED",
              "NONE",
            );
          }
          const st = this.adapter.fstat(diagFd);
          if (st.ok && st.value.type === BIONIC_FLAGS.S_IFLNK) {
            return makeSafeFsError(
              "SAFE_SYMLINK_REJECTED",
              "SYMLINK_REJECTED",
              "NONE",
            );
          }
        } finally {
          this.closeAdapters([diagFd]);
        }
      }
    }
    return mapDirectoryOpenError(errno);
  }

  private rootOpenFailure(
    errno: number,
    capabilityMissing?: true,
  ): SafeFsResult<never> {
    if (capabilityMissing) {
      return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
    }
    if (errno === BIONIC_ERRNO.ENOENT) {
      return fail("SAFE_ROOT_NOT_FOUND", "ROOT_NOT_FOUND");
    }
    if (
      errno === BIONIC_ERRNO.ELOOP ||
      errno === BIONIC_ERRNO.ENOTDIR ||
      errno === BIONIC_ERRNO.EISDIR
    ) {
      return fail("SAFE_ROOT_POLICY_MISMATCH", "ROOT_TYPE_MISMATCH");
    }
    if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
      return fail("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED");
    }
    if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
      return fail("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT");
    }
    if (errno === BIONIC_ERRNO.ENAMETOOLONG) {
      return fail("SAFE_ROOT_POLICY_MISMATCH", "ROOT_COMPONENT_MISMATCH");
    }
    if (errno === BIONIC_ERRNO.EINVAL) {
      return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED");
    }
    return fail("SAFE_IO_ERROR", "IO_ERROR");
  }

  private openRootChain(registration: RootRegistration): WalkRootResult {
    const opened: number[] = [];
    const chain: StableDirectoryIdentity[] = [];
    const cleanup = (): void => {
      this.closeAdapters(opened.slice());
      opened.length = 0;
    };
    try {
    for (let i = 0; i < registration.components.length; i++) {
      const component = registration.components[i]!;
      const dirfd = i === 0 ? BIONIC_FLAGS.AT_FDCWD : opened[i - 1]!;
      const isTerminal = i === registration.components.length - 1;
      const accessFlag = isTerminal
        ? BIONIC_FLAGS.O_RDONLY
        : BIONIC_FLAGS.O_PATH;
      const flags =
        i === 0
          ? accessFlag |
            BIONIC_FLAGS.O_DIRECTORY |
            BIONIC_FLAGS.O_CLOEXEC
          : accessFlag |
            BIONIC_FLAGS.O_DIRECTORY |
            BIONIC_FLAGS.O_NOFOLLOW |
            BIONIC_FLAGS.O_CLOEXEC;
      const name = i === 0 ? "/" : component.name!;
      const openResult = this.adapter.openat(dirfd, name, flags, 0);
      if (!openResult.ok) {
        cleanup();
        return {
          ok: false,
          result: this.rootOpenFailure(
            openResult.errno,
            openResult.capabilityMissing,
          ),
        };
      }
      const fd = openResult.value;
      opened.push(fd);
      if (!this.verifyCloexec(fd)) {
        cleanup();
        return {
          ok: false,
          result: fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED"),
        };
      }
      const statResult = this.adapter.fstat(fd);
      if (!statResult.ok) {
        cleanup();
        return {
          ok: false,
          result: statResult.capabilityMissing
            ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
            : fail("SAFE_IO_ERROR", "IO_ERROR"),
        };
      }
      const stableResult = stableIdentityFromNative(statResult.value);
      if (!stableResult.ok) {
        cleanup();
        return {
          ok: false,
          result: fail("SAFE_ROOT_POLICY_MISMATCH", "ROOT_TYPE_MISMATCH"),
        };
      }
      const stable = stableResult.value;
      if (stable.uid !== component.expectedUid || stable.gid !== component.expectedGid) {
        cleanup();
        return {
          ok: false,
          result: fail("SAFE_ROOT_POLICY_MISMATCH", "ROOT_OWNER_MISMATCH"),
        };
      }
      if (stable.mode !== component.expectedMode) {
        cleanup();
        return {
          ok: false,
          result: fail("SAFE_ROOT_POLICY_MISMATCH", "ROOT_MODE_MISMATCH"),
        };
      }
      if (i >= 2 && chain[1] && stable.dev !== chain[1].dev) {
        cleanup();
        return {
          ok: false,
          result: fail("SAFE_ROOT_POLICY_MISMATCH", "ROOT_DEVICE_CHANGED"),
        };
      }
      chain.push(stable);
    }
    const terminalFd = opened[opened.length - 1]!;
    const fsResult = this.adapter.fstatfs(terminalFd);
    if (!fsResult.ok) {
      cleanup();
      return {
        ok: false,
        result: fsResult.capabilityMissing
          ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
          : fail("SAFE_IO_ERROR", "IO_ERROR"),
      };
    }
    if (fsResult.value.magicHex !== "0xf2f52010") {
      cleanup();
      return {
        ok: false,
        result: fail("SAFE_UNSAFE_FS_TYPE", "ROOT_FS_TYPE_MISMATCH"),
      };
    }
    if (opened.length > 1) {
      for (let i = 0; i < opened.length - 1; i++) {
        const closeResult = this.adapter.close(opened[i]!);
        if (!closeResult.ok) {
          // Close only descriptors not already closed plus the terminal.
          this.closeAdapters(opened.slice(i + 1));
          return {
            ok: false,
            result: fail("SAFE_IO_ERROR", "IO_ERROR"),
          };
        }
      }
    }
    return {
      ok: true,
      fd: terminalFd,
      chain: Object.freeze(chain.map((item) => copyStableDirectoryIdentity(item))),
    };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  openRoot(rootKey: RootKey): SafeFsResult<RootHandle> {
    try {
      const registration = this.registry.get(rootKey);
      if (!registration) {
        return fail("SAFE_ROOT_NOT_REGISTERED", "ROOT_NOT_REGISTERED");
      }
      const capError = this.capabilityError(
        ["openat", "fstat", "fstatfs", "close", "fcntl"],
        ["oNofollow", "oDirectory", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const walked = this.openRootChain(registration);
      if (!walked.ok) return walked.result;
      const chain = walked.chain;
      const terminal = chain[chain.length - 1]!;
      const snapshot: RootIdentitySnapshot = Object.freeze({
        rootKey: registration.key,
        fsMagic: "0xf2f52010" as const,
        chain,
        terminal,
      });
      const handle = Object.freeze(Object.create(null)) as RootHandle;
      this.rootHandles.set(handle, {
        kind: "root",
        closed: false,
        fd: walked.fd,
        rootKey: registration.key,
        snapshot,
        registration,
      });
      return ok(handle);
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  private lookupRoot(handle: unknown): RootState | SafeFsResult<never> {
    if (!isObject(handle)) {
      return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
    }
    const state = this.rootHandles.get(handle);
    if (!state || state.kind !== "root") {
      return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
    }
    if (state.closed) {
      return fail("SAFE_HANDLE_CLOSED", "HANDLE_CLOSED");
    }
    return state;
  }

  private lookupDirectory(handle: unknown): DirectoryState | SafeFsResult<never> {
    if (!isObject(handle)) {
      return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
    }
    const state = this.directoryHandles.get(handle);
    if (!state || state.kind !== "directory") {
      return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
    }
    if (state.closed) {
      return fail("SAFE_HANDLE_CLOSED", "HANDLE_CLOSED");
    }
    return state;
  }

  private isResult(value: unknown): value is SafeFsResult<never> {
    return (
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === false
    );
  }

  rootIdentity(root: RootHandle): SafeFsResult<RootIdentitySnapshot> {
    try {
      const state = this.lookupRoot(root);
      if (this.isResult(state)) return state;
      return ok(copyRootIdentity(state.snapshot));
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  private revalidateRootRegistration(
    registration: RootRegistration,
    expectedChain: readonly StableDirectoryIdentity[],
    expectedTerminal: StableDirectoryIdentity,
  ): SafeFsResult<readonly StableDirectoryIdentity[]> {
    const capError = this.capabilityError(
      ["openat", "fstat", "close", "fcntl"],
      ["oNofollow", "oDirectory", "oCloexec"],
    );
    if (capError) return this.unsupportedResult(capError);
    const walked = this.openRootChain(registration);
    if (!walked.ok) {
      return revalidationRootFailure(walked.result.error);
    }
    const closeOk = this.closeAdapters([walked.fd]);
    if (!closeOk) {
      return fail("SAFE_IO_ERROR", "IO_ERROR");
    }
    if (
      !sameStableChain(walked.chain, expectedChain) ||
      !sameStableDirectory(walked.chain[walked.chain.length - 1]!, expectedTerminal)
    ) {
      return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
    }
    return ok(
      Object.freeze(
        walked.chain.map((item) => copyStableDirectoryIdentity(item)),
      ),
    );
  }

  openRootDirectory(root: RootHandle): SafeFsResult<DirectoryHandle> {
    let ownedFd = -1;
    try {
      const rootState = this.lookupRoot(root);
      if (this.isResult(rootState)) return rootState;
      const capError = this.capabilityError(
        ["openat", "fstat", "close", "fcntl"],
        ["oNofollow", "oDirectory", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const revalidated = this.revalidateRootRegistration(
        rootState.registration,
        rootState.snapshot.chain,
        rootState.snapshot.terminal,
      );
      if (!revalidated.ok) return revalidated;
      const openResult = this.adapter.openat(
        rootState.fd,
        ".",
        BIONIC_FLAGS.O_RDONLY |
          BIONIC_FLAGS.O_DIRECTORY |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (!openResult.ok) {
        if (openResult.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        return fail("SAFE_IO_ERROR", "IO_ERROR");
      }
      const fd = openResult.value;
      ownedFd = fd;
      const failAndClose = (result: SafeFsResult<never>): SafeFsResult<never> => {
        if (ownedFd >= 0) {
          const x = ownedFd;
          ownedFd = -1;
          try {
            this.adapter.close(x);
          } catch {
            // best-effort close on an error path
          }
        }
        return result;
      };
      if (!this.verifyCloexec(fd)) {
        return failAndClose(
          fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED"),
        );
      }
      const statResult = this.adapter.fstat(fd);
      if (!statResult.ok) {
        return failAndClose(
          statResult.capabilityMissing
            ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
            : fail("SAFE_IO_ERROR", "IO_ERROR"),
        );
      }
      const stableResult = stableIdentityFromNative(statResult.value);
      if (!stableResult.ok) {
        return failAndClose(fail("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH"));
      }
      const stable = stableResult.value;
      const uid = this.adapter.getuid();
      const gid = this.adapter.getgid();
      if (stable.uid !== uid || stable.gid !== gid) {
        return failAndClose(fail("SAFE_OWNER_MISMATCH", "OWNER_MISMATCH"));
      }
      if (
        stable.mode !== 0o700 ||
        !sameStableDirectory(stable, rootState.snapshot.terminal)
      ) {
        return failAndClose(fail("SAFE_PERMISSION_MISMATCH", "PERMISSION_MISMATCH"));
      }
      const handle = Object.freeze(Object.create(null)) as DirectoryHandle;
      this.directoryHandles.set(handle, {
        kind: "directory",
        closed: false,
        fd,
        rootKey: rootState.rootKey,
        registration: rootState.registration,
        rootSnapshot: rootState.snapshot,
        segments: Object.freeze([]),
        pathIdentities: Object.freeze([]),
        identity: stable,
      });
      ownedFd = -1;
      return ok(handle);
    } catch {
      if (ownedFd >= 0) {
        const x = ownedFd;
        ownedFd = -1;
        try {
          this.adapter.close(x);
        } catch {
          // best-effort close
        }
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  closeRoot(handle: RootHandle): SafeFsResult<void> {
    return this.closeHandle(handle, "root");
  }

  closeDirectory(handle: DirectoryHandle): SafeFsResult<void> {
    return this.closeHandle(handle, "directory");
  }

  closeFile(handle: ReadOnlyFileHandle): SafeFsResult<void> {
    return this.closeHandle(handle, "file");
  }

  private closeHandle(
    handle: unknown,
    kind: "root" | "directory" | "file",
  ): SafeFsResult<void> {
    try {
      if (!isObject(handle)) {
        return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
      }
      let state: RootState | DirectoryState | FileState | undefined;
      if (kind === "root") state = this.rootHandles.get(handle);
      else if (kind === "directory") state = this.directoryHandles.get(handle);
      else state = this.fileHandles.get(handle);
      if (!state || state.kind !== kind) {
        return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
      }
      if (state.closed) return ok(undefined);
      state.closed = true;
      if (this.adapter.requiredCapabilities.close !== "CONFIRMED") {
        return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
      }
      const result = this.adapter.close(state.fd);
      if (!result.ok) {
        return result.capabilityMissing
          ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
          : fail("SAFE_IO_ERROR", "IO_ERROR");
      }
      return ok(undefined);
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  private revalidateDirectoryState(
    state: DirectoryState,
  ): SafeFsResult<StableDirectoryIdentity> {
    let curFd = -1;
    let nextFd = -1;
    const closeHeld = (): void => {
      if (nextFd >= 0) {
        const fd = nextFd;
        nextFd = -1;
        this.closeAdapters([fd]);
      }
      if (curFd >= 0) {
        const fd = curFd;
        curFd = -1;
        this.closeAdapters([fd]);
      }
    };
    try {
      const walked = this.openRootChain(state.registration);
      if (!walked.ok) {
        return revalidationRootFailure(walked.result.error);
      }
      curFd = walked.fd;
      if (!sameStableChain(walked.chain, state.rootSnapshot.chain)) {
        closeHeld();
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      for (let i = 0; i < state.segments.length; i++) {
        const seg = state.segments[i]!;
        const openResult = this.adapter.openat(
          curFd,
          seg,
          DIRECTORY_OPEN_FLAGS,
          0,
        );
        if (!openResult.ok) {
          closeHeld();
          if (openResult.capabilityMissing) {
            return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
          }
          return revalidationOpenFailure(openResult.errno);
        }
        nextFd = openResult.value;
        if (!this.verifyCloexec(nextFd)) {
          closeHeld();
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED");
        }
        const statResult = this.adapter.fstat(nextFd);
        if (!statResult.ok) {
          closeHeld();
          return statResult.capabilityMissing
            ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
            : fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        const stableResult = stableIdentityFromNative(statResult.value);
        if (
          !stableResult.ok ||
          !sameStableDirectory(stableResult.value, state.pathIdentities[i]!)
        ) {
          closeHeld();
          return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
        }
        const prevFd = curFd;
        curFd = -1;
        if (!this.closeAdapters([prevFd])) {
          closeHeld();
          return fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        curFd = nextFd;
        nextFd = -1;
      }
      const originalStat = this.adapter.fstat(state.fd);
      const closeOk = curFd >= 0 ? this.closeAdapters([curFd]) : true;
      curFd = -1;
      if (!closeOk) {
        return fail("SAFE_IO_ERROR", "IO_ERROR");
      }
      if (!originalStat.ok) {
        return originalStat.capabilityMissing
          ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
          : fail("SAFE_IO_ERROR", "IO_ERROR");
      }
      const originalStable = stableIdentityFromNative(originalStat.value);
      if (
        !originalStable.ok ||
        !sameStableDirectory(originalStable.value, state.identity)
      ) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const expectedFinal =
        state.segments.length === 0
          ? state.identity
          : state.pathIdentities[state.pathIdentities.length - 1]!;
      if (!sameStableDirectory(state.identity, expectedFinal)) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      return ok(copyStableDirectoryIdentity(state.identity));
    } catch (error) {
      closeHeld();
      throw error;
    }
  }

  openDirectory(
    root: RootHandle,
    relativePath: SafeRelativePath,
  ): SafeFsResult<DirectoryHandle> {
    let ownedFd = -1;
    try {
      const rootState = this.lookupRoot(root);
      if (this.isResult(rootState)) return rootState;
      const parsedPath = parseSafeRelativePath(relativePath);
      if (!parsedPath.ok) return parsedPath;
      const capError = this.capabilityError(
        ["openat", "fstat", "close", "fcntl"],
        ["oNofollow", "oDirectory", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const revalidated = this.revalidateRootRegistration(
        rootState.registration,
        rootState.snapshot.chain,
        rootState.snapshot.terminal,
      );
      if (!revalidated.ok) return revalidated;
      const uid = this.adapter.getuid();
      const gid = this.adapter.getgid();
      let curFd = rootState.fd;
      const pathIdentities: StableDirectoryIdentity[] = [];
      for (const segment of parsedPath.value) {
        const openResult = this.adapter.openat(
          curFd,
          segment,
          DIRECTORY_OPEN_FLAGS,
          0,
        );
        if (!openResult.ok) {
          const failure = openResult.capabilityMissing
            ? makeSafeFsError(
                "SAFE_UNSUPPORTED_PLATFORM",
                "CAPABILITY_MISSING",
                "NONE",
              )
            : this.directoryOpenFailure(curFd, segment, openResult.errno);
          if (ownedFd >= 0) this.adapter.close(ownedFd);
          return Object.freeze({ ok: false as const, error: failure });
        }
        const nextFd = openResult.value;
        if (ownedFd >= 0) {
          const closePrev = this.adapter.close(ownedFd);
          if (!closePrev.ok) {
            this.adapter.close(nextFd);
            return fail("SAFE_IO_ERROR", "IO_ERROR");
          }
        }
        ownedFd = nextFd;
        if (!this.verifyCloexec(nextFd)) {
          this.adapter.close(nextFd);
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED");
        }
        const statResult = this.adapter.fstat(nextFd);
        if (!statResult.ok) {
          this.adapter.close(nextFd);
          return statResult.capabilityMissing
            ? fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING")
            : fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        const stableResult = stableIdentityFromNative(statResult.value);
        if (!stableResult.ok) {
          this.adapter.close(nextFd);
          return fail("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH");
        }
        const stable = stableResult.value;
        if (stable.uid !== uid || stable.gid !== gid) {
          this.adapter.close(nextFd);
          return fail("SAFE_OWNER_MISMATCH", "OWNER_MISMATCH");
        }
        if (stable.mode !== 0o700) {
          this.adapter.close(nextFd);
          return fail("SAFE_PERMISSION_MISMATCH", "PERMISSION_MISMATCH");
        }
        pathIdentities.push(stable);
        curFd = nextFd;
      }
      const finalIdentity =
        pathIdentities[pathIdentities.length - 1] ?? rootState.snapshot.terminal;
      const handle = Object.freeze(Object.create(null)) as DirectoryHandle;
      this.directoryHandles.set(handle, {
        kind: "directory",
        closed: false,
        fd: ownedFd,
        rootKey: rootState.rootKey,
        registration: rootState.registration,
        rootSnapshot: rootState.snapshot,
        segments: parsedPath.value,
        pathIdentities: Object.freeze(pathIdentities),
        identity: finalIdentity,
      });
      ownedFd = -1;
      return ok(handle);
    } catch {
      if (ownedFd >= 0) {
        const x = ownedFd;
        ownedFd = -1;
        this.closeAdapters([x]);
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  createDirectory(
    parent: DirectoryHandle,
    name: SafeName,
  ): SafeFsResult<DirectoryHandle> {
    let ownedFd = -1;
    let mutationAttempted = false;
    let mutationApplied = false;
    const closeOwned = (): void => {
      if (ownedFd >= 0) {
        const fd = ownedFd;
        ownedFd = -1;
        this.closeAdapters([fd]);
      }
    };
    try {
      const parentState = this.lookupDirectory(parent);
      if (this.isResult(parentState)) return parentState;
      const parsedName = parseSafeName(name);
      if (!parsedName.ok) return parsedName;
      const capError = this.capabilityError(
        ["mkdirat", "openat", "fstat", "close", "fcntl"],
        ["oNofollow", "oDirectory", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const revalidated = this.revalidateDirectoryState(parentState);
      if (!revalidated.ok) return revalidated;

      mutationAttempted = true;
      const mkdirResult = this.adapter.mkdirat(
        parentState.fd,
        parsedName.value,
        0o700,
      );
      if (!mkdirResult.ok) {
        if (mkdirResult.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        return Object.freeze({
          ok: false as const,
          error: mapMkdirError(mkdirResult.errno),
        });
      }
      mutationApplied = true;

      const applied = <T>(error: SafeFsError): SafeFsResult<T> =>
        Object.freeze({
          ok: false as const,
          error: withSideEffect(error, "APPLIED"),
        });

      const openResult = this.adapter.openat(
        parentState.fd,
        parsedName.value,
        DIRECTORY_OPEN_FLAGS,
        0,
      );
      if (!openResult.ok) {
        if (openResult.capabilityMissing) {
          return applied(
            makeSafeFsError(
              "SAFE_UNSUPPORTED_PLATFORM",
              "CAPABILITY_MISSING",
              "APPLIED",
            ),
          );
        }
        return applied(
          this.directoryOpenFailure(
            parentState.fd,
            parsedName.value,
            openResult.errno,
          ),
        );
      }
      const fd = openResult.value;
      ownedFd = fd;
      if (!this.verifyCloexec(fd)) {
        closeOwned();
        return applied(
          makeSafeFsError(
            "SAFE_UNSUPPORTED_PLATFORM",
            "CAPABILITY_UNVERIFIED",
            "APPLIED",
          ),
        );
      }
      const statResult = this.adapter.fstat(fd);
      if (!statResult.ok) {
        closeOwned();
        return applied(
          statResult.capabilityMissing
            ? makeSafeFsError(
                "SAFE_UNSUPPORTED_PLATFORM",
                "CAPABILITY_MISSING",
                "APPLIED",
              )
            : makeSafeFsError("SAFE_IO_ERROR", "IO_ERROR", "APPLIED"),
        );
      }
      const stableResult = stableIdentityFromNative(statResult.value);
      if (!stableResult.ok) {
        closeOwned();
        return applied(
          makeSafeFsError("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH", "APPLIED"),
        );
      }
      const stable = stableResult.value;
      if (stable.uid !== this.adapter.getuid() || stable.gid !== this.adapter.getgid()) {
        closeOwned();
        return applied(
          makeSafeFsError("SAFE_OWNER_MISMATCH", "OWNER_MISMATCH", "APPLIED"),
        );
      }
      if (stable.mode !== 0o700) {
        closeOwned();
        return applied(
          makeSafeFsError(
            "SAFE_PERMISSION_MISMATCH",
            "PERMISSION_MISMATCH",
            "APPLIED",
          ),
        );
      }
      const postParent = this.revalidateDirectoryState(parentState);
      if (
        !postParent.ok ||
        !sameStableDirectory(postParent.value, parentState.identity)
      ) {
        closeOwned();
        return applied(
          makeSafeFsError("SAFE_TARGET_CHANGED", "TARGET_CHANGED", "APPLIED"),
        );
      }
      const handle = Object.freeze(Object.create(null)) as DirectoryHandle;
      const segments = Object.freeze([
        ...parentState.segments,
        parsedName.value,
      ]);
      const pathIdentities = Object.freeze([
        ...parentState.pathIdentities,
        stable,
      ]);
      this.directoryHandles.set(handle, {
        kind: "directory",
        closed: false,
        fd,
        rootKey: parentState.rootKey,
        registration: parentState.registration,
        rootSnapshot: parentState.rootSnapshot,
        segments,
        pathIdentities,
        identity: stable,
      });
      ownedFd = -1;
      return ok(handle);
    } catch {
      closeOwned();
      if (mutationApplied) {
        return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "APPLIED");
      }
      if (mutationAttempted) {
        return fail(
          "SAFE_MUTATION_UNCERTAIN",
          "MUTATION_UNCERTAIN",
          "UNKNOWN",
        );
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  directoryIdentity(
    directory: DirectoryHandle,
  ): SafeFsResult<StableDirectoryIdentity> {
    try {
      const state = this.lookupDirectory(directory);
      if (this.isResult(state)) return state;
      return ok(copyStableDirectoryIdentity(state.identity));
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  verifyDirectoryIdentity(
    directory: DirectoryHandle,
    expected: DirectoryIdentityExpectation,
  ): SafeFsResult<StableDirectoryIdentity> {
    try {
      const parsed = parseDirectoryExpectation(expected);
      if (!parsed.ok) return parsed.result;
      const state = this.lookupDirectory(directory);
      if (this.isResult(state)) return state;
      const capError = this.capabilityError(
        ["openat", "fstat", "close", "fcntl"],
        ["oNofollow", "oDirectory", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const revalidated = this.revalidateDirectoryState(state);
      if (!revalidated.ok) return revalidated;
      const actual = revalidated.value;
      const exp = parsed.value;
      if (
        actual.dev !== exp.dev ||
        actual.ino !== exp.ino ||
        (exp.uid !== undefined && actual.uid !== exp.uid) ||
        (exp.gid !== undefined && actual.gid !== exp.gid) ||
        (exp.mode !== undefined && actual.mode !== exp.mode)
      ) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      return ok(actual);
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  fsyncDirectory(directory: DirectoryHandle): SafeFsResult<FsyncResult> {
    try {
      const state = this.lookupDirectory(directory);
      if (this.isResult(state)) return state;
      const capError = this.capabilityError(
        ["openat", "fstat", "fsync", "close", "fcntl"],
        ["oNofollow", "oDirectory", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const revalidated = this.revalidateDirectoryState(state);
      if (!revalidated.ok) return revalidated;
      const sync = this.adapter.fsync(state.fd);
      if (!sync.ok) {
        if (sync.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        return Object.freeze({
          ok: false as const,
          error: mapFsyncError(sync.errno),
        });
      }
      return ok(Object.freeze({ fsyncOk: true as const }));
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  private lookupFile(handle: unknown): FileState | SafeFsResult<never> {
    if (!isObject(handle)) {
      return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
    }
    const state = this.fileHandles.get(handle);
    if (!state || state.kind !== "file") {
      return fail("SAFE_HANDLE_INVALID", "HANDLE_INVALID");
    }
    if (state.closed) {
      return fail("SAFE_HANDLE_CLOSED", "HANDLE_CLOSED");
    }
    return state;
  }

  private filePolicyError(
    snapshot: FileIdentitySnapshot,
    fileClass: FileClass,
  ): SafeFsError | null {
    if (snapshot.nlink !== 1) {
      return makeSafeFsError(
        "SAFE_HARDLINK_REJECTED",
        "HARDLINK_REJECTED",
        "NONE",
      );
    }
    if (
      snapshot.uid !== this.adapter.getuid() ||
      snapshot.gid !== this.adapter.getgid()
    ) {
      return makeSafeFsError("SAFE_OWNER_MISMATCH", "OWNER_MISMATCH", "NONE");
    }
    if (fileClass === "core-file") {
      if (snapshot.mode !== 0o600) {
        return makeSafeFsError(
          "SAFE_PERMISSION_MISMATCH",
          "PERMISSION_MISMATCH",
          "NONE",
        );
      }
    } else if (snapshot.mode !== 0o400 && snapshot.mode !== 0o600) {
      return makeSafeFsError(
        "SAFE_PERMISSION_MISMATCH",
        "PERMISSION_MISMATCH",
        "NONE",
      );
    }
    return null;
  }

  private statFileFd(
    fd: number,
    fileClass: FileClass,
  ): SafeFsResult<FileIdentitySnapshot> {
    const statResult = this.adapter.fstat(fd);
    if (!statResult.ok) {
      if (statResult.capabilityMissing) {
        return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
      }
      return fail("SAFE_IO_ERROR", "IO_ERROR");
    }
    const snapshot = fileIdentityFromNative(statResult.value);
    if (!snapshot.ok) {
      if (snapshot.error.code === "SAFE_SIZE_LIMIT") return snapshot;
      return fail("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH");
    }
    const policy = this.filePolicyError(snapshot.value, fileClass);
    if (policy) {
      return Object.freeze({ ok: false as const, error: policy });
    }
    return snapshot;
  }

  openFile(
    parent: DirectoryHandle,
    name: SafeName,
    fileClass: FileClass,
  ): SafeFsResult<ReadOnlyFileHandle> {
    let ownedFd = -1;
    const closeOwned = (): void => {
      if (ownedFd >= 0) {
        const fd = ownedFd;
        ownedFd = -1;
        this.closeAdapters([fd]);
      }
    };
    try {
      if (fileClass !== "core-file" && fileClass !== "immutable-blob") {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }
      const parentState = this.lookupDirectory(parent);
      if (this.isResult(parentState)) return parentState;
      const parsedName = parseSafeName(name);
      if (!parsedName.ok) return parsedName;
      const capError = this.capabilityError(
        ["openat", "fstat", "close", "fcntl"],
        ["oNofollow", "oNonblock", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      const revalidated = this.revalidateDirectoryState(parentState);
      if (!revalidated.ok) return revalidated;

      const openResult = this.adapter.openat(
        parentState.fd,
        parsedName.value,
        BIONIC_FLAGS.O_RDONLY |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_NONBLOCK |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (!openResult.ok) {
        if (openResult.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        return Object.freeze({
          ok: false as const,
          error: mapFileOpenError(openResult.errno),
        });
      }
      const fd = openResult.value;
      ownedFd = fd;
      if (!this.verifyCloexec(fd)) {
        closeOwned();
        return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED");
      }
      const snapshot = this.statFileFd(fd, fileClass);
      if (!snapshot.ok) {
        closeOwned();
        return snapshot;
      }
      const handle = Object.freeze(Object.create(null)) as ReadOnlyFileHandle;
      this.fileHandles.set(handle, {
        kind: "file",
        closed: false,
        fd,
        fileClass,
        identity: snapshot.value,
      });
      ownedFd = -1;
      return ok(handle);
    } catch {
      closeOwned();
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  verifyFileIdentity(
    file: ReadOnlyFileHandle,
    expected: FileIdentityExpectation,
  ): SafeFsResult<FileIdentitySnapshot> {
    try {
      const parsed = parseFileExpectation(expected);
      if (!parsed.ok) return parsed.result;
      const state = this.lookupFile(file);
      if (this.isResult(state)) return state;
      const capError = this.capabilityError(["fstat"]);
      if (capError) return this.unsupportedResult(capError);
      const snapshot = this.statFileFd(state.fd, state.fileClass);
      if (!snapshot.ok) return snapshot;
      const actual = snapshot.value;
      const exp = parsed.value;
      if (
        actual.dev !== exp.dev ||
        actual.ino !== exp.ino ||
        (exp.uid !== undefined && actual.uid !== exp.uid) ||
        (exp.gid !== undefined && actual.gid !== exp.gid) ||
        (exp.mode !== undefined && actual.mode !== exp.mode) ||
        (exp.nlink !== undefined && actual.nlink !== exp.nlink) ||
        (exp.size !== undefined && actual.size !== exp.size)
      ) {
        return fail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      return ok(copyFileIdentity(actual));
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  verifyLinkCount(
    file: ReadOnlyFileHandle,
  ): SafeFsResult<FileIdentitySnapshot> {
    try {
      const state = this.lookupFile(file);
      if (this.isResult(state)) return state;
      const capError = this.capabilityError(["fstat"]);
      if (capError) return this.unsupportedResult(capError);
      const snapshot = this.statFileFd(state.fd, state.fileClass);
      if (!snapshot.ok) return snapshot;
      return ok(copyFileIdentity(snapshot.value));
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  private hashOrRead(
    file: ReadOnlyFileHandle,
    options: HashOptions,
    collect: boolean,
  ): SafeFsResult<{
    readonly digest: FileDigest;
    readonly bytes: Uint8Array | null;
  }> {
    const parsed = parseHashOptions(options);
    if (!parsed.ok) return parsed.result;
    const state = this.lookupFile(file);
    if (this.isResult(state)) return state;
    const { maxBytes, expected } = parsed.value;
    if (
      collect &&
      state.fileClass === "immutable-blob" &&
      expected === undefined
    ) {
      return fail("SAFE_INVALID_REQUEST", "INVALID_DIGEST");
    }
    const capError = this.capabilityError(["pread", "fstat"]);
    if (capError) return this.unsupportedResult(capError);
    const pre = this.statFileFd(state.fd, state.fileClass);
    if (!pre.ok) return pre;
    const preSnapshot = pre.value;
    if (preSnapshot.size > maxBytes) {
      return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
    }

    const readPass = (
      collectChunks: boolean,
    ): SafeFsResult<{
      readonly hashHex: string;
      readonly offset: number;
      readonly chunks: Buffer[];
    }> => {
      const hash = createHash("sha256");
      const chunks: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const capacity = Math.min(65536, maxBytes - offset + 1);
        if (capacity <= 0) {
          return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
        }
        const chunk = Buffer.alloc(capacity);
        const read = this.adapter.pread(state.fd, chunk, offset);
        if (!read.ok) {
          if (read.capabilityMissing) {
            return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
          }
          if (read.errno === BIONIC_ERRNO.EINTR) continue;
          return fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        const n = read.value;
        if (!Number.isSafeInteger(n) || n < 0 || n > capacity) {
          return fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        if (n === 0) break;
        if (offset + n > maxBytes) {
          return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
        }
        hash.update(chunk.subarray(0, n));
        if (collectChunks) chunks.push(chunk.subarray(0, n));
        offset += n;
      }
      return ok(
        Object.freeze({
          hashHex: hash.digest("hex"),
          offset,
          chunks,
        }),
      );
    };

    const first = readPass(collect);
    if (!first.ok) return first;
    const post1 = this.statFileFd(state.fd, state.fileClass);
    if (!post1.ok) return post1;
    if (
      first.value.offset !== preSnapshot.size ||
      !sameFullFile(preSnapshot, post1.value)
    ) {
      return fail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
    }

    let finalSnapshot = post1.value;
    // When the caller supplies no expected digest, a same-size in-place
    // mutation can complete inside one F2FS timestamp granule. Re-read the
    // same fd once and require an identical digest and identity before
    // returning unverified-by-caller content.
    if (expected === undefined) {
      const second = readPass(false);
      if (!second.ok) return second;
      const post2 = this.statFileFd(state.fd, state.fileClass);
      if (!post2.ok) return post2;
      if (
        second.value.offset !== first.value.offset ||
        second.value.hashHex !== first.value.hashHex ||
        !sameFullFile(finalSnapshot, post2.value)
      ) {
        return fail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      finalSnapshot = post2.value;
    }

    const digestHex = first.value.hashHex as BlobName;
    if (expected !== undefined) {
      if (
        (expected.size !== undefined && expected.size !== first.value.offset) ||
        expected.sha256 !== digestHex
      ) {
        return fail("SAFE_HASH_MISMATCH", "HASH_MISMATCH");
      }
    }
    const digest: FileDigest = Object.freeze({
      sha256: digestHex,
      size: first.value.offset,
      identity: copyFileIdentity(finalSnapshot),
    });
    let bytes: Uint8Array | null = null;
    if (collect) {
      bytes = new Uint8Array(first.value.offset);
      let pos = 0;
      for (const chunk of first.value.chunks) {
        bytes.set(chunk, pos);
        pos += chunk.byteLength;
      }
    }
    return ok(Object.freeze({ digest, bytes }));
  }

  hashFile(
    file: ReadOnlyFileHandle,
    options: HashOptions,
  ): SafeFsResult<FileDigest> {
    try {
      const result = this.hashOrRead(file, options, false);
      if (!result.ok) return result;
      return ok(result.value.digest);
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  readFile(
    file: ReadOnlyFileHandle,
    options: ReadOptions,
  ): SafeFsResult<VerifiedFileBytes> {
    try {
      const result = this.hashOrRead(file, options, true);
      if (!result.ok) return result;
      return ok(
        Object.freeze({
          bytes: result.value.bytes!,
          digest: result.value.digest,
        }),
      );
    } catch {
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED");
    }
  }

  private hashOpenFdTwiceStable(
    fd: number,
    initial: FileIdentitySnapshot,
    maxBytes: number,
  ): SafeFsResult<{
    readonly digest: BlobName;
    readonly size: number;
    readonly identity: FileIdentitySnapshot;
  }> {
    if (initial.size > maxBytes) {
      return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
    }
    const readPass = (): SafeFsResult<{
      readonly digest: string;
      readonly offset: number;
    }> => {
      const hash = createHash("sha256");
      let offset = 0;
      for (;;) {
        const capacity = Math.min(65536, maxBytes - offset + 1);
        if (capacity <= 0) {
          return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
        }
        const chunk = Buffer.alloc(capacity);
        const read = this.adapter.pread(fd, chunk, offset);
        if (!read.ok) {
          if (read.capabilityMissing) {
            return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
          }
          if (read.errno === BIONIC_ERRNO.EINTR) continue;
          return fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        const n = read.value;
        if (!Number.isSafeInteger(n) || n < 0 || n > capacity) {
          return fail("SAFE_IO_ERROR", "IO_ERROR");
        }
        if (n === 0) break;
        if (offset + n > maxBytes) {
          return fail("SAFE_SIZE_LIMIT", "SIZE_LIMIT_EXCEEDED");
        }
        hash.update(chunk.subarray(0, n));
        offset += n;
      }
      return ok(Object.freeze({ digest: hash.digest("hex"), offset }));
    };

    const first = readPass();
    if (!first.ok) return first;
    const post1 = this.statFileFd(fd, "immutable-blob");
    if (!post1.ok) return post1;
    if (
      first.value.offset !== initial.size ||
      !sameFullFile(initial, post1.value)
    ) {
      return fail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
    }
    const second = readPass();
    if (!second.ok) return second;
    const post2 = this.statFileFd(fd, "immutable-blob");
    if (!post2.ok) return post2;
    if (
      second.value.offset !== first.value.offset ||
      second.value.digest !== first.value.digest ||
      !sameFullFile(post1.value, post2.value)
    ) {
      return fail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
    }
    return ok(
      Object.freeze({
        digest: first.value.digest as BlobName,
        size: first.value.offset,
        identity: copyFileIdentity(post2.value),
      }),
    );
  }

  private precheckExistingObject(
    state: DirectoryState,
    blobName: BlobName,
  ): SafeFsResult<boolean> {
    let fd = -1;
    try {
      const openResult = this.adapter.openat(
        state.fd,
        blobName,
        BIONIC_FLAGS.O_RDONLY |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_NONBLOCK |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (!openResult.ok) {
        if (openResult.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        const errno = openResult.errno;
        if (errno === BIONIC_ERRNO.ENOENT) {
          return ok(false);
        }
        if (errno === BIONIC_ERRNO.ELOOP) {
          return fail("SAFE_OBJECT_INVALID", "SYMLINK_REJECTED", "NONE");
        }
        if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
          return fail("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED", "NONE");
        }
        if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
          return fail("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT", "NONE");
        }
        if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
          return fail("SAFE_OBJECT_INVALID", "TYPE_MISMATCH", "NONE");
        }
        return fail("SAFE_IO_ERROR", "IO_ERROR", "NONE");
      }
      fd = openResult.value;
      const closeTarget = (): void => {
        if (fd >= 0) {
          const x = fd;
          fd = -1;
          this.adapter.close(x);
        }
      };
      const failInvalid = <T>(reason: SafeFsError["reason"]): SafeFsResult<T> => {
        closeTarget();
        return fail("SAFE_OBJECT_INVALID", reason, "NONE");
      };
      const failOperational = <T>(
        code: SafeFsError["code"],
        reason: SafeFsError["reason"],
      ): SafeFsResult<T> => {
        closeTarget();
        return fail(code, reason, "NONE");
      };
      if (!this.verifyCloexec(fd)) {
        return failOperational(
          "SAFE_UNSUPPORTED_PLATFORM",
          "CAPABILITY_UNVERIFIED",
        );
      }
      const statResult = this.adapter.fstat(fd);
      if (!statResult.ok) {
        return failOperational(
          statResult.capabilityMissing
            ? "SAFE_UNSUPPORTED_PLATFORM"
            : "SAFE_IO_ERROR",
          statResult.capabilityMissing ? "CAPABILITY_MISSING" : "IO_ERROR",
        );
      }
      const snapRes = fileIdentityFromNative(statResult.value);
      if (!snapRes.ok) {
        return failInvalid(
          snapRes.error.code === "SAFE_SIZE_LIMIT"
            ? "SIZE_LIMIT_EXCEEDED"
            : "TYPE_MISMATCH",
        );
      }
      const snap = snapRes.value;
      const policyReason = inspectPolicyReason(
        snap,
        HARD_MAX_BYTES,
        undefined,
        this.adapter.getuid(),
        this.adapter.getgid(),
      );
      if (policyReason) return failInvalid(policyReason);
      const hash = this.hashOpenFdTwiceStable(fd, snap, HARD_MAX_BYTES);
      if (!hash.ok) {
        if (hash.error.code === "SAFE_IO_ERROR") {
          return failOperational("SAFE_IO_ERROR", "IO_ERROR");
        }
        if (hash.error.code === "SAFE_UNSUPPORTED_PLATFORM") {
          return failOperational(
            hash.error.code,
            hash.error.reason,
          );
        }
        if (hash.error.code === "SAFE_SIZE_LIMIT") {
          return failInvalid("SIZE_LIMIT_EXCEEDED");
        }
        return failInvalid("IDENTITY_MISMATCH");
      }
      if (hash.value.digest !== blobName) {
        return failInvalid("HASH_MISMATCH");
      }
      const closeResult = this.adapter.close(fd);
      fd = -1;
      if (!closeResult.ok) {
        return fail(
          "SAFE_IO_ERROR",
          "IO_ERROR",
          "NONE",
        );
      }
      return ok(true);
    } catch {
      if (fd >= 0) {
        const x = fd;
        fd = -1;
        try {
          this.adapter.close(x);
        } catch {
          // best-effort close
        }
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "NONE");
    }
  }

  writeTemporaryFile(
    request: WriteTempRequest,
  ): SafeFsResult<TempFileProof> {
    let tempFd = -1;
    let tempPossible = false;
    let createAttempted = false;
    try {
      const shape = parseWriteTempRequestShape(request);
      if (!shape.ok) return shape.result;
      const expectedTmpDir = parseStableDirectoryIdentity(
        shape.value.expectedTmpDir,
      );
      if (!expectedTmpDir.ok) {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }
      const expectedRoot = parseRootChainBindingInput(shape.value.expectedRoot);
      if (!expectedRoot.ok) return expectedRoot.result;
      const state = this.lookupDirectory(shape.value.tmpDir);
      if (this.isResult(state)) return state;
      const tempName = parseTempName(shape.value.tempName);
      if (!tempName.ok) return tempName;
      let expectedSha256: BlobName | undefined;
      if (shape.value.expectedSha256 !== undefined) {
        const parsedDigest = parseBlobName(shape.value.expectedSha256);
        if (!parsedDigest.ok) {
          return fail("SAFE_INVALID_REQUEST", "INVALID_DIGEST");
        }
        expectedSha256 = parsedDigest.value;
      }
      const capError = this.capabilityError(
        ["openat", "write", "fstat", "fsync", "close", "fcntl"],
        ["oCreat", "oExcl", "oNofollow", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      if (
        expectedRoot.value.rootKey !== state.rootKey ||
        !sameStableChain(expectedRoot.value.chain, state.rootSnapshot.chain)
      ) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const rootTerminalMatches =
        state.segments.length > 0 ||
        sameStableDirectory(
          expectedTmpDir.value,
          expectedRoot.value.chain[expectedRoot.value.chain.length - 1]!,
        );
      if (
        !sameStableDirectory(expectedTmpDir.value, state.identity) ||
        !rootTerminalMatches
      ) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const revalidated = this.revalidateDirectoryState(state);
      if (!revalidated.ok) return revalidated;
      if (!sameStableDirectory(revalidated.value, expectedTmpDir.value)) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }

      createAttempted = true;
      const openResult = this.adapter.openat(
        state.fd,
        tempName.value,
        BIONIC_FLAGS.O_WRONLY |
          BIONIC_FLAGS.O_CREAT |
          BIONIC_FLAGS.O_EXCL |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_CLOEXEC,
        0o600,
      );
      if (!openResult.ok) {
        if (openResult.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        const errno = openResult.errno;
        if (errno === BIONIC_ERRNO.EEXIST) {
          return fail("SAFE_ALREADY_EXISTS", "ALREADY_EXISTS");
        }
        if (errno === BIONIC_ERRNO.ELOOP) {
          return fail("SAFE_SYMLINK_REJECTED", "SYMLINK_REJECTED");
        }
        if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
          return fail("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH");
        }
        if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
          return fail("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED");
        }
        if (errno === BIONIC_ERRNO.ENAMETOOLONG) {
          return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT");
        }
        if (errno === BIONIC_ERRNO.EINVAL) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_UNVERIFIED");
        }
        if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
          return fail("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT");
        }
        return fail("SAFE_MUTATION_UNCERTAIN", "MUTATION_UNCERTAIN", "UNKNOWN");
      }
      tempFd = openResult.value;
      tempPossible = true;
      const closeTemp = (): void => {
        if (tempFd >= 0) {
          const fd = tempFd;
          tempFd = -1;
          this.closeAdapters([fd]);
        }
      };
      const tempFail = <T>(
        code: SafeFsError["code"],
        reason: SafeFsError["reason"],
        sideEffect: SafeFsError["sideEffect"] = "TEMP_ONLY",
      ): SafeFsResult<T> => {
        closeTemp();
        return fail(code, reason, sideEffect);
      };
      const mapTempFsync = (errno: number): SafeFsError =>
        withSideEffect(mapFsyncError(errno), "TEMP_ONLY");

      if (!this.verifyCloexec(tempFd)) {
        return tempFail(
          "SAFE_UNSUPPORTED_PLATFORM",
          "CAPABILITY_UNVERIFIED",
        );
      }
      const initial = this.statFileFd(tempFd, "core-file");
      if (!initial.ok) {
        return tempFail(initial.error.code, initial.error.reason);
      }
      if (initial.value.size !== 0) {
        return tempFail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }

      const bytes = shape.value.bytes;
      const hash = createHash("sha256");
      let offset = 0;
      while (offset < bytes.byteLength) {
        const writeResult = this.adapter.write(
          tempFd,
          bytes.subarray(offset),
        );
        if (!writeResult.ok) {
          if (writeResult.capabilityMissing) {
            return tempFail(
              "SAFE_UNSUPPORTED_PLATFORM",
              "CAPABILITY_MISSING",
            );
          }
          if (writeResult.errno === BIONIC_ERRNO.EINTR) continue;
          if (
            writeResult.errno === BIONIC_ERRNO.ENOSPC ||
            writeResult.errno === BIONIC_ERRNO.EDQUOT
          ) {
            return tempFail("SAFE_STORAGE_FULL", "STORAGE_FULL");
          }
          return tempFail("SAFE_IO_ERROR", "IO_ERROR");
        }
        const n = writeResult.value;
        if (!Number.isSafeInteger(n) || n <= 0) {
          return tempFail("SAFE_IO_ERROR", "IO_ERROR");
        }
        if (offset + n > bytes.byteLength) {
          return tempFail("SAFE_IO_ERROR", "IO_ERROR");
        }
        hash.update(bytes.subarray(offset, offset + n));
        offset += n;
      }
      const computedSha = hash.digest("hex") as BlobName;
      if (expectedSha256 !== undefined && computedSha !== expectedSha256) {
        return tempFail("SAFE_HASH_MISMATCH", "HASH_MISMATCH");
      }

      const finalPre = this.statFileFd(tempFd, "core-file");
      if (!finalPre.ok) {
        return tempFail(finalPre.error.code, finalPre.error.reason);
      }
      if (
        finalPre.value.size !== bytes.byteLength ||
        !sameIdentityExceptSize(initial.value, finalPre.value)
      ) {
        return tempFail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      const fileSync = this.adapter.fsync(tempFd);
      if (!fileSync.ok) {
        if (fileSync.capabilityMissing) {
          return tempFail(
            "SAFE_UNSUPPORTED_PLATFORM",
            "CAPABILITY_MISSING",
          );
        }
        const mapped = mapTempFsync(fileSync.errno);
        return tempFail(mapped.code, mapped.reason);
      }
      const finalPost = this.statFileFd(tempFd, "core-file");
      if (!finalPost.ok) {
        return tempFail(finalPost.error.code, finalPost.error.reason);
      }
      if (
        finalPost.value.size !== bytes.byteLength ||
        !sameIdentityExceptSize(initial.value, finalPost.value) ||
        !sameStableFile(finalPre.value, finalPost.value)
      ) {
        return tempFail("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }

      const dirSync = this.adapter.fsync(state.fd);
      if (!dirSync.ok) {
        if (dirSync.capabilityMissing) {
          return tempFail(
            "SAFE_UNSUPPORTED_PLATFORM",
            "CAPABILITY_MISSING",
          );
        }
        const mapped = mapTempFsync(dirSync.errno);
        return tempFail(mapped.code, mapped.reason);
      }
      const dirStat = this.adapter.fstat(state.fd);
      if (!dirStat.ok) {
        return tempFail(
          dirStat.capabilityMissing
            ? "SAFE_UNSUPPORTED_PLATFORM"
            : "SAFE_IO_ERROR",
          dirStat.capabilityMissing ? "CAPABILITY_MISSING" : "IO_ERROR",
        );
      }
      const dirStable = stableIdentityFromNative(dirStat.value);
      if (
        !dirStable.ok ||
        !sameStableDirectory(dirStable.value, state.identity)
      ) {
        return tempFail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const postCreateDir = this.revalidateDirectoryState(state);
      if (!postCreateDir.ok) {
        return tempFail(postCreateDir.error.code, postCreateDir.error.reason);
      }
      if (!sameStableDirectory(postCreateDir.value, expectedTmpDir.value)) {
        return tempFail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }

      const closingFd = tempFd;
      tempFd = -1;
      const closeResult = this.adapter.close(closingFd);
      if (!closeResult.ok) {
        return fail(
          closeResult.capabilityMissing
            ? "SAFE_UNSUPPORTED_PLATFORM"
            : "SAFE_IO_ERROR",
          closeResult.capabilityMissing ? "CAPABILITY_MISSING" : "IO_ERROR",
          "TEMP_ONLY",
        );
      }
      const proof: TempFileProof = deepFreeze({
        kind: "safe-temp-proof-v1" as const,
        tempName: tempName.value,
        tempDirIdentity: copyStableDirectoryIdentity(dirStable.value),
        identity: copyFileIdentity(finalPost.value),
        sha256: computedSha,
        size: bytes.byteLength,
        fsyncFileOk: true as const,
        fsyncTempDirOk: true as const,
      });
      return ok(proof);
    } catch {
      if (tempFd >= 0) {
        const fd = tempFd;
        tempFd = -1;
        try {
          this.adapter.close(fd);
        } catch {
          // best-effort cleanup of an internally-owned descriptor
        }
      }
      if (tempPossible) {
        return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "TEMP_ONLY");
      }
      if (createAttempted) {
        return fail(
          "SAFE_MUTATION_UNCERTAIN",
          "MUTATION_UNCERTAIN",
          "UNKNOWN",
        );
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "NONE");
    }
  }

  inspectImmutableObject(
    request: InspectObjectRequest,
  ): SafeFsResult<ObjectInspection> {
    let fd = -1;
    try {
      const shape = parseInspectObjectRequestShape(request);
      if (!shape.ok) return shape.result;
      const expectedObjects = parseStableDirectoryIdentity(
        shape.value.expectedObjectsDir,
      );
      if (!expectedObjects.ok) {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }
      const expectedRoot = parseRootChainBindingInput(shape.value.expectedRoot);
      if (!expectedRoot.ok) return expectedRoot.result;
      const state = this.lookupDirectory(shape.value.objectsDir);
      if (this.isResult(state)) return state;
      const blobName = parseBlobName(shape.value.blobName);
      if (!blobName.ok) return blobName;
      const capError = this.capabilityError(
        ["openat", "pread", "fstat", "close", "fcntl"],
        ["oNofollow", "oNonblock", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);
      if (
        expectedRoot.value.rootKey !== state.rootKey ||
        !sameStableChain(expectedRoot.value.chain, state.rootSnapshot.chain) ||
        !sameStableDirectory(expectedObjects.value, state.identity)
      ) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const revalidated = this.revalidateDirectoryState(state);
      if (!revalidated.ok) return revalidated;
      if (!sameStableDirectory(revalidated.value, expectedObjects.value)) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }

      const openResult = this.adapter.openat(
        state.fd,
        blobName.value,
        BIONIC_FLAGS.O_RDONLY |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_NONBLOCK |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (!openResult.ok) {
        if (openResult.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        const errno = openResult.errno;
        if (errno === BIONIC_ERRNO.ENOENT) {
          return ok(
            deepFreeze({
              state: "ABSENT" as const,
              blobName: blobName.value,
            }),
          );
        }
        if (errno === BIONIC_ERRNO.ELOOP) {
          return fail(
            "SAFE_OBJECT_INVALID",
            "SYMLINK_REJECTED",
            "NONE",
          );
        }
        if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
          return fail("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED", "NONE");
        }
        if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
          return fail("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT", "NONE");
        }
        if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
          return fail("SAFE_OBJECT_INVALID", "TYPE_MISMATCH", "NONE");
        }
        return fail("SAFE_IO_ERROR", "IO_ERROR", "NONE");
      }
      fd = openResult.value;
      const closeFd = (): void => {
        if (fd >= 0) {
          const toClose = fd;
          fd = -1;
          this.adapter.close(toClose);
        }
      };
      const failInspect = <T>(
        code: SafeFsError["code"],
        reason: SafeFsError["reason"],
      ): SafeFsResult<T> => {
        closeFd();
        return fail(code, reason, "NONE");
      };
      if (!this.verifyCloexec(fd)) {
        return failInspect(
          "SAFE_UNSUPPORTED_PLATFORM",
          "CAPABILITY_UNVERIFIED",
        );
      }
      const preStat = this.adapter.fstat(fd);
      if (!preStat.ok) {
        return failInspect(
          preStat.capabilityMissing
            ? "SAFE_UNSUPPORTED_PLATFORM"
            : "SAFE_IO_ERROR",
          preStat.capabilityMissing ? "CAPABILITY_MISSING" : "IO_ERROR",
        );
      }
      const preSnapshotRes = fileIdentityFromNative(preStat.value);
      if (!preSnapshotRes.ok) {
        if (preSnapshotRes.error.code === "SAFE_SIZE_LIMIT") {
          return failInspect("SAFE_OBJECT_INVALID", "SIZE_LIMIT_EXCEEDED");
        }
        return failInspect("SAFE_OBJECT_INVALID", "TYPE_MISMATCH");
      }
      const preSnapshot = preSnapshotRes.value;
      const prePolicy = inspectPolicyReason(
        preSnapshot,
        shape.value.maxBytes,
        shape.value.expectedSize,
        this.adapter.getuid(),
        this.adapter.getgid(),
      );
      if (prePolicy) {
        return failInspect("SAFE_OBJECT_INVALID", prePolicy);
      }

      const readPass = (): SafeFsResult<{
        readonly digest: string;
        readonly offset: number;
      }> => {
        const hash = createHash("sha256");
        let offset = 0;
        for (;;) {
          const capacity = Math.min(
            65536,
            shape.value.maxBytes - offset + 1,
          );
          if (capacity <= 0) {
            return fail(
              "SAFE_OBJECT_INVALID",
              "SIZE_LIMIT_EXCEEDED",
              "NONE",
            );
          }
          const chunk = Buffer.alloc(capacity);
          const readResult = this.adapter.pread(fd, chunk, offset);
          if (!readResult.ok) {
            if (readResult.capabilityMissing) {
              return fail(
                "SAFE_UNSUPPORTED_PLATFORM",
                "CAPABILITY_MISSING",
                "NONE",
              );
            }
            if (readResult.errno === BIONIC_ERRNO.EINTR) continue;
            return fail("SAFE_IO_ERROR", "IO_ERROR", "NONE");
          }
          const n = readResult.value;
          if (!Number.isSafeInteger(n) || n < 0 || n > capacity) {
            return fail("SAFE_IO_ERROR", "IO_ERROR", "NONE");
          }
          if (n === 0) break;
          if (offset + n > shape.value.maxBytes) {
            return fail(
              "SAFE_OBJECT_INVALID",
              "SIZE_LIMIT_EXCEEDED",
              "NONE",
            );
          }
          hash.update(chunk.subarray(0, n));
          offset += n;
        }
        return ok(Object.freeze({ digest: hash.digest("hex"), offset }));
      };

      const first = readPass();
      if (!first.ok) {
        closeFd();
        return first;
      }
      const post1Stat = this.adapter.fstat(fd);
      if (!post1Stat.ok) {
        return failInspect("SAFE_IO_ERROR", "IO_ERROR");
      }
      const post1Res = fileIdentityFromNative(post1Stat.value);
      if (!post1Res.ok) {
        return failInspect("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      const post1Snapshot = post1Res.value;
      if (
        first.value.offset !== preSnapshot.size ||
        !sameFullFile(preSnapshot, post1Snapshot)
      ) {
        return failInspect("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      if (first.value.digest !== blobName.value) {
        return failInspect("SAFE_OBJECT_INVALID", "HASH_MISMATCH");
      }

      // Second bounded pass catches a same-size in-place mutation that
      // completes inside a single F2FS timestamp granule.
      const second = readPass();
      if (!second.ok) {
        closeFd();
        return second;
      }
      const post2Stat = this.adapter.fstat(fd);
      if (!post2Stat.ok) {
        return failInspect("SAFE_IO_ERROR", "IO_ERROR");
      }
      const post2Res = fileIdentityFromNative(post2Stat.value);
      if (!post2Res.ok) {
        return failInspect("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      const post2Snapshot = post2Res.value;
      if (
        second.value.offset !== first.value.offset ||
        second.value.digest !== first.value.digest ||
        !sameFullFile(post1Snapshot, post2Snapshot)
      ) {
        return failInspect("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      if (second.value.digest !== blobName.value) {
        return failInspect("SAFE_OBJECT_INVALID", "HASH_MISMATCH");
      }

      const closeResult = this.adapter.close(fd);
      fd = -1;
      if (!closeResult.ok) {
        return fail(
          closeResult.capabilityMissing
            ? "SAFE_UNSUPPORTED_PLATFORM"
            : "SAFE_IO_ERROR",
          closeResult.capabilityMissing ? "CAPABILITY_MISSING" : "IO_ERROR",
          "NONE",
        );
      }
      const proof = deepFreeze({
        blobName: blobName.value,
        sha256: blobName.value,
        size: first.value.offset,
        identity: copyFileIdentity(post2Snapshot),
      });
      return ok(
        deepFreeze({
          state: "PRESENT_VERIFIED" as const,
          proof,
        }),
      );
    } catch {
      if (fd >= 0) {
        const toClose = fd;
        fd = -1;
        try {
          this.adapter.close(toClose);
        } catch {
          // best-effort close
        }
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "NONE");
    }
  }

  publishImmutableBlob(
    request: PublishBlobRequest,
  ): SafeFsResult<PublishBlobOutcome> {
    let tempFd = -1;
    let objFd = -1;
    let mutationAttempted = false;
    let renameApplied = false;
    try {
      const shape = parsePublishBlobRequestShape(request);
      if (!shape.ok) return shape.result;
      const expectedTmp = parseStableDirectoryIdentity(
        shape.value.expectedTmpDir,
      );
      if (!expectedTmp.ok) {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }
      const expectedObj = parseStableDirectoryIdentity(
        shape.value.expectedObjectsDir,
      );
      if (!expectedObj.ok) {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }
      const expectedRoot = parseRootChainBindingInput(shape.value.expectedRoot);
      if (!expectedRoot.ok) return expectedRoot.result;
      const proof = parseTempFileProofInput(shape.value.expectedTemp);
      if (!proof.ok) return proof.result;
      const tmpState = this.lookupDirectory(shape.value.tmpDir);
      if (this.isResult(tmpState)) return tmpState;
      const objState = this.lookupDirectory(shape.value.objectsDir);
      if (this.isResult(objState)) return objState;
      const tempName = parseTempName(shape.value.tempName);
      if (!tempName.ok) return tempName;
      const blobName = parseBlobName(shape.value.blobName);
      if (!blobName.ok) return blobName;
      if (
        proof.value.tempName !== tempName.value ||
        proof.value.sha256 !== blobName.value
      ) {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }

      if (this.adapter.adapterKind === "unavailable") {
        return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
      }
      if (this.adapter.requiredCapabilities.renameat2 !== "CONFIRMED") {
        return fail(
          "SAFE_NO_REPLACE_UNSUPPORTED",
          "NO_REPLACE_UNSUPPORTED",
          "NONE",
        );
      }
      const capError = this.capabilityError(
        ["openat", "pread", "fstat", "fsync", "close", "fcntl", "renameat2"],
        ["oNofollow", "oNonblock", "oCloexec"],
      );
      if (capError) return this.unsupportedResult(capError);

      if (
        expectedRoot.value.rootKey !== tmpState.rootKey ||
        tmpState.rootKey !== objState.rootKey ||
        !sameStableChain(expectedRoot.value.chain, tmpState.rootSnapshot.chain) ||
        !sameStableChain(
          tmpState.rootSnapshot.chain,
          objState.rootSnapshot.chain,
        ) ||
        !sameStableDirectory(expectedTmp.value, tmpState.identity) ||
        !sameStableDirectory(expectedObj.value, objState.identity) ||
        !sameStableDirectory(
          proof.value.tempDirIdentity,
          expectedTmp.value,
        ) ||
        expectedTmp.value.dev !== expectedObj.value.dev
      ) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      if (
        proof.value.identity.uid !== this.adapter.getuid() ||
        proof.value.identity.gid !== this.adapter.getgid()
      ) {
        return fail("SAFE_INVALID_REQUEST", "INVALID_INPUT");
      }

      const startTmp = this.revalidateDirectoryState(tmpState);
      if (!startTmp.ok) return startTmp;
      if (!sameStableDirectory(startTmp.value, expectedTmp.value)) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const startObj = this.revalidateDirectoryState(objState);
      if (!startObj.ok) return startObj;
      if (!sameStableDirectory(startObj.value, expectedObj.value)) {
        return fail("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }

      const existing = this.precheckExistingObject(
        objState,
        blobName.value,
      );
      if (!existing.ok) return existing;
      if (existing.value) {
        return fail(
          "SAFE_OBJECT_ALREADY_EXISTS",
          "OBJECT_ALREADY_EXISTS",
          "NONE",
        );
      }

      const tempOpen = this.adapter.openat(
        tmpState.fd,
        tempName.value,
        BIONIC_FLAGS.O_RDONLY |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_NONBLOCK |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (!tempOpen.ok) {
        if (tempOpen.capabilityMissing) {
          return fail("SAFE_UNSUPPORTED_PLATFORM", "CAPABILITY_MISSING");
        }
        const errno = tempOpen.errno;
        if (errno === BIONIC_ERRNO.ENOENT) {
          return fail("SAFE_NOT_FOUND", "NOT_FOUND", "NONE");
        }
        if (errno === BIONIC_ERRNO.ELOOP) {
          return fail("SAFE_SYMLINK_REJECTED", "SYMLINK_REJECTED", "NONE");
        }
        if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
          return fail("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED", "NONE");
        }
        if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
          return fail("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT", "NONE");
        }
        return fail("SAFE_IO_ERROR", "IO_ERROR", "NONE");
      }
      tempFd = tempOpen.value;
      const closeTempOnly = (): void => {
        if (tempFd >= 0) {
          const fd = tempFd;
          tempFd = -1;
          this.adapter.close(fd);
        }
      };
      const closeAllFds = (): void => {
        if (objFd >= 0) {
          const fd = objFd;
          objFd = -1;
          this.adapter.close(fd);
        }
        closeTempOnly();
      };
      const failPre = <T>(
        code: SafeFsError["code"],
        reason: SafeFsError["reason"],
        sideEffect: SafeFsError["sideEffect"] = "NONE",
      ): SafeFsResult<T> => {
        closeTempOnly();
        return fail(code, reason, sideEffect);
      };
      const failApplied = <T>(
        code: SafeFsError["code"],
        reason: SafeFsError["reason"],
      ): SafeFsResult<T> => {
        closeAllFds();
        return fail(code, reason, "APPLIED");
      };

      if (!this.verifyCloexec(tempFd)) {
        return failPre(
          "SAFE_UNSUPPORTED_PLATFORM",
          "CAPABILITY_UNVERIFIED",
        );
      }
      const tempSnapshotRes = this.statFileFd(tempFd, "immutable-blob");
      if (!tempSnapshotRes.ok) {
        return failPre(
          tempSnapshotRes.error.code,
          tempSnapshotRes.error.reason,
        );
      }
      const tempSnapshot = tempSnapshotRes.value;
      if (
        tempSnapshot.mode !== 0o600 ||
        tempSnapshot.size !== proof.value.size ||
        !sameStableFile(tempSnapshot, proof.value.identity)
      ) {
        return failPre("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      const tempHash = this.hashOpenFdTwiceStable(
        tempFd,
        tempSnapshot,
        HARD_MAX_BYTES,
      );
      if (!tempHash.ok) {
        if (tempHash.error.code === "SAFE_IO_ERROR") {
          return failPre("SAFE_IO_ERROR", "IO_ERROR");
        }
        if (tempHash.error.code === "SAFE_UNSUPPORTED_PLATFORM") {
          return failPre(tempHash.error.code, tempHash.error.reason);
        }
        if (tempHash.error.code === "SAFE_SIZE_LIMIT") {
          return failPre("SAFE_HASH_MISMATCH", "HASH_MISMATCH");
        }
        return failPre("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      if (tempHash.value.digest !== blobName.value) {
        return failPre("SAFE_HASH_MISMATCH", "HASH_MISMATCH");
      }

      const preRenameTmp = this.revalidateDirectoryState(tmpState);
      if (!preRenameTmp.ok) {
        return failPre("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      if (!sameStableDirectory(preRenameTmp.value, expectedTmp.value)) {
        return failPre("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const preRenameObj = this.revalidateDirectoryState(objState);
      if (!preRenameObj.ok) {
        return failPre("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      if (!sameStableDirectory(preRenameObj.value, expectedObj.value)) {
        return failPre("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }

      mutationAttempted = true;
      const renameResult = this.adapter.renameat2(
        tmpState.fd,
        tempName.value,
        objState.fd,
        blobName.value,
        BIONIC_FLAGS.RENAME_NOREPLACE,
      );
      if (!renameResult.ok) {
        if (renameResult.capabilityMissing) {
          return failPre(
            "SAFE_UNSUPPORTED_PLATFORM",
            "CAPABILITY_MISSING",
          );
        }
        const errno = renameResult.errno;
        if (errno === BIONIC_ERRNO.EEXIST) {
          return failPre(
            "SAFE_OBJECT_ALREADY_EXISTS",
            "OBJECT_ALREADY_EXISTS",
          );
        }
        if (
          errno === BIONIC_ERRNO.ENOSYS ||
          errno === BIONIC_ERRNO.EINVAL ||
          errno === BIONIC_ERRNO.EOPNOTSUPP
        ) {
          return failPre(
            "SAFE_NO_REPLACE_UNSUPPORTED",
            "NO_REPLACE_UNSUPPORTED",
          );
        }
        if (errno === BIONIC_ERRNO.EXDEV) {
          return failPre("SAFE_TARGET_CHANGED", "CROSS_DEVICE");
        }
        if (errno === BIONIC_ERRNO.ENOENT) {
          return failPre("SAFE_NOT_FOUND", "NOT_FOUND");
        }
        if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
          return failPre("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED");
        }
        if (errno === BIONIC_ERRNO.ENOSPC || errno === BIONIC_ERRNO.EDQUOT) {
          return failPre("SAFE_STORAGE_FULL", "STORAGE_FULL");
        }
        if (errno === BIONIC_ERRNO.ENOTDIR || errno === BIONIC_ERRNO.EISDIR) {
          return failPre("SAFE_TYPE_MISMATCH", "TYPE_MISMATCH");
        }
        if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
          return failPre("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT");
        }
        return failPre(
          "SAFE_MUTATION_UNCERTAIN",
          "MUTATION_UNCERTAIN",
          "UNKNOWN",
        );
      }
      renameApplied = true;

      const anchorResult = this.statFileFd(tempFd, "immutable-blob");
      if (!anchorResult.ok) {
        return failApplied(anchorResult.error.code, anchorResult.error.reason);
      }
      const anchorSnapshot = anchorResult.value;
      if (
        anchorSnapshot.mode !== 0o600 ||
        anchorSnapshot.size !== proof.value.size ||
        !sameStableFile(anchorSnapshot, proof.value.identity)
      ) {
        return failApplied("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }

      const objOpen = this.adapter.openat(
        objState.fd,
        blobName.value,
        BIONIC_FLAGS.O_RDONLY |
          BIONIC_FLAGS.O_NOFOLLOW |
          BIONIC_FLAGS.O_NONBLOCK |
          BIONIC_FLAGS.O_CLOEXEC,
        0,
      );
      if (!objOpen.ok) {
        if (objOpen.capabilityMissing) {
          return failApplied(
            "SAFE_UNSUPPORTED_PLATFORM",
            "CAPABILITY_MISSING",
          );
        }
        const errno = objOpen.errno;
        if (errno === BIONIC_ERRNO.EACCES || errno === BIONIC_ERRNO.EPERM) {
          return failApplied("SAFE_PERMISSION_DENIED", "PERMISSION_DENIED");
        }
        if (errno === BIONIC_ERRNO.EMFILE || errno === BIONIC_ERRNO.ENFILE) {
          return failApplied("SAFE_RESOURCE_LIMIT", "RESOURCE_LIMIT");
        }
        if (errno === BIONIC_ERRNO.EIO) {
          return failApplied("SAFE_IO_ERROR", "IO_ERROR");
        }
        return failApplied("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      objFd = objOpen.value;
      if (!this.verifyCloexec(objFd)) {
        return failApplied(
          "SAFE_UNSUPPORTED_PLATFORM",
          "CAPABILITY_UNVERIFIED",
        );
      }
      const objStat = this.statFileFd(objFd, "immutable-blob");
      if (!objStat.ok) {
        return failApplied(objStat.error.code, objStat.error.reason);
      }
      const objSnapshot = objStat.value;
      if (
        objSnapshot.mode !== 0o600 ||
        !sameStableFile(objSnapshot, anchorSnapshot) ||
        !sameStableFile(objSnapshot, proof.value.identity)
      ) {
        return failApplied("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      const objHash = this.hashOpenFdTwiceStable(
        objFd,
        objSnapshot,
        HARD_MAX_BYTES,
      );
      if (!objHash.ok) {
        if (objHash.error.code === "SAFE_IO_ERROR") {
          return failApplied("SAFE_IO_ERROR", "IO_ERROR");
        }
        if (objHash.error.code === "SAFE_UNSUPPORTED_PLATFORM") {
          return failApplied(objHash.error.code, objHash.error.reason);
        }
        if (objHash.error.code === "SAFE_SIZE_LIMIT") {
          return failApplied("SAFE_HASH_MISMATCH", "HASH_MISMATCH");
        }
        return failApplied("SAFE_IDENTITY_MISMATCH", "IDENTITY_MISMATCH");
      }
      if (objHash.value.digest !== blobName.value) {
        return failApplied("SAFE_HASH_MISMATCH", "HASH_MISMATCH");
      }

      const dirSync = this.adapter.fsync(objState.fd);
      if (!dirSync.ok) {
        if (dirSync.capabilityMissing) {
          return failApplied(
            "SAFE_UNSUPPORTED_PLATFORM",
            "CAPABILITY_MISSING",
          );
        }
        if (
          dirSync.errno === BIONIC_ERRNO.ENOSPC ||
          dirSync.errno === BIONIC_ERRNO.EDQUOT
        ) {
          return failApplied("SAFE_STORAGE_FULL", "STORAGE_FULL");
        }
        return failApplied("SAFE_FSYNC_FAILED", "FSYNC_FAILED");
      }

      const postTmp = this.revalidateDirectoryState(tmpState);
      if (!postTmp.ok) {
        return failApplied("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      if (!sameStableDirectory(postTmp.value, expectedTmp.value)) {
        return failApplied("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      const postObj = this.revalidateDirectoryState(objState);
      if (!postObj.ok) {
        return failApplied("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }
      if (!sameStableDirectory(postObj.value, expectedObj.value)) {
        return failApplied("SAFE_TARGET_CHANGED", "TARGET_CHANGED");
      }

      const closeObj = this.adapter.close(objFd);
      objFd = -1;
      const closeTemp = this.adapter.close(tempFd);
      tempFd = -1;
      if (!closeObj.ok || !closeTemp.ok) {
        const closeFailed = !closeObj.ok ? closeObj : closeTemp;
        return fail(
          closeFailed.capabilityMissing
            ? "SAFE_UNSUPPORTED_PLATFORM"
            : "SAFE_IO_ERROR",
          closeFailed.capabilityMissing ? "CAPABILITY_MISSING" : "IO_ERROR",
          "APPLIED",
        );
      }

      const outcome: PublishBlobOutcome = deepFreeze({
        status: "PUBLISHED" as const,
        proof: {
          blobName: blobName.value,
          sha256: objHash.value.digest,
          size: objHash.value.size,
          identity: copyFileIdentity(objHash.value.identity),
        },
        objectsDirIdentity: copyStableDirectoryIdentity(postObj.value),
        rootChain: Object.freeze(
          expectedRoot.value.chain.map((item) =>
            copyStableDirectoryIdentity(item),
          ),
        ),
        fsyncObjectsDirOk: true as const,
      });
      return ok(outcome);
    } catch {
      if (objFd >= 0) {
        const x = objFd;
        objFd = -1;
        try {
          this.adapter.close(x);
        } catch {
          // best-effort close
        }
      }
      if (tempFd >= 0) {
        const x = tempFd;
        tempFd = -1;
        try {
          this.adapter.close(x);
        } catch {
          // best-effort close
        }
      }
      if (renameApplied) {
        return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "APPLIED");
      }
      if (mutationAttempted) {
        return fail(
          "SAFE_MUTATION_UNCERTAIN",
          "MUTATION_UNCERTAIN",
          "UNKNOWN",
        );
      }
      return fail("SAFE_INTERNAL_ERROR", "UNEXPECTED", "NONE");
    }
  }
}

export type { RootChainBinding, ImmutableObjectProof };
