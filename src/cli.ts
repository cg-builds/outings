#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigError, loadConfig } from "./config/load.ts";
import { openDb } from "./db/index.ts";
import { localDate } from "./events/time.ts";
import { PoliteFetcher } from "./fetch/polite.ts";
import { resolvePaths } from "./paths.ts";
import {
  installScript,
  removeScript,
  runPowerShell,
  statusScript,
  TASK_NAME,
} from "./schedule/windows.ts";
import { isSyncDue, lastGoodRunAt, sourceHealth } from "./sync/health.ts";
import { acquireLock, LockHeldError } from "./sync/lock.ts";
import { runSync, type SourceReport, type Trigger } from "./sync/run.ts";

const USAGE = `Usage:
  outings sync [--trigger manual|scheduled|catch-up]   fetch every source now
  outings catch-up [--trigger ...]                     sync only if the last good run is old
  outings sources                                      health of each source
  outings schedule install [--time HH:MM] | remove | status`;

const paths = resolvePaths();

function log(line: string): void {
  console.log(line);
  try {
    mkdirSync(paths.logDir, { recursive: true });
    appendFileSync(join(paths.logDir, "outings.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging to disk is best effort; the console already has the line.
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function readTrigger(args: string[], fallback: Trigger): Trigger {
  const value = flag(args, "--trigger") ?? fallback;
  if (value !== "manual" && value !== "scheduled" && value !== "catch-up") {
    throw new ConfigError(`--trigger must be manual, scheduled or catch-up, not "${value}"`);
  }
  return value;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function printReportRow(r: SourceReport): void {
  const counts = `${r.found} found, ${r.inserted} new, ${r.updated} updated, ${r.gone} gone`;
  log(
    `  ${pad(r.status.toUpperCase(), 8)}${pad(r.name, 38)}${pad(counts, 46)}${(r.durationMs / 1000).toFixed(1)}s`,
  );
  if (r.message) log(`          ${r.message}`);
}

async function sync(trigger: Trigger): Promise<number> {
  const config = loadConfig(paths.configDir);
  for (const file of config.created)
    log(`Created ${file} from the example. Edit it to change your setup.`);
  const db = openDb(paths.dbFile);
  let release: (() => void) | null = null;
  try {
    release = acquireLock(paths.lockFile);
    const fetcher = new PoliteFetcher({
      cacheDir: paths.cacheDir,
      minIntervalMs: config.settings.request_interval_ms,
    });
    log(`Sync (${trigger}) of ${config.sources.filter((s) => s.enabled).length} sources`);
    const report = await runSync({
      db,
      sources: config.sources,
      settings: config.settings,
      fetcher,
      trigger,
      onSourceDone: printReportRow,
    });
    log(`Run ${report.runId}: ${report.status}. Database: ${paths.dbFile}`);
    return report.status === "failed" ? 1 : 0;
  } finally {
    release?.();
    db.close();
  }
}

async function catchUp(trigger: Trigger): Promise<number> {
  const config = loadConfig(paths.configDir);
  const db = openDb(paths.dbFile);
  const due = isSyncDue(db, new Date(), config.settings.catch_up_hours);
  const last = lastGoodRunAt(db);
  db.close();
  if (!due) {
    log(
      `Catch-up: last good run ${last}, under ${config.settings.catch_up_hours} hours ago. Nothing to do.`,
    );
    return 0;
  }
  log(`Catch-up: last good run ${last ?? "never"}. Syncing.`);
  return sync(trigger === "manual" ? "catch-up" : trigger);
}

function sources(): number {
  const config = loadConfig(paths.configDir);
  const db = openDb(paths.dbFile);
  try {
    const today = localDate(new Date(), config.settings.timezone);
    const rows = sourceHealth(db, today);
    if (rows.length === 0) {
      console.log("No sources have run yet. Try: npm run sync");
      return 0;
    }
    console.log(
      `${pad("SOURCE", 38)}${pad("HEALTH", 9)}${pad("LAST GOOD RUN", 22)}${pad("FAILS", 7)}${pad("LAST FOUND", 12)}UPCOMING`,
    );
    for (const r of rows) {
      const health = !r.enabled
        ? "off"
        : r.lastStatus === null
          ? "new"
          : r.lastStatus === "ok"
            ? "healthy"
            : r.lastStatus;
      const lastGood = r.lastGoodAt ? r.lastGoodAt.slice(0, 16).replace("T", " ") : "never";
      console.log(
        `${pad(r.name, 38)}${pad(health, 9)}${pad(lastGood, 22)}${pad(String(r.failuresInRow), 7)}${pad(String(r.lastFound ?? "-"), 12)}${r.upcoming}`,
      );
      if (r.lastMessage && r.lastStatus !== "ok") console.log(`  ${r.lastMessage}`);
    }
    const last = lastGoodRunAt(db);
    console.log(`\nLast good run finished: ${last ?? "never"} (UTC)`);
    return rows.every((r) => !r.enabled || r.lastStatus === "ok") ? 0 : 1;
  } finally {
    db.close();
  }
}

function schedule(args: string[]): number {
  const sub = args[0];
  if (sub === "install") {
    const config = loadConfig(paths.configDir);
    const time = flag(args, "--time") ?? config.settings.schedule_time;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new ConfigError(`--time must be 24 hour time like 06:30, not "${time}"`);
    }
    const cliPath = join(import.meta.dirname, "cli.ts");
    const result = runPowerShell(
      installScript({
        nodePath: process.execPath,
        cliPath,
        workingDir: dirname(import.meta.dirname),
        time,
      }),
    );
    console.log(
      result.ok
        ? `Installed "${TASK_NAME}": daily at ${time} and at logon, catching up when missed.`
        : `Could not install the task:\n${result.output}`,
    );
    return result.ok ? 0 : 1;
  }
  if (sub === "remove") {
    const result = runPowerShell(removeScript());
    console.log(
      result.ok ? `"${TASK_NAME}": ${result.output}` : `Could not remove:\n${result.output}`,
    );
    return result.ok ? 0 : 1;
  }
  if (sub === "status") {
    const result = runPowerShell(statusScript());
    console.log(result.output);
    return result.ok ? 0 : 1;
  }
  console.log(USAGE);
  return 2;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "sync":
      return sync(readTrigger(rest, "manual"));
    case "catch-up":
      return catchUp(readTrigger(rest, "catch-up"));
    case "sources":
      return sources();
    case "schedule":
      return schedule(rest);
    default:
      console.log(USAGE);
      return command ? 2 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigError || err instanceof LockHeldError) {
      log(err.message);
      process.exitCode = 2;
    } else {
      log(`Unexpected error: ${(err as Error).stack ?? String(err)}`);
      process.exitCode = 1;
    }
  },
);
