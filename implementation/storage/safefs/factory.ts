import { createBunFfiAdapter, type PlatformAdapter } from "./platform-adapter";
import {
  createProductionRootRegistry,
  type RootRegistry,
} from "./registry";
import { SafeFsImpl } from "./safe-fs";
import type { SafeFs } from "./types";

export function createSafeFsWithRegistry(
  registry: RootRegistry,
  adapter: PlatformAdapter,
): SafeFs {
  return new SafeFsImpl(registry, adapter);
}

export function createSafeFs(): SafeFs {
  return createSafeFsWithRegistry(
    createProductionRootRegistry(),
    createBunFfiAdapter(),
  );
}
