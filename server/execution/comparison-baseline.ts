import { inArray } from 'drizzle-orm';
import { testPlanExecutions, type ComparisonRun } from '@shared/schema';
import type { ComparisonBaselineReuse } from '@shared/comparison';
import type { TenantTx } from '../platform/middleware/tenancy';
import { readExecutionSnapshot } from './execution-snapshot';

/**
 * Whether the baseline of a comparison is a run it reused (TD-047): a run that was first the
 * baseline side of another comparison. The run carries the comparison it was started for, so
 * nothing else is stored.
 */

/** The reuse a comparison reports, or null when it ran its own baseline. */
export function baselineReuseOf(
  comparison: Pick<ComparisonRun, 'id'>,
  baseline:
    { completedAt: Date | string | null; configurationSnapshot: unknown } | null | undefined,
): ComparisonBaselineReuse | null {
  if (!baseline) return null;
  const ref = readExecutionSnapshot(baseline.configurationSnapshot)?.comparison;
  if (!ref || ref.id === comparison.id) return null;
  return {
    reused: true,
    endedAt: baseline.completedAt ? new Date(baseline.completedAt).toISOString() : null,
    fromComparisonId: ref.id,
  };
}

/** The reuse of each of these comparisons, by comparison id; the ones that ran their own are absent. */
export async function loadBaselineReuse(
  tx: TenantTx,
  comparisons: Pick<ComparisonRun, 'id' | 'baselineExecutionId'>[],
): Promise<Map<string, ComparisonBaselineReuse>> {
  const ids = [
    ...new Set(
      comparisons.map((row) => row.baselineExecutionId).filter((id): id is string => !!id),
    ),
  ];
  const reuse = new Map<string, ComparisonBaselineReuse>();
  if (ids.length === 0) return reuse;
  const runs = await tx
    .select({
      id: testPlanExecutions.id,
      completedAt: testPlanExecutions.completedAt,
      configurationSnapshot: testPlanExecutions.configurationSnapshot,
    })
    .from(testPlanExecutions)
    .where(inArray(testPlanExecutions.id, ids));
  for (const comparison of comparisons) {
    const found = baselineReuseOf(
      comparison,
      runs.find((run) => run.id === comparison.baselineExecutionId),
    );
    if (found) reuse.set(comparison.id, found);
  }
  return reuse;
}
