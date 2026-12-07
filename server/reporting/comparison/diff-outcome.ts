import type { ComparisonDifference } from '@shared/comparison';
import type { DifferenceStep } from '@shared/comparison';
import { pairSteps, type ComparedStep } from './steps';

/**
 * Steps whose outcome differs: passed on one side and failed on the other, or run on one side
 * only (a test that stopped earlier, or a step the other side never reached).
 *
 * A step that passed inside an `if` branch on one side and is absent on the other is informative:
 * the condition went the other way there (a "wait while it is still loading" guard on a slower
 * page), which is a difference in timing, not in what the page does. What the branch guards is
 * still compared by the steps after it.
 *
 * So is a data line (a fixture applied, its teardown, the cleanup) that passed on one side only:
 * whether it is there depends on what the run found in the database, not on the page (TD-035).
 * A failed one stays blocking: data left behind is worth a look.
 */
/** What an outcome difference says about its step: which one it is and how it was paired (TD-035). */
export function differenceStep(
  step: ComparedStep,
  onlyIn: 'baseline' | 'candidate' | null,
): DifferenceStep {
  return {
    key: step.key,
    name: step.name,
    type: step.type ?? null,
    stepIndex: step.stepIndex ?? null,
    logIndex: step.index,
    ...(onlyIn ? { onlyIn } : {}),
  };
}

/**
 * The keys of the steps that found no partner on the other side, for the log of the comparison
 * (TD-035): with them the cause of a "passed vs null" is read from the log, not guessed.
 */
export function unpairedSteps(
  baseline: ComparedStep[],
  candidate: ComparedStep[],
): { baseline: DifferenceStep[]; candidate: DifferenceStep[] } {
  const out = { baseline: [] as DifferenceStep[], candidate: [] as DifferenceStep[] };
  for (const pair of pairSteps(baseline, candidate)) {
    if (pair.baseline && !pair.candidate)
      out.baseline.push(differenceStep(pair.baseline, 'baseline'));
    if (pair.candidate && !pair.baseline)
      out.candidate.push(differenceStep(pair.candidate, 'candidate'));
  }
  return out;
}

export function diffOutcome(
  baseline: ComparedStep[],
  candidate: ComparedStep[],
): ComparisonDifference[] {
  const differences: ComparisonDifference[] = [];
  for (const pair of pairSteps(baseline, candidate)) {
    const left = pair.baseline?.status ?? null;
    const right = pair.candidate?.status ?? null;
    if (left === right) continue;
    const step = (pair.baseline ?? pair.candidate)!;
    const branchTakenOnOneSide =
      (pair.baseline === null || pair.candidate === null) &&
      step.status === 'passed' &&
      (step.inBranch === true || step.bookkeeping === true);
    differences.push({
      stepId: step.stepId,
      stepIndex: step.index,
      checkpoint: null,
      kind: 'outcome',
      path: 'status',
      baseline: left,
      candidate: right,
      severity: branchTakenOnOneSide ? 'informative' : 'blocking',
      step: differenceStep(
        step,
        pair.baseline === null ? 'candidate' : pair.candidate === null ? 'baseline' : null,
      ),
    });
  }
  return differences;
}
