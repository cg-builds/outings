#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigError, loadConfig } from "./config/load.ts";
import { openDb } from "./db/index.ts";
import { localDate } from "./events/time.ts";
import { PoliteFetcher } from "./fetch/polite.ts";
import { Geocoder, resolveHome } from "./geo/geocode.ts";
import { resolvePaths } from "./paths.ts";
import {
  installScript,
  removeScript,
  runPowerShell,
  statusScript,
  TASK_NAME,
} from "./schedule/windows.ts";
import { type RankedEvent, rankUpcoming } from "./scoring/rank.ts";
import { enrichUpcoming } from "./sync/enrich.ts";
import { isSyncDue, lastGoodRunAt, sourceHealth } from "./sync/health.ts";
import { acquireLock, LockHeldError } from "./sync/lock.ts";
import { runSync, type SourceReport, type Trigger } from "./sync/run.ts";
import { startServer } from "./web/server.ts";

const USAGE = `Usage:
  outings sync [--trigger manual|scheduled|catch-up]   fetch every source now
  outings catch-up [--trigger ...]                     sync only if the last good run is old
  outings sources                                      health of each source
  outings list [--kid NAME] [--age-months N] [--days 14] [--all]
                                                       ranked events for a kid
  outings serve [--port 4517]                          open the board at http://localhost:4517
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
    const extra = await enrichUpcoming(db, config.settings, fetcher);
    log(
      `Duplicates grouped: ${extra.grouped}. Places located: ${extra.located}, unknown: ${extra.unknown} (${extra.lookups} new lookups).`,
    );
    if (extra.geocodeError) log(`  Geocoding stopped early: ${extra.geocodeError}`);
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

function describe(r: RankedEvent, timeZone: string): string {
  const e = r.event;
  const when = e.starts_at.includes("T")
    ? new Intl.DateTimeFormat("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone,
      }).format(new Date(e.starts_at))
    : `${r.date} (all day)`;
  const drive = r.driveMinutes === null ? "drive ?" : `${r.driveMinutes} min`;
  const tags = [
    r.worthTheDrive ? "WORTH THE DRIVE" : "",
    r.regular ? "regular" : "",
    r.napConflict ? "nap clash" : "",
    e.cost_text ? e.cost_text.slice(0, 30) : "",
    e.age_text ? `ages: ${e.age_text.slice(0, 30)}` : "",
  ].filter(Boolean);
  return `${pad(String(r.score), 4)}/${pad(String(r.required), 5)}${pad(when, 24)}${pad(drive, 9)}${e.title.slice(0, 70)}
${" ".repeat(42)}${e.venue_name ?? e.town ?? e.source_name}${tags.length ? `  [${tags.join(", ")}]` : ""}`;
}

async function list(args: string[]): Promise<number> {
  const config = loadConfig(paths.configDir);
  const { settings } = config;
  const kidName = flag(args, "--kid");
  const kid = kidName
    ? (settings.kids.find((k) => k.name.toLowerCase() === kidName.toLowerCase()) ?? null)
    : (settings.kids[0] ?? null);
  if (kidName && !kid) throw new ConfigError(`No kid named "${kidName}" in settings.yaml.`);
  const ageText = flag(args, "--age-months");
  const ageMonths = ageText === undefined ? null : Number(ageText);
  if (ageMonths !== null && !(Number.isInteger(ageMonths) && ageMonths >= 0 && ageMonths < 300)) {
    throw new ConfigError(`--age-months must be a whole number like 36, not "${ageText}"`);
  }
  const days = Number(flag(args, "--days") ?? 14);
  if (!(Number.isInteger(days) && days > 0 && days <= 120)) {
    throw new ConfigError("--days must be a whole number from 1 to 120");
  }
  const db = openDb(paths.dbFile);
  try {
    const fetcher = new PoliteFetcher({
      cacheDir: paths.cacheDir,
      minIntervalMs: settings.request_interval_ms,
    });
    const home = await resolveHome(new Geocoder(db, fetcher, settings), settings);
    const today = localDate(new Date(), settings.timezone);
    const ranked = rankUpcoming(db, settings, { today, days, kid, ageMonths, home });
    const who = kid
      ? `${kid.name}${kid.birthdate ? "" : " (no birthdate set)"}`
      : "no kid configured";
    console.log(
      `Next ${days} days for ${ageMonths !== null ? `a ${ageMonths} month old` : who}, from ${settings.home.label}${home ? "" : " (home not located, drive times unknown)"}`,
    );
    if (!kid?.birthdate && ageMonths === null) {
      console.log(
        "Ages can't be matched. Add a kid with a birthdate to settings.yaml, or pass --age-months.",
      );
    }
    console.log(`${pad("SCORE/NEED", 10)}${pad("WHEN", 24)}${pad("DRIVE", 9)}EVENT`);
    const shown = args.includes("--all") ? ranked : ranked.filter((r) => r.recommended);
    for (const r of shown) console.log(describe(r, settings.timezone));
    console.log(
      `
${shown.length} shown of ${ranked.length} upcoming${args.includes("--all") ? "" : " (use --all to see everything)"}.`,
    );
    return 0;
  } finally {
    db.close();
  }
}

async function serve(args: string[]): Promise<number> {
  const config = loadConfig(paths.configDir);
  const port = Number(flag(args, "--port") ?? 4517);
  if (!(Number.isInteger(port) && port >= 1024 && port <= 65535)) {
    throw new ConfigError("--port must be a number from 1024 to 65535");
  }
  const db = openDb(paths.dbFile);
  const fetcher = new PoliteFetcher({
    cacheDir: paths.cacheDir,
    minIntervalMs: config.settings.request_interval_ms,
  });
  const home = await resolveHome(new Geocoder(db, fetcher, config.settings), config.settings);
  await startServer({ db, settings: config.settings, home, now: () => new Date() }, port);
  log(`Outings board: http://localhost:${port}  (Ctrl+C to stop)`);
  return new Promise<number>(() => {
    // Runs until the process is stopped.
  });
}

function schedule(args: string[]): number {
  const sub = args[0];
  if (sub === "install") {
    const config = loadConfig(paths.configDir);
    const time = flag(args, "--time") ?? config.settings.schedule_time;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new ConfigError(`--time must be 24 hour time like 13:00, not "${time}"`);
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
    case "list":
      return list(rest);
    case "serve":
      return serve(rest);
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
