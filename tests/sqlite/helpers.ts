import { mkdtempSync, rmSync, readdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

export function makeTempDir(prefix = "aiorg-sqlite-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function dbPath(dir: string, name = "store.db"): string {
  return join(dir, name);
}

export function cleanupTempDirs(): void {
  for (const dir of created.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup of synthetic test data only
    }
  }
}

export function listSidecars(dir: string): string[] {
  return readdirSync(dir).filter((n) =>
    n.endsWith("-wal") ||
    n.endsWith("-shm") ||
    n.endsWith("-journal")
  );
}

export function chmodDir(dir: string, mode: number): void {
  chmodSync(dir, mode);
}

export function tempWorkspace(): { dir: string; path: string } {
  const dir = makeTempDir();
  return { dir, path: dbPath(dir) };
}
