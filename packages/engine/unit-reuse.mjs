// Per-unit reuse for any `units` step that declares `units.results`: a unit whose newest ledger
// line is a pass on the same digest is not run again.

/**
 * `sel` is a units Sel; `digestOf(unitId, inputs)` the unit's digest; `ledger` the unit ledger
 * lines. Affected mode only: a full selection is returned unchanged. `digests` holds every unit of
 * the original selection, so the ledger can be written for the units that run.
 */
export function planUnitReuse(sel, { stepId, digestOf, ledger, fresh = false }) {
  const digests = new Map();
  if (sel.mode !== 'affected') return { sel, reused: [], digests };
  for (const u of sel.units) digests.set(u.id, digestOf(u.id, u.inputs ?? []));
  if (fresh) return { sel, reused: [], digests };
  const remaining = [];
  const reused = [];
  for (const u of sel.units) {
    const digest = digests.get(u.id);
    const last = ledger.findLast((l) => l.id === stepId && l.unit === u.id);
    const reuse = last?.status === 'pass' && last.digest === digest;
    if (reuse) reused.push({ id: u.id, digest, reusedFrom: last.ranAt });
    else remaining.push(u);
  }
  if (reused.length === 0) return { sel, reused, digests };
  return {
    sel: {
      ...sel,
      units: remaining,
      why: `${sel.why}; ${reused.length} reused (identical digests)`,
    },
    reused,
    digests,
  };
}

/**
 * One ledger line per `{ id, status: 'pass' | 'fail' }` result whose unit is in `digests` and
 * whose digest is still `digestNow(id)`: a pass is never filed under inputs it did not see.
 */
export function unitLedgerLines(stepId, results, { digests, ranAt, digestNow }) {
  return results
    .filter(
      (r) =>
        (r.status === 'pass' || r.status === 'fail') &&
        digests.has(r.id) &&
        digestNow(r.id) === digests.get(r.id),
    )
    .map((r) => ({
      id: stepId,
      unit: r.id,
      digest: digests.get(r.id),
      status: r.status,
      ranAt,
    }));
}

/**
 * After a units step finished: its `units.results({ sel })` as ledger lines. A throwing
 * `results` (or a malformed answer) logs `ledger: <id> units not recorded (<why>)` and gives [].
 */
export async function recordUnitResults(step, { sel, digests, ranAt, digestNow, log = console.log }) {
  try {
    const got = await step.units.results({ sel });
    if (!Array.isArray(got)) throw new Error('results() did not return an array');
    return unitLedgerLines(step.id, got, { digests, ranAt, digestNow });
  } catch (e) {
    log(`ledger: ${step.id} units not recorded (${e.message})`);
    return [];
  }
}
