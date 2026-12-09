# Milestones

From the project brief. Each milestone lists its scope, then its done-when line where the brief
gives one.

## M0: Project setup

Repo, README stub, AGENTS.md, CLAUDE.md, docs/STATUS.md handoff file, docs/MILESTONES.md,
docs/DESIGN.md, a tools/check script (typecheck, lint, tests). The opencode-project-setup skill
adds the shared AI context once the repo exists.

**Done when:** `npm run check` passes locally and in GitHub Actions on Windows, and the docs above
exist. (Not in the brief; set in the approved plan.)

## M1: Data foundation

Schema and SQLite, sources config file, adapters for 3 structured sources (Hyde Park Free Library
events calendar, Mid-Hudson Discovery Museum, Destination Dutchess event listings), a scheduled run
that catches up after missed starts, a source health log. Check each site for an iCal, RSS, or JSON
feed (WordPress calendar plugins often expose one) before writing an HTML scraper.

**Done when:** one command fills the database with real events.

## M2: Filtering and scoring

Age matching from kids' birthdates (ages are written many ways: "ages 3 and up", "pre-k",
"babies through 36 months"), drive time estimates (v1: straight line distance times a road
factor; later optional self-hosted routing), nap windows, a sliding "worth the drive" threshold
(close events can be decent, 45 to 60 min drives must score very high), dedup across sources
(fuzzy title + time + venue), recurring event detection.

**Done when:** the list for a 3 year old in Hyde Park looks right to CG.

## M3: Bulletin board UI

Board view, post-it calendar view, full card on click, filters, "what can we do right now" (next 3
hours, in range, respecting nap time). Built with the frontend design skill, then audited with the
app design critique skill. Design rules in [DESIGN.md](DESIGN.md).

**Done when:** CG would show it to a friend.

## M4: LLM extraction and eval

Local Qwen extracts events from messy pages, email newsletters (a Gmail label over IMAP), and flyer
images (vision model). A hand-labeled eval set of about 100 listings with per-field, per-model
accuracy published in the README. This is the headline portfolio piece.

**Done when:** the eval table is in the README.

## M5: Planner and alerts

Weekend planner (drive times between picks, nap and meal conflicts), registration radar reminders,
rain plan using the National Weather Service API (api.weather.gov, free, no key), weekly email
digest via the user's own SMTP (for CG, his own Gmail), .ics export.

## M6: Family features

"We went" journal with rating, photo, and note feeding the scoring; multiple kids; upcoming age
milestones (ages she'll reach soon); fallback places directory; annual staples learned from past
data.

## M7: Ready to share

Plain language setup wizard, source pack import and export, Windows installer, README, portfolio
write-up. The codebase interviewer audit and Loom pitch skills cover the docs and the demo script.
