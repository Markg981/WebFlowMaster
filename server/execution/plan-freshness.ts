import { asc, eq } from 'drizzle-orm';
import { testPlanSelectedTests, testPlans } from '@shared/schema';
import type { ExecutionProvenance } from '@shared/execution-provenance';
import type { TenantTx } from '../platform/middleware/tenancy';
import { expandPlanTests, type TestReference } from '../authoring/test-suites';
import { freezeMobilePlanDefinitions } from '../mobile/mobile-plan-units';
import { freezeExecutionDatasets } from './execution-datasets';
import { freezeTestDefinitions } from './execution-definitions';
import { buildExecutionProvenance } from './execution-provenance';
import { buildExecutionSnapshot, type SnapshotTestReference } from './execution-snapshot';

/**
 * What a plan would freeze if it were run now, and whether a run frozen earlier still matches it
 * (TD-047: a comparison that reuses an ended baseline run must never run yesterday's tests
 * without saying so).
 *
 * Only reads: nothing is queued. It follows the steps `enqueue` takes to freeze a run
 * (server/execution/execution-orchestrator.ts), without the quotas and the queue.
 */

/** The provenance the plan would have today, or null when the plan is not visible. */
export async function currentPlanProvenance(
  tx: TenantTx,
  organizationId: number,
  planId: string,
): Promise<ExecutionProvenance | null> {
  const [plan] = await tx.select().from(testPlans).where(eq(testPlans.id, planId)).limit(1);
  if (!plan) return null;
  const selected = await tx
    .select({
      testType: testPlanSelectedTests.testType,
      testId: testPlanSelectedTests.testId,
      apiTestId: testPlanSelectedTests.apiTestId,
      mobileTestId: testPlanSelectedTests.mobileTestId,
    })
    .from(testPlanSelectedTests)
    .where(eq(testPlanSelectedTests.testPlanId, plan.id))
    .orderBy(asc(testPlanSelectedTests.id));
  const expanded = await expandPlanTests(tx, plan.id, selected as TestReference[]);
  const snapshot = buildExecutionSnapshot(plan, expanded as SnapshotTestReference[], {});
  const uiIds = snapshot.selectedTests.flatMap((ref) =>
    ref.testType === 'ui' && ref.testId ? [ref.testId] : [],
  );
  snapshot.definitions = await freezeTestDefinitions(
    tx,
    uiIds,
    snapshot.selectedTests.flatMap((ref) =>
      ref.testType === 'api' && ref.apiTestId ? [ref.apiTestId] : [],
    ),
  );
  snapshot.datasets = await freezeExecutionDatasets(
    tx,
    organizationId,
    uiIds,
    snapshot.definitions.ui.map((row) => row.definition),
  );
  snapshot.mobileDefinitions = await freezeMobilePlanDefinitions(
    tx,
    snapshot.selectedTests.flatMap((ref) =>
      ref.testType === 'mobile' && ref.mobileTestId ? [ref.mobileTestId] : [],
    ),
  );
  return buildExecutionProvenance(snapshot);
}

type Fingerprinted = Pick<ExecutionProvenance, 'definitions' | 'datasets'>;

/** The definitions and datasets that identify what runs: the same list means the same tests. */
function identity(provenance: Fingerprinted): string[] {
  return [
    ...provenance.definitions.map(
      (row) =>
        `definition:${row.type}:${row.id}:${row.fingerprint}:${
          (row as { dependencies?: { fingerprint?: string | null } }).dependencies?.fingerprint ??
          ''
        }`,
    ),
    ...provenance.datasets.map((row) => `dataset:${row.testId}:${row.fingerprint}`),
  ].sort();
}

/**
 * A sentence naming what differs between the frozen inputs of a run and today's, or null when
 * they are the same.
 */
export function staleBaselineReason(
  retained: Fingerprinted,
  current: Fingerprinted,
): string | null {
  const before = new Set(identity(retained));
  const now = new Set(identity(current));
  const gone = [...before].filter((item) => !now.has(item));
  const added = [...now].filter((item) => !before.has(item));
  if (gone.length === 0 && added.length === 0) return null;
  const names = (items: string[]) =>
    [...new Set(items.map((item) => item.split(':').slice(0, 3).join(' ')))].slice(0, 5).join(', ');
  return `The baseline run froze tests or datasets that are not the ones the plan would run today (changed or removed: ${names(gone) || 'none'}; new or changed: ${names(added) || 'none'}).`;
}
