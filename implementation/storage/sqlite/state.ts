import type { Database } from "bun:sqlite";
import { STATE_DOMAIN } from "./constants";
import { canonicalJson, sha256Hex } from "./canonical";
import type { ScopeRoot } from "./ledger";

export interface StateItemRecord {
  readonly scopeId: string;
  readonly itemKey: string;
  readonly valueJson: string | null;
  readonly blobSha256: string | null;
  readonly blobSize: number | null;
  readonly present: boolean;
  readonly version: number;
  readonly updatedSeq: number;
}

export interface StateMetaRecord {
  readonly scopeId: string;
  readonly stateSeq: number;
  readonly stateRoot: string;
  readonly generation: number;
  readonly updatedSeq: number;
}

interface StateItemRow {
  scopeId: string;
  itemKey: string;
  valueJson: string | null;
  blobSha256: string | null;
  blobSize: number | null;
  present: number;
  version: number;
  updatedSeq: number;
}

const STATE_ITEM_SELECT = `SELECT scope_id AS scopeId, item_key AS itemKey, value_json AS valueJson, blob_sha256 AS blobSha256, blob_size AS blobSize, present, version, updated_seq AS updatedSeq FROM state_items`;
const STATE_META_SELECT = `SELECT scope_id AS scopeId, state_seq AS stateSeq, state_root AS stateRoot, generation, updated_seq AS updatedSeq FROM state_meta`;

function toItem(row: StateItemRow): StateItemRecord {
  return Object.freeze({
    scopeId: row.scopeId,
    itemKey: row.itemKey,
    valueJson: row.valueJson,
    blobSha256: row.blobSha256,
    blobSize: row.blobSize,
    present: row.present === 1,
    version: row.version,
    updatedSeq: row.updatedSeq,
  });
}

function toMeta(row: StateMetaRecord): StateMetaRecord {
  return Object.freeze({ ...row });
}

export function readStateItem(
  db: Database,
  scopeId: string,
  itemKey: string,
): StateItemRecord | null {
  const row = db
    .query(STATE_ITEM_SELECT + " WHERE scope_id = ? AND item_key = ?")
    .get(scopeId, itemKey) as StateItemRow | null;
  return row === null ? null : toItem(row);
}

export function listStateItems(db: Database, scopeId?: string): StateItemRecord[] {
  const rows =
    scopeId === undefined
      ? (db.query(STATE_ITEM_SELECT + " ORDER BY scope_id ASC, item_key ASC").all() as StateItemRow[])
      : (db
          .query(STATE_ITEM_SELECT + " WHERE scope_id = ? ORDER BY item_key ASC")
          .all(scopeId) as StateItemRow[]);
  return rows.map(toItem);
}

export function readStateMeta(db: Database, scopeId: string): StateMetaRecord | null {
  const row = db
    .query(STATE_META_SELECT + " WHERE scope_id = ?")
    .get(scopeId) as StateMetaRecord | null;
  return row === null ? null : toMeta(row);
}

export function listStateMeta(db: Database): StateMetaRecord[] {
  const rows = db
    .query(STATE_META_SELECT + " ORDER BY scope_id ASC")
    .all() as StateMetaRecord[];
  return rows.map(toMeta);
}

export interface StateItemMaterial {
  readonly scopeId: string;
  readonly key: string;
  readonly present: boolean;
  readonly value: unknown;
  readonly artifactRef: { readonly sha256: string; readonly size: number } | null;
  readonly version: number;
}

export function stateItemMaterial(row: StateItemRecord): StateItemMaterial {
  const present = row.present;
  const value =
    present && row.valueJson !== null ? (JSON.parse(row.valueJson) as unknown) : null;
  const artifactRef =
    present && row.blobSha256 !== null && row.blobSize !== null
      ? { sha256: row.blobSha256, size: row.blobSize }
      : null;
  return Object.freeze({
    scopeId: row.scopeId,
    key: row.itemKey,
    present,
    value,
    artifactRef,
    version: row.version,
  });
}

/** scopeRoot = SHA256(STATE_DOMAIN + JCS(sorted items[])). */
export function computeScopeRoot(rows: readonly StateItemRecord[]): string {
  const sorted = [...rows].sort((a, b) =>
    a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0,
  );
  const materials = sorted.map(stateItemMaterial);
  return sha256Hex(STATE_DOMAIN + canonicalJson(materials));
}

/** stateRoot = SHA256(STATE_DOMAIN + JCS(sorted [{scopeId, root}])). */
export function computeStateRoot(scopeRoots: readonly ScopeRoot[]): string {
  const sorted = [...scopeRoots].sort((a, b) =>
    a.scopeId < b.scopeId ? -1 : a.scopeId > b.scopeId ? 1 : 0,
  );
  return sha256Hex(STATE_DOMAIN + canonicalJson(sorted));
}

export function computeCurrentScopeRoots(db: Database): ScopeRoot[] {
  const scopes = listStateMeta(db);
  return scopes.map((m) => Object.freeze({ scopeId: m.scopeId, root: m.stateRoot }));
}

export function verifyProjection(db: Database): {
  ok: boolean;
  scopeRoots: ScopeRoot[];
  stateRoot: string;
  stateSeq: number;
  issues: { reason: string }[];
} {
  const issues: { reason: string }[] = [];
  const items = listStateItems(db);
  const metas = listStateMeta(db);
  const itemsByScope = new Map<string, StateItemRecord[]>();
  for (const item of items) {
    const list = itemsByScope.get(item.scopeId) ?? [];
    list.push(item);
    itemsByScope.set(item.scopeId, list);
  }
  const metaByScope = new Map(metas.map((m) => [m.scopeId, m]));
  let maxSeq = 0;

  for (const [scopeId, rows] of itemsByScope) {
    const m = metaByScope.get(scopeId);
    if (!m) {
      issues.push({ reason: "STATE_META_MISMATCH" });
      continue;
    }
    const root = computeScopeRoot(rows);
    if (root !== m.stateRoot) issues.push({ reason: "STATE_ROOT_MISMATCH" });
    const localMax = rows.reduce((acc, r) => Math.max(acc, r.updatedSeq), 0);
    if (m.updatedSeq !== localMax || m.stateSeq !== localMax) {
      issues.push({ reason: "STATE_META_MISMATCH" });
    }
    if (localMax > maxSeq) maxSeq = localMax;
    for (const r of rows) {
      if (r.present) {
        if (r.valueJson === null) issues.push({ reason: "STATE_ITEM_INVALID" });
        else {
          try {
            const parsed = JSON.parse(r.valueJson) as unknown;
            if (canonicalJson(parsed) !== r.valueJson) {
              issues.push({ reason: "STATE_ITEM_INVALID" });
            }
          } catch {
            issues.push({ reason: "STATE_ITEM_INVALID" });
          }
        }
      } else if (
        r.valueJson !== null ||
        r.blobSha256 !== null ||
        r.blobSize !== null
      ) {
        issues.push({ reason: "STATE_ITEM_INVALID" });
      }
      if ((r.blobSha256 === null) !== (r.blobSize === null)) {
        issues.push({ reason: "STATE_ITEM_INVALID" });
      }
    }
  }
  for (const m of metas) {
    if (!itemsByScope.has(m.scopeId)) {
      issues.push({ reason: "STATE_META_MISMATCH" });
    }
    if (m.updatedSeq > maxSeq) maxSeq = m.updatedSeq;
  }
  const scopeRoots = metas
    .map((m) => Object.freeze({ scopeId: m.scopeId, root: m.stateRoot }))
    .sort((a, b) => (a.scopeId < b.scopeId ? -1 : a.scopeId > b.scopeId ? 1 : 0));
  const stateRoot = computeStateRoot(scopeRoots);
  return { ok: issues.length === 0, scopeRoots, stateRoot, stateSeq: maxSeq, issues };
}
