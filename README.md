# Git Insights

Generate a static, interactive HTML report from a local Git repository. The report includes timelines, weekly breakdowns, quality metrics, ownership, hotspots, and temporal coupling — all computed locally from your repo history.

- Zero backend: produces self-contained static HTML files
- No data leaves your machine (only CDN assets for UI)
- Understand authorship, churn, test/code balance, and code health risks

## Contents

- Dashboard (index.html): activity overview, change breakdowns, category/language insights, filtered timelines, top authors
- Weekly (weekly.html): per-week author activity and weekly category distribution
- Status (status.html): executive summary, recent trends (last 12 weeks), narrative, cadence (active days/idle streak), PR size norms, and this-month/last-month overviews with observations
- Quality (quality.html): commit size distributions, test vs code churn, hotspots, directory churn, ownership, temporal coupling, risky files, PR size KPIs and Largest PRs table
- Commits (commits.html): commit explorer with per-commit quality heuristics and filters

## Requirements

- Node.js >= 16
- Git installed and available in PATH
- A local Git working tree (with a .git directory)

## Quick Start

1) From this repository’s root, run:
```
node src/index.js --repo /path/to/your/repo --last-full-month
```

2) Open the generated report:
- report/index.html (Dashboard)
- report/weekly.html (Weekly)
- report/status.html (Status)
- report/commits.html (Commits)
- report/quality.html (Quality)

Tip: Open the HTML files in a modern browser. The UI uses Tailwind CSS and Chart.js via CDNs.
Tip: On Status, use the Trends mini-charts and the Last month overview narrative for a quick sense of momentum, testing discipline, concentration, and delivery stability.

## CLI Usage

Basic:
```
node src/index.js --repo <path> [--out <dir>] [--since <date>] [--until <date>] [--last-full-month] [--merges]
```

Options:
- --repo <path>           Required. Path to a local Git working tree.
- --out <dir>             Output directory (default: report).
- --since <date>          Lower bound for commits. Any Git-supported date string works (e.g., 2024-06-01, "2 weeks ago").
- --until <date>          Upper bound for commits. Same format as --since.
- --last-full-month       Use the full previous month in UTC as [since, until].
- --merges                Include merge commits (default: merges are excluded).

Examples:
- Last full month for current repo:
  ```
  node src/index.js --repo . --last-full-month
  ```
- Custom range:
  ```
  node src/index.js --repo ../my-project --since 2024-01-01 --until 2024-03-31
  ```
- Include merges:
  ```
  node src/index.js --repo . --since "6 months ago" --merges
  ```

Optional global bin (developer convenience):
- Link locally to use the bin name:
  ```
  npm link
  git-insights --repo . --last-full-month
  ```

## What’s in the Report

Dashboard (index.html):
- Commits/day line chart
- Weekly additions/deletions (stacked)
- Daily additions/deletions (stacked)
- Active contributors/week (line)
- Cumulative net lines (running net sum)
- Top authors by commits (doughnut)
- Activity heatmap (weekday/hour, UTC)
- Category share (by churn = adds + dels)
- Top languages (by churn)
- Weekly category breakdown (stacked)
- Category filters + per-author timeline and table (adds, dels, net, avg net/day, active days)

Weekly (weekly.html):
- For each ISO week:
  - Per-author daily lines (adds, dels, net) across Mon–Sun
  - Weekly category breakdown (filtered)
  - Weekly per-author table (adds, dels, net, avg net/day, active days)

Quality (quality.html):
- Commit size histogram (median, P95 shown in KPIs)
- Weekly Test vs Code churn (stacked)
- Hotspots (files with highest churn)
- Top directories (and top two-level dirs) by churn
- Risky files (churn vs low ownership) bubble
- Ownership table (top 50 low-ownership files)
- Temporal coupling (top 30 file pairs changed together)
- KPIs: large commit %, dynamic large count (>P90), bug-fix commits, reverts, test churn %, high-ownership files (>=80%, >=90%)
- PR size baselines: median and P90 (adds + deletions per PR in the selected period)
- Largest PRs (this period) table: merged date, author, SHA, size, files, commits, subject

Status (status.html):
- KPI cards: last 14d commits and churn (vs prior 14d), active authors (last week vs previous), active days (last 14) with idle streak, test tracking (last 4 weeks vs prior), large commit %, risky files count, PR size (median/P90)
- Trends mini-charts (last 12 weeks): commits/week, churn/week, active authors/week, test share/week
- Good/Risk signals include cadence checks: low active days (last 14) and prolonged idle streaks are flagged
- Narrative overview: short human-readable summary of trends
- This month overview: month-to-date activity, change size, testing, diffusion, fixes/reverts, concentration, pace and volatility
- Last month overview: activity, change size, testing, diffusion, fixes/reverts, concentration, pace and volatility

Commits (commits.html):
- Filters: search (author/subject/SHA), min churn, Only large, Code without tests, High diffusion, sort (churn, low test %, high diffusion, newest)
- Columns: Date, Author, SHA, Churn, Files, Dirs, Entropy, Test%, Max/file, Flags, Subject
- Legend/definitions:
  - Churn: additions + deletions in the commit
  - Files: number of files changed
  - Dirs: distinct top-level directories touched
  - Entropy: normalized diffusion across files (0–1); higher = more spread
  - Test%: percent of Code+Tests churn that is Tests
  - Max/file: largest per-file churn in this commit
  - Flags: Large (> P90 size), Code no tests (≥50 code lines, 0 test lines), High diffusion (entropy ≥ 0.7), Fix/Revert

## How Data Is Classified

- Category detection:
  - Code (default for recognized source extensions)
  - Tests (path markers like test, tests, __tests__, spec, integration, or .test./.spec.)
  - Docs (md, rst, txt, adoc)
  - Config (lockfiles, common build/config formats)
  - Data (csv, tsv, parquet, avro, ndjson, jsonl)
  - Images/Binary (png, jpg, svg, pdf, zip, jars, dlls, etc.)
  - Generated (node_modules, vendor, dist, build, .next, .nuxt, out, public, coverage, .cache, target, bin, obj, *.min.js/css, *.map)
- Language detection is extension-based and grouped for common ecosystems.
- Test churn and code churn are tracked separately.
- Ownership: primary owner is the author with the highest share of touches on a file.
- Temporal coupling: pairs of files frequently changed together (min pair changes support = 3).
- Dates and weeks:
  - Dates are computed in UTC.
  - Weeks follow ISO week numbering (YYYY-Www).
  - Cadence (active days/idle streak): computed from a dense daily series (adds + deletions) so idle calendar days are counted; last 14 and last 7 windows are used for KPI and signals

Commit-level heuristics:
- Large commit (dynamic): size > P90 of commit sizes in the selected period
- High diffusion: entropy ≥ 0.7 (normalized distribution of churn across files)
- Code without tests: code churn ≥ 50 lines and test churn = 0
- Test share: Tests churn / (Code churn + Tests churn)
- “Risky files” (quality page): high churn with low primary ownership (visualized as a bubble chart)

### PR/MR sizing and norms
- Scope: computed from merge commits in the selected period; commit-level stats exclude merges by default to avoid double counting.
- How size is measured:
  - For a 2-parent merge M with parents P1 (target) and P2 (topic): base = git merge-base P1 P2; size = git diff -w -M -C --numstat base..P2
  - Squash merge fallback (single parent): size = git diff -w -M -C --numstat parent..M
  - Noise reduction: ignores whitespace (-w), detects renames/moves (-M -C), and excludes common generated/vendor/lockfile paths.
- What you see:
  - Quality page KPIs: PR size median and P90; plus a "Largest PRs (this period)" table
  - Status page KPI: "PR size (median / P90)"
- Norms/baselines:
  - Baselines are computed over the selected period: p50 (median), p75, p90 for size, files, and commits per PR

## Mailmap Support

The Git command uses --use-mailmap so your repo can unify author identities via a .mailmap file. If you maintain a .mailmap in your project, the author stats will reflect the resolved names/emails.

## Performance Notes

- The command runs: git log --all -z --numstat --find-renames with a large buffer; it scales to large repos but may take minutes.
- If you only need a subset of history, use --since/--until to speed things up.
- File rename/move detection is enabled (Git’s --find-renames) and path normalization handles brace-style renames.

## Security and Privacy

- All analysis runs locally. No repository data is sent anywhere.
- The generated HTML files load Tailwind CSS and Chart.js from public CDNs. For offline or restricted environments, replace those CDN script tags with locally hosted assets.

## Troubleshooting

- Error: “--repo must point to a local git working tree”
  - Ensure the path exists and contains a .git directory.
- Empty charts
  - Check your date filters (--since/--until or --last-full-month).
- Timezone mismatch
  - All dates and charts use UTC to avoid local-time ambiguities.
- Very large repos
  - Narrow the date range, or be patient; CPU and disk I/O can be significant on first run.

- PRs table empty
  - The “Largest PRs” table is derived from merge commits in the selected range. If your project uses squash merges or there were no merges in the window, widen the date range. Squash merges are sized via parent..merge fallback when available.
- Cadence seems off
  - The “Active days (last 14)” KPI uses a dense daily churn series. Ensure your selected date range covers the calendar days you expect; otherwise, widen the range or remove restrictive --since/--until filters.

## Development

- Node version: >= 16
- Main entry: src/index.js
- Output directory: report/ (configurable via --out)
- Scripts in package.json are examples used by the author; you can add your own for convenience.

Run locally:
```
node src/index.js --repo . --since "90 days ago"
```

## License

MIT — see package.json.
