import { dlopen, read } from "bun:ffi";

export const BIONIC_FLAGS = Object.freeze({
  O_RDONLY: 0x0,
  O_WRONLY: 0x1,
  O_RDWR: 0x2,
  O_CREAT: 0x40,
  O_EXCL: 0x80,
  O_NOFOLLOW: 0x8000,
  O_DIRECTORY: 0x4000,
  O_CLOEXEC: 0x80000,
  O_NONBLOCK: 0x800,
  O_PATH: 0x200000,
  AT_FDCWD: -100,
  RENAME_NOREPLACE: 0x1,
  RENAME_REPLACE: 0x0,
  F_GETFD: 0x1,
  F_SETFD: 0x2,
  FD_CLOEXEC: 0x1,
  F_GETFL: 0x3,
  F_SETFL: 0x4,
  S_IFMT: 0xf000,
  S_IFREG: 0x8000,
  S_IFDIR: 0x4000,
  S_IFLNK: 0xa000,
  LOCK_EX: 2,
  LOCK_NB: 4,
  LOCK_UN: 8,
} as const);

export const BIONIC_ERRNO = Object.freeze({
  EPERM: 1,
  ENOENT: 2,
  EINTR: 4,
  EIO: 5,
  EBADF: 9,
  EAGAIN: 11,
  EACCES: 13,
  EEXIST: 17,
  EXDEV: 18,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENFILE: 23,
  EMFILE: 24,
  ENOSPC: 28,
  ENAMETOOLONG: 36,
  ENOSYS: 38,
  ELOOP: 40,
  EOPNOTSUPP: 95,
  EDQUOT: 122,
} as const);

export const BIONIC_STAT_ABI = Object.freeze({
  statSize: 128,
  statfsSize: 120,
  offsetDev: 0,
  offsetIno: 8,
  offsetMode: 16,
  offsetNlink: 20,
  offsetUid: 24,
  offsetGid: 28,
  offsetSize: 48,
  offsetMtimeSec: 88,
  offsetMtimeNsec: 96,
  offsetCtimeSec: 104,
  offsetCtimeNsec: 112,
  offsetFsType: 0,
} as const);

export type RequiredCapabilityName =
  | "openat"
  | "read"
  | "write"
  | "pread"
  | "close"
  | "fstat"
  | "fstatfs"
  | "mkdirat"
  | "renameat2"
  | "fsync"
  | "flock"
  | "fcntl";

export type CapabilityStatus = "CONFIRMED" | "NOT_VERIFIED" | "MISSING";

export type AdapterResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly errno: number;
      readonly capabilityMissing?: true;
    };

export interface NativeStat {
  readonly dev: string;
  readonly ino: string;
  readonly mode: number;
  readonly type: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: bigint;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface PlatformAdapter {
  readonly adapterKind: "bun-ffi" | "native" | "unavailable";
  readonly requiredCapabilities: Readonly<
    Record<RequiredCapabilityName, CapabilityStatus>
  >;
  readonly flags: Readonly<
    Record<
      | "oCreat"
      | "oExcl"
      | "oNofollow"
      | "oDirectory"
      | "oCloexec"
      | "oNonblock",
      CapabilityStatus
    >
  >;
  getuid(): number;
  getgid(): number;
  openat(
    dirfd: number,
    name: string,
    flags: number,
    mode: number,
  ): AdapterResult<number>;
  read(
    fd: number,
    buffer: Uint8Array,
    length?: number,
  ): AdapterResult<number>;
  write(fd: number, data: Uint8Array): AdapterResult<number>;
  pread(
    fd: number,
    buffer: Uint8Array,
    offset: number,
  ): AdapterResult<number>;
  close(fd: number): AdapterResult<void>;
  fstat(fd: number): AdapterResult<NativeStat>;
  fstatfs(fd: number): AdapterResult<{ readonly magicHex: string }>;
  mkdirat(dirfd: number, name: string, mode: number): AdapterResult<void>;
  renameat2(
    oldDirfd: number,
    oldName: string,
    newDirfd: number,
    newName: string,
    flags: number,
  ): AdapterResult<void>;
  fsync(fd: number): AdapterResult<void>;
  flock(fd: number, operation: number): AdapterResult<void>;
  fcntl(fd: number, cmd: number, arg: number): AdapterResult<number>;
}

const ALL_CAPABILITIES: readonly RequiredCapabilityName[] = [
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

function confirmedCapabilities(): Record<RequiredCapabilityName, CapabilityStatus> {
  const out = {} as Record<RequiredCapabilityName, CapabilityStatus>;
  for (const key of ALL_CAPABILITIES) out[key] = "CONFIRMED";
  return out;
}

function missingCapabilities(): Record<RequiredCapabilityName, CapabilityStatus> {
  const out = {} as Record<RequiredCapabilityName, CapabilityStatus>;
  for (const key of ALL_CAPABILITIES) out[key] = "MISSING";
  return out;
}

const confirmedFlags = Object.freeze({
  oCreat: "CONFIRMED" as const,
  oExcl: "CONFIRMED" as const,
  oNofollow: "CONFIRMED" as const,
  oDirectory: "CONFIRMED" as const,
  oCloexec: "CONFIRMED" as const,
  oNonblock: "CONFIRMED" as const,
});

const missingFlags = Object.freeze({
  oCreat: "MISSING" as const,
  oExcl: "MISSING" as const,
  oNofollow: "MISSING" as const,
  oDirectory: "MISSING" as const,
  oCloexec: "MISSING" as const,
  oNonblock: "MISSING" as const,
});

interface LibcSymbols {
  __errno(): number;
  getuid(): number;
  getgid(): number;
  openat(dirfd: number, name: string, flags: number, mode: number): number;
  fstat(fd: number, buf: Uint8Array): number;
  fstatfs(fd: number, buf: Uint8Array): number;
  fcntl(fd: number, cmd: number, arg: number): number;
  close(fd: number): number;
  read(fd: number, buf: Uint8Array, count: number | bigint): number | bigint;
  write(fd: number, buf: Uint8Array, count: number | bigint): number | bigint;
  pread(
    fd: number,
    buf: Uint8Array,
    count: number | bigint,
    offset: number | bigint,
  ): number | bigint;
  mkdirat(dirfd: number, name: string, mode: number): number;
  renameat2(
    oldDirfd: number,
    oldName: string,
    newDirfd: number,
    newName: string,
    flags: number,
  ): number;
  fsync(fd: number): number;
  flock(fd: number, operation: number): number;
}

function toBuffer(view: Uint8Array): Buffer {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

function toSafeInt(value: number | bigint): number | null {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(n)) return null;
  return n;
}

function isNegative(value: number | bigint): boolean {
  return typeof value === "bigint" ? value < 0n : value < 0;
}

class BunFfiAdapter implements PlatformAdapter {
  readonly adapterKind = "bun-ffi" as const;
  readonly requiredCapabilities = Object.freeze(confirmedCapabilities());
  readonly flags = confirmedFlags;
  private readonly symbols: LibcSymbols;

  constructor(symbols: LibcSymbols) {
    this.symbols = symbols;
  }

  private errno(): number {
    return read.i32(this.symbols.__errno());
  }

  private failed<T>(): AdapterResult<T> {
    return { ok: false, errno: this.errno() };
  }

  private checkRc(rc: number): AdapterResult<void> {
    return rc === 0 ? { ok: true, value: undefined } : this.failed<void>();
  }

  getuid(): number {
    return this.symbols.getuid();
  }

  getgid(): number {
    return this.symbols.getgid();
  }

  openat(
    dirfd: number,
    name: string,
    flags: number,
    mode: number,
  ): AdapterResult<number> {
    const rc = this.symbols.openat(dirfd, name, flags, mode);
    return rc >= 0 ? { ok: true, value: rc } : this.failed<number>();
  }

  read(fd: number, buffer: Uint8Array, length = buffer.byteLength): AdapterResult<number> {
    if (length < 0 || length > buffer.byteLength) {
      return { ok: false, errno: BIONIC_ERRNO.EINVAL };
    }
    const raw = this.symbols.read(fd, toBuffer(buffer), length);
    if (isNegative(raw)) return this.failed<number>();
    const rc = toSafeInt(raw);
    if (rc === null) return { ok: false, errno: BIONIC_ERRNO.EIO };
    return rc >= 0 ? { ok: true, value: rc } : this.failed<number>();
  }

  write(fd: number, data: Uint8Array): AdapterResult<number> {
    const raw = this.symbols.write(fd, toBuffer(data), data.byteLength);
    if (isNegative(raw)) return this.failed<number>();
    const rc = toSafeInt(raw);
    if (rc === null) return { ok: false, errno: BIONIC_ERRNO.EIO };
    return rc >= 0 ? { ok: true, value: rc } : this.failed<number>();
  }

  pread(
    fd: number,
    buffer: Uint8Array,
    offset: number,
  ): AdapterResult<number> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return { ok: false, errno: BIONIC_ERRNO.EINVAL };
    }
    const raw = this.symbols.pread(
      fd,
      toBuffer(buffer),
      buffer.byteLength,
      BigInt(offset),
    );
    if (isNegative(raw)) return this.failed<number>();
    const rc = toSafeInt(raw);
    if (rc === null) return { ok: false, errno: BIONIC_ERRNO.EIO };
    return rc >= 0 ? { ok: true, value: rc } : this.failed<number>();
  }

  close(fd: number): AdapterResult<void> {
    return this.checkRc(this.symbols.close(fd));
  }

  fstat(fd: number): AdapterResult<NativeStat> {
    try {
      const buf = Buffer.alloc(BIONIC_STAT_ABI.statSize);
      const rc = this.symbols.fstat(fd, buf);
      if (rc !== 0) return this.failed<NativeStat>();
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const mode = dv.getUint32(BIONIC_STAT_ABI.offsetMode, true);
      const secNs = (secOffset: number, nsecOffset: number): string =>
        (
          dv.getBigInt64(secOffset, true) * 1_000_000_000n +
          dv.getBigInt64(nsecOffset, true)
        ).toString();
      return {
        ok: true,
        value: Object.freeze({
          dev: dv.getBigUint64(BIONIC_STAT_ABI.offsetDev, true).toString(),
          ino: dv.getBigUint64(BIONIC_STAT_ABI.offsetIno, true).toString(),
          mode,
          type: mode & BIONIC_FLAGS.S_IFMT,
          nlink: dv.getUint32(BIONIC_STAT_ABI.offsetNlink, true),
          uid: dv.getUint32(BIONIC_STAT_ABI.offsetUid, true),
          gid: dv.getUint32(BIONIC_STAT_ABI.offsetGid, true),
          size: dv.getBigInt64(BIONIC_STAT_ABI.offsetSize, true),
          mtimeNs: secNs(
            BIONIC_STAT_ABI.offsetMtimeSec,
            BIONIC_STAT_ABI.offsetMtimeNsec,
          ),
          ctimeNs: secNs(
            BIONIC_STAT_ABI.offsetCtimeSec,
            BIONIC_STAT_ABI.offsetCtimeNsec,
          ),
        }),
      };
    } catch {
      return { ok: false, errno: BIONIC_ERRNO.EIO };
    }
  }

  fstatfs(fd: number): AdapterResult<{ readonly magicHex: string }> {
    try {
      const buf = Buffer.alloc(BIONIC_STAT_ABI.statfsSize);
      const rc = this.symbols.fstatfs(fd, buf);
      if (rc !== 0) return this.failed<{ readonly magicHex: string }>();
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      return {
        ok: true,
        value: Object.freeze({
          magicHex: `0x${dv
            .getBigUint64(BIONIC_STAT_ABI.offsetFsType, true)
            .toString(16)}`,
        }),
      };
    } catch {
      return { ok: false, errno: BIONIC_ERRNO.EIO };
    }
  }

  mkdirat(dirfd: number, name: string, mode: number): AdapterResult<void> {
    return this.checkRc(this.symbols.mkdirat(dirfd, name, mode));
  }

  renameat2(
    oldDirfd: number,
    oldName: string,
    newDirfd: number,
    newName: string,
    flags: number,
  ): AdapterResult<void> {
    return this.checkRc(
      this.symbols.renameat2(oldDirfd, oldName, newDirfd, newName, flags),
    );
  }

  fsync(fd: number): AdapterResult<void> {
    return this.checkRc(this.symbols.fsync(fd));
  }

  flock(fd: number, operation: number): AdapterResult<void> {
    return this.checkRc(this.symbols.flock(fd, operation));
  }

  fcntl(fd: number, cmd: number, arg: number): AdapterResult<number> {
    const rc = this.symbols.fcntl(fd, cmd, arg);
    return rc >= 0 ? { ok: true, value: rc } : this.failed<number>();
  }
}

class UnavailableAdapter implements PlatformAdapter {
  readonly adapterKind = "unavailable" as const;
  readonly requiredCapabilities = Object.freeze(missingCapabilities());
  readonly flags = missingFlags;

  private unavailable<T>(): AdapterResult<T> {
    return { ok: false, errno: 0, capabilityMissing: true };
  }
  getuid() {
    return -1;
  }
  getgid() {
    return -1;
  }
  openat() {
    return this.unavailable<number>();
  }
  read() {
    return this.unavailable<number>();
  }
  write() {
    return this.unavailable<number>();
  }
  pread() {
    return this.unavailable<number>();
  }
  close() {
    return this.unavailable<void>();
  }
  fstat() {
    return this.unavailable<NativeStat>();
  }
  fstatfs() {
    return this.unavailable<{ readonly magicHex: string }>();
  }
  mkdirat() {
    return this.unavailable<void>();
  }
  renameat2() {
    return this.unavailable<void>();
  }
  fsync() {
    return this.unavailable<void>();
  }
  flock() {
    return this.unavailable<void>();
  }
  fcntl() {
    return this.unavailable<number>();
  }
}

export function createBunFfiAdapter(): PlatformAdapter {
  try {
    const symbols = dlopen("libc.so", {
      __errno: { args: [], returns: "ptr" },
      getuid: { args: [], returns: "u32" },
      getgid: { args: [], returns: "u32" },
      openat: { args: ["i32", "cstring", "i32", "u32"], returns: "i32" },
      fstat: { args: ["i32", "ptr"], returns: "i32" },
      fstatfs: { args: ["i32", "ptr"], returns: "i32" },
      fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
      close: { args: ["i32"], returns: "i32" },
      read: { args: ["i32", "ptr", "u64"], returns: "i64" },
      write: { args: ["i32", "ptr", "u64"], returns: "i64" },
      pread: { args: ["i32", "ptr", "u64", "i64"], returns: "i64" },
      mkdirat: { args: ["i32", "cstring", "u32"], returns: "i32" },
      renameat2: {
        args: ["i32", "cstring", "i32", "cstring", "u32"],
        returns: "i32",
      },
      fsync: { args: ["i32"], returns: "i32" },
      flock: { args: ["i32", "i32"], returns: "i32" },
    }) as unknown as { symbols: LibcSymbols };
    return new BunFfiAdapter(symbols.symbols);
  } catch {
    return new UnavailableAdapter();
  }
}
