# PHASE 4B.2-C.3 — BLOCKER REPORT — IMMUTABLE ARTIFACT STORE

- Date (UTC): 2026-12-28
- Phase: 4B.2-C.3 — Immutable Artifact Store
- **Status: BLOCKED / NO_GO**
- Blocker ID: **C3-BR-01 (Critical — approved SQLite interface cannot
  implement the required Artifact Store metadata/committed-object contract)**
- Workspace:
  `/data/data/com.termux/files/home/ai-organization-research/phase4b2c3-artifact-store-20261228T092928Z`
- Baseline commit: `7a86a31c9e61b877b56561ee68d4e1a5e2563476`
- Evidence: `evidence/c3-blocker-api-audit.txt`,
  `evidence/baseline-prior-manifests.txt`, baseline regression evidence
  `evidence/baseline-{safefs,core,coordinator,sqlite}.*`
- Code implemented: **none** (no Artifact Store source or tests; no schema or
  prior-source modification).

## 1. Executive summary

C.3 requires an Immutable Artifact Store that persists artifact metadata and
committed objects through the existing approved SQLite `MetadataStore`, while
maintaining the C.0/C.1/B.1 contracts:

- T1 artifact intent/operation/journal/ledger persistence;
- T3 durable temp-proof anchoring (`tempProofDigest`/temp evidence);
- T5 `committed_objects` ensure preserving first metadata, projection/state
  root update, and COMMITTED transition;
- `CommittedObjectHistory` membership reads for preexisting/deduplicated
  object admission and orphan classification;
- artifact metadata/state reads (`ArtifactMetadata`, `ArtifactReference`,
  states ABSENT/PREPARED/COMMITTING/COMMITTED/UNKNOWN/CONFLICT/CORRUPT);
- no direct SQL, no private DB access, no schema change, no parallel metadata
  model.

The completed C.0 `MetadataStore` exposes **no public API** to insert, update
or read `artifact_intents` or `committed_objects`; its `MetadataTx` has no
artifact-intent/temp-proof/committed-object methods and no raw SQL/DB escape
hatch. `artifact_intents` also has no T3 proof columns and an unconditional
no-update trigger. Therefore the approved interface cannot implement the
required Artifact Store semantics without violating the phase's explicit
constraints.

Per the phase instructions ("If the existing interfaces do not allow the
Artifact Store to be implemented, stop and prepare a C.3 BLOCKER REPORT" and
"if C.0/C.2 API or schema changes are needed, stop and prepare a separate
change proposal"), implementation stopped at Stage 0/Stage 4 boundary. A
separate, **not applied**, change proposal is recorded in
`PHASE-4B-2-C3-CHANGE-PROPOSAL.md`.

## 2. Exact blocker evidence (source-level)

All line references are from the baseline copy (identical to C.2 final
`34a6bc62a513625703f0f60264dd4e91f6e5e6be`):

1. **No artifact metadata methods exist.**
   - `implementation/storage/sqlite/tx.ts` public methods are:
     `acquireWriterSession`, `releaseWriterSession`, `reserveOperation`,
     `appendLedgerEvent`, `transitionJournal`, `applyStateProjectionChange`,
     `activateIncident`, `updateClockState`, `recordCheckpoint`.
   - `implementation/storage/sqlite/store.ts` public methods are initialization,
     open/close, `transaction`, reads of operations/journal/ledger/state/incidents/
     clock/checkpoints/meta and `verify`/`migrate`. No artifact-intent or
     committed-object method exists.
   - `implementation/storage/sqlite/index.ts` exports no such API.
   - `implementation/storage/sqlite/verify.ts:656-692` reads the reserved
     tables internally only for read-only verification.

2. **The reserved tables exist only as schema, not activated API.**
   - `schema.ts:167-187` defines `artifact_intents` and `committed_objects`.
   - `schema.ts:218-221` defines immutable/append-only triggers for them.
   - A repository-wide search shows these table names only in
     `constants.ts`, `schema.ts`, and `verify.ts`; no INSERT/READ API exists in
     `tx.ts` or `store.ts`.

3. **`reserveOperation` does not create an artifact intent.**
   - `tx.ts:725-816` inserts only `operations`, `journal` (`PREPARED`) and the
     `operation.prepared` ledger event. `artifact_intents` is never written.
   - It accepts only `operationId, idempotencyKey, requestHash, opType,
     scopeId, logicalKey, generation, at`; no intent manifest, root-chain,
     temp/object dir, expected hash/size or preexisting proof fields.

4. **Journal transitions cannot persist T1/T3 artifact proof fields.**
   - `tx.ts:842-920` `transitionJournal` accepts only
     `{operationId, toState, detailCode, at}`.
   - The `journal` table has `intent_hash`/`temp_name` columns, but this method
     does not accept/update them; there is no `temp_proof_digest` column in
     `journal` and the `operation.committing` ledger event payload is fixed to
     `{state, detailCode}`. No approved call can record the full T3 temp proof
     or digest required by C.1 `PublishBlobRequest`/`TempFileProof` evidence.

5. **`committed_objects` cannot be populated or queried.**
   - No method inserts `(scope_id, blob_sha256, blob_size, first_committed_seq,
     first_operation_id)` at T5; no method reads membership on pre-T1/T5.
   - The C.0/C.1 contract requires `CommittedObjectHistory` (verified
     `committed_objects` rows plus verified committed artifact events/current
     refs) before `postObjectPreexisting=true`, and T5 must ensure the row
     preserving first metadata. Neither is possible through the approved API.
   - C.2 `SQLITE-COMPATIBILITY.md` §3 itself records: "C.0 exposes no
     WriteBroker-level API to insert these rows" and "future WriteBroker
     activation of the reserved tables remains a separate authorized phase."

6. **`state_items` is not an approved substitute.**
   - `applyStateProjectionChange` (`tx.ts:922-1031`) can store generic
     canonical JSON and `blobSha256`/`blobSize` in `state_items`, and C.2 used
     it in a compatibility sequence with `reserveOperation`/`transitionJournal`.
   - It cannot create/update `artifact_intents`, store T3 temp-proof anchors,
     populate/read `committed_objects`, or provide the `CommittedObjectHistory`
     admission authority. Using it as a private artifact catalog would create
     a parallel metadata model not sanctioned by the C.0/C.1 contracts and
     would still leave T1/T3/T5 artifact provenance, orphan/admission checks
     and verify linkage incomplete. That is rejected rather than silently
     accepted.
   - `MetadataStore`/`MetadataTx` have no raw SQL/DB accessor; poking private
     fields or `as any` would violate the approved-interface rule and C.0
     security design (static SQL/closed API).

7. **Schema shape cannot represent the B.1/C.1 T3 proof without a migration.**
   - `artifact_intents` stores only the immutable T1 manifest JSON/hash and
     unconditional no-update trigger (`schema.ts:218`). B.1
     `STORAGE-CONTRACTS.md` §3.2/SQLITE-SCHEMA requires an immutable T1
     manifest with T3 proof fields/temp identity/fsync flags/`temp_proof_digest`
     (or equivalent anchored evidence). C.0 intentionally left this reserved;
     activating it needs a separately reviewed schema/API proposal.
   - Schema fingerprint is pinned (`SCHEMA_VERSION=1`,
     `5d926e1b...86f7c`); silently changing schema is forbidden and not done.

## 3. Requirement-by-requirement blockage

| C.3 requirement | Available approved capability | Result |
|---|---|---|
| `ArtifactId`/digest/scope validation, object layout | SafeFs C.2 APIs (`parseBlobName`, `openDirectory`, `createDirectory`, `writeTemporaryFile`, `inspectImmutableObject`, `publishImmutableBlob`) | Could be implemented at FS layer, but not complete store without metadata |
| Persist T1 artifact intent + `intent_hash` | C.0 `reserveOperation` writes minimal operation/journal only; no `artifact_intents` API | **BLOCKED** |
| Persist T3 temp proof/`tempProofDigest`, COMMITTING transition | `transitionJournal` cannot set `intentHash`/`tempName`/proof; no temp-proof API/columns | **BLOCKED** |
| T5 ensure `committed_objects` preserving first metadata | No insert/read API for `committed_objects` | **BLOCKED** |
| Deduplication/pre-existing admission via `CommittedObjectHistory` | No committed-object read API; no committed artifact history | **BLOCKED** |
| Orphan / duplicate / unknown object classification per contract | Requires committed-object history/active intents from SQLite; not exposed | **BLOCKED** |
| `getArtifactMetadata`, `listArtifactReferences` backed by approved schema | No artifact metadata read/list API; state_items is not the approved artifact catalog | **BLOCKED** |
| States `ABSENT`/`PREPARED`/`COMMITTING`/`COMMITTED`/`UNKNOWN`/`CONFLICT`/`CORRUPT` | Partial journal/freeze/verify exists, but required artifact transitions/proof/history cannot be persisted | **BLOCKED** |
| Crash-window classification W0–W13 / no auto replay/repair/cleanup | Cannot guarantee T1/T3/T5 artifact metadata anchors; classifying only FS facts would be incomplete | **BLOCKED** |
| SQLite schema unchanged | No migration is authorized; required APIs/tables activation absent | **BLOCKED** |
| SafeFs integration only through C.2 API | C.2 public API is adequate and unchanged | Available, not standalone blocker |

## 4. What is not blocked

- SafeFs C.2 is implemented and its 91-test baseline passes in this workspace.
- Core, Coordinator and SQLite baselines pass unchanged (104/79/89 tests).
- The intended on-disk object namespace `artifacts/<scope>/objects/<sha256>` is
  representable with SafeFs `SafeName`/`SafeRelativePath` grammar (assuming
  explicit safe directory provisioning; production root is still absent and
  not auto-created).
- No issue was found requiring changes to SafeFs API for this stage.

## 5. States and safety rules disposition (no implementation)

No state machine was implemented; therefore no claim is made that
`PREPARED`/`COMMITTING`/`COMMITTED`/`UNKNOWN`/`CONFLICT`/`CORRUPT` behavior
is satisfied for C.3. The planned safety rules remain mandatory in any future
approved implementation:

- `UNKNOWN`/`CONFLICT` -> freeze via existing `activateIncident` (no unfreeze);
- `CORRUPT` -> fail closed via `MetadataStore.verify()` / `CORRUPT` errors;
- missing object does not delete metadata;
- orphan object is not auto-deleted;
- no automatic replay, repair or cleanup;
- no atomically claim between SQLite and filesystem;
- no durability claim for F2FS `nobarrier`.

## 6. Tests, reviews and classifications

Classification key: `PASS`, `FAIL`, `BLOCKED`, `NOT_RUN`, `NOT_VERIFIED`.

| Item | Result | Notes |
|---|---|---|
| Artifact Store TDD implementation (`putArtifact`, etc.) | **BLOCKED** | No approved SQLite metadata API |
| Artifact Store suite | **NOT_RUN** | No implementation produced by blocker gate |
| Failure/security tests A–W for Artifact Store | **BLOCKED / NOT_RUN** | No implementation; not simulated |
| Baseline SafeFs regression | **PASS** | 91 pass / 1333 assertions / 11 files, exit 0 |
| Baseline Core regression | **PASS** | 104 pass / 2162 assertions / 10 files, exit 0 |
| Baseline Coordinator regression | **PASS** | 79 pass / 475 assertions / 11 files, exit 0 |
| Baseline SQLite regression | **PASS** | 89 pass / 1164 assertions / 8 files, exit 0 |
| Prior manifests | **PASS** | All 9 manifests verified; digests in baseline doc |
| Static `tsc` | **NOT_RUN** | compiler absent |
| Real process/SIGKILL crash tests | **NOT_RUN** | not performed; no implementation |
| Real kernel crash / power loss | **BLOCKED** | no facility; F2FS `nobarrier` |
| Real hardware EIO/ENOSPC/EDQUOT | **NOT_RUN / BLOCKED** | not induced |
| Independent implementation review A/B | **NOT_RUN** | no implementation/review package; blocker report is our own audit, not an independent review |
| Deduplication/collision/concurrency results | **BLOCKED / NOT_RUN** | cannot be implemented/verified without artifact metadata API |
| SQLite consistency/verification for artifacts | **BLOCKED** | reserved tables have no public API; schema/verify remains C.0 baseline |

## 7. Open findings / limitations

1. **OPEN — C3-BR-01 (Critical):** approved C.0 SQLite interface cannot
   activate `artifact_intents` or `committed_objects`, cannot persist T1/T3
   artifact proof fields, and cannot read `CommittedObjectHistory`.
2. **OPEN — schema gap for activation:** current `artifact_intents` lacks T3
   proof columns and uses an unconditional no-update trigger; activating
   B.1/C.1 T1–T5 evidence needs an explicitly reviewed schema/API change
   proposal (see `PHASE-4B-2-C3-CHANGE-PROPOSAL.md`). Not applied.
3. **NOT_RUN — independent review:** no implementation package; reviewers A/B
   did not review C.3 code because none exists. Blocker report itself has not
   been independently reviewed.
4. **Inherited limitations:** Architecture A (same-UID bypass/TOCTOU), no
   power-loss durability on F2FS `nobarrier`, no at-rest encryption, no
   trusted clock, no auto cleanup/repair, production root absent, no
   Runtime/Plugin integration. They remain unchanged and must not be reported
   as PASS.

## 8. Scope confirmation

- No Artifact Store implementation, no C.3 tests, no schema/migration change,
  no C.0/C.2 source change, no WriteBroker, Storage Gateway, Recovery Engine,
  CURRENT, Plugin/Runtime integration, PROJECT_WRITE, VAULT, PRODUCTION or
  EXEC was created.
- No packages installed, no network used, no GitHub remote/push/PR/release
  performed; `gh` used only for read-only version/auth observation.
- Prior workspaces untouched; global OpenCode config unchanged; protected
  paths absent; no user data modified.
- Change proposal is documentation only and requires separate user approval
  and independent review before any implementation.
- C.4 has not started and requires separate explicit authorization.

## 9. Required next decision

User must choose one of:

1. Approve a separate C.0 metadata activation change (API and, if chosen,
   schema migration/proposal) with independent review; or
2. Explicitly authorize a different architecture/contract (not done here);
3. Keep C.3 stopped (current honest state: **NO_GO / BLOCKED**).

Until that decision, C.3 remains blocked and no Artifact Store implementation
should be reported as complete.
