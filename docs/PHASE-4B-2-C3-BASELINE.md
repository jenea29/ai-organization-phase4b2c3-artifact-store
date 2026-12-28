# PHASE 4B.2-C.3 — STAGE 0 BASELINE / READ-ONLY AUDIT

- Date (UTC): 2026-12-28
- Phase: 4B.2-C.3 — Immutable Artifact Store
- Workspace:
  `/data/data/com.termux/files/home/ai-organization-research/phase4b2c3-artifact-store-20261228T092928Z`
- Baseline commit: `7a86a31c9e61b877b56561ee68d4e1a5e2563476`
- Branch: `main`; remote: none; push status: `NOT_PUSHED`
- Stage 0 result: **BLOCKED_BY_SQLITE_METADATA_API** (no C.3
  implementation code was written; see `PHASE-4B-2-C3-BLOCKER-REPORT.md`).

The Stage 0 audit was performed read-only against the completed prior
workspaces before this workspace was created. The workspace was initialized
only after the audit established the blocker, so the blocker and the baseline
audit could be recorded, manifest-checked and committed under the Git process.

## 1. Prior baseline verified before creating this workspace

All prior manifests were re-verified with `sha256sum -c` from their documented
base directories (`evidence/baseline-prior-manifests.txt`):

| Manifest | Entries OK | Digest |
|---|---:|---|
| `PHASE-4B-1-R-SHA256SUMS` | 109/109 | `c8dc8118992b777fcda7ecda3fea04346bfbcb21dfcadb1497c340bf82b86e0b` |
| `PHASE-4B-1-V-SHA256SUMS` | 56/56 | `b21d32ca93b88d8445f67cf41ad41113c538c3aa9cc024e52f6bc7b8541a11fd` |
| `PHASE-4B-2-A-SHA256SUMS` | 33/33 | `d8b61c0481383c243a368cddcf27593c55714584ad4241a37bb350daca2fa223` |
| `PHASE-4B-2-B0-SHA256SUMS` | 7/7 | `3086aad1cb1e2c17ff2798a4e6c76acc96c7a8f2261c781a927ed3ccd487ac6f` |
| `PHASE-4B-2-B1-SHA256SUMS` | 11/11 | `caa7249f5af6968653d33967e29121fe522381b6756873869fd007ac70a107b1` |
| `PHASE-4B-2-B2-SHA256SUMS` | 269/269 | `e45831c683ff167ee488467132ebd4d1ae04cad107495c88157ed63e9051cc7f` |
| `PHASE-4B-2-C0-SHA256SUMS` | 146/146 | `59744875abe0a3174796e1fa1903c2b178f11331196e10aafe2b9f27f3458ef6` |
| `PHASE-4B-2-C1-SHA256SUMS` | 142/142 | `9a01e8cea521179eb88004bbc875012e75c717737e773056b973ccf673b8888e` |
| `PHASE-4B-2-C2-SHA256SUMS` | 273/273 | `608b88743df1ca106cab851f6066417d1404fa60d1f9af4c268994cd5ba3a963` |

Prior workspace state and commit identities:

- C.0 workspace clean at `3aa6137072acc2cd2c7415a2e42d47aeed5b95fb`.
- C.1 workspace clean at `69fd9af7b00e9c280de323eb2c21e3ee850a071c`.
- C.2 workspace clean at `34a6bc62a513625703f0f60264dd4e91f6e5e6be` (C.2
  baseline commit `57c209a16100a7c9a44bab3600f416012244ac2a`).
- C.2 final report and review round 2 open findings read; both reviewers
  approved C.2 with limitations (0 Critical / 0 Important; open Minor/Nits
  disclosed in C.2 docs and not hidden here).
- C.2 final report records SafeFs 91 PASS / 1333 assertions, Core 104 PASS /
  2162 assertions, Coordinator 79 PASS / 475 assertions, SQLite 89 PASS /
  1164 assertions.

## 2. Documents and contracts read

Read in full or in the relevant normative sections from the prior workspaces:

- Phase 4B.1 Core source and types (`implementation/src/*`).
- Phase 4B.2-A storage architecture/WriteBroker/StateStore/SafeFs decisions.
- Phase 4B.2-B.1 `STORAGE-CONTRACTS.md`, `DURABLE-LIFECYCLE.md`,
  `TARGET-ARCHITECTURE.md`, `RECOVERY-DESIGN.md` (artifact/T1–T5/W0–W13,
  `CommittedObjectHistory`, `artifact_intents`, `committed_objects`).
- Phase 4B.2-B.2 API contract, error model, coordinator source/tests.
- Phase 4B.2-C.0 `SQLITE-SCHEMA.md`, `TRANSACTION-CONTRACT.md`,
  `JOURNAL-LEDGER-CONTRACT.md`, `GENERATION-IDEMPOTENCY-CONTRACT.md`,
  `MIGRATION-CONTRACT.md`, implementation report, security analysis, review
  reports.
- Phase 4B.2-C.1 `SAFEFS-API-CONTRACT.md`, `IMMUTABLE-PUBLICATION-DESIGN.md`,
  `ERROR-MODEL.md`, `ARCHITECTURE-OVERVIEW.md`, `TEST-PLAN.md`,
  `SECURITY-LIMITATIONS.md`, `THREAT-MODEL.md`, final report and round-4
  open findings.
- Phase 4B.2-C.2 final report, baseline, `SECURITY-LIMITATIONS.md`,
  `SQLITE-COMPATIBILITY.md`, `IMPLEMENTATION-MAPPING.md`,
  `FAILURE-TEST-REPORT.md`, `GATE-0-REPORT.md`, review rounds 1/2 and open
  findings.
- Actual source/exports inspected, not only docs:
  `implementation/storage/sqlite/index.ts`, `store.ts`, `tx.ts`, `schema.ts`,
  `verify.ts`, `constants.ts`, `errors.ts`;
  `implementation/storage/safefs/index.ts`, `types.ts`, `validation.ts`,
  `safe-fs.ts`, `factory.ts`, `registry.ts`;
  `implementation/storage/types.ts`, `coordinator.ts`, `result.ts`;
  `implementation/src/types.ts`, `validation.ts`.

## 3. Environment observed (`evidence/baseline-environment.txt`)

| Item | Observation |
|---|---|
| OS / API | Android 13 / API 33 |
| Kernel / arch | Linux `4.19.113-27223811` `aarch64` |
| UID / GID | `10990(u0_a990)` / `10990` |
| Trusted filesystem | `/data` F2FS, `fsync_mode=nobarrier`; `/storage/emulated` FUSE rejected |
| Bun / Node | Bun `1.5.0` / Node `v26.15.1` |
| OpenCode | `v2.6.7` |
| Git / gh | Git `2.98.0`; gh `2.108.0` (read-only status only; no remote/push/PR/release) |
| SQLite observed | `3.54.1` via `bun:sqlite` (`select sqlite_version()`); C.0 report recorded `3.55.0` — environment observation only, no schema/API impact found |
| `tsc` | absent; static typecheck `NOT_RUN` |
| Dependencies | `implementation/package.json` has no dependencies; no packages installed or network used |
| Protected paths | `Мозг`, `Volta`, `Volta-vault-2`, `AI-ORGANIZATION` absent |
| Global OpenCode config | unchanged hashes: `opencode.json 9d81e30b...352c4`, `service.json 48ee9acb...cf7783` |

## 4. Baseline workspace composition and tests

The C.3 baseline commit copies the completed C.2 tree byte-identically
(`.gitignore`, `.opencode`, `implementation`, `tests`; 83 files, excluding
C.2 docs/evidence/reviews/probes). Copy equality was checked with `diff -rq`
before the baseline commit; no prior workspace was modified.

Baseline regression suites ran in this workspace with isolated `TMPDIR`
(`evidence/baseline-{safefs,core,coordinator,sqlite}.*`):

| Suite | PASS | FAIL | Assertions | Files | Exit |
|---|---:|---:|---:|---:|---:|
| SafeFs C.2 | 91 | 0 | 1333 | 11 | 0 |
| Core 4B.1 | 104 | 0 | 2162 | 10 | 0 |
| Coordinator v2 | 79 | 0 | 475 | 11 | 0 |
| SQLite C.0 | 89 | 0 | 1164 | 8 | 0 |

No Artifact Store implementation or tests exist in C.3. No write occurred to
prior phase workspaces, protected paths, global OpenCode config or user data.

## 5. Exact interfaces established from source

### 5.1 SafeFs (C.2 implementation)

Public entrypoint `implementation/storage/safefs/index.ts` exports:

- `SAFE_FS_ERROR_CODES`, `SAFE_FS_REASONS`, error/result types;
- `parseSafeName`, `parseSafeRelativePath`, `parseTempName`, `parseBlobName`;
- `SafeName`, `SafeRelativePath`, `TempName`, `BlobName`, `FsUint64`,
  `RootKey` and all `types.ts` interfaces;
- `CORE_ROOT_KEY` (`"core"`), `createSafeFs()`.

`SafeFs` operations available: `capabilities`, `openRoot`, `rootIdentity`,
`openRootDirectory`, `openDirectory`, `createDirectory`,
`directoryIdentity`, `verifyDirectoryIdentity`, `fsyncDirectory`, `openFile`,
`verifyFileIdentity`, `verifyLinkCount`, `hashFile`, `readFile`,
`writeTemporaryFile`, `inspectImmutableObject`, `publishImmutableBlob`,
`closeRoot`, `closeDirectory`, `closeFile`.

Key facts relevant to C.3:

- All operations synchronous, typed `SafeFsResult<T>`, closed error/reason
  sets and mandatory `sideEffect`; no raw path/rootPath/fd accepted.
- `WriteTemporaryFileRequest` binds `tmpDir`, `expectedRoot`, `expectedTmpDir`,
  strict `TempName`, bytes and 64 MiB hard cap; returns `TempFileProof`.
- `InspectObjectRequest` returns `ABSENT` or `PRESENT_VERIFIED` for
  `objects/<blobName>` under bound root/objectsDir identities.
- `PublishBlobRequest` accepts T1-bound dirs, temp name/proof/blobName and
  publishes only via `renameat2(RENAME_NOREPLACE)`, post-verifies, fsyncs and
  revalidates chain; never overwrites; returns `PUBLISHED`.
- No unlink/GC, no raw FD, no path fallback, no SQLite awareness.
- SafeFs supports the proposed on-disk layout as validated `SafeName` segments
  (`artifacts/<scope>/objects/<sha256>`), assuming directories are provisioned
  through SafeFs; production Core root is absent and not auto-created.

### 5.2 SQLite MetadataStore (C.0 implementation)

Public `implementation/storage/sqlite/index.ts` exports `MetadataStore`,
`MetadataTx`, `TransactionEngine`, `SqliteMetadataError`, constants/helpers,
state-root/ledger helpers. Public methods found in source:

- `MetadataStore`: `initialize`, `open`, `transaction`, `getLedgerHead`,
  `getWriterSession`, `getActiveWriterSession`, `getOperation`,
  `getOperationByIdempotencyKey`, `getJournalEntry`, `isClosed`, `close`,
  `pragmas`, `getMeta`, `verify`, `getLedgerEvent`, `listLedgerEvents`,
  `getStateItem`, `listStateItems`, `getStateMeta`, `listStateMeta`,
  `isFrozen`, `getIncident`, `listIncidents`, `getClockState`,
  `getCheckpoint`, `listCheckpoints`, `migrate`.
- `MetadataTx`: `acquireWriterSession`, `releaseWriterSession`,
  `reserveOperation`, `appendLedgerEvent`, `transitionJournal`,
  `applyStateProjectionChange`, `activateIncident`, `updateClockState`,
  `recordCheckpoint`.

Critical limits observed in source:

- No public raw DB/SQL accessor. `MetadataStore`/`MetadataTx` own private
  `bun:sqlite` handles; `transaction(fn)` exposes only typed `MetadataTx`
  methods. There is no generic SQL execution surface.
- `reserveOperation` writes only `operations`, `journal` (`PREPARED`) and an
  `operation.prepared` ledger event; it does **not** write `artifact_intents`.
- `transitionJournal` accepts only `{operationId, toState, detailCode, at}`;
  it cannot persist `intentHash`, `tempName`, `tempProofDigest`, or full T3
  temp proof fields, and the journal table update does not set those columns.
- `applyStateProjectionChange` can store a generic canonical JSON value plus
  optional `blobSha256`/`blobSize` in `state_items`; it is project-state
  projection API, not the reserved artifact intent/committed-object history
  API.
- `activateIncident` can freeze/record UNKNOWN/CONFLICT incidents; no unfreeze
  or auto-repair exists.

### 5.3 Artifact-related reserved tables — exact status

`implementation/storage/sqlite/schema.ts` defines:

- `artifact_intents(operation_id PK FK, idempotency_key, request_hash, kind,
  scope_id, logical_key, generation, intent_json, intent_hash, created_seq
  FK, created_at)` — all tables STRICT; `artifact_intents_no_update` and
  `artifact_intents_no_delete` abort every UPDATE/DELETE unconditionally.
- `committed_objects(scope_id, blob_sha256, blob_size, first_committed_seq FK,
  first_operation_id FK, PK(scope_id, blob_sha256))` — append-only triggers
  forbid UPDATE/DELETE.
- `verify.ts` `checkArtifactMetadata` only SELECTs these tables to validate
  basic invariants; `verify` performs no writes.
- **There is no approved API to INSERT, UPDATE or SELECT `artifact_intents` or
  `committed_objects` from `MetadataStore`/`MetadataTx`.** Search results show
  these table names only in schema/constants/verify source. The C.0 docs
  explicitly confirm these tables are reserved and have no artifact APIs
  (C.0 `SQLITE-SCHEMA.md`; C.2 `SQLITE-COMPATIBILITY.md` §3).
- The current `artifact_intents` schema has no T3 temp-proof columns and its
  unconditional no-update trigger cannot represent B.1/C.1 T3 proof
  persistence even if raw SQL were permitted.

### 5.4 Core / Coordinator / error types

- Core exports `JsonValue`, `JsonObject`, identifier/scope validation,
  permission/scheduler types and validation helpers; Core has no filesystem
  or SQLite dependency.
- Coordinator exports canonical `DurableWriteCoordinator`, `TypedStorageOperation`,
  `StorageResult` (B.1 failure status/code closed sets), lifecycle wrapper and
  validation helpers; it is transport-only and has no storage authority.
- Error types available: `StorageResult` + `StorageErrorCode`/failure statuses,
  `SqliteMetadataError` with closed `MetadataFailureReason`, `SafeFsError`
  with closed code/reason/sideEffect, `CoordinatorAdmissionError` with Core
  code. C.3 would use these existing vocabularies and not invent statuses.

## 6. Stage 0 conclusion

No source/document mismatch was found in the already-implemented C.2 SafeFs
public surface: the C.2 implementation matches its documented API, limits and
error semantics as reviewed. C.0 source matches its documented schema/API and
explicitly leaves `artifact_intents`/`committed_objects` reserved without
public artifact methods.

However, the Stage 4 C.3 requirement to persist Artifact Store metadata and
maintain CommittedObjectHistory/T1/T3/T5 semantics through the approved
SQLite interfaces cannot be satisfied: the required methods do not exist and
direct SQL/private-handle access is forbidden. This is a contract-level
blocker, not a missing detail that can be worked around without creating a
parallel metadata model or changing C.0.

**Stage 0 verdict: BLOCKED — prepare C.3 BLOCKER REPORT and a separate
C.0 API/schema change proposal; do not implement C.3 against the current
interface.**
