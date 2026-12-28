import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { posix as pathPosix } from "node:path";
import { SqliteMetadataError } from "./errors";

const ALLOWED_PRIVATE_ROOTS = Object.freeze([
  "/data/data/com.termux/files/",
  "/data/user/0/com.termux/files/",
]);

const FORBIDDEN_PREFIXES = Object.freeze([
  "/storage",
  "/sdcard",
  "/mnt/sdcard",
  "/mnt/media_rw",
  "/mnt/runtime",
  "/mnt/pass_through",
  "/mnt/user",
  "/data/media",
  "/proc",
  "/sys",
  "/dev",
]);

const MAX_PATH_LENGTH = 4096;

function uidMatches(st: Stats): boolean {
  const getuid = (process as unknown as { getuid?: () => number }).getuid;
  if (typeof getuid !== "function") return true;
  return st.uid === getuid();
}

function assertPrivateOwnership(st: Stats): void {
  if (!uidMatches(st) || (st.mode & 0o077) !== 0) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INSECURE_PERMISSIONS");
  }
}

function lstatMaybe(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOENT") return null;
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_PATH");
  }
}

function hasForbiddenPrefix(p: string): boolean {
  return FORBIDDEN_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + "/"));
}

function validateRawPath(rawPath: unknown): string {
  if (typeof rawPath !== "string") {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_PATH");
  }
  if (
    rawPath.length < 1 ||
    rawPath.length > MAX_PATH_LENGTH ||
    rawPath.includes("\u0000") ||
    /[\u0000-\u001f]/.test(rawPath) ||
    rawPath === ":memory:" ||
    rawPath.startsWith("file:")
  ) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_PATH");
  }
  if (!rawPath.startsWith("/")) {
    throw new SqliteMetadataError("INVALID_REQUEST", "PATH_NOT_ABSOLUTE");
  }
  const segments = rawPath.split("/");
  if (segments.includes("..")) {
    throw new SqliteMetadataError("INVALID_REQUEST", "PATH_TRAVERSAL");
  }
  if (rawPath.endsWith("/") || segments.includes(".") || rawPath.includes("//")) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_PATH");
  }
  const normalized = pathPosix.normalize(rawPath);
  if (normalized !== rawPath) {
    throw new SqliteMetadataError("INVALID_REQUEST", "PATH_TRAVERSAL");
  }
  return rawPath;
}

/**
 * Validate a database path for create/open. Rejects shared-storage/FUSE
 * locations, non-private paths, symlink components, non-private permissions
 * and unexpected sidecars. No SQLite write occurs here.
 */
export function validateDatabasePath(
  rawPath: unknown,
  mode: "create" | "open",
): string {
  const p = validateRawPath(rawPath);
  if (hasForbiddenPrefix(p)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "SHARED_STORAGE_REJECTED");
  }
  if (!ALLOWED_PRIVATE_ROOTS.some((root) => p.startsWith(root))) {
    throw new SqliteMetadataError("INVALID_REQUEST", "OUTSIDE_PRIVATE_ROOT");
  }

  // Walk existing path components and reject symlinks / non-directories.
  const parts = p.split("/").filter((s) => s.length > 0);
  const parentParts = parts.slice(0, -1);
  let prefix = "";
  for (const part of parentParts) {
    prefix += "/" + part;
    const st = lstatMaybe(prefix);
    if (st === null) {
      throw new SqliteMetadataError("INVALID_REQUEST", "STORE_NOT_FOUND");
    }
    if (st.isSymbolicLink()) {
      throw new SqliteMetadataError("INVALID_REQUEST", "SYMLINK_REJECTED");
    }
    if (!st.isDirectory()) {
      throw new SqliteMetadataError("INVALID_REQUEST", "PARENT_NOT_DIRECTORY");
    }
  }
  const parent = prefix.length === 0 ? "/" : prefix;
  const parentStat = lstatMaybe(parent);
  if (parentStat === null) {
    throw new SqliteMetadataError("INVALID_REQUEST", "STORE_NOT_FOUND");
  }
  if (parentStat.isSymbolicLink()) {
    throw new SqliteMetadataError("INVALID_REQUEST", "SYMLINK_REJECTED");
  }
  if (!parentStat.isDirectory()) {
    throw new SqliteMetadataError("INVALID_REQUEST", "PARENT_NOT_DIRECTORY");
  }
  assertPrivateOwnership(parentStat);

  // Reject WAL/SHM sidecars before SQLite opens the database.
  for (const suffix of ["-wal", "-shm"]) {
    if (lstatMaybe(p + suffix) !== null) {
      throw new SqliteMetadataError("WAL_OR_JOURNAL_UNSUPPORTED", "WAL_OR_SHM_PRESENT");
    }
  }
  if (mode === "create" && lstatMaybe(p + "-journal") !== null) {
    throw new SqliteMetadataError("WAL_OR_JOURNAL_UNSUPPORTED", "WAL_OR_SHM_PRESENT");
  }

  const fileStat = lstatMaybe(p);
  if (mode === "create") {
    if (fileStat !== null) {
      throw new SqliteMetadataError("INVALID_REQUEST", "STORE_ALREADY_EXISTS");
    }
  } else {
    if (fileStat === null) {
      throw new SqliteMetadataError("INVALID_REQUEST", "STORE_NOT_FOUND");
    }
    if (fileStat.isSymbolicLink()) {
      throw new SqliteMetadataError("INVALID_REQUEST", "SYMLINK_REJECTED");
    }
    if (!fileStat.isFile()) {
      throw new SqliteMetadataError("INVALID_REQUEST", "NON_REGULAR_FILE");
    }
    assertPrivateOwnership(fileStat);
  }
  return p;
}

export interface SqliteHeaderInfo {
  readonly writeVersion: number;
  readonly readVersion: number;
  readonly pageSize: number;
}

/**
 * Read the raw SQLite header without opening the database. WAL is rejected
 * before any mode-changing PRAGMA can run.
 */
export function inspectSqliteHeader(p: string): SqliteHeaderInfo {
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(p, flags);
  } catch {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_PATH");
  }
  let header: Buffer;
  try {
    header = Buffer.alloc(100);
    const n = readSync(fd, header, 0, 100, 0);
    if (n < 100) {
      throw new SqliteMetadataError("CORRUPT", "INVALID_SQLITE_HEADER");
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error after read-only inspect
    }
  }
  const magic = "SQLite format 3\u0000";
  if (header.subarray(0, 16).toString("latin1") !== magic) {
    throw new SqliteMetadataError("CORRUPT", "INVALID_SQLITE_HEADER");
  }
  const writeVersion = header[18] ?? 0;
  const readVersion = header[19] ?? 0;
  const pageSizeRaw = header.readUInt16BE(16);
  const pageSize = pageSizeRaw === 1 ? 65536 : pageSizeRaw;
  if (writeVersion === 2 || readVersion === 2) {
    throw new SqliteMetadataError("WAL_OR_JOURNAL_UNSUPPORTED", "WAL_MODE_DETECTED");
  }
  const allowedPageSizes = new Set([512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]);
  if (
    writeVersion !== 1 ||
    readVersion !== 1 ||
    !allowedPageSizes.has(pageSize)
  ) {
    throw new SqliteMetadataError("CORRUPT", "INVALID_SQLITE_HEADER");
  }
  return { writeVersion, readVersion, pageSize };
}

/** Restrictive file permissions on the database file (0600). */
export function assertPrivateFileMode(p: string): void {
  const st = lstatMaybe(p);
  if (st === null) {
    throw new SqliteMetadataError("INVALID_REQUEST", "STORE_NOT_FOUND");
  }
  assertPrivateOwnership(st);
}
