/** Child-process fixture for real concurrent publication test. */
import { existsSync, writeFileSync } from "node:fs";
import {
  createBunFfiAdapter,
} from "../../implementation/storage/safefs/platform-adapter";
import { createRootRegistry } from "../../implementation/storage/safefs/registry";
import { createSafeFsWithRegistry } from "../../implementation/storage/safefs/factory";
import type { RootKey } from "../../implementation/storage/safefs/types";
import type { TempName } from "../../implementation/storage/safefs/validation";
import { makeTestRegistration } from "./helpers";

const [rootPath, content, tempName, readyPath, goPath, resultPath] =
  process.argv.slice(2);
if (!rootPath || content === undefined || !tempName || !readyPath || !goPath || !resultPath) {
  throw new Error("bad worker arguments");
}
const registration = makeTestRegistration(rootPath, "worker-root" as RootKey);
const safeFs = createSafeFsWithRegistry(
  createRootRegistry([registration]),
  createBunFfiAdapter(),
);
const root = safeFs.openRoot(registration.key);
if (!root.ok) throw new Error(`openRoot ${root.error.code}`);
const rootId = safeFs.rootIdentity(root.value);
if (!rootId.ok) throw new Error("rootIdentity");
const tmp = safeFs.openDirectory(root.value, ["tmp"] as never);
if (!tmp.ok) throw new Error(`tmp ${tmp.error.code}`);
const objects = safeFs.openDirectory(root.value, ["objects"] as never);
if (!objects.ok) throw new Error(`objects ${objects.error.code}`);
const tmpId = safeFs.directoryIdentity(tmp.value);
if (!tmpId.ok) throw new Error("tmpId");
const objectsId = safeFs.directoryIdentity(objects.value);
if (!objectsId.ok) throw new Error("objectsId");
const bytes = new Uint8Array(Buffer.from(content));
const proof = safeFs.writeTemporaryFile({
  tmpDir: tmp.value,
  expectedRoot: { rootKey: rootId.value.rootKey, chain: rootId.value.chain },
  expectedTmpDir: tmpId.value,
  tempName: tempName as TempName,
  bytes,
  maxBytes: bytes.byteLength,
});
if (!proof.ok) throw new Error(`writeTemp ${proof.error.code}`);
const blobName = proof.value.sha256;

writeFileSync(readyPath, "ready");
while (!existsSync(goPath)) {
  await Bun.sleep(2);
}

const result = safeFs.publishImmutableBlob({
  tmpDir: tmp.value,
  objectsDir: objects.value,
  expectedRoot: { rootKey: rootId.value.rootKey, chain: rootId.value.chain },
  expectedTmpDir: tmpId.value,
  expectedObjectsDir: objectsId.value,
  tempName: tempName as TempName,
  expectedTemp: proof.value,
  blobName,
});
writeFileSync(
  resultPath,
  JSON.stringify(
    result.ok
      ? { ok: true, status: result.value.status, blobName }
      : {
          ok: false,
          code: result.error.code,
          reason: result.error.reason,
          sideEffect: result.error.sideEffect,
        },
  ),
);
