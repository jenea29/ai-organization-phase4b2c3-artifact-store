import type { SafeFsResult } from "./errors";
import type {
  BlobName,
  SafeName,
  SafeRelativePath,
  TempName,
} from "./validation";

declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };
export type RootKey = Brand<string, "RootKey">;
export type FsUint64 = Brand<string, "FsUint64">;

export interface StableDirectoryIdentity {
  readonly kind: "directory";
  readonly type: "directory";
  readonly dev: FsUint64;
  readonly ino: FsUint64;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
}

export interface DirectoryIdentitySnapshot extends StableDirectoryIdentity {
  readonly nlink: number;
  readonly size: number;
  readonly mtimeNs: FsUint64;
  readonly ctimeNs: FsUint64;
}

export interface FileIdentitySnapshot {
  readonly kind: "file";
  readonly type: "regular";
  readonly dev: FsUint64;
  readonly ino: FsUint64;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly nlink: number;
  readonly size: number;
  readonly mtimeNs: FsUint64;
  readonly ctimeNs: FsUint64;
}

export interface RootIdentitySnapshot {
  readonly rootKey: RootKey;
  readonly fsMagic: "0xf2f52010";
  readonly chain: readonly StableDirectoryIdentity[];
  readonly terminal: StableDirectoryIdentity;
}

export interface RootChainBinding {
  readonly rootKey: RootKey;
  readonly chain: readonly StableDirectoryIdentity[];
}

export interface DirectoryIdentityExpectation {
  readonly dev: FsUint64;
  readonly ino: FsUint64;
  readonly uid?: number;
  readonly gid?: number;
  readonly mode?: number;
}

export interface FileIdentityExpectation {
  readonly dev: FsUint64;
  readonly ino: FsUint64;
  readonly uid?: number;
  readonly gid?: number;
  readonly mode?: number;
  readonly nlink?: number;
  readonly size?: number;
}

export interface PlatformCapabilityReport {
  readonly schema: "safe-fs-capabilities-v1";
  readonly platform: {
    readonly os: "android";
    readonly apiLevel: number;
    readonly arch: "arm64-v8a";
    readonly uid: number;
  };
  readonly adapter: "bun-ffi" | "native" | "unavailable";
  readonly requiredCapabilities: Readonly<
    Record<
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
      | "fcntl",
      "CONFIRMED" | "NOT_VERIFIED" | "MISSING"
    >
  >;
  readonly flags: Readonly<
    Record<
      | "oCreat"
      | "oExcl"
      | "oNofollow"
      | "oDirectory"
      | "oCloexec"
      | "oNonblock",
      "CONFIRMED" | "NOT_VERIFIED" | "MISSING"
    >
  >;
  readonly syscalls: {
    readonly openat2: "HARD_DISABLED_SIGSYS";
    readonly mountIdDetection: "UNAVAILABLE";
  };
  readonly filesystem: {
    readonly expectedType: "f2fs";
    readonly expectedMagic: "0xf2f52010";
    readonly expectedFsyncMode: "nobarrier" | "unknown";
    readonly sharedFuseRejected: true;
  };
  readonly policy: { readonly readOnlyDiagnostic: true };
}

declare const handleBrand: unique symbol;
export interface RootHandle {
  readonly [handleBrand]: "RootHandle";
}
export interface DirectoryHandle {
  readonly [handleBrand]: "DirectoryHandle";
}
export interface ReadOnlyFileHandle {
  readonly [handleBrand]: "ReadOnlyFileHandle";
}

export type FileClass = "core-file" | "immutable-blob";
export interface FsyncResult {
  readonly fsyncOk: true;
}

export interface DigestExpectation {
  readonly sha256: BlobName;
  readonly size?: number;
}

export interface ReadLimits {
  readonly maxBytes: number;
}

export interface HashOptions {
  readonly limits: ReadLimits;
  readonly expected?: DigestExpectation;
}

export interface ReadOptions extends HashOptions {}

export interface FileDigest {
  readonly sha256: BlobName;
  readonly size: number;
  readonly identity: FileIdentitySnapshot;
}

export interface VerifiedFileBytes {
  readonly bytes: Uint8Array;
  readonly digest: FileDigest;
}

export interface WriteTempRequest {
  readonly tmpDir: DirectoryHandle;
  readonly expectedRoot: RootChainBinding;
  readonly expectedTmpDir: StableDirectoryIdentity;
  readonly tempName: TempName;
  readonly bytes: Uint8Array;
  readonly maxBytes: number;
  readonly expectedSha256?: BlobName;
}

export interface TempFileProof {
  readonly kind: "safe-temp-proof-v1";
  readonly tempName: TempName;
  readonly tempDirIdentity: StableDirectoryIdentity;
  readonly identity: FileIdentitySnapshot;
  readonly sha256: BlobName;
  readonly size: number;
  readonly fsyncFileOk: true;
  readonly fsyncTempDirOk: true;
}

export interface InspectObjectRequest {
  readonly objectsDir: DirectoryHandle;
  readonly expectedRoot: RootChainBinding;
  readonly expectedObjectsDir: StableDirectoryIdentity;
  readonly blobName: BlobName;
  readonly maxBytes: number;
  readonly expectedSize?: number;
}

export interface ImmutableObjectProof {
  readonly blobName: BlobName;
  readonly sha256: BlobName;
  readonly size: number;
  readonly identity: FileIdentitySnapshot;
}

export type ObjectInspection =
  | { readonly state: "ABSENT"; readonly blobName: BlobName }
  | { readonly state: "PRESENT_VERIFIED"; readonly proof: ImmutableObjectProof };

export interface PublishBlobRequest {
  readonly tmpDir: DirectoryHandle;
  readonly objectsDir: DirectoryHandle;
  readonly expectedRoot: RootChainBinding;
  readonly expectedTmpDir: StableDirectoryIdentity;
  readonly expectedObjectsDir: StableDirectoryIdentity;
  readonly tempName: TempName;
  readonly expectedTemp: TempFileProof;
  readonly blobName: BlobName;
}

export interface PublishBlobOutcome {
  readonly status: "PUBLISHED";
  readonly proof: ImmutableObjectProof;
  readonly objectsDirIdentity: StableDirectoryIdentity;
  readonly rootChain: readonly StableDirectoryIdentity[];
  readonly fsyncObjectsDirOk: true;
}

export interface SafeFs {
  capabilities(): PlatformCapabilityReport;

  openRoot(rootKey: RootKey): SafeFsResult<RootHandle>;
  rootIdentity(root: RootHandle): SafeFsResult<RootIdentitySnapshot>;
  openRootDirectory(root: RootHandle): SafeFsResult<DirectoryHandle>;
  openDirectory(
    root: RootHandle,
    relativePath: SafeRelativePath,
  ): SafeFsResult<DirectoryHandle>;
  createDirectory(
    parent: DirectoryHandle,
    name: SafeName,
  ): SafeFsResult<DirectoryHandle>;
  directoryIdentity(
    directory: DirectoryHandle,
  ): SafeFsResult<StableDirectoryIdentity>;
  verifyDirectoryIdentity(
    directory: DirectoryHandle,
    expected: DirectoryIdentityExpectation,
  ): SafeFsResult<StableDirectoryIdentity>;
  fsyncDirectory(directory: DirectoryHandle): SafeFsResult<FsyncResult>;

  openFile(
    parent: DirectoryHandle,
    name: SafeName,
    fileClass: FileClass,
  ): SafeFsResult<ReadOnlyFileHandle>;
  verifyFileIdentity(
    file: ReadOnlyFileHandle,
    expected: FileIdentityExpectation,
  ): SafeFsResult<FileIdentitySnapshot>;
  verifyLinkCount(
    file: ReadOnlyFileHandle,
  ): SafeFsResult<FileIdentitySnapshot>;
  hashFile(
    file: ReadOnlyFileHandle,
    options: HashOptions,
  ): SafeFsResult<FileDigest>;
  readFile(
    file: ReadOnlyFileHandle,
    options: ReadOptions,
  ): SafeFsResult<VerifiedFileBytes>;

  writeTemporaryFile(
    request: WriteTempRequest,
  ): SafeFsResult<TempFileProof>;
  inspectImmutableObject(
    request: InspectObjectRequest,
  ): SafeFsResult<ObjectInspection>;
  publishImmutableBlob(
    request: PublishBlobRequest,
  ): SafeFsResult<PublishBlobOutcome>;

  closeRoot(handle: RootHandle): SafeFsResult<void>;
  closeDirectory(handle: DirectoryHandle): SafeFsResult<void>;
  closeFile(handle: ReadOnlyFileHandle): SafeFsResult<void>;
}
