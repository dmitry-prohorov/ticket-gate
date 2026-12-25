import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { VERIFIED_STATUSES } from './digest.mjs';
import { ROOT } from './root.mjs';
import { HISTORY_REL, readHistory } from './tree.mjs';

export const LEDGER_REL = '.turbo/ticket-verify-steps.jsonl';

export const LEDGER = join(ROOT, LEDGER_REL);

export const LEDGER_MAX = 200;

// One line per unit per run for any units step that declares `units.results`.
export const UNIT_LEDGER = join(ROOT, '.turbo', 'ticket-verify-units.jsonl');

export const UNIT_LEDGER_MAX = 2000;

export const HISTORY = join(ROOT, HISTORY_REL);

export const HISTORY_MAX = 50;

/** { treeHash, ranAt } (exactly these keys) of a green receipt, else null. */
export function historyEntry(receipt) {
  if (receipt?.ok !== true) return null;
  // prettier-ignore
  if (!(receipt.results ?? []).every((r) => VERIFIED_STATUSES.includes(r.status))) return null;
  if (typeof receipt.treeHash !== 'string') return null;
  return { treeHash: receipt.treeHash, ranAt: receipt.ranAt };
}

const writeLines = (path, entries) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    `${path}.tmp`,
    entries.map((e) => `${JSON.stringify(e)}\n`).join(''),
  );
  renameSync(`${path}.tmp`, path);
};

/** historyEntry(receipt) null: no write. Else keep the newest HISTORY_MAX lines. */
export function appendHistory(historyPath, receipt) {
  const entry = historyEntry(receipt);
  if (!entry) return false;
  const kept = [...readHistory(historyPath), entry].slice(-HISTORY_MAX);
  writeLines(historyPath, kept);
  return true;
}

/** Lines of the step ledger in file order. Missing file -> []; a blank, non-JSON or non-object line is skipped. */
export function readLedger(path = LEDGER) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (raw.trim() === '') continue;
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue; // a corrupt line is skipped, never fatal
    }
    if (line && typeof line === 'object' && !Array.isArray(line))
      out.push(line);
  }
  return out;
}

/** The newest ledger line matching id, cmd and digest. */
export function newestLedgerLine(ledger, { id, cmd, digest }) {
  return ledger.findLast(
    (l) => l.id === id && l.cmd === cmd && l.digest === digest,
  );
}

/**
 * One ledger line per pass or fail result (a timeout is a fail) whose inputs
 * are still what the plan digested: `digestNow(id, cmd)` is the digest of the
 * tree after the steps ran. A pass is never filed under inputs it did not see.
 */
export function ledgerLines(results, { ranAt, digestNow }) {
  return results
    .filter(
      (r) =>
        (r.status === 'pass' || r.status === 'fail') &&
        typeof r.digest === 'string' &&
        digestNow(r.id, r.cmd) === r.digest,
    )
    .map((r) => ({
      id: r.id,
      cmd: r.cmd,
      digest: r.digest,
      status: r.status,
      ranAt,
      summary: r.summary,
      ms: r.ms,
    }));
}

/** Append `lines` to the ledger at `path`, keeping the newest LEDGER_MAX. */
export function appendLedger(path, lines) {
  writeLines(path, [...readLedger(path), ...lines].slice(-LEDGER_MAX));
}

/** Append `lines` to the unit ledger at `path`, keeping the newest UNIT_LEDGER_MAX. */
export function appendUnitLedger(path, lines) {
  writeLines(path, [...readLedger(path), ...lines].slice(-UNIT_LEDGER_MAX));
}
