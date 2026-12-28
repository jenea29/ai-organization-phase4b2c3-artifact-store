# PHASE 4B.2-C.3 — SEPARATE CHANGE PROPOSAL (NOT APPLIED)

- Status: **PROPOSED / NOT IMPLEMENTED / NOT REVIEWED**
- Date (UTC): 2026-12-28
- Related blocker: `C3-BR-01` in `PHASE-4B-2-C3-BLOCKER-REPORT.md`
- This document is a proposal for a separate authorized change to the C.0
  metadata layer. **No schema, fingerprint, source, test or migration in this
  workspace was changed.** It requires explicit user approval and independent
  review before implementation.

## 1. Why a C.0 change is required

The C.0 metadata foundation intentionally left `artifact_intents` and
`committed_objects` reserved without public APIs and pinned schema v1
(`SCHEMA_VERSION=1`, fingerprint
`5d926e1b527b4ba672320b0e080d7b23901cbc81768395ff0cf4943b84f86f7c`).
B.1/C.1 require an Artifact Store to anchor durable T1 intent, T3 temp proof,
T5 committed-object history, and admission/orphan decisions in the same
SQLite metadata authority. C.3 cannot use private DB handles or raw SQL, must
not silently change schema, and must not create a parallel metadata model.

## 2. Proposal scope (minimum activation surface)

### 2.1 Metadata API additions (C.0 extension; names indicative)

Add typed `MetadataTx` methods with static prepared SQL inside the existing
`TransactionEngine` transaction boundary, active-writer/generation/freeze
checks, and exact canonical validation:

1. `reserveArtifactOperation(input)`
   - In one SQLite transaction: validate complete T1 manifest
     (operationId/idempotencyKey/requestHash/opType/scopeId/logicalKey/
     generation, pre/post state, temp/object expected bindings, rootChain,
     dir stable identities, tempName, expected sha/size, preexisting proof,
     canonical JSON/hash);
   - insert `operations` + `journal(PREPARED)` + `artifact_intents` +
     `operation.prepared` ledger event with `intent_hash`; enforce idempotency
     collision rules and `created_seq` link;
   - returns created operation/intent with no FS side effect.
2. `recordArtifactCommitIntent(input)` (T3)
   - Validate T2 `TempFileProof`-derived fields and `tempProofDigest`;
   - persist temp identity/hash/size, fsync flags and `temp_proof_digest`
     anchor in the schema-approved T3 location;
   - transition `PREPARED -> COMMITTING` and append `operation.committing`
     ledger event with tempProofDigest, preserving all T1 manifest fields;
   - no FS mutation, no auto-ABORT.
3. `completeArtifactCommit(input)` (T5)
   - Inside one tx: verify caller-supplied published object proof/evidence ref,
     switch state projection pointer/tombstone, ensure `committed_objects` row
     (insert if absent; if existing verify size and preserve first
     `first_committed_seq`/`first_operation_id`), transition
     `COMMITTING -> COMMITTED`, append `operation.committed` with
     state_root_after, enforce generation/freeze;
   - idempotent retry behavior for stored COMMITTED; no replay/repair.
4. Read methods (typed, no raw SQL):
   - `getArtifactIntent(operationId)`;
   - `getCommittedObject(scopeId, blobSha256)`;
   - `listCommittedObjects(scopeId?)`;
   - `hasCommittedObject(scopeId, blobSha256)` (or equivalent) for
     `CommittedObjectHistory` admission;
   - `listArtifactIntents(...)` if needed for active-intent/orphan scan.
5. Failure/containment methods:
   - existing `transitionJournal(... UNKNOWN/CONFLICT ...)` and
     `activateIncident(...)` remain the only containment path; no new
     auto-abort/cleanup/replay/repair/freeze-clear methods.

### 2.2 Schema proposal options (choose one; migration required before use)

**Option A (preferred for full B.1/C.1 alignment) — migration v2 for T3 proof
representation:**

- Add explicit T3 proof columns to `artifact_intents` (e.g.
  `temp_proof_json` canonical JSON <= 16 KiB, `temp_proof_digest` 64-hex,
  nullable until T3), OR a new append-only `artifact_temp_proofs` table keyed
  by operation_id with FK/unique constraints (whichever is accepted by review).
- Replace the unconditional `artifact_intents_no_update` trigger with a guard
  that permits exactly one T1→T3 proof update (only nullable proof columns,
  only while journal is COMMITTING, no manifest identity/hash mutation), and
  keeps all identity/delete operations immutable.
- Update `schema_fingerprint`/`SCHEMA_VERSION`/migration registry/checksum,
  verification (`verify.ts`) to validate:
  - artifact_intents ↔ operations/journal/ledger `created_seq`/intent_hash;
  - intent canonical JSON/recomputed intent hash;
  - T3 proof/digest link to `operation.committing`;
  - `committed_objects` ↔ `operation.committed` seq/op/scope/size and
    idempotent first-metadata preservation.
- Use existing `MIGRATION_REGISTRY`/`migrate` with `backupVerified` gate and
  a reviewed forward-only migration step; no ad-hoc DDL; schema fingerprint
  updated only in the approved code change.

**Option B (API-only, if reviewers accept a documented contract deviation):**

- Keep v1 schema unchanged; store T3 proof in `journal.temp_name` plus a
  canonical `operation.committing` ledger payload / `intent_hash` fields and
  extend `transitionJournal`/`reserveOperation` API accordingly; do not
  populate new schema columns.
- This avoids a schema migration but requires an explicit reviewed ruling
  that B.1/C.1 T3 artifact_intent proof representation is satisfied by the
  journal/ledger anchor, and verification updates to check it. Option B is
  not assumed approved.

**Not proposed:** changing existing tables' PKs/immutability of history,
deleting tables, storing raw artifact bytes in SQLite, or relaxing existing
freeze/ledger invariants.

## 3. Required implementation gates if approved later

1. Separate explicit user authorization for the C.0 change and any migration.
2. New isolated workspace; baseline commit; pinned C.0/C.1/C.2 baselines
   verified; schema/change reviewed independently before application.
3. TDD RED→GREEN for API/schema/verify/migration tests, no schema application
   to existing production/test stores without approval.
4. Preserve all baseline suites (Core/Coordinator/SQLite/SafeFs) and existing
   schema fingerprint for stores not migrated; report migration impact.
5. Then re-open C.3 implementation using only approved new interfaces;
   re-run independent Reviewer A/B; no scope expansion (no WriteBroker,
   Recovery, CURRENT, GC, automatic repair/cleanup, Plugin/Runtime).

## 4. Explicit non-actions in C.3

- No C.0/C.2 source or schema change.
- No new tables/columns/triggers/triggers removal.
- No direct SQLite handle access or raw SQL from Artifact Store.
- No `state_items` substitute artifact catalog.
- No C.3 code, tests, migrations or reviews were produced while blocked.
