// Which spec files can a change reach? For an end-to-end step whose full run is too slow for every
// ticket: `units: affectedSpecs({ ... })` runs the specs of the areas whose code the diff reaches.
//
// An area names the entry files of one part of the app and the specs that drive it. A changed path
// belongs to every area whose entries import it, directly or not, and to every spec that imports
// it. Anything this cannot place (a path no area reaches, a deleted file, an import that does not
// resolve) selects the full run, so a gap in the map costs time and never a missed test. What it
// cannot see is a dependency that is not an import: name those paths in \`full\`, and run
// \`ticket-gate verify --all\` on a schedule.
//
// gate.config.mjs imports this file, so it must not import project.mjs.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';

import { globRe } from './config.mjs';
import { ROOT } from './root.mjs';

const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.json', '.d.ts'];
// `from 'x'`, `import 'x'`, `import('x')`, `require('x')`. A match in a comment only adds a file.
const SPECIFIER = /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*(['"])([^'"\n]+)\1/g;

const anyOf = (globs) => {
  const res = globs.map(globRe);
  return (path) => res.some((re) => re.test(path));
};
const shown = (paths) => paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` and ${paths.length - 3} more` : '');

/** The project's files, tracked or not, as they are on disk now. */
const projectFiles = (root) =>
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  })
    .split('\0')
    .filter((p) => p && existsSync(join(root, p)));

/** `closure(entries)`: every project file the entries import, themselves included. */
function importGraph(root, files, alias) {
  const known = new Set(files);
  const aliases = Object.entries(alias).sort(([a], [b]) => b.length - a.length);
  const target = (spec, from) => {
    if (spec.startsWith('.')) return posix.normalize(posix.join(posix.dirname(from), spec));
    // An alias ending in `/` is a prefix; any other is one exact specifier.
    const hit = aliases.find(([a]) => (a.endsWith('/') ? spec.startsWith(a) : spec === a));
    return hit ? posix.normalize(hit[1] + spec.slice(hit[0].length)) : null; // null: a package
  };
  const onDisk = (path) =>
    [
      path,
      ...EXTENSIONS.map((e) => path + e),
      ...EXTENSIONS.map((e) => path.replace(/\.[cm]?jsx?$/, '') + e), // './x.js' written for x.ts
      ...EXTENSIONS.map((e) => `${path}/index${e}`),
    ].find((p) => known.has(p));
  const imports = new Map();
  const importsOf = (file) => {
    if (!imports.has(file)) {
      const out = [];
      if (CODE.test(file))
        for (const [, , raw] of readFileSync(join(root, file), 'utf8').matchAll(SPECIFIER)) {
          const spec = raw.split('?')[0];
          const path = target(spec, file);
          if (path === null) continue;
          const found = onDisk(path);
          if (!found) throw new Error(`${file} imports ${spec}, which is no file of the project`);
          out.push(found);
        }
      imports.set(file, out);
    }
    return imports.get(file);
  };
  return (entries) => {
    const seen = new Set(entries);
    for (const file of seen) for (const next of importsOf(file)) seen.add(next);
    return seen;
  };
}

/** Playwright's JSON report as `[{ id, status }]`, one row per spec file it ran. */
export function playwrightResults(report, root = ROOT) {
  const { config, suites = [] } = JSON.parse(readFileSync(resolve(root, report), 'utf8'));
  const okOf = (suite) => [
    ...(suite.specs ?? []).map((s) => s.ok === true),
    ...(suite.suites ?? []).flatMap(okOf),
  ];
  const byFile = new Map(); // one suite per project of the Playwright config may name the same file
  for (const suite of suites) {
    const file = isAbsolute(suite.file) ? suite.file : join(config.rootDir, suite.file);
    const id = relative(root, file).split('\\').join('/');
    byFile.set(id, [...(byFile.get(id) ?? []), ...okOf(suite)]);
  }
  return [...byFile].map(([id, ok]) => ({
    id,
    status: ok.length > 0 && ok.every(Boolean) ? 'pass' : 'fail',
  }));
}

/**
 * The `units` of a step that runs spec files.
 *
 *   specs   globs of the spec files
 *   areas   { name: { entries: [glob], specs: [glob] } }; a spec in no area runs every time
 *   full    globs that select the full run (lockfile, build config, seed data)
 *   ignore  globs that reach no spec (docs, unit tests)
 *   alias   { '@/': 'src/', '@acme/ui': 'packages/ui/src/index.ts' }
 *   cmd     (files) => the command that runs these spec files; an empty list means every spec
 *   report  Playwright's JSON report: a spec that passed on the same inputs is not run again
 */
export function affectedSpecs({ specs, areas = {}, full = [], ignore = [], alias = {}, cmd, report, root = ROOT }) {
  const isSpec = anyOf(specs);
  const isFull = anyOf(full);
  const isIgnored = anyOf(ignore);

  const select = ({ paths }) => {
    const fullRun = (why) => ({ mode: 'full', units: [], why: `every spec: ${why}` });
    const relevant = paths.filter((p) => !isIgnored(p));
    if (relevant.length === 0) return { mode: 'affected', units: [], why: 'no path reaches a spec' };
    const wide = relevant.filter(isFull);
    if (wide.length) return fullRun(`${shown(wide)} changed`);

    const files = projectFiles(root);
    const known = new Set(files);
    const closure = importGraph(root, files, alias);
    const specFiles = files.filter(isSpec);
    const reach = [];
    const mapped = new Set();
    for (const [name, area] of Object.entries(areas)) {
      const entries = files.filter(anyOf(area.entries));
      const own = specFiles.filter(anyOf(area.specs));
      if (!entries.length || !own.length)
        return fullRun(`area ${name} matches no ${entries.length ? 'spec' : 'entry'} file`);
      own.forEach((s) => mapped.add(s));
      reach.push({ files: closure(entries), specs: own });
    }
    for (const spec of specFiles) reach.push({ files: closure([spec]), specs: [spec] });

    const inputs = new Map(specFiles.filter((s) => !mapped.has(s)).map((s) => [s, new Set(relevant)]));
    const unplaced = [];
    for (const path of relevant) {
      if (!known.has(path) && isSpec(path)) continue; // a deleted spec: nothing to run
      const hits = reach.filter((r) => r.files.has(path));
      if (hits.length === 0) unplaced.push(path);
      for (const spec of hits.flatMap((h) => h.specs)) {
        if (!inputs.has(spec)) inputs.set(spec, new Set());
        inputs.get(spec).add(path);
      }
    }
    if (unplaced.length) return fullRun(`no area reaches ${shown(unplaced)}`);
    return {
      mode: 'affected',
      units: [...inputs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, from]) => ({ id, inputs: [...from] })),
      why: `${inputs.size} of ${specFiles.length} specs`,
    };
  };

  const clear = report ? `rm -f '${report}' && ` : ''; // never read an earlier run's report
  return {
    select,
    cmd: (units) => clear + cmd(units.map((u) => u.id)),
    ...(report
      ? {
          results: ({ sel }) =>
            playwrightResults(report, root).filter((r) => sel.units.some((u) => u.id === r.id)),
        }
      : {}),
  };
}
