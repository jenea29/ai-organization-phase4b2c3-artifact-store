import type { RootKey } from "./types";

export interface RootChainComponentSpec {
  readonly name: string | null;
  readonly expectedUid: number;
  readonly expectedGid: number;
  readonly expectedMode: number;
  readonly expectedType: "directory";
}

export interface RootRegistration {
  readonly key: RootKey;
  readonly components: readonly RootChainComponentSpec[];
}

export interface RootRegistry {
  get(key: unknown): RootRegistration | undefined;
  readonly size: number;
}

export const CORE_ROOT_KEY = "core" as RootKey;

const ROOT_COMPONENT_RE = /^[^/\u0000]+$/;

function freezeComponent(
  component: RootChainComponentSpec,
): RootChainComponentSpec {
  if (component.expectedType !== "directory") {
    throw new Error("root component must be a directory");
  }
  if (
    !Number.isInteger(component.expectedUid) ||
    component.expectedUid < 0 ||
    !Number.isInteger(component.expectedGid) ||
    component.expectedGid < 0 ||
    !Number.isInteger(component.expectedMode) ||
    component.expectedMode < 0 ||
    component.expectedMode > 0o7777
  ) {
    throw new Error("invalid root component policy");
  }
  return Object.freeze({
    name: component.name,
    expectedUid: component.expectedUid,
    expectedGid: component.expectedGid,
    expectedMode: component.expectedMode,
    expectedType: "directory" as const,
  });
}

function validateRegistration(reg: RootRegistration): RootRegistration {
  if (typeof reg.key !== "string" || reg.key.length === 0 || reg.key.length > 256) {
    throw new Error("invalid root key");
  }
  if (!Array.isArray(reg.components) || reg.components.length < 1) {
    throw new Error("root chain must include /");
  }
  if (reg.components.length > 64) {
    throw new Error("root chain too deep");
  }
  const components: RootChainComponentSpec[] = [];
  for (let i = 0; i < reg.components.length; i++) {
    const raw = reg.components[i];
    if (i === 0) {
      if (raw.name !== null) throw new Error("first root component must be /");
    } else {
      if (
        typeof raw.name !== "string" ||
        !ROOT_COMPONENT_RE.test(raw.name) ||
        raw.name === "." ||
        raw.name === ".."
      ) {
        throw new Error("invalid root component name");
      }
    }
    components.push(freezeComponent(raw));
  }
  return Object.freeze({
    key: reg.key,
    components: Object.freeze(components),
  });
}

export function createRootRegistry(
  registrations: readonly RootRegistration[],
): RootRegistry {
  if (!Array.isArray(registrations)) {
    throw new Error("invalid root registrations");
  }
  const map = new Map<string, RootRegistration>();
  for (const raw of registrations) {
    const reg = validateRegistration(raw);
    if (map.has(reg.key)) throw new Error("duplicate root key");
    map.set(reg.key, reg);
  }
  return Object.freeze({
    size: map.size,
    get(key: unknown): RootRegistration | undefined {
      if (typeof key !== "string") return undefined;
      return map.get(key);
    },
  });
}

export const CORE_ROOT_CHAIN: readonly RootChainComponentSpec[] = Object.freeze([
  Object.freeze({
    name: null,
    expectedUid: 0,
    expectedGid: 0,
    expectedMode: 0o755,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "data",
    expectedUid: 1000,
    expectedGid: 1000,
    expectedMode: 0o771,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "data",
    expectedUid: 1000,
    expectedGid: 1000,
    expectedMode: 0o771,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "com.termux",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o700,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "files",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o771,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "home",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o700,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: ".local",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o700,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "share",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o700,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "ai-organization",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o700,
    expectedType: "directory" as const,
  }),
  Object.freeze({
    name: "core",
    expectedUid: 10990,
    expectedGid: 10990,
    expectedMode: 0o700,
    expectedType: "directory" as const,
  }),
]);

export function createProductionRootRegistry(): RootRegistry {
  return createRootRegistry([
    { key: CORE_ROOT_KEY, components: CORE_ROOT_CHAIN },
  ]);
}
