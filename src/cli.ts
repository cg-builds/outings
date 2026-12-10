#!/usr/bin/env node
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pageText } from "./adapters/llm-page.ts";
import { toIcs } from "./calendar/ics.ts";
import { ConfigError, loadConfig } from "./config/load.ts";
import { applyImport, exportPack, parsePack, planImport } from "./config/packs.ts";
import type { Kid, Settings } from "./config/schema.ts";
import { openDb } from "./db/index.ts";
import { buildDemo } from "./demo/build.ts";
import { digestFor, isDigestDue, sendDigest, writePreview } from "./digest/send.ts";
import { localDate } from "./events/time.ts";
import { PoliteFetcher } from "./fetch/polite.ts";
import { Geocoder, resolveHome } from "./geo/geocode.ts";
import { applyFixes, buildEvalSet, type EvalItem, type LabelFix } from "./llm/evalset.ts";
import { type ItemRun, markdownTable, runModel, score } from "./llm/evaluate.ts";
import { type ExtractResult, extractEvents, extractFromImage } from "./llm/extract.ts";
import { Ollama } from "./llm/ollama.ts";
import { parseMessage } from "./mail/mime.ts";
import { getSecret, setSecret } from "./mail/secrets.ts";
import { resolvePaths } from "./paths.ts";
import { buildWeek, type Week } from "./planner/week.ts";
import { clock } from "./planner/weekend.ts";
import {
  installScript,
  removeScript,
  runPowerShell,
  statusScript,
  TASK_NAME,
} from "./schedule/windows.ts";
import { type RankedEvent, rankUpcoming } from "./scoring/rank.ts";
import { ageInMonths } from "./scoring/score.ts";
import { detectSources, suggestionYaml } from "./sources/detect.ts";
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
  outings schedule install [--time HH:MM] | remove | status
  outings plan [--kid NAME]                            this weekend's plan with weather
  outings digest --preview | --send                    weekly email (preview writes an HTML file)
  outings export-ics [--going] [--days 14] [--out FILE] calendar file of picks or "we're going"
  outings pack export [--name NAME] [--area AREA] [--out FILE] | import FILE [--dry-run]
                                                       share or add public calendars
  outings demo [--town "Hyde Park, NY"]                 build demo/index.html, a read-only snapshot
  outings extract --url URL | --file PATH              try the local LLM on a page, email or flyer
  outings eval build | run --models a,b | report       LLM extraction eval
  outings detect URL                                   which adapter can read a site's calendar
  outings secret set NAME | status NAME                save an API key (read from stdin), e.g. api:nps`;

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
  return text.length >= width ? `${text} ` : text + " ".repeat(width - text.length);
}

function printReportRow(r: SourceReport): void {
  const counts = `${r.found} found, ${r.inserted} new, ${r.updated} updated, ${r.gone} gone`;
  log(
    `  ${pad(r.status.toUpperCase(), 8)}${pad(r.name, 44)}${pad(counts, 46)}${(r.durationMs / 1000).toFixed(1)}s`,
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
      services: {
        llm: new Ollama(config.settings.llm.url),
        secret: (name) => getSecret(paths.configDir, name),
      },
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
  const code = await sync(trigger === "manual" ? "catch-up" : trigger);
  if (isDigestDue(config.settings, paths.dataDir, new Date())) {
    try {
      await digest(["--send"]);
    } catch (err) {
      log(`Digest not sent: ${(err as Error).message}`);
    }
  }
  return code;
}

function pickKid(settings: Settings, name: string | undefined): Kid | null {
  if (!name) return settings.kids[0] ?? null;
  const kid = settings.kids.find((k) => k.name.toLowerCase() === name.toLowerCase());
  if (!kid) throw new ConfigError(`No kid named "${name}" in settings.yaml.`);
  return kid;
}

async function loadWeek(args: string[]): Promise<{ week: Week; settings: Settings }> {
  const { settings } = loadConfig(paths.configDir);
  const db = openDb(paths.dbFile);
  try {
    const fetcher = new PoliteFetcher({
      cacheDir: paths.cacheDir,
      minIntervalMs: settings.request_interval_ms,
    });
    const home = await resolveHome(new Geocoder(db, fetcher, settings), settings);
    const week = await buildWeek({
      db,
      settings,
      fetcher,
      home,
      now: new Date(),
      kid: pickKid(settings, flag(args, "--kid")),
    });
    return { week, settings };
  } finally {
    db.close();
  }
}

async function plan(args: string[]): Promise<number> {
  const { week } = await loadWeek(args);
  if (week.weatherNote) console.log(`Weather: ${week.weatherNote}`);
  for (const day of week.plan) {
    const wx = day.weather
      ? `  ${day.weather.forecast}, ${day.weather.precipChance ?? "?"}% rain${day.weather.wet ? "  (rain plan)" : ""}`
      : "";
    console.log(`
${day.date}${wx}`);
    if (day.stops.length === 0 && day.anyTime.length === 0)
      console.log("  Nothing recommended yet.");
    for (const s of day.stops) {
      const leave = s.leaveBy !== null ? `leave ${clock(s.leaveBy)}, ` : "";
      const drive =
        s.driveFromPrevious !== null ? `${s.driveFromPrevious} min drive` : "drive unknown";
      console.log(
        `  ${s.start !== null ? clock(s.start) : "any time"}  ${s.ranked.event.title}  (${leave}${drive})`,
      );
      for (const w of s.warnings) console.log(`      ! ${w}`);
    }
    for (const r of day.anyTime) console.log(`  any time  ${r.event.title}`);
    for (const r of day.rainPlan) console.log(`  rain plan  ${r.event.title} (indoors)`);
  }
  if (week.radar.length > 0) {
    console.log("\nBook ahead");
    for (const x of week.radar)
      console.log(
        `  ${x.when}  ${x.kind}  ${x.ranked.event.title}${x.moreDates.length ? `  (+${x.moreDates.length} more date${x.moreDates.length === 1 ? "" : "s"})` : ""}`,
      );
  }
  return 0;
}

async function digest(args: string[]): Promise<number> {
  const { week, settings } = await loadWeek(args);
  const d = digestFor(week, settings);
  if (args.includes("--send")) {
    await sendDigest(
      d,
      settings,
      getSecret(paths.configDir, "smtp:digest"),
      paths.dataDir,
      new Date(),
    );
    log(`Digest sent to ${settings.digest.to}: ${d.subject}`);
    return 0;
  }
  const file = writePreview(d, paths.dataDir);
  console.log(`${d.subject}
Preview: ${file}
Nothing was sent. Use --send to email it.`);
  return 0;
}

/** `demo [--town "Hyde Park, NY"]`: one self-contained read-only HTML file in demo/. */
async function demo(args: string[]): Promise<number> {
  const { settings } = loadConfig(paths.configDir);
  const town = flag(args, "--town") ?? "Hyde Park, NY";
  const db = openDb(paths.dbFile);
  try {
    const fetcher = new PoliteFetcher({
      cacheDir: paths.cacheDir,
      minIntervalMs: settings.request_interval_ms,
    });
    // The town's center, looked up by name; the family's own home setting is never read here.
    const townCenter = await resolveHome(new Geocoder(db, fetcher, settings), {
      ...settings,
      home: { label: town, lat: null, lng: null },
    });
    const root = dirname(import.meta.dirname);
    const { html, events } = await buildDemo({
      db,
      settings,
      townCenter,
      fetcher,
      townLabel: town,
      now: new Date(),
      publicDir: join(root, "public"),
    });
    mkdirSync(join(root, "demo"), { recursive: true });
    const out = join(root, "demo", "index.html");
    writeFileSync(out, html);
    console.log(
      `Wrote ${out}: ${events} events, ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`,
    );
    return 0;
  } finally {
    db.close();
  }
}

function exportIcs(args: string[]): number {
  const { settings } = loadConfig(paths.configDir);
  const days = Number(flag(args, "--days") ?? 14);
  if (!(Number.isInteger(days) && days > 0 && days <= 120))
    throw new ConfigError("--days must be 1 to 120");
  const db = openDb(paths.dbFile);
  try {
    const today = localDate(new Date(), settings.timezone);
    const kid = pickKid(settings, flag(args, "--kid"));
    const ranked = rankUpcoming(db, settings, {
      today,
      days,
      kid,
      ageMonths: kid?.birthdate ? ageInMonths(kid.birthdate, today) : null,
      home: null,
    });
    const going = args.includes("--going");
    const events = ranked
      .filter((r) => (going ? r.event.going === 1 : r.recommended))
      .map((r) => r.event);
    const out =
      flag(args, "--out") ?? join(paths.dataDir, going ? "outings-going.ics" : "outings-picks.ics");
    writeFileSync(out, toIcs(events));
    console.log(`Wrote ${events.length} events to ${out}`);
    return 0;
  } finally {
    db.close();
  }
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
      `${pad("SOURCE", 44)}${pad("HEALTH", 9)}${pad("LAST GOOD RUN", 22)}${pad("FAILS", 7)}${pad("LAST FOUND", 12)}UPCOMING`,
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
        `${pad(r.name, 44)}${pad(health, 9)}${pad(lastGood, 22)}${pad(String(r.failuresInRow), 7)}${pad(String(r.lastFound ?? "-"), 12)}${r.upcoming}`,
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
  await startServer(
    {
      db,
      settings: config.settings,
      home,
      now: () => new Date(),
      fetcher,
      photoDir: join(paths.dataDir, "photos"),
      configDir: paths.configDir,
      locateHome: (settings) => resolveHome(new Geocoder(db, fetcher, settings), settings),
    },
    port,
  );
  log(`Outings board: http://localhost:${port}  (Ctrl+C to stop)`);
  return new Promise<number>(() => {
    // Runs until the process is stopped.
  });
}

/** `extract --url <page>` or `extract --file <.eml|.txt|.html|.png|.jpg>`: try the LLM by hand. */
async function extract(args: string[]): Promise<number> {
  const config = loadConfig(paths.configDir);
  const llm = new Ollama(config.settings.llm.url);
  const today = localDate(new Date(), config.settings.timezone);
  const options = { model: config.settings.llm.model, today };
  const url = flag(args, "--url");
  const file = flag(args, "--file");
  let result: ExtractResult & { transcript?: string };
  if (url) {
    const fetcher = new PoliteFetcher({
      cacheDir: paths.cacheDir,
      minIntervalMs: config.settings.request_interval_ms,
    });
    const page = await fetcher.get(url, { accept: "text/html" });
    result = await extractEvents(llm, pageText(page.body), options);
  } else if (file) {
    const bytes = readFileSync(file);
    if (/\.(png|jpe?g|webp)$/i.test(file)) {
      result = await extractFromImage(llm, bytes.toString("base64"), {
        ...options,
        visionModel: config.settings.llm.vision_model,
      });
      console.log(`Read off the flyer:
${result.transcript}
`);
    } else if (/\.eml$/i.test(file)) {
      const msg = parseMessage(bytes);
      result = await extractEvents(
        llm,
        `${msg.subject}

${msg.text}`,
        options,
      );
    } else if (/\.html?$/i.test(file)) {
      result = await extractEvents(llm, pageText(bytes.toString("utf8")), options);
    } else {
      result = await extractEvents(llm, bytes.toString("utf8"), options);
    }
  } else {
    throw new ConfigError("Give --url <page> or --file <path>");
  }
  if (result.error) {
    log(`Couldn't extract: ${result.error}`);
    return 1;
  }
  console.log(JSON.stringify(result.events, null, 2));
  console.log(
    `${result.events.length} events in ${(result.ms / 1000).toFixed(1)} s. Fields cleared because the text didn't say them: ${result.dropped.length ? result.dropped.join(", ") : "none"}.`,
  );
  return 0;
}

const EVAL_DIR = join(dirname(import.meta.dirname), "eval");
const EVAL_SET = join(EVAL_DIR, "listings.json");
/** Dates in the eval set are read as if today were this day, so results don't drift. */
const EVAL_TODAY = "2026-12-01";

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** `eval build`, `eval run --models a,b [--limit n]`, `eval report`. */
async function evaluate(args: string[]): Promise<number> {
  const sub = args[0];
  mkdirSync(EVAL_DIR, { recursive: true });
  if (sub === "build") {
    const db = openDb(paths.dbFile);
    try {
      const items = buildEvalSet(db, {
        cacheDir: paths.cacheDir,
        blurbs: Number(flag(args, "--blurbs") ?? 48),
      });
      const fixFile = join(EVAL_DIR, "label-fixes.json");
      const fixes = existsSync(fixFile) ? readJson<{ fixes: LabelFix[] }>(fixFile).fixes : [];
      const applied = applyFixes(items, fixes);
      writeFileSync(EVAL_SET, `${JSON.stringify(items, null, 1)}\n`);
      console.log(`Wrote ${items.length} listings to ${EVAL_SET} (${applied} hand fixes applied)`);
    } finally {
      db.close();
    }
    return 0;
  }
  if (!existsSync(EVAL_SET)) throw new ConfigError("No eval set yet. Run: npm run eval -- build");
  const items = readJson<EvalItem[]>(EVAL_SET);
  if (sub === "run") {
    const models = (flag(args, "--models") ?? "").split(",").filter(Boolean);
    if (models.length === 0)
      throw new ConfigError("--models is required, e.g. --models qwen3.8:27b");
    const limit = Number(flag(args, "--limit") ?? items.length);
    const client = new Ollama();
    for (const model of models) {
      const runs = await runModel(client, model, items.slice(0, limit), EVAL_TODAY, (run, i) => {
        log(
          `${model} ${i + 1}/${limit} ${run.id} ${run.ms} ms${run.error ? ` ERROR ${run.error}` : ""}`,
        );
      });
      writeFileSync(
        join(EVAL_DIR, `runs-${model.replace(/[^\w.-]+/g, "_")}.json`),
        `${JSON.stringify(runs, null, 1)}
`,
      );
    }
    return 0;
  }
  if (sub === "report") {
    const files = readdirSync(EVAL_DIR).filter((f) => f.startsWith("runs-") && f.endsWith(".json"));
    const scores = files.flatMap((f) => {
      const runs = readJson<ItemRun[]>(join(EVAL_DIR, f));
      const subset = items.filter((i) => runs.some((r) => r.id === i.id));
      return [score(subset, runs, "raw"), score(subset, runs, "grounded")];
    });
    scores.sort((a, b) => b.overall - a.overall);
    const table = markdownTable(scores);
    writeFileSync(
      join(EVAL_DIR, "results.md"),
      `${table}
`,
    );
    console.log(table);
    return 0;
  }
  console.log("Usage: eval build | eval run --models a,b [--limit n] | eval report");
  return 2;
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

/** `pack export` shares the public calendars this family follows; `pack import` adds a pack's. */
function pack(args: string[]): number {
  const [sub, file] = args;
  const config = loadConfig(paths.configDir);
  if (sub === "export") {
    const out = flag(args, "--out") ?? "outings-pack.yaml";
    const result = exportPack(config.sources, {
      name: flag(args, "--name") ?? "Our Outings calendars",
      area: flag(args, "--area") ?? null,
    });
    writeFileSync(out, result.text);
    console.log(`Wrote ${out}: ${result.included} public calendars.`);
    if (result.skipped.length)
      console.log(`Left out (they need an account): ${result.skipped.join(", ")}`);
    return 0;
  }
  if (sub === "import" && file && !file.startsWith("--")) {
    const parsed = parsePack(readFileSync(file, "utf8"), file);
    const plan = planImport(config.sources, parsed);
    console.log(`Pack "${parsed.name}"${parsed.area ? ` (${parsed.area})` : ""}:`);
    for (const s of plan.add) console.log(`  add   ${s.id}  ${s.name}  ${s.url}`);
    for (const s of plan.skip) console.log(`  skip  ${s.id}: ${s.reason}`);
    if (args.includes("--dry-run")) {
      console.log("Dry run: nothing changed.");
      return 0;
    }
    applyImport(join(paths.configDir, "sources.yaml"), parsed, plan);
    console.log(
      plan.add.length
        ? `Added ${plan.add.length} to sources.yaml (old copy in sources.yaml.bak). Run npm run sync to fetch them.`
        : "Nothing new to add.",
    );
    return 0;
  }
  console.log(USAGE);
  return 2;
}

/** Suggests sources.yaml entries for a page, through the polite fetcher. */
async function detect(args: string[]): Promise<number> {
  const url = args[0];
  if (!url || !/^https?:\/\//.test(url)) {
    console.log("Usage: outings detect https://example.org/events");
    return 2;
  }
  const config = loadConfig(paths.configDir);
  const fetcher = new PoliteFetcher({
    cacheDir: paths.cacheDir,
    minIntervalMs: config.settings.request_interval_ms,
  });
  const found = await detectSources(fetcher, url);
  if (found.length === 0) {
    console.log("No calendar format found. The llm-page adapter can still read a plain page.");
    return 1;
  }
  const host = new URL(url).hostname.replace(/^www\./, "");
  const id = host.split(".")[0]?.replace(/[^a-z0-9-]/g, "") || "new-source";
  console.log(`Found ${found.length}. Paste one into sources.yaml and set its name:\n`);
  for (const s of found) {
    console.log(`# ${s.why}`);
    console.log(suggestionYaml(s, id, host));
    console.log("");
  }
  return 0;
}

const SECRET_NAME = /^(api|imap|smtp):[a-z0-9-]+$/;

/** Saves a key with DPAPI. The value comes from stdin so it never sits in shell history. */
async function secret(args: string[]): Promise<number> {
  const [action, name] = args;
  if ((action !== "set" && action !== "status") || !name || !SECRET_NAME.test(name)) {
    console.log("Usage: outings secret set api:nps   (then paste the key and press Enter)");
    console.log("       outings secret status api:nps");
    return 2;
  }
  if (action === "status") {
    console.log(getSecret(paths.configDir, name) ? `${name} is saved.` : `${name} is not saved.`);
    return 0;
  }
  process.stdout.write(`Paste the value for ${name}, then press Enter: `);
  const value = await new Promise<string>((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) {
        process.stdin.pause();
        resolve(text);
      }
    });
    process.stdin.on("end", () => resolve(text));
  });
  const trimmed = value.trim();
  if (trimmed.length < 8 || /\s/.test(trimmed)) {
    console.log("\nThat doesn't look like a key; nothing saved.");
    return 2;
  }
  setSecret(paths.configDir, name, trimmed);
  console.log(
    `\nSaved ${name} in ${join(paths.configDir, "secrets.json")}, protected for this Windows user.`,
  );
  return 0;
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
    case "eval":
      return evaluate(rest);
    case "extract":
      return extract(rest);
    case "plan":
      return plan(rest);
    case "digest":
      return digest(rest);
    case "export-ics":
      return exportIcs(rest);
    case "demo":
      return demo(rest);
    case "pack":
      return pack(rest);
    case "detect":
      return detect(rest);
    case "secret":
      return secret(rest);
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
