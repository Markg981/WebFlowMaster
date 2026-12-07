import { stepListOf } from '@shared/mobile';
import type { CheckpointCapture } from '@shared/comparison';
import { ELSE_ACTION, END_IF_ACTION, IF_ACTION } from '@shared/flow';

/** One step of a stored result, as the comparison reads it. */
export interface ComparedStep {
  /** What pairs it with the other side's step: its id (or position) and which occurrence of it. */
  key: string;
  index: number;
  stepId: string | null;
  name: string;
  status: 'passed' | 'failed';
  screenshot: string | null;
  checkpoint: CheckpointCapture | null;
  /** How long the step took, when the log says (a mobile step does, a web step does not yet). */
  durationMs?: number | null;
  /**
   * The step ran inside an `if` … `endIf` branch (the `endIf` included): a step the other side
   * skipped because its condition went the other way, not a step it failed to reach.
   */
  inBranch?: boolean;
  /** Where the step sits in the test's definition, when the runner recorded it (TD-028). */
  stepIndex?: number | null;
  /** The step's action type as the log has it (TD-035: said in an outcome difference). */
  type?: string | null;
  /**
   * A line the run adds around the test's own steps for its data: a data fixture applied, a
   * fixture's teardown, the test's cleanup. Whether it is there depends on what the run found in
   * the database (a fixture whose check finds the data applies nothing and so has no teardown),
   * not on what the page does (TD-035).
   */
  bookkeeping?: boolean;
}

/** Log types of the lines a run adds for its data, not for the page (fixture-runner, fixture-teardown, cleanup-runner). */
const BOOKKEEPING_TYPES = new Set(['fixture', 'cleanup']);

function isCheckpoint(value: unknown): value is CheckpointCapture {
  const c = value as CheckpointCapture | null;
  return !!c && typeof c === 'object' && typeof c.name === 'string' && typeof c.kind === 'string';
}

/** Whether an `if` step of the log took its branch: the recorded condition, else what its detail says. */
function branchTaken(step: Record<string, unknown>): boolean {
  if (typeof step.condition === 'boolean') return step.condition;
  const detail = typeof step.details === 'string' ? step.details : '';
  return !/\bfalse, skipping them\b/.test(detail);
}

/**
 * The steps of a result's detailed_log, with the reader the report uses (`stepListOf`).
 *
 * A step is keyed by its own id when it has one, its place in the test otherwise, plus how many
 * times that key came before: a step group called twice repeats its ids, and the second call
 * pairs with the second call.
 *
 * The place in the test is the definition index the runner records (`stepIndex`), which does not
 * move when one side skips an `if` branch the other side ran (TD-028: the legacy took the branch of
 * a modal the Angular 22 page never shows, every later step shifted by the branch length and the
 * comparison read "passed vs null"). Logs written before that field fall back to the position
 * among the steps outside a branch.
 */
export function stepsOfLog(detailedLog: string | null | undefined): ComparedStep[] {
  if (!detailedLog) return [];
  let parsed: unknown;
  try {
    parsed = stepListOf(JSON.parse(detailedLog));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Map<string, number>();
  const steps: ComparedStep[] = [];
  // How many `if` branches are open at this point of the log. A false condition jumps past its
  // `endIf` (server/runtime/flow-cursor.ts), so that `if` opens nothing; an `else` is logged only
  // at the end of the branch that ran, and the cursor then jumps past the `endIf`: it closes it.
  let openIfs = 0;
  // Fallback position (no stepIndex): the steps outside a branch count, the steps inside one are
  // keyed by the branch they sit in and their place in it.
  let outside = 0;
  let inside = 0;
  parsed.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return;
    const step = raw as Record<string, unknown>;
    const type = typeof step.type === 'string' ? step.type : null;
    const inBranch = openIfs > 0;
    if (type === IF_ACTION) {
      if (branchTaken(step)) openIfs += 1;
    } else if ((type === END_IF_ACTION || type === ELSE_ACTION) && openIfs > 0) openIfs -= 1;
    // A data line is keyed by its own name and does not count as a position: one more or one less of
    // them on a side must not shift the id-less steps after it (TD-035, gstd F-087: a fixture
    // teardown logged on the baseline only read "passed vs null").
    const bookkeeping = type !== null && BOOKKEEPING_TYPES.has(type);
    const position = bookkeeping ? null : inBranch ? `${outside}.${inside++}` : `${outside++}`;
    if (!inBranch && !bookkeeping) inside = 0;
    const stepId = typeof step.stepId === 'string' && step.stepId ? step.stepId : null;
    const stepIndex =
      typeof step.stepIndex === 'number' && Number.isInteger(step.stepIndex)
        ? step.stepIndex
        : null;
    const calledFrom = typeof step.calledFrom === 'string' ? step.calledFrom : '';
    const base = stepId
      ? `${calledFrom}/${stepId}`
      : stepIndex !== null
        ? `${calledFrom}#s${stepIndex}`
        : bookkeeping
          ? `~${type}:${String(step.name ?? '')}`
          : `#${position}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    steps.push({
      key: `${base}@${occurrence}`,
      index,
      stepId,
      name: String(step.name ?? 'Unnamed step'),
      status: step.status === 'failed' ? 'failed' : 'passed',
      screenshot: typeof step.screenshot === 'string' && step.screenshot ? step.screenshot : null,
      checkpoint: isCheckpoint(step.checkpoint) ? step.checkpoint : null,
      durationMs:
        typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)
          ? step.durationMs
          : null,
      inBranch,
      stepIndex,
      type,
      ...(bookkeeping ? { bookkeeping: true } : {}),
    });
  });
  return steps;
}

/** The two sides' steps paired by key, in baseline order then the candidate's extra ones. */
export function pairSteps(
  baseline: ComparedStep[],
  candidate: ComparedStep[],
): Array<{ baseline: ComparedStep | null; candidate: ComparedStep | null }> {
  const byKey = new Map(candidate.map((step) => [step.key, step]));
  const pairs: Array<{ baseline: ComparedStep | null; candidate: ComparedStep | null }> =
    baseline.map((step) => ({ baseline: step, candidate: byKey.get(step.key) ?? null }));
  const paired = new Set(baseline.map((step) => step.key));
  for (const step of candidate)
    if (!paired.has(step.key)) pairs.push({ baseline: null, candidate: step });
  return pairs;
}
