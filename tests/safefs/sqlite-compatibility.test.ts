import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MetadataStore,
  deriveOperationId,
} from "../../implementation/storage/sqlite";
import { EXPECTED_SCHEMA_FINGERPRINT_V1 } from "../../implementation/storage/sqlite/schema";
import { buildChainFromPath, cleanupTestRoot, makeTestRoot } from "./helpers";
import { createBunFfiAdapter } from "../../implementation/storage/safefs/platform-adapter";
import { createRootRegistry } from "../../implementation/storage/safefs/registry";
import { createSafeFsWithRegistry } from "../../implementation/storage/safefs/factory";
import type { RootChainBinding } from "../../implementation/storage/safefs/types";
import type {
  BlobName,
  TempName,
} from "../../implementation/storage/safefs/validation";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) cleanupTestRoot(roots.pop()!);
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function setup(label: string) {
  const root = makeTestRoot(`sqlite-${label}`);
  roots.push(root);
  const tmpPath = join(root, "tmp");
  const objectsPath = join(root, "objects");
  mkdirSync(tmpPath, { mode: 0o700 });
  mkdirSync(objectsPath, { mode: 0o700 });
  chmodSync(tmpPath, 0o700);
  chmodSync(objectsPath, 0o700);
  const dbFile = join(root, "metadata.db");
  const store = MetadataStore.initialize(dbFile, {
    storeId: "store-" + "1".repeat(32),
    now: 1000,
    bootId: "boot-1",
    clockStatus: "VALID",
    clockWallHighWater: 1000,
    clockMonoHighWater: 1000,
  });
  const registration = {
    key: "sqlite-test-root" as never,
    components: buildChainFromPath(root),
  };
  const safeFs = createSafeFsWithRegistry(
    createRootRegistry([registration]),
    createBunFfiAdapter(),
  );
  const rootHandle = safeFs.openRoot(registration.key);
  if (!rootHandle.ok) throw new Error(`root ${rootHandle.error.code}`);
  const rootIdentity = safeFs.rootIdentity(rootHandle.value);
  if (!rootIdentity.ok) throw new Error("rootIdentity");
  const tmp = safeFs.openDirectory(rootHandle.value, ["tmp"] as never);
  if (!tmp.ok) throw new Error("tmp");
  const objects = safeFs.openDirectory(rootHandle.value, ["objects"] as never);
  if (!objects.ok) throw new Error("objects");
  const tmpId = safeFs.directoryIdentity(tmp.value);
  if (!tmpId.ok) throw new Error("tmpId");
  const objectsId = safeFs.directoryIdentity(objects.value);
  if (!objectsId.ok) throw new Error("objectsId");
  return {
    root,
    dbFile,
    store,
    safeFs,
    tmpPath,
    objectsPath,
    expectedRoot: {
      rootKey: rootIdentity.value.rootKey,
      chain: rootIdentity.value.chain,
    } as RootChainBinding,
    tmpDir: tmp.value,
    objectsDir: objects.value,
    tmpId: tmpId.value,
    objectsId: objectsId.value,
  };
}

function acquireWriter(store: MetadataStore) {
  const outcome = store.transaction((tx) =>
    tx.acquireWriterSession({
      writerId: "writer-1",
      bootId: "boot-1",
      pid: process.pid,
      at: 1100,
    }),
  );
  expect(outcome.status).toBe("COMMITTED");
  return outcome;
}

function reserveArtifactOperation(store: MetadataStore, key: string) {
  const scopeId = "sandbox:sqlite-compat";
  const operationId = deriveOperationId(key, scopeId);
  const outcome = store.transaction((tx) =>
    tx.reserveOperation({
      operationId,
      idempotencyKey: key,
      requestHash: sha256("request-" + key),
      opType: "artifact.write",
      scopeId,
      logicalKey: "artifact-key",
      generation: 1,
      at: 1200,
    }),
  );
  expect(outcome.status).toBe("COMMITTED");
  if (outcome.status !== "COMMITTED") throw new Error("reserve failed");
  expect(outcome.value.operation.status).toBe("PREPARED");
  expect(outcome.value.operation.opType).toBe("artifact.write");
  expect(store.getJournalEntry(operationId)?.state).toBe("PREPARED");
  return { operationId, scopeId };
}

describe("Phase 4B.2-C.2 SQLite C.0 compatibility", () => {
  test("T1/T2/T3/T4/T5 sequence preserves schema, status and verified blob projection", () => {
    const s = setup("sequence");
    expect(s.store.getMeta().schemaFingerprint).toBe(
      EXPECTED_SCHEMA_FINGERPRINT_V1,
    );
    acquireWriter(s.store);

    // T1: durable PREPARED intent in SQLite before temp creation.
    const { operationId, scopeId } = reserveArtifactOperation(
      s.store,
      "compat-write-1",
    );

    // T2: SafeFs temporary write + file fsync + tmpDir fsync proof.
    const content = "sqlite-compatible-blob";
    const bytes = new Uint8Array(Buffer.from(content));
    const tempName = ".aiorg-tmp-0123456789abcdef" as TempName;
    const tempProof = s.safeFs.writeTemporaryFile({
      tmpDir: s.tmpDir,
      expectedRoot: s.expectedRoot,
      expectedTmpDir: s.tmpId,
      tempName,
      bytes,
      maxBytes: bytes.byteLength,
      expectedSha256: sha256(content) as BlobName,
    });
    expect(tempProof.ok).toBe(true);
    if (!tempProof.ok) return;
    expect(existsSync(join(s.tmpPath, tempName))).toBe(true);

    // T3: SQLite PREPARED -> COMMITTING; SafeFs does not touch SQLite.
    const toCommitting = s.store.transaction((tx) =>
      tx.transitionJournal({
        operationId,
        toState: "COMMITTING",
        at: 1300,
      }),
    );
    expect(toCommitting.status).toBe("COMMITTED");
    expect(s.store.getJournalEntry(operationId)?.state).toBe("COMMITTING");
    const ledgerAfterT3 = s.store.getLedgerHead();

    // T4: immutable blob publication + post-verify + objectsDir fsync.
    const published = s.safeFs.publishImmutableBlob({
      tmpDir: s.tmpDir,
      objectsDir: s.objectsDir,
      expectedRoot: s.expectedRoot,
      expectedTmpDir: s.tmpId,
      expectedObjectsDir: s.objectsId,
      tempName,
      expectedTemp: tempProof.value,
      blobName: tempProof.value.sha256,
    });
    expect(published.ok).toBe(true);
    if (!published.ok) return;
    expect(published.value.status).toBe("PUBLISHED");
    expect(
      existsSync(join(s.objectsPath, published.value.proof.blobName)),
    ).toBe(true);

    // T5: projection update + COMMITTED transition in one SQLite transaction.
    const t5 = s.store.transaction((tx) => {
      const projection = tx.applyStateProjectionChange({
        scopeId,
        itemKey: "artifact-key",
        present: true,
        value: {
          kind: "artifact",
          blobSha256: published.value.proof.blobName,
          blobSize: published.value.proof.size,
        },
        blobSha256: published.value.proof.blobName,
        blobSize: published.value.proof.size,
        generation: 1,
        at: 1400,
      });
      const committed = tx.transitionJournal({
        operationId,
        toState: "COMMITTED",
        at: 1401,
      });
      return { projection, committed };
    });
    expect(t5.status).toBe("COMMITTED");
    if (t5.status === "COMMITTED") {
      expect(t5.value.committed.journal.state).toBe("COMMITTED");
      expect(t5.value.projection.item.blobSha256).toBe(
        published.value.proof.blobName,
      );
      expect(t5.value.projection.item.blobSize).toBe(
        published.value.proof.size,
      );
    }
    expect(s.store.getLedgerHead().seq).toBeGreaterThan(ledgerAfterT3.seq);
    expect(s.store.getOperation(operationId)?.status).toBe("COMMITTED");
    expect(s.store.getJournalEntry(operationId)?.state).toBe("COMMITTED");
    const item = s.store.getStateItem(scopeId, "artifact-key");
    expect(item?.present).toBe(true);
    expect(item?.blobSha256).toBe(published.value.proof.blobName);
    expect(item?.blobSize).toBe(published.value.proof.size);
    expect(s.store.getMeta().schemaFingerprint).toBe(
      EXPECTED_SCHEMA_FINGERPRINT_V1,
    );
    const verify = s.store.verify();
    expect(verify.ok).toBe(true);
    expect(verify.issues).toEqual([]);
    s.store.close();
  });

  test("invalid/absent temp at COMMITTING leaves SQLite COMMITTING and no object/projection (no auto ABORT)", () => {
    const s = setup("committing-failure");
    acquireWriter(s.store);
    const { operationId, scopeId } = reserveArtifactOperation(
      s.store,
      "compat-write-2",
    );
    const content = "temp-to-corrupt-after-t3";
    const bytes = new Uint8Array(Buffer.from(content));
    const tempName = ".aiorg-tmp-fedcba9876543210" as TempName;
    const tempProof = s.safeFs.writeTemporaryFile({
      tmpDir: s.tmpDir,
      expectedRoot: s.expectedRoot,
      expectedTmpDir: s.tmpId,
      tempName,
      bytes,
      maxBytes: bytes.byteLength,
    });
    expect(tempProof.ok).toBe(true);
    if (!tempProof.ok) return;

    const toCommitting = s.store.transaction((tx) =>
      tx.transitionJournal({
        operationId,
        toState: "COMMITTING",
        at: 1300,
      }),
    );
    expect(toCommitting.status).toBe("COMMITTED");
    const ledgerBefore = s.store.getLedgerHead();

    // Corrupt the temp after COMMITTING; SafeFs must not publish, delete, or
    // touch SQLite.
    const tempPath = join(s.tmpPath, tempName);
    writeFileSync(tempPath, "X".repeat(content.length), { mode: 0o600 });
    const publish = s.safeFs.publishImmutableBlob({
      tmpDir: s.tmpDir,
      objectsDir: s.objectsDir,
      expectedRoot: s.expectedRoot,
      expectedTmpDir: s.tmpId,
      expectedObjectsDir: s.objectsId,
      tempName,
      expectedTemp: tempProof.value,
      blobName: tempProof.value.sha256,
    });
    expect(publish.ok).toBe(false);
    if (!publish.ok) {
      expect(publish.error.sideEffect).toBe("NONE");
      expect(["SAFE_HASH_MISMATCH", "SAFE_IDENTITY_MISMATCH"]).toContain(
        publish.error.code,
      );
    }
    // Temp remains (no cleanup), no object exists, SQLite remains COMMITTING.
    expect(existsSync(tempPath)).toBe(true);
    expect(existsSync(join(s.objectsPath, tempProof.value.sha256))).toBe(false);
    expect(s.store.getOperation(operationId)?.status).toBe("COMMITTING");
    expect(s.store.getJournalEntry(operationId)?.state).toBe("COMMITTING");
    expect(s.store.getLedgerHead()).toEqual(ledgerBefore);
    expect(s.store.getStateItem(scopeId, "artifact-key")).toBeNull();
    expect(s.store.getMeta().schemaFingerprint).toBe(
      EXPECTED_SCHEMA_FINGERPRINT_V1,
    );
    expect(s.store.verify().ok).toBe(true);
    s.store.close();
  });
});
