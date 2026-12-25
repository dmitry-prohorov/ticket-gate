// Review map: puts every path this branch changes in exactly one tier, so a
// person knows which files they must read line by line.
//
//   HUMAN    a person reads every line (auth, RLS, migrations, secrets, invites,
//            dependencies, and anything no rule recognises)
//   GATED    a person reads only what a gate flags (non-test core and lib logic)
//   MACHINE  gates only; a person spot-checks at most (UI, tests, docs, generated)
//
// Rules are evaluated in order and the first match wins, so every HUMAN row sits
// above every other row: HUMAN beats everything. A path no row matches is HUMAN
// (row D), because an unclassified file is one nobody decided could be skipped.
//
// The same walk measures the diff size (SIZE_EXCLUDED rows are left out); above SIZE_WARN
// `verify` suggests a split.
//
// A rule's `reason` is a string, or a function of the file for facts such as the lines
// that made the rule match.
//
//   node review-map.mjs [--base=<sha>] [--full]
//       print the map, write .turbo/review-map.json. MACHINE prints as a count
//       line; --full lists every MACHINE path.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { GATE as config } from './project.mjs';
import { globRe } from './config.mjs';
import { ROOT } from './root.mjs';
import { baseRef, explicitBase } from './tree.mjs';
import { parseUnifiedDiff } from './diff.mjs';

export { ROOT };
export { parseUnifiedDiff } from './diff.mjs';
// The rules, size thresholds and size exclusions live in gate.config.mjs
// (reviewMap); the names below are kept for the callers that import them.
export const RULES = config.reviewMap.rules;
export const SIZE_EXCLUDED = config.reviewMap.sizeExcluded;
export const SIZE_WARN = config.reviewMap.warn;
export const HUMAN_LINES = config.reviewMap.humanLines ?? [];

const UNCLASSIFIED = {
  id: '-',
  tier: 'HUMAN',
  reason: 'unclassified: no rule matched',
};

export function classify(f) {
  // A config with no catch-all row still puts every path in a tier: HUMAN, unread otherwise.
  const row = RULES.find((r) => r.match(f)) ?? UNCLASSIFIED;
  const reason = typeof row.reason === 'function' ? row.reason(f) : row.reason;
  return { tier: row.tier, rule: row.id, reason };
}

export function excludedFromSize(path) {
  const probe = { path, lines: [], addedLines: [], removedLines: [], depsChanged: false };
  return SIZE_EXCLUDED.some((id) =>
    /[/*]/.test(id)
      ? globRe(id).test(path)
      : RULES.find((r) => r.id === id).match(probe),
  );
}

const hitPath = (match, path) =>
  typeof match === 'string' ? globRe(match).test(path) : match.test(path);

/** The `line`s whose `match` (a glob or a RegExp) hits a changed path, once each, in config order. */
export function humanLinesFor(humanLines, paths) {
  return [
    ...new Set(
      humanLines
        .filter((h) => paths.some((p) => hitPath(h.match, p)))
        .map((h) => h.line),
    ),
  ];
}

const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];
const stable = (v) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(v ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  );

/** True when any dependency field differs; missing and `{}` are equal; bad JSON is true. */
export function depsChanged(beforeJson, afterJson) {
  let before;
  let after;
  try {
    before = beforeJson === null ? {} : JSON.parse(beforeJson);
    after = afterJson === null ? {} : JSON.parse(afterJson);
  } catch {
    return true;
  }
  return DEP_FIELDS.some((k) => stable(before?.[k]) !== stable(after?.[k]));
}

export const sizeLevel = (lines) => (lines > SIZE_WARN ? 'warn' : 'ok');

const git = (root, args) =>
  execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const readOrNull = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

/** Per changed path: added, removed, the diff lines, and whether dependencies changed. */
export function collect(base, root = ROOT) {
  const tracked = git(root, ['diff', '-z', '--name-only', '--no-renames', base])
    .split('\0')
    .filter(Boolean);
  const untracked = git(root, [
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
  ])
    .split('\0')
    .filter(Boolean);
  const stats = new Map();
  for (const rec of git(root, ['diff', '--numstat', '-z', '--no-renames', base])
    .split('\0')
    .filter(Boolean)) {
    const [a, r, ...rest] = rec.split('\t');
    stats.set(rest.join('\t'), {
      added: Number(a) || 0,
      removed: Number(r) || 0,
    });
  }
  const diffs = parseUnifiedDiff(
    git(root, [
      'diff',
      '-U0',
      '--no-renames',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      base,
    ]),
  );
  const paths = [...new Set([...tracked, ...untracked])].sort();
  return paths.map((path) => {
    let added = 0;
    let removed = 0;
    let lines = [];
    let addedLines = [];
    let removedLines = [];
    if (stats.has(path)) ({ added, removed } = stats.get(path));
    else if (untracked.includes(path)) {
      const buf = readOrNull(() => readFileSync(join(root, path)));
      if (buf && !buf.subarray(0, 8000).includes(0)) {
        const text = buf.toString('utf8');
        lines = text.split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        added = lines.length;
        addedLines = lines.map((text, i) => ({ line: i + 1, text }));
      }
    }
    if (diffs.has(path)) ({ lines, addedLines, removedLines } = diffs.get(path));
    const deps =
      basename(path) === 'package.json'
        ? depsChanged(
            readOrNull(() => git(root, ['show', `${base}:${path}`])),
            readOrNull(() => readFileSync(join(root, path), 'utf8')),
          )
        : false;
    return {
      path,
      added,
      removed,
      lines,
      addedLines,
      removedLines,
      depsChanged: deps,
    };
  });
}

const empty = () => ({ files: 0, lines: 0 });

export function buildMap(files, base) {
  const totals = { HUMAN: empty(), GATED: empty(), MACHINE: empty() };
  let size = 0;
  const out = files
    .map((f) => {
      const { tier, rule, reason } = classify(f);
      const n = f.added + f.removed;
      totals[tier].files += 1;
      totals[tier].lines += n;
      if (!excludedFromSize(f.path)) size += n;
      return {
        path: f.path,
        tier,
        rule,
        reason,
        added: f.added,
        removed: f.removed,
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    base,
    generatedAt: new Date().toISOString(),
    files: out,
    human: humanLinesFor(
      HUMAN_LINES,
      out.map((f) => f.path),
    ),
    totals,
    size: {
      lines: size,
      level: sizeLevel(size),
      warn: SIZE_WARN,
    },
  };
}

// `collect` lists paths itself rather than through tree-hash's changedPaths,
// which is bound to this repo's ROOT: RM-G1 runs it against a tmp repo.
export function reviewMap(base, root = ROOT) {
  const ref = base ?? baseRef(config.base);
  const full = git(root, ['rev-parse', ref]).trim();
  return buildMap(collect(ref, root), full);
}

const item = (f) =>
  `- \`${f.path}\` +${f.added} -${f.removed} - ${f.rule} ${f.reason}`;

/** machine: 'count' (default) | 'full'. */
export function renderMarkdown(map, { machine = 'count' } = {}) {
  const section = (tier, title, blurb, folded) => {
    const rows = map.files.filter((f) => f.tier === tier);
    const head = `**${title}** - ${blurb}`;
    if (rows.length === 0) return [head, '- none', ''];
    if (!folded) return [head, ...rows.map(item), ''];
    return [
      head,
      `<details><summary>${rows.length} files</summary>`,
      '',
      ...rows.map(item),
      '</details>',
      '',
    ];
  };
  const t = map.totals;
  const part = (label, x) => `${label}: ${x.files} files, ${x.lines} lines.`;
  return [
    `#### Review map (base ${map.base.slice(0, 7)})`,
    '',
    ...section('HUMAN', 'HUMAN', 'a person reads every line', false),
    ...section('GATED', 'GATED', 'a person reads only what a gate flags', true),
    ...(machine === 'full'
      ? section(
          'MACHINE',
          'MACHINE',
          'gates only; a person spot-checks at most',
          true,
        )
      : [
          '**MACHINE** - gates only; a person spot-checks at most',
          `Machine: ${t.MACHINE.files} files, ${t.MACHINE.lines} lines (full list: .turbo/review-map.json)`,
          '',
        ]),
    `${part('Human review', t.HUMAN)} ${part('Gated', t.GATED)} ${part('Machine', t.MACHINE)}`,
    ...(map.human?.length
      ? ['', 'Human steps:', ...map.human.map((l) => `- ${l}`)]
      : []),
  ].join('\n');
}

export function renderSizeLine(size) {
  const L = size.lines;
  const line = `Size: ${L} changed lines (files in reviewMap.sizeExcluded not counted).`;
  if (sizeLevel(L) === 'ok') return line;
  return `${line}\nWARNING: ${L} > ${SIZE_WARN} changed lines: consider splitting this branch.`;
}

/** Writes the JSON half of the map to <root>/.turbo/review-map.json. */
export function writeMap(map, root = ROOT) {
  const file = join(root, '.turbo', 'review-map.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(map, null, 2));
  return file;
}

export function main(args = process.argv.slice(2)) {
  const arg = args
    .find((a) => a.startsWith('--base='))
    ?.slice('--base='.length);
  const map = reviewMap(arg && explicitBase(arg));
  writeMap(map);
  console.log(
    renderMarkdown(map, {
      machine: args.includes('--full') ? 'full' : 'count',
    }),
  );
  console.log('');
  console.log(renderSizeLine(map.size));
}
