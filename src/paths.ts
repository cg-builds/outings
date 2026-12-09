import { homedir } from "node:os";
import { join } from "node:path";

export interface AppPaths {
  /** Database, HTTP cache, logs, lock file. */
  dataDir: string;
  /** sources.yaml and settings.yaml. */
  configDir: string;
  dbFile: string;
  cacheDir: string;
  logDir: string;
  lockFile: string;
}

/**
 * Where user data lives. Windows: %LOCALAPPDATA%\Outings for data and %APPDATA%\Outings for
 * config. Other systems use XDG style folders. OUTINGS_DATA_DIR and OUTINGS_CONFIG_DIR override
 * both (used by tests and by anyone who wants a portable setup).
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): AppPaths {
  const home = homedir();
  const isWindows = process.platform === "win32";
  const dataDir =
    env.OUTINGS_DATA_DIR ??
    (isWindows
      ? join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Outings")
      : join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "outings"));
  const configDir =
    env.OUTINGS_CONFIG_DIR ??
    (isWindows
      ? join(env.APPDATA ?? join(home, "AppData", "Roaming"), "Outings")
      : join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "outings"));
  return {
    dataDir,
    configDir,
    dbFile: join(dataDir, "outings.db"),
    cacheDir: join(dataDir, "http-cache"),
    logDir: join(dataDir, "logs"),
    lockFile: join(dataDir, "sync.lock"),
  };
}
