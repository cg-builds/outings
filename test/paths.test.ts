import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePaths } from "../src/paths.ts";

describe("resolvePaths", () => {
  it("honours the override variables", () => {
    const p = resolvePaths({ OUTINGS_DATA_DIR: "D:/data", OUTINGS_CONFIG_DIR: "D:/conf" });
    expect(p.dataDir).toBe("D:/data");
    expect(p.configDir).toBe("D:/conf");
    expect(p.dbFile).toBe(join("D:/data", "outings.db"));
    expect(p.cacheDir).toBe(join("D:/data", "http-cache"));
  });

  it.runIf(process.platform === "win32")("uses LOCALAPPDATA and APPDATA on Windows", () => {
    const p = resolvePaths({ LOCALAPPDATA: "C:/L", APPDATA: "C:/R" });
    expect(p.dataDir).toBe(join("C:/L", "Outings"));
    expect(p.configDir).toBe(join("C:/R", "Outings"));
  });
});
