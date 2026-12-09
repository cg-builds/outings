import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** A lock older than this is treated as left behind by a crash. */
const STALE_MS = 2 * 60 * 60 * 1000;

export class LockHeldError extends Error {
  override name = "LockHeldError";
}

interface LockInfo {
  pid: number;
  at: string;
}

/**
 * Takes the sync lock file, or throws LockHeldError when another live run holds it.
 * Returns a release function. Stale locks (dead process or older than two hours) are replaced.
 */
export function acquireLock(file: string, now: Date = new Date()): () => void {
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: now.toISOString() } satisfies LockInfo));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = readLock(file);
      if (holder && isAlive(holder.pid) && now.getTime() - Date.parse(holder.at) < STALE_MS) {
        throw new LockHeldError(
          `another sync is already running (process ${holder.pid}, started ${holder.at})`,
        );
      }
      rmSync(file, { force: true });
    }
  }
  throw new LockHeldError("could not take the sync lock");
}

function readLock(file: string): LockInfo | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LockInfo;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
