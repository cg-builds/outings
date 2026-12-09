# Milestones

> Note: the full brief (the project thread's root message) was not available on the PC where M0
> was built. M0 and M1 below come from the approved plan. M2 to M7 hold only what the plan
> mentions about them and must be replaced with the brief's wording, done-when lines included.

## M0: Project setup

Repo, tooling, docs, check script and CI.

**Done when:** `npm run check` passes locally and in GitHub Actions on Windows; AGENTS.md,
CLAUDE.md, README and the docs folder exist.

## M1: Data foundation

SQLite schema, sources config, polite fetch layer, three adapters (Hyde Park Free Library iCal,
Mid-Hudson Discovery Museum The Events Calendar REST, Destination Dutchess), sync with health log,
scheduled run with catch-up.

**Done when:** on CG's PC, `npm run sync` on a fresh install fills the database with real upcoming
events from all three sources, `npm run sources` shows all three healthy, and `npm run check`
passes.

## M2: (from the brief, to fill in)

Mentioned in the plan: dedup across sources (`dedup_group_id`; Destination Dutchess re-lists
museum events), geocoding (`lat`, `lng`), age parsing (`age_min_months`, `age_max_months`).

**Done when:** TODO, copy from the brief.

## M3: (from the brief, to fill in)

Mentioned in the plan: local web server (Fastify), the bulletin board UI from
[DESIGN.md](DESIGN.md), hides events whose `last_seen` has gone stale.

**Done when:** TODO, copy from the brief.

## M4: (from the brief, to fill in)

Mentioned in the plan: LLM extraction for pages without structure, with an eval
(`extraction_method = llm`; the HTTP cache doubles as eval material). Free models only.

**Done when:** TODO, copy from the brief.

## M5: (from the brief, to fill in)

**Done when:** TODO, copy from the brief.

## M6: (from the brief, to fill in)

**Done when:** TODO, copy from the brief.

## M7: (from the brief, to fill in)

Mentioned in the plan: an installer friends can use (user data already lives in
`%LOCALAPPDATA%` and `%APPDATA%` for this), and making the repo public for the portfolio.

**Done when:** TODO, copy from the brief.
