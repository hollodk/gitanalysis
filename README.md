# Git Insights

Generate a static, interactive HTML report from a local Git repository. The report includes timelines, weekly breakdowns, quality metrics, ownership, hotspots, and temporal coupling — all computed locally from your repo history.

- Zero backend: produces self-contained static HTML files
- No data leaves your machine (only CDN assets for UI)
- Understand authorship, churn, test/code balance, and code health risks

## Contents

- Dashboard (index.html): activity overview, change breakdowns, category/language insights, filtered timelines, top authors
- Weekly (weekly.html): per-week author activity and weekly category distribution
- Quality (quality.html): commit size distributions, test vs code churn, hotspots, directory churn, ownership, temporal coupling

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
- report/quality.html (Quality)

Tip: Open the HTML files in a modern browser. The UI uses Tailwind CSS and Chart.js via CDNs.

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
- Ownership table (top 50 low-ownership files)
- Temporal coupling (top 30 file pairs changed together)
- KPIs: large commit %, dynamic large count (>P90), bug-fix commits, reverts, test churn %, high-ownership files (>=80%, >=90%)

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
