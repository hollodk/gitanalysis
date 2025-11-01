#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.repo) {
  console.error('Error: --repo <path> is required');
  process.exit(1);
}
const repo = path.resolve(args.repo);
if (!fs.existsSync(repo) || !fs.existsSync(path.join(repo, '.git'))) {
  console.error('Error: --repo must point to a local git working tree with a .git directory');
  process.exit(1);
}
const outDir = path.resolve(args.out || 'report');
fs.mkdirSync(outDir, { recursive: true });

async function getGitLog(repo, { since, until, includeMerges }) {
  const gitArgs = [
    '-C', repo,
    '-c', 'core.quotepath=off',
    '-c', 'log.showSignature=false',
    'log',
    '--all',
    '--no-color',
    '--date=iso-strict',
    '--use-mailmap',
    '--find-renames',
    '-z',
    '--pretty=format:%x1e%H%x00%an%x00%ae%x00%ad%x00%s%x00',
    '--numstat'
  ];
  if (!includeMerges) gitArgs.push('--no-merges');
  if (since) gitArgs.push(`--since=${since}`);
  if (until) gitArgs.push(`--until=${until}`);

  const { stdout } = await execFileAsync('git', gitArgs, {
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true
  });
  return stdout;
}

function normalizePath(p) {
  let s = (p || '');
  s = s.replace(/\\/g, '/'); // windows to posix
  // brace-style renames: e.g., src/{old => new}/file.js
  s = s.replace(/\{[^{}]*=>[^{}]*\}/g, (m) => {
    const inner = m.slice(1, -1);
    const [from, to] = inner.split('=>').map(x => x.trim());
    return to || from || '';
  });
  // simple renames: old/path => new/path
  if (s.includes('=>')) {
    const parts = s.split('=>').map(x => x.trim());
    s = parts[parts.length - 1];
  }
  s = s.replace(/\/+/g, '/'); // collapse slashes
  s = s.replace(/^\.\//, ''); // strip leading ./
  return s;
}

// --- PR/MR metrics helpers ---
async function getMergeCommits(repo, { since, until }) {
  const gitArgs = [
    '-C', repo,
    '-c', 'core.quotepath=off',
    '-c', 'log.showSignature=false',
    'log',
    '--merges',
    '--all',
    '--no-color',
    '--date=iso-strict',
    '-z',
    '--pretty=format:%x1e%H%x00%P%x00%an%x00%ae%x00%ad%x00%s%x00'
  ];
  if (since) gitArgs.push(`--since=${since}`);
  if (until) gitArgs.push(`--until=${until}`);
  const { stdout } = await execFileAsync('git', gitArgs, { maxBuffer: 1024*1024*1024, windowsHide: true });
  const tokens = stdout.split('\u0000');
  const merges = [];
  let cur = null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.charCodeAt(0) === 0x1e) {
      if (cur) merges.push(cur);
      const sha = tok.slice(1);
      const parents = (tokens[i + 1] || '').trim().split(/\s+/).filter(Boolean);
      const authorName = tokens[i + 2] || '';
      const authorEmail = tokens[i + 3] || '';
      const authorDate = tokens[i + 4] || '';
      const subject = tokens[i + 5] || '';
      cur = { sha, parents, authorName, authorEmail, authorDate, subject };
      i += 5;
    }
  }
  if (cur) merges.push(cur);
  return merges;
}

function isExcludedForPR(p) {
  const s = (p || '').toLowerCase();
  if (/(^|\/)(node_modules|vendor|dist|build|\.next|\.nuxt|out|public|coverage|\.cache|target|bin|obj)(\/|$)/.test(s)) return true;
  if (/\.min\.(js|css)$/.test(s)) return true;
  if (/\.map$/.test(s)) return true;
  const lockfiles = ['yarn.lock','package-lock.json','pnpm-lock.yaml','poetry.lock','pipfile.lock','composer.lock'];
  if (lockfiles.some(lf => s.endsWith('/' + lf) || s === lf)) return true;
  return false;
}

function percentileFromSorted(sorted, p) {
  if (!sorted.length) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const w = idx - lo;
  return sorted[lo] * (1 - w) + sorted[hi] * w;
}

function summarizePercentiles(values) {
  const a = (values || []).filter(v => Number.isFinite(v)).slice().sort((x,y)=>x-y);
  return { p50: percentileFromSorted(a, 0.5), p75: percentileFromSorted(a, 0.75), p90: percentileFromSorted(a, 0.9) };
}

async function computePrMetrics(repo, { since, until }) {
  const merges = await getMergeCommits(repo, { since, until });
  const items = [];
  for (const m of merges) {
    const parents = m.parents || [];
    if (parents.length < 2) {
      // squash merge fallback: diff parent..merge
      const p = parents[0];
      if (!p) continue;
      try {
        const { stdout } = await execFileAsync('git', ['-C', repo, 'diff', '-w', '-M', '-C', '--numstat', `${p}..${m.sha}`], { maxBuffer: 1024*1024*1024, windowsHide: true });
        let adds = 0, dels = 0, files = 0;
        stdout.split('\n').forEach(line => {
          if (!line) return;
          const parts = line.split('\t');
          if (parts.length >= 3) {
            const a = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
            const d = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
            const fp = normalizePath(parts.slice(2).join('\t'));
            if (isExcludedForPR(fp)) return;
            adds += a; dels += d; files += 1;
          }
        });
        items.push({ sha: m.sha, mergedAt: m.authorDate, authorName: m.authorName, authorEmail: m.authorEmail, subject: m.subject, adds, dels, size: adds + dels, files, commits: 1 });
      } catch (_) { /* ignore */ }
      continue;
    }
    // standard merge: diff merge-base..topic head
    const p1 = parents[0], p2 = parents[1];
    try {
      const { stdout: baseOut } = await execFileAsync('git', ['-C', repo, 'merge-base', p1, p2], { windowsHide: true });
      const base = (baseOut || '').trim();
      if (!base) continue;
      const { stdout } = await execFileAsync('git', ['-C', repo, 'diff', '-w', '-M', '-C', '--numstat', `${base}..${p2}`], { maxBuffer: 1024*1024*1024, windowsHide: true });
      let adds = 0, dels = 0, files = 0;
      stdout.split('\n').forEach(line => {
        if (!line) return;
        const parts = line.split('\t');
        if (parts.length >= 3) {
          const a = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
          const d = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
          const fp = normalizePath(parts.slice(2).join('\t'));
          if (isExcludedForPR(fp)) return;
          adds += a; dels += d; files += 1;
        }
      });
      let commits = 0;
      try {
        const { stdout: cnt } = await execFileAsync('git', ['-C', repo, 'rev-list', '--count', `${base}..${p2}`], { windowsHide: true });
        commits = parseInt((cnt || '0').trim(), 10) || 0;
      } catch (_) { /* ignore */ }
      items.push({ sha: m.sha, mergedAt: m.authorDate, authorName: m.authorName, authorEmail: m.authorEmail, subject: m.subject, adds, dels, size: adds + dels, files, commits });
    } catch (_) { /* ignore unusual merges */ }
  }
  const baselines = {
    size: summarizePercentiles(items.map(x => x.size || 0)),
    files: summarizePercentiles(items.map(x => x.files || 0)),
    commits: summarizePercentiles(items.map(x => x.commits || 0))
  };
  return { items: items.sort((a,b)=> new Date(a.mergedAt) - new Date(b.mergedAt)), baselines };
}
// --- end PR/MR helpers ---

function parseGitLogZ(logText) {
  const tokens = logText.split('\u0000');
  const commits = [];
  let current = null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.charCodeAt(0) === 0x1e) {
      if (current) commits.push(current);
      const sha = tok.slice(1);
      const authorName = tokens[i + 1] || '';
      const authorEmail = tokens[i + 2] || '';
      const authorDate = tokens[i + 3] || '';
      const subject = tokens[i + 4] || '';
      current = { sha, authorName, authorEmail, authorDate, subject, files: [], additions: 0, deletions: 0 };
      i += 4;
      continue;
    }
    if (!current) continue;
    const parts = tok.split('\t');
    if (parts.length >= 3) {
      const a = parts[0];
      const d = parts[1];
      let filePath = parts.slice(2).join('\t');
      const add = a === '-' ? 0 : parseInt(a, 10) || 0;
      const del = d === '-' ? 0 : parseInt(d, 10) || 0;
      filePath = normalizePath(filePath);
      current.files.push({ path: filePath, additions: add, deletions: del });
      current.additions += add;
      current.deletions += del;
    }
  }
  if (current) commits.push(current);
  return commits;
}

function parseGitLog(logText) {
  // short-circuit to -z parser if NUL or record separators are present
  if (logText.includes('\u0000') || logText.includes('\u001e')) {
    return parseGitLogZ(logText);
  }
  const lines = logText.split('\n');
  const commits = [];
  let current = null;

  const isHeader = (line) => {
    if (!line) return false;
    return /^[0-9a-f]{40}\t/.test(line);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (isHeader(line)) {
      if (current) commits.push(current);
      const parts = line.split('\t');
      const [sha, authorName, authorEmail, authorDate] = parts;
      const subject = parts.slice(4).join('\t') || '';
      current = {
        sha,
        authorName,
        authorEmail,
        authorDate,
        subject,
        files: [],
        additions: 0,
        deletions: 0
      };
      continue;
    }

    if (!current) continue;
    if (!line) continue;

    const parts = line.split('\t');
    if (parts.length >= 3) {
      let add = parts[0];
      let del = parts[1];
      const filePath = parts.slice(2).join('\t');
      const a = add === '-' ? 0 : parseInt(add, 10) || 0;
      const d = del === '-' ? 0 : parseInt(del, 10) || 0;

      current.files.push({ path: filePath, additions: a, deletions: d });
      current.additions += a;
      current.deletions += d;
    }
  }
  if (current) commits.push(current);
  return commits;
}

function toISODate(d) {
  return new Date(d).toISOString().slice(0, 10);
}

function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  const ww = String(weekNo).padStart(2, '0');
  return `${d.getUTCFullYear()}-W${ww}`;
}

function getLastFullMonthRangeUTC() {
  const now = new Date();
  const firstOfThisMonthUTC = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0
  ));
  const startUTC = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0, 0
  ));
  const endInclusiveUTC = new Date(firstOfThisMonthUTC.getTime() - 1);
  return {
    since: startUTC.toISOString(),
    until: endInclusiveUTC.toISOString()
  };
}

function computeAggregates(commits, opts = {}) {
  const byDay = new Map();
  const addsByWeek = new Map();
  const delsByWeek = new Map();
  const authors = new Map();
  const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
  let firstDate = null;
  let lastDate = null;
  let totalAdd = 0, totalDel = 0;

  const commitSizes = [];
  let largeCommitCount = 0;
  let bugfixCount = 0;
  let revertCount = 0;
  const LARGE_THRESHOLD = 500;

  // quality thresholds
  const CODE_TEST_THRESHOLD = 50;
  // per-commit details
  const commitDetails = [];

  const filesMap = new Map(); // path -> {adds,dels,touches,authors:Set,byAuthor:Map}
  const fileTouchCount = new Map(); // path -> touches
  const pairCounts = new Map(); // "a||b" -> pair changes count
  const testByWeek = new Map(); // week -> changed lines in tests
  const codeByWeek = new Map(); // week -> changed lines in non-tests
  const weeklyAuthors = new Map(); // week -> Set(authorEmail)
  const emailToName = new Map();

  const byDayAdds = new Map();
  const byDayDels = new Map();

  const dirChurn = new Map();   // top-level dir -> {adds,dels,touches}
  const dir2Churn = new Map();  // first two levels -> {adds,dels,touches}

  const perAuthorCategoryTotals = new Map(); // email -> Map(category -> {adds,dels})
  const commitTypeCounts = new Map();

  const isTestFile = (p) => {
    const lower = (p || '').toLowerCase();
    return /(^|\/)(test|tests|__tests__|spec|integration)\b/.test(lower) || /\.(test|spec)\./.test(lower);
  };

  const INCLUDED_CATS = new Set(['Code','Tests','Docs']);
  const includedTotals = new Map(); // email(lower) -> { adds, dels }
  const includedActiveDaysMap = new Map(); // email(lower) -> Set(dayKey)

  // Language & category classification accumulators and helpers
  const langAdds = new Map(); // lang -> additions
  const langDels = new Map(); // lang -> deletions
  const catAdds = new Map();  // category -> additions
  const catDels = new Map();  // category -> deletions
  const categoryByWeek = new Map(); // week -> Map(category -> churn)
  const categoriesSet = new Set();

  const getExt = (p) => {
    if (!p) return '';
    const name = p.toLowerCase();
    const bn = path.basename(name);
    if (bn === 'makefile' || bn === 'dockerfile') return bn;
    const idx = name.lastIndexOf('.');
    return idx >= 0 ? name.slice(idx + 1) : '';
  };

  function classifyFile(p) {
    const name = (p || '').toLowerCase();
    const ext = getExt(p);
    const lowerName = (p || '').toLowerCase();
    // generated/vendor directories and artifacts
    if (/(^|\/)(node_modules|vendor|dist|build|\.next|\.nuxt|out|public|coverage|\.cache|target|bin|obj)(\/|$)/.test(lowerName)
        || /\.min\.(js|css)$/.test(lowerName)
        || /\.map$/.test(lowerName)) {
      return { lang: 'generated', category: 'Generated' };
    }

    // Images/binaries
    const img = new Set(['png','jpg','jpeg','gif','svg','webp','bmp','tiff','ico','psd','ai','eps']);
    const bin = new Set(['pdf','zip','gz','tgz','7z','tar','rar','wasm','class','jar','dll','so','dylib','exe','bin','apk','ipa']);
    if (img.has(ext) || bin.has(ext)) return { lang: ext || 'binary', category: 'Images/Binary' };

    // Docs
    const docs = new Set(['md','rst','txt','adoc']);
    if (docs.has(ext)) return { lang: ext, category: 'Docs' };

    // Config/build/lockfiles
    const lockfiles = ['yarn.lock','package-lock.json','pnpm-lock.yaml','poetry.lock','pipfile.lock','composer.lock'];
    if (lockfiles.some(lf => name.endsWith('/' + lf) || name === lf)) return { lang: 'lockfile', category: 'Config' };
    const buildNames = ['makefile','dockerfile','pom.xml','build.gradle','build.gradle.kts','gradle.properties','cmakelists.txt','workspace','build.bazel','bazel'];
    if (buildNames.some(bn => name.endsWith('/' + bn) || name === bn)) return { lang: 'build', category: 'Config' };
    const configExt = new Set(['json','yaml','yml','toml','ini','conf','cfg','properties','editorconfig','eslint','prettierrc','rc']);
    if (configExt.has(ext) || name.endsWith('.eslintrc.json') || name.endsWith('.prettierrc')) return { lang: ext || 'config', category: 'Config' };

    // Data
    const dataExt = new Set(['csv','tsv','parquet','avro','ndjson','jsonl']);
    if (dataExt.has(ext)) return { lang: ext, category: 'Data' };

    // Languages (default to Code)
    const langMap = {
      js: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript',
      py: 'Python', rb: 'Ruby', php: 'PHP',
      java: 'Java', kt: 'Kotlin', kts: 'Kotlin', groovy: 'Groovy',
      cs: 'C#', c: 'C', h: 'C/C++', cpp: 'C++', cxx: 'C++', cc: 'C++', hpp: 'C++', mm: 'Objective-C++', m: 'Objective-C',
      go: 'Go', rs: 'Rust', swift: 'Swift', scala: 'Scala',
      sh: 'Shell', bash: 'Shell', zsh: 'Shell', fish: 'Shell', ps1: 'PowerShell',
      lua: 'Lua', dart: 'Dart', hs: 'Haskell', ex: 'Elixir', exs: 'Elixir', clj: 'Clojure', cljs: 'Clojure',
      sql: 'SQL', html: 'HTML', xml: 'XML', css: 'CSS', scss: 'SCSS', less: 'Less', vue: 'Vue', svelte: 'Svelte'
    };
    const lang = langMap[ext] || (ext ? ext.toUpperCase() : 'Unknown');
    return { lang, category: 'Code' };
  }

  for (const c of commits) {
    const d = new Date(c.authorDate);
    const dayKey = toISODate(d);
    const weekKey = isoWeekKey(d);
    const dow = (d.getUTCDay() + 6) % 7; // Monday=0
    const hour = d.getUTCHours();

    byDay.set(dayKey, (byDay.get(dayKey) || 0) + 1);
    addsByWeek.set(weekKey, (addsByWeek.get(weekKey) || 0) + c.additions);
    delsByWeek.set(weekKey, (delsByWeek.get(weekKey) || 0) + c.deletions);
    heatmap[dow][hour] += 1;
    byDayAdds.set(dayKey, (byDayAdds.get(dayKey) || 0) + c.additions);
    byDayDels.set(dayKey, (byDayDels.get(dayKey) || 0) + c.deletions);

    const key = (c.authorEmail || '').toLowerCase();
    const a = authors.get(key) || {
      name: c.authorName,
      email: c.authorEmail,
      commits: 0,
      additions: 0,
      deletions: 0,
      firstCommit: c.authorDate,
      lastCommit: c.authorDate,
      activeDays: new Set()
    };
    a.commits += 1;
    a.additions += c.additions;
    a.deletions += c.deletions;
    a.activeDays.add(dayKey);
    if (!a.firstCommit || new Date(c.authorDate) < new Date(a.firstCommit)) a.firstCommit = c.authorDate;
    if (!a.lastCommit || new Date(c.authorDate) > new Date(a.lastCommit)) a.lastCommit = c.authorDate;
    authors.set(key, a);

    // Weekly active authors
    const wa = weeklyAuthors.get(weekKey) || new Set();
    wa.add(key);
    weeklyAuthors.set(weekKey, wa);

    // Per-commit quality metrics
    const commitSize = c.additions + c.deletions;
    commitSizes.push(commitSize);
    if (commitSize > LARGE_THRESHOLD) largeCommitCount++;
    if (c.subject) {
      const subj = c.subject.toLowerCase();
      if (/^revert\b/.test(subj)) revertCount++;
      if (/\b(fix|bug|hotfix|revert|patch)\b/.test(subj)) bugfixCount++;
    }
    let ctype = null;
    if (c.subject) {
      const m = c.subject.match(/^(\w+)(?:\([\w\-.\s\/]+\))?(?:!)?:/);
      if (m) {
        ctype = m[1].toLowerCase();
      } else {
        const subj = c.subject.toLowerCase();
        if (/\bfix\b|bug|hotfix/.test(subj)) ctype = 'fix';
        else if (/\bfeat(ure)?\b/.test(subj)) ctype = 'feat';
        else if (/\brefactor\b/.test(subj)) ctype = 'refactor';
        else if (/\bdocs?\b/.test(subj)) ctype = 'docs';
        else if (/\bchore\b/.test(subj)) ctype = 'chore';
        else if (/\btest(s)?\b/.test(subj)) ctype = 'test';
      }
    }
    if (ctype) commitTypeCounts.set(ctype, (commitTypeCounts.get(ctype) || 0) + 1);

    // per-commit accumulation
    let codeC = 0, testC = 0, docsC = 0;
    const dirSet = new Set();
    const fileChurns = [];
    const topFilesTmp = [];
    // Per-file churn, ownership, test vs code churn, and coupling
    const changedSet = new Set();
    for (const f of c.files) {
      changedSet.add(f.path);
      let fe = filesMap.get(f.path);
      if (!fe) {
        fe = { path: f.path, adds: 0, dels: 0, touches: 0, authors: new Set(), byAuthor: new Map() };
        filesMap.set(f.path, fe);
      }
      fe.adds += f.additions;
      fe.dels += f.deletions;
      fe.touches += 1;
      fe.authors.add(key);
      fe.byAuthor.set(key, (fe.byAuthor.get(key) || 0) + 1);
      emailToName.set(key, c.authorName);

      const changed = f.additions + f.deletions;
      const isTest = isTestFile(f.path);
      const dest = isTest ? testByWeek : codeByWeek;
      dest.set(weekKey, (dest.get(weekKey) || 0) + changed);

      // Language/category accumulation
      const cls = classifyFile(f.path);
      const category = isTest ? 'Tests' : cls.category;
      categoriesSet.add(category);

      // per-author category totals
      let mapCat = perAuthorCategoryTotals.get(key);
      if (!mapCat) { mapCat = new Map(); perAuthorCategoryTotals.set(key, mapCat); }
      const tot = mapCat.get(category) || { adds: 0, dels: 0 };
      tot.adds += f.additions;
      tot.dels += f.deletions;
      mapCat.set(category, tot);

      // directory churn (top-level and first two levels)
      const segs = (f.path || '').split('/').filter(Boolean);

      // per-commit classification
      if (isTest) testC += changed;
      else if (cls.category === 'Docs') docsC += changed;
      else codeC += changed;

      dirSet.add(segs[0] || '(root)');
      fileChurns.push(changed);
      topFilesTmp.push({ path: f.path, churn: changed, adds: f.additions, dels: f.deletions });

      const topDir = segs[0] || '(root)';
      const top2Dir = segs.length >= 2 ? segs.slice(0,2).join('/') : topDir;
      const updDir = (m, k) => {
        const o = m.get(k) || { adds: 0, dels: 0, touches: 0 };
        o.adds += f.additions; o.dels += f.deletions; o.touches += 1;
        m.set(k, o);
      };
      updDir(dirChurn, topDir);
      updDir(dir2Churn, top2Dir);

      // Included categories (Code/Tests/Docs) per-author totals and active days
      if (INCLUDED_CATS.has(category)) {
        const inc = includedTotals.get(key) || { adds: 0, dels: 0 };
        inc.adds += f.additions;
        inc.dels += f.deletions;
        includedTotals.set(key, inc);

        if ((f.additions + f.deletions) > 0) {
          const s = includedActiveDaysMap.get(key) || new Set();
          s.add(dayKey);
          includedActiveDaysMap.set(key, s);
        }
      }

      const langKey = cls.lang;

      // Language totals
      langAdds.set(langKey, (langAdds.get(langKey) || 0) + f.additions);
      langDels.set(langKey, (langDels.get(langKey) || 0) + f.deletions);

      // Category totals
      catAdds.set(category, (catAdds.get(category) || 0) + f.additions);
      catDels.set(category, (catDels.get(category) || 0) + f.deletions);

      // Weekly category churn (adds+dels)
      const m = categoryByWeek.get(weekKey) || new Map();
      m.set(category, (m.get(category) || 0) + changed);
      categoryByWeek.set(weekKey, m);
    }

    // finalize per-commit metrics
    const total = c.additions + c.deletions;
    const filesN = c.files.length || 0;
    const maxFileChurn = fileChurns.length ? Math.max(...fileChurns) : 0;
    const p = fileChurns.map(v => v / Math.max(1, total)).filter(x => x > 0);
    const H = p.length > 1 ? -p.reduce((s, x) => s + x * Math.log2(x), 0) : 0;
    const entropyNorm = filesN > 1 ? (H / Math.log2(filesN)) : 0;
    const testShare = (codeC + testC) > 0 ? (testC / (codeC + testC)) : 0;
    const codeWithoutTests = (codeC >= CODE_TEST_THRESHOLD) && testC === 0;
    const subj = (c.subject || '').toLowerCase();
    const msgScore = (/^\w+(?:\([\w\-.\s\/]+\))?(?:!)?:/.test(c.subject || '') ? 1 : 0)
                 + (((c.subject || '').length >= 12) ? 1 : 0)
                 + (/#\d+|[A-Z]{2,}-\d+/.test(c.subject || '') ? 1 : 0);
    const messageStyle = msgScore >= 2 ? 'good' : (msgScore === 1 ? 'ok' : 'poor');
    const isRevert = /^revert\b/.test(subj);
    const isBugfix = /\b(fix|bug|hotfix|revert|patch)\b/.test(subj);
    const topFiles = topFilesTmp.sort((a, b) => b.churn - a.churn).slice(0, 10);
    const riskScore = total * (1 + entropyNorm) * (1 - Math.min(testShare, 0.5));

    commitDetails.push({
      sha: c.sha,
      date: c.authorDate,
      author: c.authorName,
      email: c.authorEmail,
      subject: c.subject,
      additions: c.additions,
      deletions: c.deletions,
      churn: total,
      files: filesN,
      dirs: dirSet.size,
      maxFileChurn,
      entropy: Number(entropyNorm.toFixed(3)),
      codeChurn: codeC,
      testChurn: testC,
      docsChurn: docsC,
      testShare: Number(testShare.toFixed(3)),
      codeWithoutTests,
      messageScore: msgScore,
      messageStyle,
      isBugfix,
      isRevert,
      week: isoWeekKey(new Date(c.authorDate)),
      riskScore,
      topFiles
    });

    // Touch counts and temporal coupling
    const filesArr = Array.from(changedSet);
    filesArr.forEach(p => fileTouchCount.set(p, (fileTouchCount.get(p) || 0) + 1));
    const MAX_FILES_FOR_COUPLING = 25;
    if (filesArr.length <= MAX_FILES_FOR_COUPLING) {
      for (let i = 0; i < filesArr.length; i++) {
        for (let j = i + 1; j < filesArr.length; j++) {
          const aPath = filesArr[i];
          const bPath = filesArr[j];
          const a = aPath < bPath ? aPath : bPath;
          const b = aPath < bPath ? bPath : aPath;
          const k = a + '||' + b;
          pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
        }
      }
    }

    if (!firstDate || d < firstDate) firstDate = d;
    if (!lastDate || d > lastDate) lastDate = d;
    totalAdd += c.additions;
    totalDel += c.deletions;
  }

  const commitsByDay = Array.from(byDay.entries())
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const weeks = Array.from(new Set([...addsByWeek.keys(), ...delsByWeek.keys()])).sort();
  const weekly = weeks.map(week => ({
    week,
    additions: addsByWeek.get(week) || 0,
    deletions: delsByWeek.get(week) || 0
  }));

  const weeksAll = Array.from(new Set([...weeks, ...weeklyAuthors.keys()])).sort();
  const weeklyActiveAuthors = weeksAll.map(week => ({
    week,
    authors: (weeklyAuthors.get(week) && weeklyAuthors.get(week).size) || 0
  }));

  const authorStats = Array.from(authors.entries())
    .map(([emailKey, a]) => {
      const net = (a.additions || 0) - (a.deletions || 0);
      const activeDays = a.activeDays ? a.activeDays.size : 0;

      const inc = includedTotals.get(emailKey) || { adds: 0, dels: 0 };
      const addIncluded = inc.adds || 0;
      const delIncluded = inc.dels || 0;
      const netIncluded = addIncluded - delIncluded;

      const incDaysSet = includedActiveDaysMap.get(emailKey);
      const includedActiveDays = incDaysSet ? incDaysSet.size : 0;
      const avgNetPerDayIncl = netIncluded / Math.max(1, includedActiveDays);

      const catTotals = perAuthorCategoryTotals.get(emailKey) || new Map();
      const churnOf = (cat) => {
        const t = catTotals.get(cat);
        return t ? (t.adds + t.dels) : 0;
      };
      const codeChurn = churnOf('Code');
      const testChurnA = churnOf('Tests');
      const docsChurn = churnOf('Docs');
      const testRatio = (codeChurn + testChurnA) > 0 ? testChurnA / (codeChurn + testChurnA) : 0;
      const docsRatio = (codeChurn + testChurnA + docsChurn) > 0 ? docsChurn / (codeChurn + testChurnA + docsChurn) : 0;

      return {
        ...a,
        net,
        activeDays,
        addIncluded,
        delIncluded,
        netIncluded,
        includedActiveDays,
        avgNetPerDayIncl,
        codeChurn: codeChurn,
        testChurn: testChurnA,
        docsChurn: docsChurn,
        testRatio,
        docsRatio,
      };
    })
    .sort((x, y) => y.commits - x.commits);

  // Build per-author per-day arrays for timeline
  const dailyDates = commitsByDay.map(x => x.date);
  const dateIndex = new Map(dailyDates.map((d, i) => [d, i]));
  const perAuthorDaily = {};
  for (const [key, a] of authors.entries()) {
    perAuthorDaily[key] = {
      name: a.name,
      email: a.email,
      adds: Array(dailyDates.length).fill(0),
      dels: Array(dailyDates.length).fill(0),
      net: Array(dailyDates.length).fill(0)
    };
  }
  for (const c of commits) {
    const idx = dateIndex.get(toISODate(new Date(c.authorDate)));
    if (idx == null) continue;
    const k = (c.authorEmail || '').toLowerCase();
    if (!perAuthorDaily[k]) continue;
    perAuthorDaily[k].adds[idx] += c.additions;
    perAuthorDaily[k].dels[idx] += c.deletions;
    perAuthorDaily[k].net[idx] += (c.additions - c.deletions);
  }

  // Per-author per-day arrays for included categories only (Code, Tests, Docs)
  const perAuthorDailyIncl = {};
  for (const [key, a] of authors.entries()) {
    perAuthorDailyIncl[key] = {
      name: a.name,
      email: a.email,
      adds: Array(dailyDates.length).fill(0),
      dels: Array(dailyDates.length).fill(0),
      net: Array(dailyDates.length).fill(0)
    };
  }
  for (const c of commits) {
    const idx = dateIndex.get(toISODate(new Date(c.authorDate)));
    if (idx == null) continue;
    const k = (c.authorEmail || '').toLowerCase();
    const pad = perAuthorDailyIncl[k];
    if (!pad) continue;
    for (const f of c.files) {
      const cls = classifyFile(f.path);
      const isT = isTestFile(f.path);
      const category = isT ? 'Tests' : cls.category;
      if (!INCLUDED_CATS.has(category)) continue;
      pad.adds[idx] += f.additions;
      pad.dels[idx] += f.deletions;
      pad.net[idx]  += (f.additions - f.deletions);
    }
  }

  // Per-author per-day arrays by category (all categories)
  const perAuthorDailyByCategory = {};
  const categoriesList = Array.from(categoriesSet).sort();

  for (const c of commits) {
    const idx = dateIndex.get(toISODate(new Date(c.authorDate)));
    if (idx == null) continue;
    const emailKey = (c.authorEmail || '').toLowerCase();

    for (const f of c.files) {
      const cls = classifyFile(f.path);
      const isT = isTestFile(f.path);
      const category = isT ? 'Tests' : cls.category;

      if (!perAuthorDailyByCategory[category]) perAuthorDailyByCategory[category] = {};
      let pad = perAuthorDailyByCategory[category][emailKey];
      if (!pad) {
        pad = perAuthorDailyByCategory[category][emailKey] = {
          name: (authors.get(emailKey) || {}).name,
          email: (authors.get(emailKey) || {}).email,
          adds: Array(dailyDates.length).fill(0),
          dels: Array(dailyDates.length).fill(0),
          net: Array(dailyDates.length).fill(0)
        };
      }
      pad.adds[idx] += f.additions;
      pad.dels[idx] += f.deletions;
      pad.net[idx]  += (f.additions - f.deletions);
    }
  }

  const hotspots = Array.from(filesMap.values())
    .map(e => ({ path: e.path, churn: e.adds + e.dels, touches: e.touches, authorsCount: e.authors.size }))
    .sort((a, b) => b.churn - a.churn)
    .slice(0, 20);

  const ownershipAll = Array.from(filesMap.values()).map(e => {
    let primaryEmail = null, primaryTouches = 0;
    for (const [em, cnt] of e.byAuthor.entries()) {
      if (cnt > primaryTouches) { primaryTouches = cnt; primaryEmail = em; }
    }
    const share = e.touches ? primaryTouches / e.touches : 0;
    const name = primaryEmail ? (emailToName.get(primaryEmail) || primaryEmail) : '';
    return {
      path: e.path,
      primaryEmail,
      primaryName: name,
      primaryShare: share,
      touches: e.touches,
      authorsCount: e.authors.size,
      churn: e.adds + e.dels
    };
  });
  const ownership = ownershipAll.slice()
    .sort((a, b) => (a.primaryShare - b.primaryShare) || (b.touches - a.touches))
    .slice(0, 50);

  const busFactor = {
    highOwnership80: ownershipAll.filter(o => o.primaryShare >= 0.8).length,
    highOwnership90: ownershipAll.filter(o => o.primaryShare >= 0.9).length
  };

  const riskFilesAll = ownershipAll.slice().map(o => ({
    path: o.path,
    churn: o.churn,
    primaryShare: o.primaryShare,
    touches: o.touches,
    authorsCount: o.authorsCount,
    risk: o.churn * (1 - o.primaryShare)
  })).sort((a,b) => b.risk - a.risk);

  const MIN_SUPPORT = 3;
  const coupling = Array.from(pairCounts.entries()).map(([k, cnt]) => {
    const [a, b] = k.split('||');
    const ta = fileTouchCount.get(a) || 1;
    const tb = fileTouchCount.get(b) || 1;
    const confA = cnt / ta;
    const confB = cnt / tb;
    const confidence = Math.min(confA, confB);
    const strength = cnt / Math.min(ta, tb);
    const score = confidence * cnt;
    return { a, b, pairChanges: cnt, ta, tb, confA, confB, confidence, strength, score };
  }).filter(x => x.pairChanges >= MIN_SUPPORT)
    .sort((x, y) => y.score - x.score)
    .slice(0, 30);

  const weekKeysQC = Array.from(new Set([...testByWeek.keys(), ...codeByWeek.keys()])).sort();
  const testChurnWeekly = weekKeysQC.map(week => ({
    week,
    test: testByWeek.get(week) || 0,
    code: codeByWeek.get(week) || 0
  }));
  const totalTest = testChurnWeekly.reduce((s, x) => s + x.test, 0);
  const totalCode = testChurnWeekly.reduce((s, x) => s + x.code, 0);

  const categoryChurn = Array.from(new Set([...catAdds.keys(), ...catDels.keys()]))
    .map(cat => {
      const additions = catAdds.get(cat) || 0;
      const deletions = catDels.get(cat) || 0;
      return { category: cat, additions, deletions, churn: additions + deletions };
    })
    .sort((a, b) => b.churn - a.churn);

  const languageChurn = Array.from(new Set([...langAdds.keys(), ...langDels.keys()]))
    .map(lang => {
      const additions = langAdds.get(lang) || 0;
      const deletions = langDels.get(lang) || 0;
      return { lang, additions, deletions, churn: additions + deletions };
    })
    .sort((a, b) => b.churn - a.churn);

  const weeklyCategory = Array.from(categoryByWeek.keys()).sort().map(week => {
    const m = categoryByWeek.get(week) || new Map();
    const obj = { week };
    for (const [cat, val] of m.entries()) obj[cat] = val;
    return obj;
  });

  const sizesSorted = commitSizes.slice().sort((a,b)=>a-b);
  const pickQ = (p) => sizesSorted.length ? sizesSorted[Math.floor(p*(sizesSorted.length-1))] : 0;
  const largeThresholdDynamic = pickQ(0.9);
  const largeCommitCountDynamic = commitSizes.filter(s => s > largeThresholdDynamic).length;
  commitDetails.forEach(cd => { cd.isLarge = cd.churn > largeThresholdDynamic; });

  const parseMaybeDate = (s) => {
    if (!s) return null;
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  };

  const dailyAddsDels = [];
  {
    const startPref = parseMaybeDate(opts.displayStartISO);
    const endPref = parseMaybeDate(opts.displayEndISO);
    const rangeStart = startPref || firstDate;
    const rangeEnd = endPref || lastDate;
    if (rangeStart && rangeEnd) {
      const cur = new Date(Date.UTC(rangeStart.getUTCFullYear(), rangeStart.getUTCMonth(), rangeStart.getUTCDate()));
      const end = new Date(Date.UTC(rangeEnd.getUTCFullYear(), rangeEnd.getUTCMonth(), rangeEnd.getUTCDate()));
      for (; cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
        const dateStr = cur.toISOString().slice(0, 10);
        dailyAddsDels.push({
          date: dateStr,
          additions: byDayAdds.get(dateStr) || 0,
          deletions: byDayDels.get(dateStr) || 0
        });
      }
    }
  }

  const cumulativeGrowthDaily = (() => {
    let acc = 0;
    return (dailyAddsDels || []).map(d => {
      const net = (d.additions || 0) - (d.deletions || 0);
      acc += net;
      return { date: d.date, net, cumulative: acc };
    });
  })();

  const directoryChurnTop = Array.from(dirChurn.entries())
    .map(([dir, v]) => ({ dir, additions: v.adds, deletions: v.dels, churn: v.adds + v.dels, touches: v.touches }))
    .sort((a,b) => b.churn - a.churn)
    .slice(0, 20);

  const directory2ChurnTop = Array.from(dir2Churn.entries())
    .map(([dir, v]) => ({ dir, additions: v.adds, deletions: v.dels, churn: v.adds + v.dels, touches: v.touches }))
    .sort((a,b) => b.churn - a.churn)
    .slice(0, 20);

  const commitTypes = Array.from(commitTypeCounts.entries())
    .map(([type, count]) => ({ type, count }))
    .sort((a,b) => b.count - a.count);

  return {
    summary: {
      totalCommits: commits.length,
      totalAdditions: totalAdd,
      totalDeletions: totalDel,
      periodStart: firstDate ? firstDate.toISOString() : null,
      periodEnd: lastDate ? lastDate.toISOString() : null,
      authorsCount: authorStats.length
    },
    commitsByDay,
    dailyAddsDels,
    cumulativeGrowthDaily,
    weekly,
    weeklyActiveAuthors,
    authorStats,
    heatmap,
    dailyDates,
    perAuthorDaily,
    perAuthorDailyIncl,
    categoriesList,
    perAuthorDailyByCategory,
    categoryChurn,
    languageChurn,
    weeklyCategory,
    commitDetails,
    quality: {
      commitSizes,
      largeThreshold: LARGE_THRESHOLD,
      largeCommitCount,
      largeThresholdDynamic,
      largeCommitCountDynamic,
      bugfixCount,
      revertCount,
      commitTypes,
      hotspots,
      ownership,
      coupling,
      directoryChurnTop,
      directory2ChurnTop,
      busFactor,
      testChurnWeekly,
      totalTest,
      totalCode,
      riskFiles: riskFilesAll.slice(0, 200)
    }
  };
}

function buildHtmlReport(data) {
  const payload = JSON.stringify(data);
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>Git Insights Report</title>',
    '  <link rel="preconnect" href="https://cdn.jsdelivr.net" />',
    '  <script src="https://cdn.tailwindcss.com"></script>',
    '  <script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>',
    '  <style>',
    '    /* Minimal custom styles; most styling via Tailwind */',
    '    canvas { background: #fff; }',
    '  </style>',
    '</head>',
    '<body class="font-sans text-gray-800 max-w-screen-2xl mx-auto p-6 bg-gray-50 space-y-6">',
    '  <nav class="mb-6">',
    '    <ul class="flex items-center gap-4 text-sm">',
    '      <li><a href="index.html" class="text-blue-600 font-semibold">Dashboard</a></li>',
    '      <li><a href="weekly.html" class="text-gray-600 hover:text-gray-800">Weekly</a></li>',
    '      <li><a href="status.html" class="text-gray-600 hover:text-gray-800">Status</a></li>',
    '      <li><a href="commits.html" class="text-gray-600 hover:text-gray-800">Commits</a></li>',
    '      <li><a href="quality.html" class="text-gray-600 hover:text-gray-800">Quality</a></li>',
    '    </ul>',
    '  </nav>',
    '  <h1 class="text-2xl font-semibold mb-1">Git Insights <span class="text-gray-500 text-base align-middle">(static report)</span></h1>',
    '  <div id="summary"></div>',
    '  <div class="grid grid-cols-1 sm:grid-cols-2 gap-6">',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-commits" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-weekly" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-daily-adds" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-active-authors" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-growth" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-authors" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-heatmap" class="w-full h-full"></canvas></div></div>',
    '  </div>',
    '  <h2 class="text-xl font-semibold mt-8 mb-2">Change breakdown</h2>',
    '  <div class="grid grid-cols-1 xl:grid-cols-3 sm:grid-cols-2 gap-6">',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-cat-share" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-lang-top" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-48 lg:h-56"><canvas id="chart-weekly-cat" class="w-full h-full"></canvas></div></div>',
    '  </div>',
    '  <h2 class="text-xl font-semibold mt-8 mb-2">Filtered by categories</h2>',
    '  <div id="cat-filter" class="flex flex-wrap gap-3 mb-3"></div>',
    '  <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-[500px]"><canvas id="chart-timeline-filtered" class="w-full h-full"></canvas></div></div>',
    '  <h3 class="text-lg font-semibold mt-6 mb-2">Top Authors (filtered)</h3>',
    '  <table id="authors-table-filtered" class="table-auto w-full bg-white border border-gray-200 rounded-lg overflow-hidden text-sm"><thead class="bg-gray-50"><tr>',
    '    <th class="px-3 py-2 text-left">Author</th><th class="px-3 py-2 text-left">Additions</th><th class="px-3 py-2 text-left">Deletions</th><th class="px-3 py-2 text-left">Net</th><th class="px-3 py-2 text-left">Avg net/day</th><th class="px-3 py-2 text-left">Active days</th>',
    '  </tr></thead><tbody></tbody></table>',
    `  <script>window.__DATA__ = ${payload};</script>`,
    '  <script>',
    '    (function(){',
    '      const D = window.__DATA__;',
    '      const PALETTE = ["#2563eb","#10b981","#f59e0b","#ef4444","#8b5cf6","#14b8a6","#f43f5e","#84cc16","#06b6d4","#eab308","#22c55e","#a855f7","#3b82f6","#d946ef","#0ea5e9","#34d399","#fb923c","#f97316"];',
    '      const authorsAll = (D.authorStats || []);',
    '      const sortedEmails = authorsAll.map(a => (a.email||"").toLowerCase()).sort();',
    '      const colorMap = new Map(sortedEmails.map((e,i)=>[e, PALETTE[i % PALETTE.length]]));',
    '      const colorFor = (a) => colorMap.get((a && (a.email||"").toLowerCase())) || PALETTE[0];',
    '      const CAT_LIST = Array.from(new Set((D.categoryChurn||[]).map(x=>x.category))).sort();',
    '      const catColorMap = new Map(CAT_LIST.map((c,i)=>[c, PALETTE[i % PALETTE.length]]));',
    '      const fmt = (n)=>n.toLocaleString();',
    '      const summaryEl = document.getElementById("summary");',
    '      const period = D.summary.periodStart && D.summary.periodEnd ?',
    '        new Date(D.summary.periodStart).toISOString().slice(0,10) + " → " + new Date(D.summary.periodEnd).toISOString().slice(0,10) : "n/a";',
    '      summaryEl.innerHTML = `<p><strong>${fmt(D.summary.totalCommits)}</strong> commits by <strong>${fmt(D.summary.authorsCount)}</strong> authors, +${fmt(D.summary.totalAdditions)} / -${fmt(D.summary.totalDeletions)} lines<br/><small>Period: ${period}</small></p>`;',
    '      // Chart captions helper',
    '      function addCaption(canvasId, title, desc) {',
    '        const el = document.getElementById(canvasId);',
    '        if (!el) return;',
    '        const card = el.closest(".chart-card") || el.parentElement;',
    '        const area = el.closest(".chart-area") || el;',
    '        if (!card || !area) return;',
    '        const cap = document.createElement("div");',
    '        cap.className = "mb-2";',
    '        cap.innerHTML = `<div class="text-xs font-semibold text-gray-800">${title}</div><div class="text-[11px] text-gray-500">${desc}</div>`;',
    '        card.insertBefore(cap, area);',
    '        el.setAttribute("title", desc);',
    '      }',
    '      function addNoteBefore(id, title, desc) {',
    '        const el = document.getElementById(id);',
    '        if (!el || !el.parentElement) return;',
    '        const note = document.createElement("div");',
    '        note.className = "text-xs text-gray-600 mb-2";',
    '        note.innerHTML = `<strong class="text-gray-800">${title}:</strong> ${desc}`;',
    '        el.parentElement.insertBefore(note, el);',
    '      }',
    '',
    '      // Captions for the dashboard charts and sections',
    '      addCaption("chart-commits", "Commits/day", "Overall commit activity by day. Useful for spotting cadence, peaks and quiet periods.");',
    '      addCaption("chart-weekly", "Weekly additions/deletions", "Weekly churn in lines added and removed. High churn weeks often indicate major changes or refactors.");',
    '      addCaption("chart-daily-adds", "Daily additions/deletions", "Daily churn (adds vs deletions). Shows bursts and quiet days.");',
    '      addCaption("chart-active-authors", "Active contributors/week", "Unique authors active each ISO week. Tracks team load, onboarding and holidays.");',
    '      addCaption("chart-growth", "Cumulative net lines", "Running total of net lines (adds minus deletions). Reveals growth vs cleanup trends.");',
    '      addCaption("chart-authors", "Top authors by commits", "Share of commits among top authors in the selected period.");',
    '      addCaption("chart-heatmap", "Activity heatmap (UTC)", "Commit times by weekday and hour (UTC). Highlights working patterns and off-hours activity.");',
    '      addCaption("chart-cat-share", "Category share", "Share of change by category (Code, Tests, Docs, etc.). Useful for investment mix.");',
    '      addCaption("chart-lang-top", "Top languages by churn", "Languages with the most changed lines (adds+deletions).");',
    '      addCaption("chart-weekly-cat", "Weekly category breakdown", "Category churn stacked by ISO week to show how focus changes.");',
    '      addCaption("chart-timeline-filtered", "Timeline (filtered categories)", "Per-author adds, deletions and net limited to selected categories. Compare contributors over time.");',
    '      addNoteBefore("authors-table-filtered", "Top Authors (filtered)", "Aggregated adds, deletions and net for the selected categories. Avg net/day = net divided by days with any change.");',
    '',
    '      // Commits per day (line)',
    '      const dayLabels = D.commitsByDay.map(x=>x.date);',
    '      const dayCounts = D.commitsByDay.map(x=>x.count);',
    '      new Chart(document.getElementById("chart-commits"), {',
    '        type: "line",',
    '        data: { labels: dayLabels, datasets: [{ label: "Commits/day", data: dayCounts, borderColor: "#2563eb", backgroundColor: "rgba(37,99,235,.2)", tension: .25, fill: true }]},',
    '        options: { responsive: true, maintainAspectRatio: false, scales: { x: { ticks: { maxRotation: 0, autoSkip: true }}, y: { beginAtZero: true }}, plugins: { legend: { display: true }}}',
    '      });',
    '',
    '      // Weekly additions/deletions (stacked bar)',
    '      const weekLabels = D.weekly.map(x=>x.week);',
    '      const adds = D.weekly.map(x=>x.additions);',
    '      const dels = D.weekly.map(x=>x.deletions);',
    '      new Chart(document.getElementById("chart-weekly"), {',
    '        type: "bar",',
    '        data: { labels: weekLabels, datasets: [',
    '          { label: "Additions", data: adds, backgroundColor: "rgba(16,185,129,.7)" },',
    '          { label: "Deletions", data: dels, backgroundColor: "rgba(239,68,68,.7)" }',
    '        ]},',
    '        options: { responsive: true, maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true }}}',
    '      });',
    '',
    '      // Active contributors per week (line)',
    '      const wkActive = D.weeklyActiveAuthors || [];',
    '      if (wkActive.length) {',
    '        const aaLabels = wkActive.map(x => x.week);',
    '        const aaValues = wkActive.map(x => x.authors);',
    '        new Chart(document.getElementById("chart-active-authors"), {',
    '          type: "line",',
    '          data: { labels: aaLabels, datasets: [{ label: "Active contributors/week", data: aaValues, borderColor: "#8b5cf6", backgroundColor: "rgba(139,92,246,.2)", tension: .25, fill: true }] },',
    '          options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true }}, plugins: { legend: { display: true } } }',
    '        });',
    '      }',
    '',
    '      // Daily additions/deletions (stacked bar)',
    '      const dayAD = D.dailyAddsDels || [];',
    '      if (dayAD.length) {',
    '        const dayADLabels = dayAD.map(x=>x.date);',
    '        const dayAdds = dayAD.map(x=>x.additions);',
    '        const dayDels = dayAD.map(x=>x.deletions);',
    '        new Chart(document.getElementById("chart-daily-adds"), {',
    '          type: "bar",',
    '          data: { labels: dayADLabels, datasets: [',
    '            { label: "Additions", data: dayAdds, backgroundColor: "rgba(16,185,129,.7)" },',
    '            { label: "Deletions", data: dayDels, backgroundColor: "rgba(239,68,68,.7)" }',
    '          ]},',
    '          options: { responsive: true, maintainAspectRatio: false,',
    '            scales: { x: { stacked: true, ticks: { maxRotation: 0, autoSkip: true } }, y: { stacked: true, beginAtZero: true } }',
    '          }',
    '        });',
    '      }',
    '',
    '      // Cumulative net lines (line)',
    '      const cg = D.cumulativeGrowthDaily || [];',
    '      if (cg.length) {',
    '        const cgLabels = cg.map(x => x.date);',
    '        const cgVals = cg.map(x => x.cumulative);',
    '        new Chart(document.getElementById("chart-growth"), {',
    '          type: "line",',
    '          data: { labels: cgLabels, datasets: [{ label: "Cumulative net lines", data: cgVals, borderColor: "#0ea5e9", backgroundColor: "rgba(14,165,233,.2)", tension: .25, fill: true }] },',
    '          options: { responsive: true, maintainAspectRatio: false, scales: { x: { ticks: { maxRotation: 0, autoSkip: true } }, y: { beginAtZero: true }}, plugins: { legend: { display: true } } }',
    '        });',
    '      }',
    '',
    '      // Authors (doughnut by commits)',
    '      const topAuthors = D.authorStats.slice(0, 12);',
    '      const aLabels = topAuthors.map(a=>a.name || a.email);',
    '      const aCommits = topAuthors.map(a=>a.commits);',
    '      new Chart(document.getElementById("chart-authors"), {',
    '        type: "doughnut",',
    '        data: { labels: aLabels, datasets: [{ data: aCommits, backgroundColor: topAuthors.map(a=>colorFor(a)) }]},',
    '        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "right" }}}',
    '      });',
    '',
    '      // Activity heatmap as bubble chart',
    '      const bubbleData = [];',
    '      for (let dow=0; dow<7; dow++) {',
    '        for (let h=0; h<24; h++) {',
    '          const c = D.heatmap[dow][h];',
    '          if (c>0) bubbleData.push({ x: h, y: dow, r: Math.max(2, Math.sqrt(c)*2) });',
    '        }',
    '      }',
    '      new Chart(document.getElementById("chart-heatmap"), {',
    '        type: "bubble",',
    '        data: { datasets: [{ label: "Commits", data: bubbleData, backgroundColor: "rgba(37,99,235,.35)", borderColor: "#2563eb" }] },',
    '        options: { responsive: true, maintainAspectRatio: false, scales: {',
    '          x: { type: "linear", min: 0, max: 23, ticks: { stepSize: 1 }, title: { display: true, text: "Hour (UTC)" } },',
    '          y: { type: "linear", min: -0.5, max: 6.5, ticks: { callback: (v)=>{ const i = Math.round(v); const L=["Mon","Tue","Wed","Thu","Fri","Sat","Sun"]; return (i>=0 && i<7) ? L[i] : ""; } }, title: { display: true, text: "Weekday" } }',
    '        }}',
    '      });',
    '',
    '      // Category share doughnut (by churn = adds + dels)',
    '      const cat = (D.categoryChurn || []);',
    '      if (cat.length) {',
    '        const catLabels = cat.map(x => x.category);',
    '        const catValues = cat.map(x => x.churn);',
    '        const catColors = catLabels.map((_, i) => PALETTE[i % PALETTE.length]);',
    '        new Chart(document.getElementById("chart-cat-share"), {',
    '          type: "doughnut",',
    '          data: { labels: catLabels, datasets: [{ data: catValues, backgroundColor: catColors }]},',
    '          options: {',
    '            responsive: true, maintainAspectRatio: false,',
    '            plugins: {',
    '              legend: { position: "right" },',
    '              tooltip: {',
    '                callbacks: {',
    '                  label: (ctx) => {',
    '                    const total = ctx.dataset.data.reduce((s,v)=>s+v,0) || 1;',
    '                    const val = ctx.parsed || 0;',
    '                    const pct = ((val/total)*100).toFixed(1);',
    '                    return `${ctx.label}: ${val.toLocaleString()} (${pct}%)`;',
    '                  }',
    '                }',
    '              }',
    '            }',
    '          }',
    '        });',
    '      }',
    '',
    '      // Top languages by churn (horizontal bar)',
    '      const langsAll = (D.languageChurn || []);',
    '      if (langsAll.length) {',
    '        const topN = 12;',
    '        const langsTop = langsAll.slice(0, topN);',
    '        const otherSum = langsAll.slice(topN).reduce((s,x)=>s + x.churn, 0);',
    '        const langLabels = langsTop.map(x => x.lang).concat(otherSum > 0 ? ["Other"] : []);',
    '        const langValues = langsTop.map(x => x.churn).concat(otherSum > 0 ? [otherSum] : []);',
    '        const langColors = langLabels.map((_, i) => PALETTE[i % PALETTE.length]);',
    '        new Chart(document.getElementById("chart-lang-top"), {',
    '          type: "bar",',
    '          data: { labels: langLabels, datasets: [{ label: "Changed lines", data: langValues, backgroundColor: langColors }] },',
    '          options: {',
    '            responsive: true, maintainAspectRatio: false, indexAxis: "y",',
    '            scales: { x: { beginAtZero: true } },',
    '            plugins: {',
    '              legend: { display: false },',
    '              tooltip: {',
    '                callbacks: {',
    '                  label: (ctx) => `${ctx.parsed.x.toLocaleString()} lines`',
    '                }',
    '              }',
    '            }',
    '          }',
    '        });',
    '      }',
    '',
    '      // Weekly categories (stacked)',
    '      const wkCat = (D.weeklyCategory || []);',
    '      if (wkCat.length) {',
    '        const weekLabels = wkCat.map(w => w.week);',
    '        const catsSet = new Set();',
    '        wkCat.forEach(w => Object.keys(w).forEach(k => { if (k !== "week") catsSet.add(k); }));',
    '        const cats = Array.from(catsSet);',
    '        // Sort categories by total across all weeks (desc)',
    '        cats.sort((a,b) => {',
    '          const ta = wkCat.reduce((s,w)=>s + (w[a] || 0), 0);',
    '          const tb = wkCat.reduce((s,w)=>s + (w[b] || 0), 0);',
    '          return tb - ta;',
    '        });',
    '        const datasets = cats.map((cat, i) => ({',
    '          label: cat,',
    '          data: wkCat.map(w => w[cat] || 0),',
    '          backgroundColor: PALETTE[i % PALETTE.length]',
    '        }));',
    '        new Chart(document.getElementById("chart-weekly-cat"), {',
    '          type: "bar",',
    '          data: { labels: weekLabels, datasets },',
    '          options: {',
    '            responsive: true, maintainAspectRatio: false,',
    '            scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } },',
    '            plugins: { legend: { position: "bottom" } }',
    '          }',
    '        });',
    '      }',
    '',
    '',
    '',
    '      // Filtered-by-categories UI + chart + table',
    '      const CATS_ALL = D.categoriesList || [];',
    '      const perCat = D.perAuthorDailyByCategory || {};',
    '      const filterEl = document.getElementById("cat-filter");',
    '      const defaultSelected = new Set(["Code","Tests","Docs"]);',
    '      // Build checkboxes',
    '      CATS_ALL.forEach(cat => {',
    '        const id = `cat-${cat.replace(/[^a-z0-9]+/gi,"-")}`;',
    '        const wrap = document.createElement("label");',
    '        wrap.className = "inline-flex items-center gap-2 text-sm bg-white border border-gray-200 rounded px-2 py-1";',
    '        const cb = document.createElement("input");',
    '        cb.type = "checkbox";',
    '        cb.value = cat;',
    '        cb.id = id;',
    '        cb.checked = defaultSelected.has(cat);',
    '        wrap.appendChild(cb);',
    '        const span = document.createElement("span");',
    '        span.textContent = cat;',
    '        wrap.appendChild(span);',
    '        filterEl.appendChild(wrap);',
    '      });',
    '      const getSelectedCats = () =>',
    '        Array.from(filterEl.querySelectorAll("input[type=checkbox]:checked")).map(i => i.value);',
    '',
    '      // Weekend shading plugin reused',
    '      const weekendShading2 = {',
    '        id: "weekendShading2",',
    '        beforeDatasetsDraw(chart, args, pluginOptions) {',
    '          const {ctx, chartArea, scales} = chart;',
    '          if (!chartArea || !scales || !scales.x) return;',
    '          const x = scales.x;',
    '          const labels = chart.data.labels || [];',
    '          if (!labels.length) return;',
    '          const px = labels.map((_, i) => x.getPixelForValue(i));',
    '          ctx.save();',
    '          ctx.fillStyle = (pluginOptions && pluginOptions.color) || "rgba(107,114,128,0.08)";',
    '          for (let i = 0; i < labels.length; i++) {',
    '            const d = new Date(labels[i] + "T00:00:00Z");',
    '            const dow = d.getUTCDay();',
    '            if (dow === 0 || dow === 6) {',
    '              const left = i === 0 ? chartArea.left : (px[i-1] + px[i]) / 2;',
    '              const right = i === labels.length - 1 ? chartArea.right : (px[i] + px[i+1]) / 2;',
    '              ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);',
    '            }',
    '          }',
    '          ctx.restore();',
    '        }',
    '      };',
    '',
    '      // Compute combined series per author for selected categories',
    '      const dateLabelsF = D.dailyDates || [];',
    '      const tlfCtx = document.getElementById("chart-timeline-filtered").getContext("2d");',
    '',
    '      function combineSeriesForAuthor(emailKey, cats) {',
    '        const adds = Array(dateLabelsF.length).fill(0);',
    '        const dels = Array(dateLabelsF.length).fill(0);',
    '        const net  = Array(dateLabelsF.length).fill(0);',
    '        cats.forEach(cat => {',
    '          const bucket = perCat[cat] && perCat[cat][emailKey];',
    '          if (!bucket) return;',
    '          for (let i = 0; i < dateLabelsF.length; i++) {',
    '            adds[i] += bucket.adds[i] || 0;',
    '            dels[i] += bucket.dels[i] || 0;',
    '            net[i]  += bucket.net[i]  || 0;',
    '          }',
    '        });',
    '        return { adds, dels, net };',
    '      }',
    '',
    '      function buildFiltered(selectedCats) {',
    '        // Rank authors by total churn within selected cats',
    '        const authors = (D.authorStats || []);',
    '        const ranked = authors.map(a => {',
    '          const key = (a.email || "").toLowerCase();',
    '          const combined = combineSeriesForAuthor(key, selectedCats);',
    '          const sumAdds = combined.adds.reduce((s,v)=>s+v,0);',
    '          const sumDels = combined.dels.reduce((s,v)=>s+v,0);',
    '          const sumNet  = combined.net.reduce((s,v)=>s+v,0);',
    '          const activeDays = combined.adds.map((v,i)=> (v||combined.dels[i]||combined.net[i]) ? 1 : 0)',
    '            .reduce((s,v)=>s+v,0);',
    '          return { a, key, combined, sumAdds, sumDels, sumNet, activeDays };',
    '        }).filter(x => (x.sumAdds + x.sumDels + Math.abs(x.sumNet)) > 0)',
    '          .sort((x,y) => (y.sumAdds + y.sumDels) - (x.sumAdds + x.sumDels)); // by churn',
    '',
    '        // Datasets for top 5 authors',
    '        const top = ranked.slice(0, 5);',
    '        const datasets = [];',
    '        top.forEach(({ a, combined }) => {',
    '          const base = colorFor(a);',
    '          const name = a.name || a.email || "Author";',
    '          datasets.push(',
    '            { label: `${name} (adds)`, data: combined.adds, borderColor: base, backgroundColor: base + "33", tension: 0.25, pointRadius: 0, fill: false, borderWidth: 1 },',
    '            { label: `${name} (dels)`, data: combined.dels, borderColor: base, backgroundColor: base + "22", tension: 0.25, pointRadius: 0, fill: false, borderWidth: 1, borderDash: [6,4] },',
    '            { label: `${name} (net)`,  data: combined.net,  borderColor: base, backgroundColor: base + "55", tension: 0.25, pointRadius: 0, fill: false, borderWidth: 2 }',
    '          );',
    '        });',
    '',
    '        // Table rows for all active authors in selection, sorted by net desc',
    '        const tbodyF = document.querySelector("#authors-table-filtered tbody");',
    '        tbodyF.innerHTML = "";',
    '        ranked.sort((x,y) => y.sumNet - x.sumNet).forEach(({ a, sumAdds, sumDels, sumNet, activeDays }) => {',
    '          const avg = sumNet / Math.max(1, activeDays);',
    '          const base = colorFor(a);',
    '          const dot = `<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${base};margin-right:8px;"></span>`;',
    '          const tr = document.createElement("tr");',
    '          tr.innerHTML = `<td class="px-3 py-2">${dot}${a.name || a.email || ""}</td><td class="px-3 py-2">${sumAdds.toLocaleString()}</td><td class="px-3 py-2">${sumDels.toLocaleString()}</td><td class="px-3 py-2">${sumNet.toLocaleString()}</td><td class="px-3 py-2">${avg.toFixed(1)}</td><td class="px-3 py-2">${activeDays}</td>`;',
    '          tbodyF.appendChild(tr);',
    '        });',
    '',
    '        return datasets;',
    '      }',
    '',
    '      let selected = getSelectedCats();',
    '      let filteredChart = new Chart(tlfCtx, {',
    '        type: "line",',
    '        data: { labels: dateLabelsF, datasets: buildFiltered(selected) },',
    '        plugins: [weekendShading2],',
    '        options: {',
    '          responsive: true, maintainAspectRatio: false,',
    '          scales: { x: { ticks: { maxRotation: 0, autoSkip: true } }, y: { beginAtZero: true } },',
    '          plugins: { legend: { position: "bottom" }, weekendShading2: { color: "rgba(107,114,128,0.08)" } }',
    '        }',
    '      });',
    '',
    '      filterEl.addEventListener("change", () => {',
    '        selected = getSelectedCats();',
    '        filteredChart.data.datasets = buildFiltered(selected);',
    '        filteredChart.update();',
    '      });',
    '    })();',
    '  </script>',
    '</body>',
    '</html>'
  ].join('\n');
}

function buildWeeklyReport(data) {
  const payload = JSON.stringify(data);
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>Git Insights – Weekly</title>',
    '  <link rel="preconnect" href="https://cdn.jsdelivr.net" />',
    '  <script src="https://cdn.tailwindcss.com"></script>',
    '  <script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>',
    '  <style>',
    '    canvas { background: #fff; }',
    '  </style>',
    '</head>',
    '<body class="font-sans text-gray-800 max-w-screen-2xl mx-auto p-6 bg-gray-50 space-y-6">',
    '  <nav class="mb-6">',
    '    <ul class="flex items-center gap-4 text-sm">',
    '      <li><a href="index.html" class="text-gray-600 hover:text-gray-800">Dashboard</a></li>',
    '      <li><a href="weekly.html" class="text-blue-600 font-semibold">Weekly</a></li>',
    '      <li><a href="status.html" class="text-gray-600 hover:text-gray-800">Status</a></li>',
    '      <li><a href="commits.html" class="text-gray-600 hover:text-gray-800">Commits</a></li>',
    '      <li><a href="quality.html" class="text-gray-600 hover:text-gray-800">Quality</a></li>',
    '    </ul>',
    '  </nav>',
    '  <h1 class="text-2xl font-semibold mb-1">Weekly breakdown</h1>',
    '  <p class="text-sm text-gray-500 mb-4">Per-author daily lines (adds, dels, net) and a weekly summary table for authors active in that week.</p>',
    '  <div id="wk-filter" class="flex flex-wrap gap-3 mb-4"></div>',
    '  <div id="weeks" class="space-y-8"></div>',
    `  <script>window.__DATA__ = ${payload};</script>`,
    '  <script>',
    '    (function(){',
    '      const D = window.__DATA__;',
    '      const PALETTE = ["#2563eb","#10b981","#f59e0b","#ef4444","#8b5cf6","#14b8a6","#f43f5e","#84cc16","#06b6d4","#eab308","#22c55e","#a855f7","#3b82f6","#d946ef","#0ea5e9","#34d399","#fb923c","#f97316"];',
    '      const authorsAll = (D.authorStats || []);',
    '      const sortedEmails = authorsAll.map(a => (a.email||"").toLowerCase()).sort();',
    '      const colorMap = new Map(sortedEmails.map((e,i)=>[e, PALETTE[i % PALETTE.length]]));',
    '      const colorFor = (a) => colorMap.get((a && (a.email||"").toLowerCase())) || PALETTE[0];',
    '      // Category color map (stable across all weeks)',
    '      const allCats = new Set((D.categoryChurn||[]).map(x=>x.category));',
    '      (D.weeklyCategory||[]).forEach(w => Object.keys(w).forEach(k => { if (k !== "week") allCats.add(k); }));',
    '      const CAT_LIST = Array.from(allCats).sort();',
    '      const catColorMap = new Map(CAT_LIST.map((c,i)=>[c, PALETTE[i % PALETTE.length]]));',
    '      // Captions helper for per-week sections',
    '      function addCaptionEl(el, title, desc) {',
    '        if (!el) return;',
    '        const area = el.closest(".chart-area") || el;',
    '        const container = area.parentElement;',
    '        if (!container) return;',
    '        const cap = document.createElement("div");',
    '        cap.className = "mb-2";',
    '        cap.innerHTML = `<div class="text-xs font-semibold text-gray-800">${title}</div><div class="text-[11px] text-gray-500">${desc}</div>`;',
    '        container.insertBefore(cap, area);',
    '        el.setAttribute("title", desc);',
    '      }',
    '      function addNoteBeforeEl(el, title, desc) {',
    '        if (!el || !el.parentElement) return;',
    '        const note = document.createElement("div");',
    '        note.className = "text-xs text-gray-600 mb-2";',
    '        note.innerHTML = `<strong class="text-gray-800">${title}:</strong> ${desc}`;',
    '        el.parentElement.insertBefore(note, el);',
    '      }',
    '',
    '      // ISO week key from YYYY-MM-DD',
    '      function isoWeekKey(dateStr){',
    '        const d = new Date(dateStr + "T00:00:00Z");',
    '        const e = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));',
    '        e.setUTCDate(e.getUTCDate() + 4 - (e.getUTCDay() || 7));',
    '        const yearStart = new Date(Date.UTC(e.getUTCFullYear(), 0, 1));',
    '        const weekNo = Math.ceil((((e - yearStart) / 86400000) + 1) / 7);',
    '        return `${e.getUTCFullYear()}-W${String(weekNo).padStart(2,"0")}`;',
    '      }',
    '',
    '      // Group daily indices by ISO week',
    '      const weeks = new Map(); // weekKey -> indices[]',
    '      (D.dailyDates || []).forEach((date, i) => {',
    '        const wk = isoWeekKey(date);',
    '        if (!weeks.has(wk)) weeks.set(wk, []);',
    '        weeks.get(wk).push(i);',
    '      });',
    '      const weekKeys = Array.from(weeks.keys()).sort();',
    '      // Category filter UI',
    '      const perCat = D.perAuthorDailyByCategory || {};',
    '      const filterEl = document.getElementById("wk-filter");',
    '      const CATS_ALL = D.categoriesList || [];',
    '      const defaultSelected = new Set(["Code","Tests","Docs"]);',
    '      CATS_ALL.forEach(cat => {',
    '        const id = `wkcat-${cat.replace(/[^a-z0-9]+/gi,"-")}`;',
    '        const wrap = document.createElement("label");',
    '        wrap.className = "inline-flex items-center gap-2 text-sm bg-white border border-gray-200 rounded px-2 py-1";',
    '        const cb = document.createElement("input");',
    '        cb.type = "checkbox";',
    '        cb.value = cat;',
    '        cb.id = id;',
    '        cb.checked = defaultSelected.has(cat);',
    '        wrap.appendChild(cb);',
    '        const span = document.createElement("span");',
    '        span.textContent = cat;',
    '        wrap.appendChild(span);',
    '        filterEl.appendChild(wrap);',
    '      });',
    '      const getSelectedCats = () => Array.from(filterEl.querySelectorAll("input[type=checkbox]:checked")).map(i => i.value);',
    '',
    '      const weekendShading = {',
    '        id: "weekendShading",',
    '        beforeDatasetsDraw(chart, args, pluginOptions) {',
    '          const {ctx, chartArea, scales} = chart;',
    '          if (!chartArea || !scales || !scales.x) return;',
    '          const x = scales.x;',
    '          const labels = chart.data.labels || [];',
    '          if (!labels.length) return;',
    '          const px = labels.map((_, i) => x.getPixelForValue(i));',
    '          ctx.save();',
    '          ctx.fillStyle = (pluginOptions && pluginOptions.color) || "rgba(107,114,128,0.08)";',
    '          for (let i = 0; i < labels.length; i++) {',
    '            const label = labels[i];',
    '            const isWeekend = (label && (label.startsWith("Sat") || label.startsWith("Sun"))) || i === 5 || i === 6;',
    '            if (isWeekend) {',
    '              const left = i === 0 ? chartArea.left : (px[i-1] + px[i]) / 2;',
    '              const right = i === labels.length - 1 ? chartArea.right : (px[i] + px[i+1]) / 2;',
    '              ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);',
    '            }',
    '          }',
    '          ctx.restore();',
    '        }',
    '      };',
    '',
    '      const container = document.getElementById("weeks");',
    '      function combineWeekSeries(emailKey, idxs, cats) {',
    '        const adds = Array(7).fill(0);',
    '        const dels = Array(7).fill(0);',
    '        const net  = Array(7).fill(0);',
    '        cats.forEach(cat => {',
    '          const bucket = perCat[cat] && perCat[cat][emailKey];',
    '          if (!bucket) return;',
    '          idxs.forEach(i => {',
    '            const ds = D.dailyDates[i];',
    '            const dow = new Date(ds + "T00:00:00Z").getUTCDay();',
    '            const monIdx = (dow + 6) % 7;',
    '            adds[monIdx] += bucket.adds[i] || 0;',
    '            dels[monIdx] += bucket.dels[i] || 0;',
    '            net[monIdx]  += bucket.net[i]  || 0;',
    '          });',
    '        });',
    '        return { adds, dels, net };',
    '      }',
    '',
    '      function renderWeekly(){',
    '        const selectedCats = getSelectedCats();',
    '        container.innerHTML = "";',
    '        weekKeys.forEach((wk, wi) => {',
    '          const idxs = weeks.get(wk) || [];',
    '          const dateLabels = idxs.map(i => D.dailyDates[i]);',
    '          const labels = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];',
    '          const section = document.createElement("section");',
    '          section.className = "mb-4";',
    '          const range = dateLabels.length ? `${dateLabels[0]} → ${dateLabels[dateLabels.length - 1]}` : "";',
    '          const chartId = `week-chart-${wi}`;',
    '          const pieId = `week-pie-${wi}`;',
    '          section.innerHTML = `',
    '            <div class="chart-card rounded-lg border border-gray-200 bg-white p-3 space-y-3 overflow-hidden">',
    '              <div class="flex items-baseline justify-between mb-2">',
    '                <h2 class="text-lg font-semibold">Week ${wk}</h2>',
    '                <span class="text-xs text-gray-500">${range}</span>',
    '              </div>',
    '              <div class="grid grid-cols-12 gap-3">',
    '                <div class="col-span-12 lg:col-span-8">',
    '                  <div class="chart-area w-full h-56 sm:h-64 lg:h-72"><canvas id="${chartId}" class="w-full h-full"></canvas></div>',
    '                </div>',
    '                <div class="col-span-12 lg:col-span-4">',
    '                  <div class="chart-area w-full h-56 sm:h-64 lg:h-72"><canvas id="${pieId}" class="w-full h-full"></canvas></div>',
    '                </div>',
    '              </div>',
    '              <div class="mt-4 overflow-x-auto">',
    '                <table class="table-auto w-full text-sm">',
    '                  <thead class="bg-gray-50"><tr>',
    '                    <th class="px-3 py-2 text-left">Author</th>',
    '                    <th class="px-3 py-2 text-left">Additions</th>',
    '                    <th class="px-3 py-2 text-left">Deletions</th>',
    '                    <th class="px-3 py-2 text-left">Net</th>',
    '                    <th class="px-3 py-2 text-left">Avg net/day</th>',
    '                    <th class="px-3 py-2 text-left">Active days</th>',
    '                  </tr></thead>',
    '                  <tbody></tbody>',
    '                </table>',
    '              </div>',
    '            </div>`;',
    '          container.appendChild(section);',
    '          // Add captions',
    '          addCaptionEl(section.querySelector(`#${chartId}`),',
    '            "Per-author daily lines (filtered)",',
    '            "Adds, deletions and net per day (Mon–Sun) for active authors in the week, limited to selected categories."',
    '          );',
    '          addCaptionEl(section.querySelector(`#${pieId}`),',
    '            "Weekly category breakdown (filtered)",',
    '            "Churn composition by category for this ISO week."',
    '          );',
    '          addNoteBeforeEl(section.querySelector("table"),',
    '            "Weekly per-author table",',
    '            "Aggregated weekly stats for authors active in this week. Avg net/day = net divided by days with any change (Mon–Sun)."',
    '          );',
    '',
    '          const tbody = section.querySelector("tbody");',
    '          const datasets = [];',
    '          (D.authorStats || []).forEach(a => {',
    '            const key = (a.email || "").toLowerCase();',
    '            const combined = combineWeekSeries(key, idxs, selectedCats);',
    '            const adds = combined.adds, dels = combined.dels, net = combined.net;',
    '            const sumAdds = adds.reduce((s,v)=>s+v,0);',
    '            const sumDels = dels.reduce((s,v)=>s+v,0);',
    '            const sumNet  = net.reduce((s,v)=>s+v,0);',
    '            const activeDays = adds.map((v,ii)=> (v||dels[ii]||net[ii]) ? 1 : 0).reduce((s,v)=>s+v,0);',
    '            if (sumAdds === 0 && sumDels === 0 && sumNet === 0) return;',
    '            const base = colorFor(a);',
    '            const name = a.name || a.email || "Author";',
    '            datasets.push(',
    '              { label: `${name} (adds)`, data: adds, borderColor: base, backgroundColor: base + "33", tension: 0.25, pointRadius: 0, fill: false, borderWidth: 1 },',
    '              { label: `${name} (dels)`, data: dels, borderColor: base, backgroundColor: base + "22", tension: 0.25, pointRadius: 0, fill: false, borderWidth: 1, borderDash: [6,4] },',
    '              { label: `${name} (net)`,  data: net,  borderColor: base, backgroundColor: base + "55", tension: 0.25, pointRadius: 0, fill: false, borderWidth: 2 }',
    '            );',
    '            const avgNetPerDay = sumNet / Math.max(1, activeDays);',
    '            const tr = document.createElement("tr");',
    '            tr.innerHTML = `<td class="px-3 py-2">${name}</td><td class="px-3 py-2">${sumAdds.toLocaleString()}</td><td class="px-3 py-2">${sumDels.toLocaleString()}</td><td class="px-3 py-2">${sumNet.toLocaleString()}</td><td class="px-3 py-2">${avgNetPerDay.toFixed(1)}</td><td class="px-3 py-2">${activeDays}</td>`;',
    '            tbody.appendChild(tr);',
    '          });',
    '',
    '          const ctx = section.querySelector(`#${chartId}`).getContext("2d");',
    '          new Chart(ctx, {',
    '            type: "line",',
    '            data: { labels, datasets },',
    '            plugins: [weekendShading],',
    '            options: { responsive: true, maintainAspectRatio: false,',
    '              scales: { x: { ticks: { maxRotation: 0, autoSkip: true } }, y: { beginAtZero: true } },',
    '              plugins: { legend: { position: "bottom" }, weekendShading: { color: "rgba(107,114,128,0.08)" } }',
    '            }',
    '          });',
    '',
    '          // Weekly category breakdown pie (filtered)',
    '          const wkCatObj = (D.weeklyCategory || []).find(w => w.week === wk) || {};',
    '          const allCats = Object.keys(wkCatObj).filter(k => k !== "week");',
    '          const labelsPie = allCats.filter(k => selectedCats.includes(k));',
    '          const valuesPie = labelsPie.map(k => wkCatObj[k] || 0);',
    '          if (labelsPie.length) {',
    '            const colorsPie = labelsPie.map(k => catColorMap.get(k) || PALETTE[0]);',
    '            const pieCtx = section.querySelector(`#${pieId}`).getContext("2d");',
    '            new Chart(pieCtx, {',
    '              type: "doughnut",',
    '              data: { labels: labelsPie, datasets: [{ data: valuesPie, backgroundColor: colorsPie }] },',
    '              options: {',
    '                responsive: true, maintainAspectRatio: false,',
    '                plugins: {',
    '                  legend: { position: "bottom" },',
    '                  tooltip: {',
    '                    callbacks: {',
    '                      label: (ctx) => {',
    '                        const total = ctx.dataset.data.reduce((s,v)=>s+v,0) || 1;',
    '                        const val = ctx.parsed || 0;',
    '                        const pct = ((val/total)*100).toFixed(1);',
    '                        return `${ctx.label}: ${val.toLocaleString()} (${pct}%)`;',
    '                      }',
    '                    }',
    '                  }',
    '                }',
    '              }',
    '            });',
    '          }',
    '        });',
    '      }',
    '',
    '      // Initial render and listener',
    '      renderWeekly();',
    '      filterEl.addEventListener("change", renderWeekly);',
    '    })();',
    '  </script>',
    '</body>',
    '</html>'
  ].join("\n");
}

function buildQualityReport(data) {
  const payload = JSON.stringify(data);
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>Git Insights – Quality</title>',
    '  <link rel="preconnect" href="https://cdn.jsdelivr.net" />',
    '  <script src="https://cdn.tailwindcss.com"></script>',
    '  <script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>',
    '  <style>canvas{background:#fff;}</style>',
    '</head>',
    '<body class="font-sans text-gray-800 max-w-screen-2xl mx-auto p-6 bg-gray-50 space-y-6">',
    '  <nav class="mb-6">',
    '    <ul class="flex items-center gap-4 text-sm">',
    '      <li><a href="index.html" class="text-gray-600 hover:text-gray-800">Dashboard</a></li>',
    '      <li><a href="weekly.html" class="text-gray-600 hover:text-gray-800">Weekly</a></li>',
    '      <li><a href="status.html" class="text-gray-600 hover:text-gray-800">Status</a></li>',
    '      <li><a href="commits.html" class="text-gray-600 hover:text-gray-800">Commits</a></li>',
    '      <li><a href="quality.html" class="text-blue-600 font-semibold">Quality</a></li>',
    '    </ul>',
    '  </nav>',
    '  <h1 class="text-2xl font-semibold mb-1">Quality insights</h1>',
    '  <div id="kpis" class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 my-4"></div>',
    '  <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-64"><canvas id="chart-hist" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-64"><canvas id="chart-testcode" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden lg:col-span-2"><div class="chart-area h-64"><canvas id="chart-hotspots" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden lg:col-span-2"><div class="chart-area h-64"><canvas id="chart-dirchurn" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden lg:col-span-2"><div class="chart-area h-64"><canvas id="chart-risk" class="w-full h-full"></canvas></div></div>',
    '  </div>',
    '  <h2 class="text-xl font-semibold mt-8 mb-2">Ownership (top 50 low ownership)</h2>',
    '  <div class="overflow-x-auto"><table id="own-table" class="table-auto w-full text-sm bg-white border border-gray-200 rounded-lg">',
    '    <thead class="bg-gray-50"><tr>',
    '      <th class="px-3 py-2 text-left">File</th>',
    '      <th class="px-3 py-2 text-left">Primary owner</th>',
    '      <th class="px-3 py-2 text-left">Share</th>',
    '      <th class="px-3 py-2 text-left">Touches</th>',
    '      <th class="px-3 py-2 text-left">Authors</th>',
    '      <th class="px-3 py-2 text-left">Churn</th>',
    '    </tr></thead><tbody></tbody></table></div>',
    '  <h2 class="text-xl font-semibold mt-8 mb-2">Temporal coupling (top 30 pairs)</h2>',
    '  <div class="overflow-x-auto"><table id="couple-table" class="table-auto w-full text-sm bg-white border border-gray-200 rounded-lg">',
    '    <thead class="bg-gray-50"><tr>',
    '      <th class="px-3 py-2 text-left">File A</th>',
    '      <th class="px-3 py-2 text-left">File B</th>',
    '      <th class="px-3 py-2 text-left">Pair changes</th>',
    '      <th class="px-3 py-2 text-left">Strength</th>',
    '    </tr></thead><tbody></tbody></table></div>',
    '  <h2 class="text-xl font-semibold mt-8 mb-2">Pull requests – largest (this period)</h2>',
    '  <div class="overflow-x-auto"><table id="prs-table" class="table-auto w-full text-sm bg-white border border-gray-200 rounded-lg">',
    '    <thead class="bg-gray-50"><tr>',
    '      <th class="px-3 py-2 text-left">Merged</th>',
    '      <th class="px-3 py-2 text-left">Author</th>',
    '      <th class="px-3 py-2 text-left">SHA</th>',
    '      <th class="px-3 py-2 text-left">Size</th>',
    '      <th class="px-3 py-2 text-left">Files</th>',
    '      <th class="px-3 py-2 text-left">Commits</th>',
    '      <th class="px-3 py-2 text-left">Subject</th>',
    '    </tr></thead><tbody></tbody></table></div>',
    `  <script>window.__DATA__ = ${payload};</script>`,
    '  <script>',
    '  (function(){',
    '    const D = window.__DATA__;',
    '    const Q = D.quality || {};',
    '    const P = D.pr || {};',
    '    const fmt = n => (n||0).toLocaleString();',
    '    const PALETTE = ["#2563eb","#10b981","#f59e0b","#ef4444","#8b5cf6","#14b8a6","#f43f5e","#84cc16","#06b6d4","#eab308","#22c55e","#a855f7","#3b82f6","#d946ef","#0ea5e9","#34d399","#fb923c","#f97316"];',
    '    // Captions/notes helpers',
    '    function addCaption(id, title, desc) {',
    '      const el = document.getElementById(id);',
    '      if (!el) return;',
    '      const card = el.closest(".chart-card") || el.parentElement;',
    '      const area = el.closest(".chart-area") || el;',
    '      if (!card || !area) return;',
    '      const cap = document.createElement("div");',
    '      cap.className = "mb-2";',
    '      cap.innerHTML = `<div class="text-xs font-semibold text-gray-800">${title}</div><div class="text-[11px] text-gray-500">${desc}</div>`;',
    '      card.insertBefore(cap, area);',
    '      el.setAttribute("title", desc);',
    '    }',
    '    function addNoteBefore(id, title, desc) {',
    '      const el = document.getElementById(id);',
    '      if (!el || !el.parentElement) return;',
    '      const note = document.createElement("div");',
    '      note.className = "text-xs text-gray-600 mb-2";',
    '      note.innerHTML = `<strong class="text-gray-800">${title}:</strong> ${desc}`;',
    '      el.parentElement.insertBefore(note, el);',
    '    }',
    '',
    '    // Section notes and chart captions',
    '    addNoteBefore("kpis", "Topline indicators", "High-level signals about change size, risk and quality across the selected period.");',
    '    addCaption("chart-hist", "Commit size histogram", "Distribution of commit sizes (adds+deletions). Heavy tails or many huge commits can stress reviews.");',
    '    addCaption("chart-testcode", "Weekly test vs code churn", "Balance of test and code changes by week. Healthy projects see tests track code.");',
    '    addCaption("chart-hotspots", "Hotspots (files by churn)", "Most-changed files. High churn may indicate instability or heavy iteration.");',
    '    addCaption("chart-dirchurn", "Top directories by churn", "Areas accumulating the most change. Useful for ownership and planning.");',
    '    addCaption("chart-risk", "Risky files (churn vs low ownership)", "High-churn files with low primary ownership are riskier; consider refactoring or clearer ownership.");',
    '    addNoteBefore("own-table", "Ownership table", "Top 50 files with lowest primary ownership. Lower share implies many authors touching the file.");',
    '    addNoteBefore("couple-table", "Temporal coupling", "File pairs frequently changed together; investigate hidden dependencies and missing abstractions.");',
    '',
    '    // KPIs',
    '    const sizes = (Q.commitSizes||[]).slice().sort((a,b)=>a-b);',
    '    const pick = (p)=> sizes.length? sizes[Math.min(sizes.length-1, Math.floor(p*(sizes.length-1)))] : 0;',
    '    const median = pick(0.5);',
    '    const p95 = pick(0.95);',
    '    const largePct = sizes.length ? (Q.largeCommitCount||0) / sizes.length * 100 : 0;',
    '    const bugfix = Q.bugfixCount||0;',
    '    const reverts = Q.revertCount||0;',
    '    const testPct = (Q.totalTest||0) + (Q.totalCode||0) > 0 ? (Q.totalTest/(Q.totalTest+Q.totalCode))*100 : 0;',
    '    const kpis = [',
    '      {label:"Commits", value: fmt(sizes.length)},',
    '      {label:"Large commits %", value: largePct.toFixed(1)+"%"},',
    '      {label:"Median size", value: fmt(median)},',
    '      {label:"P95 size", value: fmt(p95)},',
    '      {label:"Large >P90 count", value: fmt(Q.largeCommitCountDynamic||0)},',
    '      {label:"Bug-fix commits", value: fmt(bugfix)},',
    '      {label:"Reverts", value: fmt(reverts)},',
    '      {label:"Test churn %", value: testPct.toFixed(1)+"%"},',
    '      {label:"High owner files ≥80%", value: fmt((Q.busFactor&&Q.busFactor.highOwnership80)||0)},',
    '      {label:"High owner files ≥90%", value: fmt((Q.busFactor&&Q.busFactor.highOwnership90)||0)}',
    '    ];',
    '    if (PR && PR.baselines) {',
    '      const bs = PR.baselines;',
    '      kpis.push(',
    '        { label: "PR size median", value: fmt(Math.round(bs.size.p50 || 0)) },',
    '        { label: "PR size P90", value: fmt(Math.round(bs.size.p90 || 0)) },',
    '        { label: "Files/PR median", value: fmt(Math.round(bs.files.p50 || 0)) }',
    '      );',
    '    }',
    '    const kpisEl = document.getElementById("kpis");',
    '    kpis.forEach(k=>{',
    '      const d = document.createElement("div");',
    '      d.className = "bg-white border border-gray-200 rounded-lg p-3";',
    '      d.innerHTML = `<div class="text-xs text-gray-500">${k.label}</div><div class="text-lg font-semibold">${k.value}</div>`;',
    '      kpisEl.appendChild(d);',
    '    });',
    '',
    '    // Histogram of commit sizes',
    '    const maxVal = Math.max(100, ...sizes);',
    '    const binSize = Math.max(50, Math.ceil(maxVal/20));',
    '    const binLabels = [];',
    '    const binCounts = [];',
    '    for (let start=0; start<=maxVal; start+=binSize){',
    '      const end = start + binSize - 1;',
    '      binLabels.push(`${start}-${end}`);',
    '      binCounts.push(0);',
    '    }',
    '    sizes.forEach(v=>{',
    '      const idx = Math.min(binCounts.length-1, Math.floor(v/binSize));',
    '      binCounts[idx]++;',
    '    });',
    '    new Chart(document.getElementById("chart-hist"), {',
    '      type: "bar",',
    '      data: { labels: binLabels, datasets: [{ label: "Commit count", data: binCounts, backgroundColor: "rgba(37,99,235,.6)" }] },',
    '      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true }}}',
    '    });',
    '',
    '    // Weekly test vs code churn',
    '    const wkLabels = (Q.testChurnWeekly||[]).map(w=>w.week);',
    '    const testVals = (Q.testChurnWeekly||[]).map(w=>w.test);',
    '    const codeVals = (Q.testChurnWeekly||[]).map(w=>w.code);',
    '    new Chart(document.getElementById("chart-testcode"), {',
    '      type: "bar",',
    '      data: { labels: wkLabels, datasets: [',
    '        { label: "Test", data: testVals, backgroundColor: "rgba(99,102,241,.7)" },',
    '        { label: "Code", data: codeVals, backgroundColor: "rgba(16,185,129,.7)" }',
    '      ]},',
    '      options: { responsive: true, maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true }}}',
    '    });',
    '',
    '    // Hotspots top 15',
    '    const topHot = (Q.hotspots||[]).slice(0,15);',
    '    new Chart(document.getElementById("chart-hotspots"), {',
    '      type: "bar",',
    '      data: { labels: topHot.map(x=>x.path), datasets: [{ label: "Churn (adds+dels)", data: topHot.map(x=>x.churn), backgroundColor: "rgba(244,63,94,.7)" }] },',
    '      options: { responsive: true, maintainAspectRatio: false, indexAxis: "y", scales: { x: { beginAtZero: true }}}',
    '    });',
    '',
    '    // Top directories by churn',
    '    const dirTop = (Q.directoryChurnTop||[]);',
    '    if (dirTop.length) {',
    '      new Chart(document.getElementById("chart-dirchurn"), {',
    '        type: "bar",',
    '        data: {',
    '          labels: dirTop.map(x=>x.dir),',
    '          datasets: [{ label: "Churn (adds+dels)", data: dirTop.map(x=>x.churn), backgroundColor: "rgba(37,99,235,.7)" }]',
    '        },',
    '        options: { responsive: true, maintainAspectRatio: false, indexAxis: "y", scales: { x: { beginAtZero: true } } }',
    '      });',
    '    }',
    '',
    '    // Risky files (churn vs low ownership) bubble',
    '    const rf = (Q.riskFiles || []);',
    '    if (rf.length) {',
    '      const scaleRadius = (t) => Math.max(3, Math.min(14, 3 + Math.sqrt(t || 0)));',
    '      const pts = rf.slice(0, 60).map(r => ({',
    '        x: r.churn,',
    '        y: (1 - (r.primaryShare || 0)) * 100,',
    '        r: scaleRadius(r.touches),',
    '        _label: r.path,',
    '        _share: r.primaryShare,',
    '        _touches: r.touches',
    '      }));',
    '      new Chart(document.getElementById("chart-risk"), {',
    '        type: "bubble",',
    '        data: { datasets: [{ label: "Files", data: pts, backgroundColor: "rgba(244,63,94,.35)", borderColor: "#f43f5e" }] },',
    '        options: {',
    '          responsive: true, maintainAspectRatio: false,',
    '          scales: {',
    '            x: { type: "linear", beginAtZero: true, title: { display: true, text: "Churn (adds + dels)" } },',
    '            y: { type: "linear", beginAtZero: true, max: 100, ticks: { callback: v => v + "%" }, title: { display: true, text: "Low ownership (100% - primary share)" } }',
    '          },',
    '          plugins: {',
    '            tooltip: {',
    '              callbacks: {',
    '                label: (ctx) => {',
    '                  const d = ctx.raw || {};',
    '                  const share = Math.round((d._share || 0) * 100);',
    '                  return `${d._label}\\nChurn: ${Math.round(d.x)}  Ownership: ${share}%  Touches: ${d._touches}`;',
    '                }',
    '              }',
    '            }',
    '          }',
    '        }',
    '      });',
    '    }',
    '',
    '    // Ownership table',
    '    const ownTbody = document.querySelector("#own-table tbody");',
    '    (Q.ownership||[]).forEach(r => {',
    '      const tr = document.createElement("tr");',
    '      const share = (r.primaryShare*100).toFixed(0)+"%";',
    '      const owner = r.primaryName || r.primaryEmail || "";',
    '      tr.innerHTML = `<td class="px-3 py-2">${r.path}</td><td class="px-3 py-2">${owner}</td><td class="px-3 py-2">${share}</td><td class="px-3 py-2">${r.touches}</td><td class="px-3 py-2">${r.authorsCount}</td><td class="px-3 py-2">${r.churn.toLocaleString()}</td>`;',
    '      ownTbody.appendChild(tr);',
    '    });',
    '',
    '    // Coupling table',
    '    const cTbody = document.querySelector("#couple-table tbody");',
    '    (Q.coupling||[]).forEach(p => {',
    '      const tr = document.createElement("tr");',
    '      tr.innerHTML = `<td class="px-3 py-2">${p.a}</td><td class="px-3 py-2">${p.b}</td><td class="px-3 py-2">${p.pairChanges}</td><td class="px-3 py-2">${(p.strength*100).toFixed(0)}%</td>`;',
    '      cTbody.appendChild(tr);',
    '    });',
    '',
    '    // PRs table',
    '    const prsTbody = document.querySelector("#prs-table tbody");',
    '    if (prsTbody && P && Array.isArray(P.items)) {',
    '      const prs = P.items.slice().sort((a,b)=> (b.size || 0) - (a.size || 0)).slice(0, 12);',
    '      prs.forEach(r => {',
    '        const tr = document.createElement("tr");',
    '        const sha = (r.sha || "").slice(0,7);',
    '        tr.innerHTML = `<td class="px-3 py-2 whitespace-nowrap">${(r.mergedAt||"").slice(0,10)}</td>',
    '          <td class="px-3 py-2">${(r.authorName||r.authorEmail||"")}</td>',
    '          <td class="px-3 py-2 font-mono">${sha}</td>',
    '          <td class="px-3 py-2">${(r.size||0).toLocaleString()}</td>',
    '          <td class="px-3 py-2">${r.files||0}</td>',
    '          <td class="px-3 py-2">${r.commits||0}</td>',
    '          <td class="px-3 py-2"><div class="truncate max-w-[40ch]" title="${(r.subject||"").replace(/"/g,"&quot;")}">${(r.subject||"").replace(/</g,"&lt;")}</div></td>`;',
    '        prsTbody.appendChild(tr);',
    '      });',
    '    }',
    '  })();',
    '  </script>',
    '</body>',
    '</html>'
  ].join('\n');
}

function buildStatusReport(data) {
  const payload = JSON.stringify(data);
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>Git Insights – Status</title>',
    '  <link rel="preconnect" href="https://cdn.jsdelivr.net" />',
    '  <script src="https://cdn.tailwindcss.com"></script>',
    '  <script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>',
    '  <style>html,body{background:#f9fafb}</style>',
    '</head>',
    '<body class="font-sans text-gray-800 max-w-screen-2xl mx-auto p-6 bg-gray-50 space-y-6">',
    '  <nav class="mb-6">',
    '    <ul class="flex items-center gap-4 text-sm">',
    '      <li><a href="index.html" class="text-gray-600 hover:text-gray-800">Dashboard</a></li>',
    '      <li><a href="weekly.html" class="text-gray-600 hover:text-gray-800">Weekly</a></li>',
    '      <li><a href="status.html" class="text-blue-600 font-semibold">Status</a></li>',
    '      <li><a href="commits.html" class="text-gray-600 hover:text-gray-800">Commits</a></li>',
    '      <li><a href="quality.html" class="text-gray-600 hover:text-gray-800">Quality</a></li>',
    '    </ul>',
    '  </nav>',
    '  <h1 class="text-2xl font-semibold mb-1">Status</h1>',
    '  <p class="text-sm text-gray-500">Executive summary with recent trends and quality signals for the selected period.</p>',
    '  <div id="cards" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"></div>',
    '  <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">',
    '    <div>',
    '      <h2 class="text-lg font-semibold mb-2">Good signals</h2>',
    '      <ul id="good" class="list-disc ml-5 space-y-1 text-sm"></ul>',
    '    </div>',
    '    <div>',
    '      <h2 class="text-lg font-semibold mb-2">Risks & suggestions</h2>',
    '      <ul id="bad" class="list-disc ml-5 space-y-1 text-sm"></ul>',
    '    </div>',
    '  </div>',
    '  <h2 class="text-xl font-semibold mt-4 mb-1">Trends</h2>',
    '  <p class="text-sm text-gray-500 -mt-1">Last 12 weeks (where available).</p>',
    '  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-44 lg:h-48"><canvas id="trend-commits" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-44 lg:h-48"><canvas id="trend-churn" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-44 lg:h-48"><canvas id="trend-authors" class="w-full h-full"></canvas></div></div>',
    '    <div class="chart-card w-full bg-white border border-gray-200 rounded-lg p-3 space-y-2 overflow-hidden"><div class="chart-area h-40 sm:h-44 lg:h-48"><canvas id="trend-testshare" class="w-full h-full"></canvas></div></div>',
    '  </div>',
    '  <h2 class="text-xl font-semibold mt-6 mb-2">Narrative overview</h2>',
    '  <div id="narrative" class="bg-white border border-gray-200 rounded-lg p-4 text-sm space-y-2"></div>',
    '  <h2 class="text-xl font-semibold mt-6 mb-2">This month overview</h2>',
    '  <div id="this-month" class="bg-white border border-gray-200 rounded-lg p-4 text-sm space-y-2"></div>',
    '  <h2 class="text-xl font-semibold mt-6 mb-2">Last month overview</h2>',
    '  <div id="last-month" class="bg-white border border-gray-200 rounded-lg p-4 text-sm space-y-2"></div>',
    `  <script>window.__DATA__ = ${payload};</script>`,
    '  <script>',
    '  (function(){',
    '    const D = window.__DATA__ || {};',
    '    const Q = (D.quality || {});',
    '    const PR = (D.pr || {});',
    '    const fmt = (n)=> (n||0).toLocaleString();',
    '    function sum(arr){ return (arr||[]).reduce((s,v)=>s+(v||0),0); }',
    '    function lastWindow(arr, n){',
    '      const a = arr||[]; const len = a.length;',
    '      if (!len) return {curr:0, prev:0};',
    '      const curr = a.slice(Math.max(0, len-n), len);',
    '      const prev = a.slice(Math.max(0, len-2*n), Math.max(0, len-n));',
    '      return { curr: sum(curr), prev: sum(prev) };',
    '    }',
    '    function deltaPct(curr, prev){',
    '      const base = prev === 0 ? (curr === 0 ? 1 : Math.abs(curr)) : Math.abs(prev);',
    '      return ((curr - prev) / base) * 100;',
    '    }',
    '    function badgeDelta(delta){',
    '      const d = isFinite(delta) ? delta : 0;',
    '      const up = d >= 0;',
    '      const color = up ? (d > 10 ? "text-green-700 bg-green-100" : "text-green-700 bg-green-50")',
    '                       : (d < -10 ? "text-red-700 bg-red-100" : "text-red-700 bg-red-50");',
    '      const arrow = up ? "▲" : "▼";',
    '      return `<span class="inline-block text-[11px] ${color} px-2 py-0.5 rounded">${arrow} ${Math.abs(d).toFixed(1)}%</span>`;',
    '    }',
    '    // Percentiles and IQR band plugin',
    '    function pctile(arr, p){',
    '      const a = (arr||[]).filter(x=>isFinite(x)).slice().sort((x,y)=>x-y);',
    '      if (!a.length) return 0;',
    '      const idx = (a.length - 1) * p;',
    '      const lo = Math.floor(idx), hi = Math.ceil(idx);',
    '      if (lo === hi) return a[lo];',
    '      const w = idx - lo;',
    '      return a[lo]*(1-w) + a[hi]*w;',
    '    }',
    '    const iqrBandPlugin = {',
    '      id: "iqrBand",',
    '      beforeDatasetsDraw(chart, args, opts){',
    '        if (!opts || !isFinite(opts.p25) || !isFinite(opts.p75)) return;',
    '        const {ctx, chartArea, scales} = chart; if (!chartArea || !scales || !scales.y) return;',
    '        const top = scales.y.getPixelForValue(opts.p75);',
    '        const bottom = scales.y.getPixelForValue(opts.p25);',
    '        ctx.save(); ctx.fillStyle = (opts.color || "rgba(107,114,128,0.10)");',
    '        ctx.fillRect(chartArea.left, Math.min(top,bottom), chartArea.right - chartArea.left, Math.abs(bottom-top));',
    '        ctx.restore();',
    '      }',
    '    };',
    '    // Norms helpers',
    '    function normPill(text, tone){',
    '      const cls = tone==="good" ? "bg-green-50 border-green-200 text-green-700"',
    '                : tone==="ok"   ? "bg-amber-50 border-amber-200 text-amber-700"',
    '                                : "bg-red-50 border-red-200 text-red-700";',
    '      return `<span class="inline-block text-[11px] ${cls} px-2 py-0.5 rounded border">${text}</span>`;',
    '    }',
    '    function classifyTestShare(pct){ return pct>=20 ? {t:"healthy",c:"good"} : (pct>=10?{t:"ok",c:"ok"}:{t:"low",c:"risk"}); }',
    '    function classifyLargePct(pct){ return pct<=10 ? {t:"good",c:"good"} : (pct<=20?{t:"ok",c:"ok"}:{t:"high",c:"risk"}); }',
    '    function classifyRiskyFiles(n){ return n<=3 ? {t:"low",c:"good"} : (n<=10?{t:"ok",c:"ok"}:{t:"high",c:"risk"}); }',
    '    function posVsIqr(v, st){ if (!isFinite(v)) return "n/a"; if (v>st.p75) return "above P75"; if (v<st.p25) return "below P25"; return "within IQR"; }',
    '    function pctDelta(a,b){ const base = b===0 ? (a===0?1:Math.abs(a)) : Math.abs(b); return ((a-b)/base)*100; }',
    '    // Caption helper for mini-charts',
    '    function addCaption(canvasId, title, desc) {',
    '      const el = document.getElementById(canvasId);',
    '      if (!el) return;',
    '      const card = el.closest(".chart-card") || el.parentElement;',
    '      const area = el.closest(".chart-area") || el;',
    '      if (!card || !area) return;',
    '      const cap = document.createElement("div");',
    '      cap.className = "mb-2";',
    '      cap.innerHTML = `<div class="text-xs font-semibold text-gray-800">${title}</div><div class="text-[11px] text-gray-500">${desc}</div>`;',
    '      card.insertBefore(cap, area);',
    '      el.setAttribute("title", desc);',
    '    }',
    '    function isoWeekKey(dateStr){',
    '      const d = new Date(dateStr + "T00:00:00Z");',
    '      const e = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));',
    '      e.setUTCDate(e.getUTCDate() + 4 - (e.getUTCDay() || 7));',
    '      const yearStart = new Date(Date.UTC(e.getUTCFullYear(), 0, 1));',
    '      const weekNo = Math.ceil((((e - yearStart) / 86400000) + 1) / 7);',
    '      return `${e.getUTCFullYear()}-W${String(weekNo).padStart(2,"0")}`;',
    '    }',
    '',
    '    // 14-day commits and churn (within selected range)',
    '    const commitsSeries = (D.commitsByDay||[]).map(x=>x.count||0);',
    '    const churnSeries = (D.dailyAddsDels||[]).map(x=>(x.additions||0)+(x.deletions||0));',
    '    const {curr:comm14, prev:comm14p} = lastWindow(commitsSeries, 14);',
    '    const {curr:churn14, prev:churn14p} = lastWindow(churnSeries, 14);',
    '    const dComm = deltaPct(comm14, comm14p);',
    '    const dChurn = deltaPct(churn14, churn14p);',
    '',
    '    // Active days and idle streaks (last 14 calendar days, dense)',
    '    const denseDays = D.dailyAddsDels || [];',
    '    const last14Days = denseDays.slice(Math.max(0, denseDays.length - 14));',
    '    const activeDays14 = last14Days.filter(d => ((d.additions || 0) + (d.deletions || 0)) > 0).length;',
    '    let idleStreak14 = 0, curIdle = 0;',
    '    last14Days.forEach(d => {',
    '      const churn = (d.additions || 0) + (d.deletions || 0);',
    '      if (churn === 0) { curIdle++; if (curIdle > idleStreak14) idleStreak14 = curIdle; }',
    '      else { curIdle = 0; }',
    '    });',
    '    const last7Days = denseDays.slice(Math.max(0, denseDays.length - 7));',
    '    const activeDays7 = last7Days.filter(d => ((d.additions || 0) + (d.deletions || 0)) > 0).length;',
    '',
    '    // Active authors (last week vs previous)',
    '    const wka = D.weeklyActiveAuthors || [];',
    '    const aaCurr = wka.length ? (wka[wka.length-1].authors||0) : 0;',
    '    const aaPrev = wka.length > 1 ? (wka[wka.length-2].authors||0) : 0;',
    '    const dAA = deltaPct(aaCurr, aaPrev);',
    '',
    '    // Test tracking (last 4 weeks vs prior 4 weeks)',
    '    const tcv = (Q.testChurnWeekly||[]);',
    '    const testSeries = tcv.map(x=>x.test||0);',
    '    const codeSeries = tcv.map(x=>x.code||0);',
    '    const {curr:test4, prev:test4p} = lastWindow(testSeries, 4);',
    '    const {curr:code4, prev:code4p} = lastWindow(codeSeries, 4);',
    '    const ratio4 = (test4 + code4) > 0 ? (test4/(test4+code4))*100 : 0;',
    '    const ratio4p = (test4p + code4p) > 0 ? (test4p/(test4p+code4p))*100 : 0;',
    '    const dTestPct = ratio4 - ratio4p; // percentage points',
    '',
    '    // Large commits (period) and risky files (period)',
    '    const sizes = (Q.commitSizes||[]);',
    '    const largeCountDyn = Q.largeCommitCountDynamic || 0;',
    '    const largePct = sizes.length ? (largeCountDyn / sizes.length) * 100 : 0;',
    '    const rf = (Q.riskFiles||[]);',
    '    const riskyCount = rf.filter(r => ((1 - (r.primaryShare||0)) >= 0.4) && ((r.churn||0) >= 500)).length;',
    '    const topRisk = rf.length ? rf[0].path : "";',
    '',
    '    // KPI cards',
    '    const cards = document.getElementById("cards");',
    '    function card(title, valueHtml, subHtml){',
    '      const d = document.createElement("div");',
    '      d.className = "bg-white border border-gray-200 rounded-lg p-4 flex flex-col gap-1";',
    '      d.innerHTML = `<div class="text-xs text-gray-500">${title}</div><div class="text-xl font-semibold">${valueHtml}</div>${subHtml? `<div class="text-xs text-gray-500">${subHtml}</div>`:""}`;',
    '      cards.appendChild(d);',
    '    }',
    '    // Weekly-aligned trend series (build before KPI benchmarks)',
    '    const weekKeysSet = new Set();',
    '    (D.weekly||[]).forEach(w=>weekKeysSet.add(w.week));',
    '    (wka||[]).forEach(w=>weekKeysSet.add(w.week));',
    '    (Q.testChurnWeekly||[]).forEach(w=>weekKeysSet.add(w.week));',
    '    // commits/week from commitsByDay',
    '    const cwMap = new Map();',
    '    (D.commitsByDay||[]).forEach(d => { const wk = isoWeekKey(d.date); cwMap.set(wk, (cwMap.get(wk)||0) + (d.count||0)); weekKeysSet.add(wk); });',
    '    const weeksAll = Array.from(weekKeysSet).sort();',
    '    const churnByWeekMap = new Map((D.weekly||[]).map(w => [w.week, (w.additions||0)+(w.deletions||0)]));',
    '    const authorsByWeekMap = new Map((wka||[]).map(w => [w.week, w.authors||0]));',
    '    const testShareByWeekMap = new Map((Q.testChurnWeekly||[]).map(w => { const t=(w.test||0), c=(w.code||0); return [w.week, (t+c)>0 ? (t/(t+c))*100 : 0]; }));',
    '    const seriesCommits = weeksAll.map(wk => cwMap.get(wk)||0);',
    '    const seriesChurn = weeksAll.map(wk => churnByWeekMap.get(wk)||0);',
    '    const seriesAuthors = weeksAll.map(wk => authorsByWeekMap.get(wk)||0);',
    '    const seriesTestShare = weeksAll.map(wk => testShareByWeekMap.get(wk)||0);',
    '    // Last 12 weeks window',
    '    const tail = (arr, n) => arr.slice(Math.max(0, arr.length - n));',
    '    const weeks12 = tail(weeksAll, 12);',
    '    const c12 = tail(seriesCommits, 12);',
    '    const ch12 = tail(seriesChurn, 12);',
    '    const a12 = tail(seriesAuthors, 12);',
    '    const ts12 = tail(seriesTestShare, 12);',
    '    // Percentiles for last 12 weeks',
    '    const pctStats = (arr)=>({ p25: pctile(arr,0.25), p50: pctile(arr,0.5), p75: pctile(arr,0.75) });',
    '    const commStats = pctStats(c12), churnStats = pctStats(ch12), authorsStats = pctStats(a12), testStats = pctStats(ts12);',
    '    // Latest-week vs medians and norms',
    '    const lastWeekComm = c12.length ? c12[c12.length-1] : 0;',
    '    const lastWeekChurn = ch12.length ? ch12[ch12.length-1] : 0;',
    '    const lastWeekAuthors = a12.length ? a12[a12.length-1] : 0;',
    '    const lastWeekTestPct = ts12.length ? ts12[ts12.length-1] : 0;',
    '',
    '    const commBench = `latest: ${fmt(lastWeekComm)}, vs median: ${fmt(Math.round(commStats.p50||0))} (${pctDelta(lastWeekComm, commStats.p50||0).toFixed(1)}%), ${posVsIqr(lastWeekComm, commStats)} • IQR ${fmt(Math.round(commStats.p25||0))}–${fmt(Math.round(commStats.p75||0))}`;',
    '    const churnBench = `latest: ${fmt(lastWeekChurn)}, vs median: ${fmt(Math.round(churnStats.p50||0))} (${pctDelta(lastWeekChurn, churnStats.p50||0).toFixed(1)}%), ${posVsIqr(lastWeekChurn, churnStats)} • IQR ${fmt(Math.round(churnStats.p25||0))}–${fmt(Math.round(churnStats.p75||0))}`;',
    '    const authorsBench = `latest: ${fmt(lastWeekAuthors)}, vs median: ${fmt(Math.round(authorsStats.p50||0))} (${pctDelta(lastWeekAuthors, authorsStats.p50||0).toFixed(1)}%), ${posVsIqr(lastWeekAuthors, authorsStats)} • IQR ${fmt(Math.round(authorsStats.p25||0))}–${fmt(Math.round(authorsStats.p75||0))}`;',
    '    const testBench = `latest: ${lastWeekTestPct.toFixed(1)}%, vs median: ${(testStats.p50||0).toFixed(1)}% (${(lastWeekTestPct - (testStats.p50||0)).toFixed(1)} pp), ${posVsIqr(lastWeekTestPct, testStats)} • IQR ${(testStats.p25||0).toFixed(1)}–${(testStats.p75||0).toFixed(1)}%`;',
    '',
    '    const testNorm = classifyTestShare(ratio4);',
    '    const largeNorm = classifyLargePct(largePct);',
    '    const riskyNorm = classifyRiskyFiles(riskyCount);',
    '',
    '    card("Commits (last 14 days)", `${fmt(comm14)} ${badgeDelta(dComm)}`, `vs prev 14 days: ${fmt(comm14p)}<br/><span class="text-[11px] text-gray-600">${commBench}</span>`);',
    '    card("Churn lines (last 14 days)", `${fmt(churn14)} ${badgeDelta(dChurn)}`, `Adds+deletions; vs prev: ${fmt(churn14p)}<br/><span class="text-[11px] text-gray-600">${churnBench}</span>`);',
    '    card("Active contributors (last week)", `${fmt(aaCurr)} ${badgeDelta(dAA)}`, `vs previous week: ${fmt(aaPrev)}<br/><span class="text-[11px] text-gray-600">${authorsBench}</span>`);',
    '    card("Active days (last 14)", `${fmt(activeDays14)}/14`, `Max idle streak: ${fmt(idleStreak14)} day(s)`);',
    '    card("Test tracking (last 4 weeks)", `${ratio4.toFixed(1)}% ${dTestPct>=0? "▲":"▼"}${Math.abs(dTestPct).toFixed(1)} pp`, `Test churn share; vs prior 4 weeks: ${ratio4p.toFixed(1)}%<br/><span class="text-[11px] text-gray-600">${testBench}</span> ${normPill("norm: "+testNorm.t, testNorm.c)}`);',
    '    card("Large commits % (period)", `${largePct.toFixed(1)}%`, `Share of commits > P90 size threshold ${normPill("norm: "+largeNorm.t, largeNorm.c)}`);',
    '    card("Risky files (period)", `${fmt(riskyCount)}`, `${topRisk ? `Top: ${topRisk}. ` : ""}${normPill("norm: "+riskyNorm.t, riskyNorm.c)}`);',
    '    if (PR && PR.baselines) {',
    '      const bs = PR.baselines;',
    '      card("PR size (median / P90)", `${fmt(Math.round(bs.size.p50||0))} / ${fmt(Math.round(bs.size.p90||0))}`, "Adds+deletions per PR (selected period)");',
    '    }',
    '',
    '',
    '    // Render trend charts',
    '    function lineChart(id, labels, data, label, color, stats){',
    '      const el = document.getElementById(id);',
    '      if (!el) return;',
    '      new Chart(el, {',
    '        type: "line",',
    '        data: { labels, datasets: [{ label, data, borderColor: color, backgroundColor: color+"33", tension: .25, fill: true, pointRadius: 0 }]},',
    '        plugins: [iqrBandPlugin],',
    '        options: {',
    '          responsive: true, maintainAspectRatio: false,',
    '          plugins: {',
    '            legend: { display: false },',
    '            iqrBand: (stats && isFinite(stats.p25) && isFinite(stats.p75)) ? { p25: stats.p25, p75: stats.p75, color: "rgba(107,114,128,0.10)" } : undefined',
    '          },',
    '          scales: { y: { beginAtZero: true }, x: { ticks: { maxRotation: 0, autoSkip: true } } }',
    '        }',
    '      });',
    '    }',
    '    addCaption("trend-commits", "Commits per week", "Momentum of commits across recent weeks.");',
    '    addCaption("trend-churn", "Churn (adds+dels) per week", "Scale of change landing each week.");',
    '    addCaption("trend-authors", "Active authors per week", "Headcount actively committing each week.");',
    '    addCaption("trend-testshare", "Test share per week", "Percent of weekly churn in tests.");',
    '    // Hint about norms/IQR bands',
    '    const trendSub = document.querySelector("p.text-sm.text-gray-500.-mt-1");',
    '    if (trendSub) {',
    '      const nHint = document.createElement("p");',
    '      nHint.className = "text-xs text-gray-500 -mt-3";',
    '      nHint.textContent = "Bands show last-12-week IQR (P25–P75). KPI pills use practical guardrails (e.g., test share ≥20% good; large commits ≤10% good).";',
    '      trendSub.after(nHint);',
    '    }',
    '    if (weeks12.length){',
    '      lineChart("trend-commits", weeks12, c12, "Commits", "#2563eb", commStats);',
    '      lineChart("trend-churn", weeks12, ch12, "Churn", "#f59e0b", churnStats);',
    '      lineChart("trend-authors", weeks12, a12, "Authors", "#10b981", authorsStats);',
    '      lineChart("trend-testshare", weeks12, ts12, "Test %", "#8b5cf6", testStats);',
    '    }',
    '',
    '    // Narrative: classify trends and summarize',
    '    function classifyTrend(arr){',
    '      const a = arr.filter(x=>isFinite(x));',
    '      if (a.length < 4) return { dir: "stable", pct: 0 };',
    '      const mid = Math.floor(a.length/2);',
    '      const startAvg = a.slice(0, mid).reduce((s,v)=>s+v,0) / Math.max(1, a.slice(0, mid).length);',
    '      const endAvg = a.slice(mid).reduce((s,v)=>s+v,0) / Math.max(1, a.slice(mid).length);',
    '      const pct = deltaPct(endAvg, startAvg);',
    '      const dir = pct > 10 ? "rising" : (pct < -10 ? "falling" : "stable");',
    '      return { dir, pct };',
    '    }',
    '    const nEl = document.getElementById("narrative");',
    '    function addP(txt){ const p=document.createElement("p"); p.textContent = txt; nEl.appendChild(p); }',
    '    if (weeks12.length){',
    '      const tComm = classifyTrend(c12);',
    '      const tChurn = classifyTrend(ch12);',
    '      const tAuth = classifyTrend(a12);',
    '      const tTest = classifyTrend(ts12);',
    '      addP(`Over the last ${weeks12.length} weeks, commits are ${tComm.dir} (${Math.abs(tComm.pct).toFixed(1)}%).`);',
    '      addP(`Weekly churn is ${tChurn.dir} (${Math.abs(tChurn.pct).toFixed(1)}%), with ${fmt(ch12[ch12.length-1]||0)} changed lines last week.`);',
    '      addP(`Active contributors are ${tAuth.dir} (${Math.abs(tAuth.pct).toFixed(1)}%), last week had ${fmt(a12[a12.length-1]||0)} authors.`);',
    '      addP(`Test share ${tTest.dir} (${Math.abs(tTest.pct).toFixed(1)} pp); last week tests accounted for ${(ts12[ts12.length-1]||0).toFixed(1)}%.`);',
    '    } else {',
    '      addP("Not enough weekly history in the selected range to infer trends.");',
    '    }',
    '    // This month overview (month-to-date relative to selected period end)',
    '    (function(){',
    '      const tmEl = document.getElementById("this-month");',
    '      if (!tmEl) return;',
    '      const addP = (txt) => { const p = document.createElement("p"); p.textContent = txt; tmEl.appendChild(p); };',
    '',
    '      function thisMonthRangeUntil(endISO){',
    '        const end = endISO ? new Date(endISO) : new Date();',
    '        const startUTC = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1, 0,0,0,0));',
    '        return { since: startUTC.toISOString(), until: end.toISOString() };',
    '      }',
    '      function inRange(ymd, aISO, bISO){',
    '        const a = aISO.slice(0,10); const b = bISO.slice(0,10);',
    '        return ymd >= a && ymd <= b;',
    '      }',
    '',
    '      const periodEnd = D.summary && D.summary.periodEnd;',
    '      if (!periodEnd) { addP("No period end in selection to summarize this month."); return; }',
    '      const tmRange = thisMonthRangeUntil(periodEnd);',
    '      const sinceTM = tmRange.since;',
    '      const untilTM = tmRange.until;',
    '',
    '      const cds = (D.commitDetails || []);',
    '      const monthCommits = cds.filter(c => inRange((c.date||"").slice(0,10), sinceTM, untilTM));',
    '      if (!monthCommits.length) {',
    '        addP("No commits in the current month within the selected range.");',
    '        return;',
    '      }',
    '',
    '      const authorsSet = new Set(monthCommits.map(c => (c.email||"").toLowerCase()));',
    '      const addsSum = monthCommits.reduce((s,c)=>s + (c.additions||0), 0);',
    '      const delsSum = monthCommits.reduce((s,c)=>s + (c.deletions||0), 0);',
    '      const churnSum = monthCommits.reduce((s,c)=>s + (c.churn||0), 0);',
    '',
    '      const sKey = monthCommits.reduce((min, c) => {',
    '        const k = (c.date||"").slice(0,10);',
    '        return (!min || k < min) ? k : min;',
    '      }, null);',
    '      const eKey = monthCommits.reduce((max, c) => {',
    '        const k = (c.date||"").slice(0,10);',
    '        return (!max || k > max) ? k : max;',
    '      }, null);',
    '      const daysSpan = (sKey && eKey) ? Math.max(1, Math.round((new Date(eKey+"T00:00:00Z") - new Date(sKey+"T00:00:00Z"))/864e5) + 1) : 1;',
    '',
    '      const dayCommitsMap = new Map();',
    '      monthCommits.forEach(c => {',
    '        const k = (c.date||"").slice(0,10);',
    '        dayCommitsMap.set(k, (dayCommitsMap.get(k)||0) + 1);',
    '      });',
    '      const dayChurnMap = new Map();',
    '      (D.dailyAddsDels||[]).forEach(d => {',
    '        const k = d.date;',
    '        if (sKey && eKey && inRange(k, sKey, eKey)) dayChurnMap.set(k, (d.additions||0)+(d.deletions||0));',
    '      });',
    '      let busiestDay = null, busiestCount = -1;',
    '      for (const [k,v] of dayCommitsMap.entries()) {',
    '        if (v > busiestCount) { busiestCount = v; busiestDay = k; }',
    '      }',
    '      const busiestChurn = busiestDay ? (dayChurnMap.get(busiestDay)||0) : 0;',
    '',
    '      const sizes = monthCommits.map(c => c.churn||0).sort((a,b)=>a-b);',
    '      const median = sizes[Math.floor(sizes.length/2)] || 0;',
    '      const largeRate = monthCommits.length ? (monthCommits.filter(c => c.isLarge).length / monthCommits.length) * 100 : 0;',
    '',
    '      const codeSum = monthCommits.reduce((s,c)=>s + (c.codeChurn||0), 0);',
    '      const testSum = monthCommits.reduce((s,c)=>s + (c.testChurn||0), 0);',
    '      const testSharePct = (codeSum + testSum) > 0 ? (testSum/(codeSum+testSum))*100 : 0;',
    '      const codeCommits = monthCommits.filter(c => (c.codeChurn||0) > 0);',
    '      const codeNoTests = codeCommits.filter(c => c.codeWithoutTests).length;',
    '      const codeNoTestsRate = codeCommits.length ? (codeNoTests / codeCommits.length) * 100 : 0;',
    '      const highEntropyRate = monthCommits.length ? (monthCommits.filter(c => (c.entropy||0) >= 0.7).length / monthCommits.length) * 100 : 0;',
    '',
    '      const fixCount = monthCommits.filter(c => c.isBugfix).length;',
    '      const revertCount = monthCommits.filter(c => c.isRevert).length;',
    '',
    '      const churnByAuthor = new Map();',
    '      monthCommits.forEach(c => {',
    '        const k = (c.email||"").toLowerCase();',
    '        churnByAuthor.set(k, (churnByAuthor.get(k)||0) + (c.churn||0));',
    '      });',
    '      const topAuthors = Array.from(churnByAuthor.entries()).sort((a,b)=>b[1]-a[1]);',
    '      const top3 = topAuthors.slice(0,3).reduce((s,kv)=>s+kv[1], 0);',
    '      const top3Share = churnSum > 0 ? (top3 / churnSum) * 100 : 0;',
    '      const top1Name = (() => {',
    '        if (!topAuthors.length) return "";',
    '        const email = topAuthors[0][0];',
    '        const as = (D.authorStats||[]).find(a => (a.email||"").toLowerCase() === email);',
    '        return (as && (as.name || as.email)) || email;',
    '      })();',
    '',
    '      const sortedDays = Array.from(dayCommitsMap.keys()).sort();',
    '      const midIdx = Math.floor(sortedDays.length/2);',
    '      const firstHalf = sortedDays.slice(0, midIdx).reduce((s,k)=>s + (dayCommitsMap.get(k)||0), 0);',
    '      const secondHalf = sortedDays.slice(midIdx).reduce((s,k)=>s + (dayCommitsMap.get(k)||0), 0);',
    '      const paceDelta = secondHalf - firstHalf;',
    '      const paceDir = Math.abs(paceDelta) <= Math.max(2, 0.1*firstHalf) ? "steady" : (paceDelta > 0 ? "increasing" : "easing");',
    '',
    '      const dailyChurnVals = sortedDays.map(k => dayChurnMap.get(k)||0);',
    '      const meanTM = dailyChurnVals.length ? (dailyChurnVals.reduce((s,v)=>s+v,0) / dailyChurnVals.length) : 0;',
    '      const varianceTM = dailyChurnVals.length ? (dailyChurnVals.reduce((s,v)=>s + Math.pow(v - meanTM, 2), 0) / dailyChurnVals.length) : 0;',
    '      const stdevTM = Math.sqrt(varianceTM);',
    '      const covTM = meanTM > 0 ? (stdevTM / meanTM) : 0;',
    '',
    '      addP(`Activity: ${monthCommits.length.toLocaleString()} commits by ${authorsSet.size.toLocaleString()} author(s) between ${sKey} and ${eKey} (~${(monthCommits.length/daysSpan).toFixed(1)}/day). Busiest day was ${busiestDay || "n/a"} with ${busiestCount > 0 ? busiestCount.toLocaleString() : 0} commits and ${busiestChurn.toLocaleString()} changed lines.`);',
    '      addP(`Change size: median commit size ${median.toLocaleString()} lines; large commits ${largeRate.toFixed(1)}% of commits.`);',
    '      addP(`Testing: tests accounted for ${testSharePct.toFixed(1)}% of code+test churn; ${codeNoTests} commit(s) delivered code without tests (${codeNoTestsRate.toFixed(1)}% of code commits).`);',
    '      addP(`Diffusion & fixes: ${highEntropyRate.toFixed(1)}% of commits were highly diffused (entropy ≥ 0.7). Bug-fix commits: ${fixCount.toLocaleString()} • Reverts: ${revertCount.toLocaleString()}.`);',
    '      addP(`Concentration: top 3 authors contributed ${top3Share.toFixed(1)}% of churn; top author ${top1Name || "n/a"} so far. Pace ${paceDir}; daily churn volatility (CoV) = ${covTM.toFixed(2)}.`);',
    '    })();',
    '    // Last month overview (relative to selected period end)',
    '    (function(){',
    '      const lmEl = document.getElementById("last-month");',
    '      if (!lmEl) return;',
    '      const addP = (txt) => { const p = document.createElement("p"); p.textContent = txt; lmEl.appendChild(p); };',
    '',
    '      // Helpers',
    '      function lastFullMonthRangeFrom(endISO){',
    '        const end = endISO ? new Date(endISO) : new Date();',
    '        const firstOfThisMonthUTC = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1, 0,0,0,0));',
    '        const startUTC = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth()-1, 1, 0,0,0,0));',
    '        const endInclusiveUTC = new Date(firstOfThisMonthUTC.getTime() - 1);',
    '        return { since: startUTC.toISOString(), until: endInclusiveUTC.toISOString() };',
    '      }',
    '      function inRange(ymd, aISO, bISO){',
    '        const a = aISO.slice(0,10); const b = bISO.slice(0,10);',
    '        return ymd >= a && ymd <= b;',
    '      }',
    '',
    '      // Target range = last full calendar month from selected period end',
    '      const periodEnd = D.summary && D.summary.periodEnd;',
    '      const lmRange = lastFullMonthRangeFrom(periodEnd);',
    '      const sinceLM = lmRange.since;',
    '      const untilLM = lmRange.until;',
    '',
    '      const cds = (D.commitDetails || []);',
    '      let monthCommits = cds.filter(c => inRange((c.date||"").slice(0,10), sinceLM, untilLM));',
    '      // Fallback: if empty, use last 30 days of selected period',
    '      if (monthCommits.length === 0 && D.summary && D.summary.periodEnd) {',
    '        const end = new Date(D.summary.periodEnd);',
    '        const start = new Date(end.getTime() - 29*864e5);',
    '        const sISO = start.toISOString().slice(0,10);',
    '        const eISO = end.toISOString().slice(0,10);',
    '        monthCommits = cds.filter(c => inRange((c.date||"").slice(0,10), sISO, eISO));',
    '      }',
    '',
    '      if (!monthCommits.length) {',
    '        addP("Not enough data in the selected range to summarize the last month.");',
    '        return;',
    '      }',
    '',
    '      const authorsSet = new Set(monthCommits.map(c => (c.email||"").toLowerCase()));',
    '      const addsSum = monthCommits.reduce((s,c)=>s + (c.additions||0), 0);',
    '      const delsSum = monthCommits.reduce((s,c)=>s + (c.deletions||0), 0);',
    '      const churnSum = monthCommits.reduce((s,c)=>s + (c.churn||0), 0);',
    '      const netSum = addsSum - delsSum;',
    '',
    '      const sKey = monthCommits.reduce((min, c) => {',
    '        const k = (c.date||"").slice(0,10);',
    '        return (!min || k < min) ? k : min;',
    '      }, null);',
    '      const eKey = monthCommits.reduce((max, c) => {',
    '        const k = (c.date||"").slice(0,10);',
    '        return (!max || k > max) ? k : max;',
    '      }, null);',
    '      const daysSpan = (sKey && eKey) ? Math.max(1, Math.round((new Date(eKey+"T00:00:00Z") - new Date(sKey+"T00:00:00Z"))/864e5) + 1) : 30;',
    '',
    '      const dayCommitsMap = new Map();',
    '      monthCommits.forEach(c => {',
    '        const k = (c.date||"").slice(0,10);',
    '        dayCommitsMap.set(k, (dayCommitsMap.get(k)||0) + 1);',
    '      });',
    '      const dayChurnMap = new Map();',
    '      (D.dailyAddsDels||[]).forEach(d => {',
    '        const k = d.date;',
    '        if (sKey && eKey && inRange(k, sKey, eKey)) dayChurnMap.set(k, (d.additions||0)+(d.deletions||0));',
    '      });',
    '      let busiestDay = null, busiestCount = -1;',
    '      for (const [k,v] of dayCommitsMap.entries()) {',
    '        if (v > busiestCount) { busiestCount = v; busiestDay = k; }',
    '      }',
    '      const busiestChurn = busiestDay ? (dayChurnMap.get(busiestDay)||0) : 0;',
    '',
    '      const sizes = monthCommits.map(c => c.churn||0).sort((a,b)=>a-b);',
    '      const median = sizes[Math.floor(sizes.length/2)] || 0;',
    '      const largeRate = monthCommits.length ? (monthCommits.filter(c => c.isLarge).length / monthCommits.length) * 100 : 0;',
    '',
    '      const codeSum = monthCommits.reduce((s,c)=>s + (c.codeChurn||0), 0);',
    '      const testSum = monthCommits.reduce((s,c)=>s + (c.testChurn||0), 0);',
    '      const testSharePct = (codeSum + testSum) > 0 ? (testSum/(codeSum+testSum))*100 : 0;',
    '      const codeCommits = monthCommits.filter(c => (c.codeChurn||0) > 0);',
    '      const codeNoTests = codeCommits.filter(c => c.codeWithoutTests).length;',
    '      const codeNoTestsRate = codeCommits.length ? (codeNoTests / codeCommits.length) * 100 : 0;',
    '      const highEntropyRate = monthCommits.length ? (monthCommits.filter(c => (c.entropy||0) >= 0.7).length / monthCommits.length) * 100 : 0;',
    '',
    '      const fixCount = monthCommits.filter(c => c.isBugfix).length;',
    '      const revertCount = monthCommits.filter(c => c.isRevert).length;',
    '',
    '      const churnByAuthor = new Map();',
    '      monthCommits.forEach(c => {',
    '        const k = (c.email||"").toLowerCase();',
    '        churnByAuthor.set(k, (churnByAuthor.get(k)||0) + (c.churn||0));',
    '      });',
    '      const topAuthors = Array.from(churnByAuthor.entries()).sort((a,b)=>b[1]-a[1]);',
    '      const top3 = topAuthors.slice(0,3).reduce((s,kv)=>s+kv[1], 0);',
    '      const top3Share = churnSum > 0 ? (top3 / churnSum) * 100 : 0;',
    '      const top1Name = (() => {',
    '        if (!topAuthors.length) return "";',
    '        const email = topAuthors[0][0];',
    '        const as = (D.authorStats||[]).find(a => (a.email||"").toLowerCase() === email);',
    '        return (as && (as.name || as.email)) || email;',
    '      })();',
    '',
    '      const sortedDays = Array.from(dayCommitsMap.keys()).sort();',
    '      const midIdx = Math.floor(sortedDays.length/2);',
    '      const firstHalf = sortedDays.slice(0, midIdx).reduce((s,k)=>s + (dayCommitsMap.get(k)||0), 0);',
    '      const secondHalf = sortedDays.slice(midIdx).reduce((s,k)=>s + (dayCommitsMap.get(k)||0), 0);',
    '      const paceDelta = secondHalf - firstHalf;',
    '      const paceDir = Math.abs(paceDelta) <= Math.max(2, 0.1*firstHalf) ? "steady" : (paceDelta > 0 ? "increasing" : "easing");',
    '',
    '      const dailyChurnVals = sortedDays.map(k => dayChurnMap.get(k)||0);',
    '      const meanLM = dailyChurnVals.length ? (dailyChurnVals.reduce((s,v)=>s+v,0) / dailyChurnVals.length) : 0;',
    '      const varianceLM = dailyChurnVals.length ? (dailyChurnVals.reduce((s,v)=>s + Math.pow(v - meanLM, 2), 0) / dailyChurnVals.length) : 0;',
    '      const stdevLM = Math.sqrt(varianceLM);',
    '      const covLM = meanLM > 0 ? (stdevLM / meanLM) : 0;',
    '',
    '      addP(`Activity: ${monthCommits.length.toLocaleString()} commits by ${authorsSet.size.toLocaleString()} author(s) between ${sKey} and ${eKey} (~${(monthCommits.length/daysSpan).toFixed(1)}/day). Busiest day was ${busiestDay || "n/a"} with ${busiestCount > 0 ? busiestCount.toLocaleString() : 0} commits and ${busiestChurn.toLocaleString()} changed lines.`);',
    '      addP(`Change size: median commit size ${median.toLocaleString()} lines; large commits ${largeRate.toFixed(1)}% of commits.`);',
    '      addP(`Testing: tests accounted for ${testSharePct.toFixed(1)}% of code+test churn; ${codeNoTests} commit(s) delivered code without tests (${codeNoTestsRate.toFixed(1)}% of code commits).`);',
    '      addP(`Diffusion & fixes: ${highEntropyRate.toFixed(1)}% of commits were highly diffused (entropy ≥ 0.7). Bug-fix commits: ${fixCount.toLocaleString()} • Reverts: ${revertCount.toLocaleString()}.`);',
    '      addP(`Concentration: top 3 authors contributed ${top3Share.toFixed(1)}% of churn; top author ${top1Name || "n/a"} led the month. Pace ${paceDir}; daily churn volatility (CoV) = ${covLM.toFixed(2)} (lower is steadier).`);',
    '    })();',
    '',
    '    // Concentration (top authors) and volatility (daily churn)',
    '    const incByAuthor = (D.authorStats||[]).map(a => ({',
    '      name: a.name || a.email,',
    '      churn: (a.addIncluded||0) + (a.delIncluded||0)',
    '    })).filter(x => x.churn>0).sort((x,y)=>y.churn - x.churn);',
    '    const totalInc = incByAuthor.reduce((s,x)=>s+x.churn,0) || 1;',
    '    const top3Share = incByAuthor.slice(0,3).reduce((s,x)=>s+x.churn,0) / totalInc * 100;',
    '    const dailyChurn = (D.dailyAddsDels||[]).map(x => (x.additions||0)+(x.deletions||0));',
    '    const mean = dailyChurn.length ? (sum(dailyChurn)/dailyChurn.length) : 0;',
    '    const variance = dailyChurn.length ? (dailyChurn.reduce((s,v)=>s + Math.pow(v - mean, 2), 0) / dailyChurn.length) : 0;',
    '    const stdev = Math.sqrt(variance);',
    '    const cov = mean > 0 ? (stdev/mean) : 0;',
    '    addP(`Top 3 authors account for ${top3Share.toFixed(1)}% of selected-category churn; ${incByAuthor.length} author(s) contributed.`);',
    '    addP(`Daily churn volatility (CoV) is ${cov.toFixed(2)} (lower is steadier throughput).`);',
    '',
    '    // Good signals and Risks',
    '    const good = [];',
    '    const bad = [];',
    '    if (dComm > 10) good.push(`Commit momentum up ${dComm.toFixed(1)}% vs prior 14 days.`);',
    '    if (dAA > 10) good.push(`Active contributors up ${dAA.toFixed(1)}% vs previous week.`);',
    '    if (ratio4 >= 20) good.push("Healthy test activity (≥20% of churn in last 4 weeks).");',
    '    if (largePct <= 10) good.push("Review-friendly commit sizes (≤10% large commits).");',
    '    if (riskyCount <= 3) good.push("Low number of risky files (high churn with low ownership).");',
    '    if (cov > 0 && cov < 0.5) good.push("Throughput is steady (low daily churn volatility).");',
    '',
    '    if (ratio4 < 10) bad.push("Low test activity (<10% of churn in last 4 weeks). Consider increasing tests.");',
    '    if (largePct > 20) bad.push("Many large commits (>20%): encourage smaller, reviewable changes.");',
    '    if (riskyCount > 10) bad.push("Many risky files (>10) with high churn and low ownership: consider refactors or clearer ownership.");',
    '    if (dAA < -20) bad.push(`Active contributors dropped ${Math.abs(dAA).toFixed(1)}% vs previous week.`);',
    '    if (dChurn > 30) bad.push(`Churn up ${dChurn.toFixed(1)}% vs prior 14 days; ensure tests/reviews keep pace.`);',
    '    if (top3Share > 70 && (incByAuthor.length >= 4)) bad.push(`High concentration: top 3 authors = ${top3Share.toFixed(1)}% of churn.`);',
    '    if (cov >= 1.2) bad.push("High daily churn volatility (CoV ≥ 1.2): plan to smooth delivery load.");',
    '',
    '    // Cadence signals',
    '    if (activeDays7 >= 5) good.push("Healthy cadence: activity on ≥5 of the last 7 days.");',
    '    if (activeDays14 <= 4) bad.push(`Very low cadence: only ${activeDays14} of the last 14 days had commits.`);',
    '    if (idleStreak14 >= 4) bad.push(`Prolonged idle streak: ${idleStreak14} consecutive days without commits in the last 14 days.`);',
    '    const goodEl = document.getElementById("good");',
    '    const badEl = document.getElementById("bad");',
    '    (good.length?good:["Stable activity."]).forEach(t=>{ const li=document.createElement("li"); li.textContent=t; goodEl.appendChild(li); });',
    '    (bad.length?bad:[]).forEach(t=>{ const li=document.createElement("li"); li.textContent=t; badEl.appendChild(li); });',
    '  })();',
    '  </script>',
    '</body>',
    '</html>'
  ].join('\n');
}

function buildCommitsReport(data) {
  const payload = JSON.stringify(data);
  return [
    '<!doctype html><html><head><meta charset="utf-8"/>',
    '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
    '<title>Git Insights – Commits</title>',
    '<link rel="preconnect" href="https://cdn.jsdelivr.net"/>',
    '<script src="https://cdn.tailwindcss.com"></script>',
    '<style>html,body{background:#f9fafb}</style></head>',
    '<body class="font-sans text-gray-800 max-w-screen-2xl mx-auto p-6 bg-gray-50 space-y-6">',
    '<nav class="mb-6"><ul class="flex items-center gap-4 text-sm">',
    '<li><a href="index.html" class="text-gray-600 hover:text-gray-800">Dashboard</a></li>',
    '<li><a href="weekly.html" class="text-gray-600 hover:text-gray-800">Weekly</a></li>',
    '<li><a href="status.html" class="text-gray-600 hover:text-gray-800">Status</a></li>',
    '<li><a href="commits.html" class="text-blue-600 font-semibold">Commits</a></li>',
    '<li><a href="quality.html" class="text-gray-600 hover:text-gray-800">Quality</a></li>',
    '</ul></nav>',
    '<h1 class="text-2xl font-semibold mb-1">Commit Explorer</h1>',
    '<p class="text-sm text-gray-500">Filter and scan commits for size, diffusion, testing, and risk.</p>',
    '<div class="bg-white border border-gray-200 rounded-lg p-3 space-y-3">',
    '<div class="flex flex-wrap gap-3 items-end">',
    '<label class="text-sm">Search <input id="q" class="border rounded px-2 py-1 ml-1" placeholder="author, subject, sha"/></label>',
    '<label class="text-sm">Min churn <input id="min" type="number" class="border rounded px-2 py-1 ml-1 w-24" value="0"/></label>',
    '<label class="text-sm inline-flex items-center gap-2"><input id="onlyLarge" type="checkbox"/> Only large</label>',
    '<label class="text-sm inline-flex items-center gap-2"><input id="noTests" type="checkbox"/> Code without tests</label>',
    '<label class="text-sm inline-flex items-center gap-2"><input id="highEntropy" type="checkbox"/> High diffusion</label>',
    '<select id="sort" class="border rounded px-2 py-1 text-sm"><option value="churn">Sort: churn desc</option><option value="testShare">Sort: low test %</option><option value="entropy">Sort: high diffusion</option><option value="date">Sort: newest</option></select>',
    '</div>',
    '<details class="text-xs text-gray-700"><summary class="cursor-pointer select-none">Legend / column meanings</summary><ul class="mt-2 list-disc ml-5 space-y-1"><li><strong>Churn</strong>: additions + deletions in the commit.</li><li><strong>Files</strong>: number of files changed.</li><li><strong>Dirs</strong>: distinct top-level directories touched.</li><li><strong>Entropy</strong>: normalized diffusion across files (0–1); higher means changes spread across more files.</li><li><strong>Test%</strong>: percent of churn in Tests out of Code+Tests.</li><li><strong>Max/file</strong>: largest per-file churn in this commit.</li><li><strong>Flags</strong>: Large (> P90 size), Code no tests (≥50 code lines, 0 test lines), High diffusion (entropy ≥ 0.7), Fix/Revert.</li></ul></details>',
    '<div class="overflow-x-auto"><table class="table-auto w-full text-sm">',
    '<thead class="bg-gray-50"><tr>',
    '<th class="px-3 py-2 text-left" title="ISO date of the commit">Date</th><th class="px-3 py-2 text-left" title="Commit author (mailmap applied)">Author</th><th class="px-3 py-2 text-left" title="First 7 characters of commit hash">SHA</th>',
    '<th class="px-3 py-2 text-left" title="Additions + deletions in the commit">Churn</th><th class="px-3 py-2 text-left" title="Number of files changed">Files</th><th class="px-3 py-2 text-left" title="Distinct top-level directories touched">Dirs</th><th class="px-3 py-2 text-left" title="Diffusion across files (0–1); higher = more spread">Entropy</th>',
    '<th class="px-3 py-2 text-left" title="Percent of churn in Tests out of Code+Tests">Test%</th><th class="px-3 py-2 text-left" title="Largest per-file churn in this commit">Max/file</th><th class="px-3 py-2 text-left" title="Heuristics: Large, Code no tests, High diffusion, Fix/Revert">Flags</th><th class="px-3 py-2 text-left" title="Commit subject">Subject</th>',
    '</tr></thead><tbody id="rows"></tbody></table></div></div>',
    `<script>window.__DATA__=${payload}</script>`,
    '<script>(function(){',
    'const D = window.__DATA__ || {};',
    'const L = (D.commitDetails || []).slice();',
    'const elQ = document.getElementById("q");',
    'const elMin = document.getElementById("min");',
    'const elLarge = document.getElementById("onlyLarge");',
    'const elNoTests = document.getElementById("noTests");',
    'const elEnt = document.getElementById("highEntropy");',
    'const elSort = document.getElementById("sort");',
    'const tbody = document.getElementById("rows");',
    'const fmt = (n)=> (n||0).toLocaleString();',
    'function pass(r){',
    '  const q = (elQ.value||"").toLowerCase();',
    '  if(q){',
    '    const hit = (r.author||"").toLowerCase().includes(q) || (r.subject||"").toLowerCase().includes(q) || (r.sha||"").toLowerCase().includes(q);',
    '    if(!hit) return false;',
    '  }',
    '  if(+elMin.value>0 && (r.churn||0) < +elMin.value) return false;',
    '  if(elLarge.checked && !r.isLarge) return false;',
    '  if(elNoTests.checked && !r.codeWithoutTests) return false;',
    '  if(elEnt.checked && (r.entropy||0) < 0.7) return false;',
    '  return true;',
    '}',
    'function sortBy(arr){',
    '  const k = elSort.value;',
    '  if(k==="date") return arr.sort((a,b)=> new Date(b.date) - new Date(a.date));',
    '  if(k==="entropy") return arr.sort((a,b)=> (b.entropy||0) - (a.entropy||0));',
    '  if(k==="testShare") return arr.sort((a,b)=> (a.testShare||0) - (b.testShare||0));',
    '  return arr.sort((a,b)=> (b.churn||0) - (a.churn||0));',
    '}',
    'function badge(txt, cls){ return `<span class="text-[11px] ${cls} px-2 py-0.5 rounded border">${txt}</span>` }',
    'function render(){',
    '  tbody.innerHTML="";',
    '  const rows = sortBy(L.filter(pass));',
    '  rows.forEach(r=>{',
    '    const sha = (r.sha||"").slice(0,7);',
    '    const flags = [];',
    '    if(r.isLarge) flags.push(badge("Large","bg-red-50 border-red-200 text-red-700"));',
    '    if(r.codeWithoutTests) flags.push(badge("Code no tests","bg-amber-50 border-amber-200 text-amber-700"));',
    '    if((r.entropy||0)>=0.7) flags.push(badge("High diffusion","bg-fuchsia-50 border-fuchsia-200 text-fuchsia-700"));',
    '    if(r.isBugfix) flags.push(badge("Fix","bg-emerald-50 border-emerald-200 text-emerald-700"));',
    '    if(r.isRevert) flags.push(badge("Revert","bg-gray-100 border-gray-200 text-gray-700"));',
    '    const filesDetails = (r.topFiles||[]).map(f=>`${f.path} (+${fmt(f.adds)}/-${fmt(f.dels)})`).join("<br/>");',
    '    const tr = document.createElement("tr");',
    '    tr.innerHTML = `',
    '      <td class="px-3 py-2 whitespace-nowrap">${(r.date||"").slice(0,10)}</td>',
    '      <td class="px-3 py-2">${(r.author||"").replace(/</g,"&lt;")}</td>',
    '      <td class="px-3 py-2 font-mono">${sha}</td>',
    '      <td class="px-3 py-2">${fmt(r.churn)}</td>',
    '      <td class="px-3 py-2">${r.files}</td>',
    '      <td class="px-3 py-2">${r.dirs}</td>',
    '      <td class="px-3 py-2">${(r.entropy||0).toFixed(2)}</td>',
    '      <td class="px-3 py-2">${((r.testShare||0)*100).toFixed(0)}%</td>',
    '      <td class="px-3 py-2">${fmt(r.maxFileChurn)}</td>',
    '      <td class="px-3 py-2 space-x-1">${flags.join(" ")}</td>',
    '      <td class="px-3 py-2"><div class="font-medium">${(r.subject||"").replace(/</g,"&lt;")}</div>',
    '        <details class="text-xs text-gray-600 mt-1"><summary class="cursor-pointer select-none">files</summary><div class="mt-1">${filesDetails||""}</div></details>',
    '      </td>`;',
    '    tbody.appendChild(tr);',
    '  });',
    '}',
    'render();',
    '[elQ,elMin,elLarge,elNoTests,elEnt,elSort].forEach(el=> el.addEventListener("input", render));',
    '})();</script>',
    '</body></html>'
  ].join('\n');
}

(async () => {
  try {
    let sinceArg = args.since;
    let untilArg = args.until;
    if (args['last-full-month'] || args.lastFullMonth) {
      const r = getLastFullMonthRangeUTC();
      sinceArg = r.since;
      untilArg = r.until;
      console.log(`Analyzing last full month (UTC): ${sinceArg} → ${untilArg}`);
    }
    const logText = await getGitLog(repo, {
      since: sinceArg,
      until: untilArg,
      includeMerges: !!args.merges
    });
    const commits = parseGitLog(logText);
    const data = computeAggregates(commits, { displayStartISO: sinceArg, displayEndISO: untilArg });
    const pr = await computePrMetrics(repo, { since: sinceArg, until: untilArg });
    data.pr = pr;
    const html = buildHtmlReport(data);
    fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
    const weeklyHtml = buildWeeklyReport(data);
    fs.writeFileSync(path.join(outDir, 'weekly.html'), weeklyHtml, 'utf8');
    const qualityHtml = buildQualityReport(data);
    fs.writeFileSync(path.join(outDir, 'quality.html'), qualityHtml, 'utf8');
    const statusHtml = buildStatusReport(data);
    fs.writeFileSync(path.join(outDir, 'status.html'), statusHtml, 'utf8');
    const commitsHtml = buildCommitsReport(data);
    fs.writeFileSync(path.join(outDir, 'commits.html'), commitsHtml, 'utf8');
    console.log(`Report written to ${path.join(outDir, 'index.html')}, ${path.join(outDir, 'weekly.html')}, ${path.join(outDir, 'quality.html')}, ${path.join(outDir, 'status.html')} and ${path.join(outDir, 'commits.html')}`);
  } catch (err) {
    console.error('Failed to generate report:', err && err.message ? err.message : err);
    process.exit(1);
  }
})();
