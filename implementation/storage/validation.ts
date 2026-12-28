/**
 * Fail-closed pre-start validation for coordinator inputs. This is intentionally
 * narrower than full storage envelope/requestHash validation: WriteBroker owns
 * canonical requestHash recomputation and durable idempotency. The coordinator
 * validates shape and identifier format before any queue insertion.
 */

import type { CoreErrorCode } from "../src/types";
import { CoordinatorAdmissionError } from "./errors";
import {
  STORAGE_OPERATION_KINDS,
  type CanonicalJsonValue,
  type CoordinatorDispatchOptions,
  type StorageOperationKind,
  type StoragePreconditions,
  type TypedStorageOperation,
} from "./types";

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const OPERATION_ID_RE = /^op-[0-9a-f]{32}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const RESERVED_JOB_PREFIX = "JOB-";
const MAX_IDENTIFIER_LENGTH = 80;
const MAX_SCOPE_ID_LENGTH = 100;
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 100_000;
const MAX_ARRAY_LENGTH = 100_000;
const MAX_OBJECT_KEYS = 10_000;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const UINT8_BYTE_LENGTH_GETTER: ((this: Uint8Array) => number) | null = (() => {
  let proto: object | null = Uint8Array.prototype;
  while (proto !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "byteLength");
    if (descriptor && typeof descriptor.get === "function") {
      return descriptor.get as (this: Uint8Array) => number;
    }
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return null;
})();

const ABORTED_GETTER: ((this: AbortSignal) => boolean) | null = (() => {
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted");
  return descriptor && typeof descriptor.get === "function"
    ? (descriptor.get as (this: AbortSignal) => boolean)
    : null;
})();

const EVENT_TARGET_ADD_LISTENER: ((...args: unknown[]) => void) | null =
  typeof EventTarget !== "undefined"
    ? (EventTarget.prototype.addEventListener as unknown as (...args: unknown[]) => void)
    : null;
const EVENT_TARGET_REMOVE_LISTENER: ((...args: unknown[]) => void) | null =
  typeof EventTarget !== "undefined"
    ? (EventTarget.prototype.removeEventListener as unknown as (...args: unknown[]) => void)
    : null;

function fail(code: CoreErrorCode): never {
  throw new CoordinatorAdmissionError(code);
}

function readUint8ByteLength(value: Uint8Array): number {
  if (!UINT8_BYTE_LENGTH_GETTER) fail("SERIALIZATION_ERROR");
  try {
    const length = UINT8_BYTE_LENGTH_GETTER.call(value);
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
      fail("SERIALIZATION_ERROR");
    }
    return length;
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    fail("SERIALIZATION_ERROR");
  }
}

export function isAbortSignalAborted(signal: AbortSignal): boolean {
  if (!ABORTED_GETTER) fail("INVALID_REQUEST");
  try {
    const aborted = ABORTED_GETTER.call(signal);
    if (typeof aborted !== "boolean") fail("INVALID_REQUEST");
    return aborted;
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    fail("INVALID_REQUEST");
  }
}

export function addAbortSignalListener(
  signal: AbortSignal,
  handler: () => void,
): void {
  if (!EVENT_TARGET_ADD_LISTENER) fail("INVALID_REQUEST");
  try {
    EVENT_TARGET_ADD_LISTENER.call(signal, "abort", handler, { once: true });
  } catch {
    fail("INVALID_REQUEST");
  }
}

export function removeAbortSignalListener(
  signal: AbortSignal,
  handler: () => void,
): void {
  if (!EVENT_TARGET_REMOVE_LISTENER) return;
  try {
    EVENT_TARGET_REMOVE_LISTENER.call(signal, "abort", handler);
  } catch {
    // best-effort cleanup
  }
}

function readPlainRecord(
  input: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return null;
    const allowed = new Set(allowedKeys);
    const descriptors: Record<string, PropertyDescriptor> = Object.create(null);
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string" || !allowed.has(key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        return null;
      }
      descriptors[key] = descriptor;
    }
    const values: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(descriptors)) {
      values[key] = descriptors[key]!.value;
    }
    for (const key of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(descriptors, key)) return null;
    }
    return values;
  } catch {
    return null;
  }
}

function isWellFormedString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Exact byte length of the JSON-encoded string (including quotes and escape
 * expansion), or null when the string is not well-formed UTF-16.
 */
function jsonStringInfo(value: string): { bytes: number } | null {
  let bytes = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return null;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return null;
      bytes += 4;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return null;
    } else if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else {
      bytes += 3;
    }
  }
  return { bytes };
}

function assertIdentifier(value: unknown): string {
  if (typeof value !== "string") fail("INVALID_TYPE");
  if (value.length < 1 || value.length > MAX_IDENTIFIER_LENGTH) fail("INVALID_IDENTIFIER");
  if (!isWellFormedString(value) || !IDENTIFIER_RE.test(value)) fail("INVALID_IDENTIFIER");
  if (value.startsWith(RESERVED_JOB_PREFIX)) fail("RESERVED_IDENTIFIER");
  return value;
}

function assertOperationId(value: unknown): string {
  if (typeof value !== "string") fail("INVALID_TYPE");
  if (value.startsWith(RESERVED_JOB_PREFIX)) fail("RESERVED_IDENTIFIER");
  if (value.length > MAX_IDENTIFIER_LENGTH || !OPERATION_ID_RE.test(value)) {
    fail("INVALID_IDENTIFIER");
  }
  return value;
}

function assertScopeId(value: unknown): string {
  if (typeof value !== "string") fail("INVALID_TYPE");
  if (value.length < 1 || value.length > MAX_SCOPE_ID_LENGTH) fail("INVALID_IDENTIFIER");
  if (!isWellFormedString(value) || !SCOPE_ID_RE.test(value)) fail("INVALID_IDENTIFIER");
  return value;
}

function assertHash(value: unknown): string {
  if (typeof value !== "string") fail("INVALID_TYPE");
  if (!HASH_RE.test(value)) fail("INVALID_IDENTIFIER");
  return value;
}

interface CloneState {
  readonly seen: Set<object>;
  readonly stringCache: Map<string, { bytes: number } | null>;
  nodes: number;
  bytes: number;
  readonly maxBytes: number;
}

function addBytes(state: CloneState, n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) fail("SERIALIZATION_ERROR");
  if (n > state.maxBytes - state.bytes) fail("PAYLOAD_TOO_LARGE");
  state.bytes += n;
}

function countNode(state: CloneState): void {
  state.nodes++;
  if (state.nodes > MAX_JSON_NODES) fail("PAYLOAD_TOO_LARGE");
}

function cachedStringInfo(state: CloneState, value: string): { bytes: number } | null {
  const cached = state.stringCache.get(value);
  if (cached !== undefined) return cached;
  const info = jsonStringInfo(value);
  state.stringCache.set(value, info);
  return info;
}

function cloneJsonValue(value: unknown, depth: number, state: CloneState): unknown {
  countNode(state);
  if (depth > MAX_JSON_DEPTH) fail("PAYLOAD_TOO_LARGE");
  if (value === null) {
    addBytes(state, 4);
    return value;
  }
  if (typeof value === "boolean") {
    addBytes(state, value ? 4 : 5);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) fail("INVALID_TYPE");
    addBytes(state, String(value).length);
    return value;
  }
  if (typeof value === "string") {
    const info = cachedStringInfo(state, value);
    if (!info) fail("SERIALIZATION_ERROR");
    addBytes(state, info.bytes);
    return value;
  }
  if (typeof value !== "object") fail("INVALID_TYPE");

  const obj = value as object;
  if (state.seen.has(obj)) fail("SERIALIZATION_ERROR");
  state.seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (Object.getPrototypeOf(obj) !== Array.prototype) fail("INVALID_TYPE");
      if (obj.length > MAX_ARRAY_LENGTH) fail("PAYLOAD_TOO_LARGE");
      let keys: Array<string | symbol>;
      try {
        keys = Reflect.ownKeys(obj);
      } catch {
        fail("SERIALIZATION_ERROR");
      }
      if (keys.length !== obj.length + 1) fail("SERIALIZATION_ERROR");
      addBytes(state, 2);
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(obj, String(i));
        if (
          !descriptor ||
          !("value" in descriptor) ||
          descriptor.enumerable !== true
        ) {
          fail("SERIALIZATION_ERROR");
        }
        if (i > 0) addBytes(state, 1);
        out.push(cloneJsonValue(descriptor.value, depth + 1, state));
      }
      return Object.freeze(out);
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) fail("INVALID_TYPE");
    let keys: Array<string | symbol>;
    try {
      keys = Reflect.ownKeys(obj);
    } catch {
      fail("SERIALIZATION_ERROR");
    }
    if (keys.length > MAX_OBJECT_KEYS) fail("PAYLOAD_TOO_LARGE");
    addBytes(state, 2);
    const descriptors: Record<string, PropertyDescriptor> = Object.create(null);
    const keyBytes = new Map<string, number>();
    for (const key of keys) {
      if (typeof key !== "string" || FORBIDDEN_JSON_KEYS.has(key)) {
        fail("SERIALIZATION_ERROR");
      }
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        fail("SERIALIZATION_ERROR");
      }
      const info = cachedStringInfo(state, key);
      if (!info) fail("SERIALIZATION_ERROR");
      countNode(state);
      descriptors[key] = descriptor;
      keyBytes.set(key, info.bytes);
    }
    const sortedKeys = Object.keys(descriptors).sort();
    addBytes(state, Math.max(0, sortedKeys.length - 1));
    for (const key of sortedKeys) {
      addBytes(state, keyBytes.get(key)! + 1);
    }
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      out[key] = cloneJsonValue(descriptors[key]!.value, depth + 1, state);
    }
    return Object.freeze(out);
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    fail("SERIALIZATION_ERROR");
  } finally {
    state.seen.delete(obj);
  }
}

function clonePayloadWithLimit(
  value: unknown,
  maxBytes: number,
): { payload: unknown; bytes: number } {
  const limit = Math.min(MAX_PAYLOAD_BYTES, maxBytes);
  try {
    if (value instanceof Uint8Array) {
      const length = readUint8ByteLength(value);
      if (length > limit) fail("PAYLOAD_TOO_LARGE");
      const copy = new Uint8Array(length);
      copy.set(value);
      return { payload: copy, bytes: length };
    }
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    fail("SERIALIZATION_ERROR");
  }
  const state: CloneState = {
    seen: new Set<object>(),
    stringCache: new Map(),
    nodes: 0,
    bytes: 0,
    maxBytes: limit,
  };
  const payload = cloneJsonValue(value, 0, state);
  return { payload, bytes: state.bytes };
}

function clonePreconditions(value: unknown): StoragePreconditions | undefined {
  if (value === undefined) return undefined;
  const record = readPlainRecord(
    value,
    ["expectedVersion", "expectedExists", "expectedBlobSha256", "expectedSize"],
    [],
  );
  if (!record) fail("INVALID_REQUEST");
  const out: {
    expectedVersion?: number;
    expectedExists?: boolean;
    expectedBlobSha256?: string;
    expectedSize?: number;
  } = {};
  if (Object.prototype.hasOwnProperty.call(record, "expectedVersion")) {
    const v = record.expectedVersion;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      fail("INVALID_TYPE");
    }
    out.expectedVersion = v;
  }
  if (Object.prototype.hasOwnProperty.call(record, "expectedExists")) {
    if (typeof record.expectedExists !== "boolean") fail("INVALID_TYPE");
    out.expectedExists = record.expectedExists;
  }
  if (Object.prototype.hasOwnProperty.call(record, "expectedBlobSha256")) {
    out.expectedBlobSha256 = assertHash(record.expectedBlobSha256);
  }
  if (Object.prototype.hasOwnProperty.call(record, "expectedSize")) {
    const v = record.expectedSize;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      fail("INVALID_TYPE");
    }
    out.expectedSize = v;
  }
  return Object.freeze(out);
}

export interface ValidatedCoordinatorOperation {
  readonly operation: TypedStorageOperation;
  readonly payloadBytes: number;
}

export function validateCoordinatorOperationWithLimit(
  input: unknown,
  maxPayloadBytes: number,
): ValidatedCoordinatorOperation {
  try {
    if (
      typeof maxPayloadBytes !== "number" ||
      !Number.isSafeInteger(maxPayloadBytes) ||
      maxPayloadBytes < 0
    ) {
      fail("INVALID_REQUEST");
    }
    const record = readPlainRecord(
      input,
      [
        "idempotencyKey",
        "operationId",
        "requestHash",
        "kind",
        "scopeId",
        "key",
        "payload",
        "preconditions",
      ],
      ["idempotencyKey", "operationId", "requestHash", "kind", "scopeId", "key", "payload"],
    );
    if (!record) fail("INVALID_REQUEST");

    const idempotencyKey = assertIdentifier(record.idempotencyKey);
    const operationId = assertOperationId(record.operationId);
    const requestHash = assertHash(record.requestHash);
    const kind = record.kind;
    if (
      typeof kind !== "string" ||
      !(STORAGE_OPERATION_KINDS as readonly string[]).includes(kind)
    ) {
      fail("INVALID_REQUEST");
    }
    const scopeId = assertScopeId(record.scopeId);
    const key = assertIdentifier(record.key);
    const payload = clonePayloadWithLimit(record.payload, maxPayloadBytes);
    const preconditions = clonePreconditions(record.preconditions);

    const validated: TypedStorageOperation = {
      idempotencyKey,
      operationId,
      requestHash,
      kind: kind as StorageOperationKind,
      scopeId,
      key,
      payload: payload.payload as TypedStorageOperation["payload"],
      ...(preconditions === undefined ? {} : { preconditions }),
    };
    return Object.freeze({
      operation: Object.freeze(validated),
      payloadBytes: payload.bytes,
    });
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    throw new CoordinatorAdmissionError("INVALID_REQUEST");
  }
}

export function validateCoordinatorOperation(input: unknown): TypedStorageOperation {
  return validateCoordinatorOperationWithLimit(input, MAX_PAYLOAD_BYTES).operation;
}

/**
 * Best-effort safe extraction used only to return canonical NOT_DISPATCHED
 * for an already stopped/halted coordinator without cloning/validating a huge
 * payload. It never admits or dispatches an operation.
 */
export function extractCanonicalOperationId(input: unknown): string | null {
  try {
    if (input === null || typeof input !== "object") return null;
    const descriptor = Object.getOwnPropertyDescriptor(input, "operationId");
    if (
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.enumerable !== true ||
      typeof descriptor.value !== "string"
    ) {
      return null;
    }
    return OPERATION_ID_RE.test(descriptor.value) ? descriptor.value : null;
  } catch {
    return null;
  }
}

function isGenuineAbortSignal(value: unknown): value is AbortSignal {
  try {
    if (!(value instanceof AbortSignal)) return false;
    if (!ABORTED_GETTER) return false;
    // Brand-check via intrinsic getter; own shadow properties/methods are
    // ignored later by using intrinsic getters/EventTarget methods.
    const aborted = ABORTED_GETTER.call(value);
    return typeof aborted === "boolean";
  } catch {
    return false;
  }
}

export function validateDispatchOptions(input: unknown): CoordinatorDispatchOptions {
  try {
    if (input === undefined) return Object.freeze({});
    const record = readPlainRecord(input, ["signal", "timeoutMs"], []);
    if (!record) fail("INVALID_REQUEST");

    let signal: AbortSignal | undefined;
    if (Object.prototype.hasOwnProperty.call(record, "signal")) {
      const value = record.signal;
      if (!isGenuineAbortSignal(value)) fail("INVALID_REQUEST");
      signal = value;
    }
    let timeoutMs: number | undefined;
    if (Object.prototype.hasOwnProperty.call(record, "timeoutMs")) {
      const value = record.timeoutMs;
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > 2_147_483_647
      ) {
        fail("INVALID_REQUEST");
      }
      timeoutMs = value;
    }
    return Object.freeze({
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    throw new CoordinatorAdmissionError("INVALID_REQUEST");
  }
}

function measureJsonBytesWithCache(
  value: unknown,
  cache: Map<string, { bytes: number } | null>,
): number {
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") return String(value).length;
  if (typeof value === "string") {
    let info = cache.get(value);
    if (info === undefined) {
      info = jsonStringInfo(value);
      cache.set(value, info);
    }
    if (!info) fail("SERIALIZATION_ERROR");
    return info.bytes;
  }
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(0, value.length - 1);
    for (const item of value) bytes += measureJsonBytesWithCache(item, cache);
    return bytes;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let bytes = 2 + Math.max(0, keys.length - 1);
  for (const key of keys) {
    let info = cache.get(key);
    if (info === undefined) {
      info = jsonStringInfo(key);
      cache.set(key, info);
    }
    if (!info) fail("SERIALIZATION_ERROR");
    bytes += info.bytes + 1 + measureJsonBytesWithCache(record[key], cache);
  }
  return bytes;
}

/** Exact JSON-encoded byte estimate (escape-aware) or Uint8Array byteLength. */
export function measurePayloadBytes(
  payload: CanonicalJsonValue | Uint8Array,
): number {
  try {
    if (payload instanceof Uint8Array) {
      return readUint8ByteLength(payload);
    }
    return measureJsonBytesWithCache(payload, new Map());
  } catch (error) {
    if (error instanceof CoordinatorAdmissionError) throw error;
    throw new CoordinatorAdmissionError("SERIALIZATION_ERROR");
  }
}

export function coordinatorAdmissionErrorCode(error: unknown): string {
  if (error instanceof CoordinatorAdmissionError) return error.code;
  return "INTERNAL_ERROR";
}
