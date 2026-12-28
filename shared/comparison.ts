/**
 * Run comparison: one frozen plan run on two environments and compared step by step
 * (docs/superpowers/specs/2026-11-12-run-comparison-design.md).
 *
 * The shared contract: what a comparison is called, the verdicts it reaches, what a checkpoint
 * step captures, the difference the engine reports and the policy it applies. Server and client
 * read the same words from here.
 */
import { z } from 'zod';
import type { DownloadType } from './downloads';

export const COMPARISON_STATUSES = [
  'queued',
  'running',
  'comparing',
  'completed',
  'error',
  'cancelled',
] as const;
export type ComparisonStatus = (typeof COMPARISON_STATUSES)[number];

/** Statuses a comparison does not leave. */
export const TERMINAL_COMPARISON_STATUSES: readonly ComparisonStatus[] = [
  'completed',
  'error',
  'cancelled',
];

export function isTerminalComparisonStatus(status: string): boolean {
  return (TERMINAL_COMPARISON_STATUSES as readonly string[]).includes(status);
}

export const COMPARISON_MODES = ['sequential', 'parallel'] as const;
export type ComparisonMode = (typeof COMPARISON_MODES)[number];

export const COMPARISON_ROLES = ['baseline', 'candidate'] as const;
export type ComparisonRole = (typeof COMPARISON_ROLES)[number];

/** The overall verdict, in order of precedence: the first that applies wins. */
export const COMPARISON_VERDICTS = [
  'regressions',
  'inconclusive',
  'parity_with_accepted',
  'parity',
] as const;
export type ComparisonVerdict = (typeof COMPARISON_VERDICTS)[number];

export const COMPARISON_RESULT_VERDICTS = [
  'identical',
  'equivalent',
  'different',
  'outcome_mismatch',
  'both_failed',
  'not_comparable',
] as const;
export type ComparisonResultVerdict = (typeof COMPARISON_RESULT_VERDICTS)[number];

export const COMPARISON_REVIEW_STATUSES = ['open', 'accepted', 'defect'] as const;
export type ComparisonReviewStatus = (typeof COMPARISON_REVIEW_STATUSES)[number];

export const CHECKPOINT_KINDS = ['text', 'table', 'chart', 'network', 'download'] as const;
export type CheckpointKind = (typeof CHECKPOINT_KINDS)[number];

export const DIFFERENCE_KINDS = [
  'outcome',
  'text',
  'table',
  'chart',
  'network',
  'download',
  'visual',
  'performance',
] as const;
export type DifferenceKind = (typeof DIFFERENCE_KINDS)[number];

/** The most a single checkpoint keeps, as canonical JSON; beyond it the data is cut and marked. */
export const MAX_CHECKPOINT_BYTES = 64 * 1024;
/** The most checkpoint data one test keeps across all its steps. */
export const MAX_CHECKPOINT_BYTES_PER_TEST = 1024 * 1024;
/** The most rows a table checkpoint reads. */
export const MAX_TABLE_ROWS = 500;
/** The most requests a network checkpoint keeps. */
export const MAX_NETWORK_ENTRIES = 500;
/**
 * The most a download checkpoint keeps: an exported workbook or report holds more than a table
 * on screen, and is still well within MAX_CHECKPOINT_BYTES_PER_TEST.
 */
export const MAX_DOWNLOAD_CHECKPOINT_BYTES = 256 * 1024;
/** The most texts a text checkpoint keeps when its target matches many elements. */
export const MAX_TEXT_MATCHES = 200;
/** The most differences kept on one test's result; the rest are counted, not stored. */
export const MAX_DIFFERENCES_PER_TEST = 200;

/** What a checkpoint step captured, stored on the step result. */
export interface CheckpointCapture {
  /** Unique within the test, chosen by the author: the same name pairs the two sides. */
  name: string;
  kind: CheckpointKind;
  /** Normalised and bounded by MAX_CHECKPOINT_BYTES. For text: `{ texts: string[] }`. */
  data: unknown;
  /** sha-256 of the canonical JSON of `data`. */
  hash: string;
  truncated?: boolean;
}

/** The data of a text checkpoint: the inner text of every element the target matched. */
export interface TextCheckpointData {
  texts: string[];
}

/** The data of a table checkpoint: the cell texts of every row, header rows included. */
export interface TableCheckpointData {
  rows: string[][];
}

/**
 * The data of a chart checkpoint, the one shape every adapter returns
 * (server/web/checkpoints/chart-adapters.ts). `x` is a category or a number; `y` a number or null.
 */
export interface ChartCheckpointData {
  series: { name: string; type: string; points: [string | number, number | null][] }[];
  axes: { name: string; min: number | null; max: number | null }[];
  lines: { axis: string; value: number; label: string }[];
}

/**
 * One finished request of a network checkpoint. Bodies are never kept, only their sha-256. The
 * response hash is taken for fetch and XHR answers; the engine compares it only when the policy's
 * `network.compareResponseHash` asks, so the choice can be made after both runs.
 */
export interface NetworkCheckpointEntry {
  method: string;
  path: string;
  /** Sorted `key=value` pairs of the query string. */
  query: string[];
  requestBodyHash: string | null;
  status: number;
  responseBodyHash?: string;
}

/** The data of a network checkpoint: the requests since the previous one that match, sorted. */
export interface NetworkCheckpointData {
  entries: NetworkCheckpointEntry[];
}

/** One worksheet of a downloaded workbook (or the rows of a CSV), as displayed. */
export interface DownloadCheckpointSheet {
  name: string;
  /** Set when the sheet is hidden in the workbook. */
  hidden?: boolean;
  /** The used range, from the first to the last cell with a value, e.g. `A1:F20`; '' when empty. */
  range: string;
  /** The displayed text of each cell of the used range, row by row (cut at the step's rows/cols). */
  rows: string[][];
  /** The merged ranges, sorted, e.g. `A1:C1`. */
  merges: string[];
}

/**
 * The data of a download checkpoint: the file a click downloaded, read into what can be compared.
 * `size` is shown, never compared: two libraries write the same content in different bytes.
 */
export interface DownloadCheckpointData {
  /** The suggested file name, its volatile parts masked. */
  fileName: string;
  /** What the content is read as (shared/downloads.ts). */
  type: DownloadType;
  /** The extension of the suggested name, lower case, without the dot. */
  extension: string;
  size: number;
  /** A workbook's sheets in order; a CSV's rows as one sheet named ''. */
  sheets?: DownloadCheckpointSheet[];
  /** A PDF's page count, and the lines of text of each page, whitespace collapsed. */
  pageCount?: number;
  pages?: string[][];
  /** Any other file: sha-256 of its bytes (or of its masked text). */
  sha256?: string;
}

export interface ComparisonDifference {
  /** The test's own step id; null for a difference of the whole test. */
  stepId: string | null;
  /** The step's position in the result, -1 for the whole test. */
  stepIndex: number;
  checkpoint: string | null;
  kind: DifferenceKind;
  /** Where inside the data, for example `texts[3]` or `series[1].points[14][1]`. */
  path: string;
  baseline: unknown;
  candidate: unknown;
  severity: 'blocking' | 'informative';
  /** Set when a recorded known difference covers this one. */
  knownDifferenceId?: string;
  /**
   * The step an `outcome` difference is about, as the two logs were paired (TD-035). Without it a
   * step that ran on one side only was reported as "whole test", and nobody could tell which step of
   * the test had no partner without reading both raw logs.
   */
  step?: DifferenceStep;
}

/** Which step of the test a difference is about, and how it was paired. */
export interface DifferenceStep {
  /** The pairing key (`/stepId@n`, `#s<definition index>@n` or `#<position>@n`). */
  key: string;
  name: string;
  /** The step's action type (`click`, `navigation`, …), when the log says. */
  type: string | null;
  /** Its place in the test's definition (0-based), when the runner recorded it. */
  stepIndex: number | null;
  /** Its place in the side's log (0-based). */
  logIndex: number;
  /** Set when the step is in one side's log only. */
  onlyIn?: 'baseline' | 'candidate';
}

const ReplaceRuleSchema = z.object({
  pattern: z.string().min(1).max(500),
  with: z.string().max(500).default(''),
});

/** Tolerances and switches the engine applies. Every field has a default. */
export const ComparisonPolicySchema = z.object({
  text: z
    .object({
      collapseWhitespace: z.boolean().default(true),
      ignoreCase: z.boolean().default(false),
      replace: z.array(ReplaceRuleSchema).max(50).default([]),
    })
    .prefault({}),
  numeric: z
    .object({
      absTolerance: z.number().min(0).default(0),
      relTolerance: z.number().min(0).max(1).default(0),
    })
    .prefault({}),
  network: z
    .object({
      include: z.array(z.string().min(1).max(500)).max(50).default(['**/api/**']),
      ignoreQueryParams: z.array(z.string().min(1).max(200)).max(50).default([]),
      compareResponseHash: z.boolean().default(false),
      /**
       * How a call made a different number of times weighs. Two front ends of one page may batch
       * or repeat reads differently while showing the same data: 'informative' still reports it.
       */
      counts: z.enum(['informative', 'blocking']).default('blocking'),
      /**
       * Call keys ('METHOD /path*', `*` for any characters) whose count may differ by timing: a
       * '.count' difference of such a call is informative when both sides made it at least once.
       * 0 against N still blocks.
       */
      unstableCounts: z.array(z.string().min(1).max(500)).max(50).default([]),
    })
    .prefault({}),
  visual: z
    .object({
      mode: z.enum(['off', 'informative', 'blocking']).default('informative'),
      threshold: z.number().min(0).max(1).default(0.01),
      /**
       * Screenshot areas left out of the comparison, in screenshot pixels: parts of the page that
       * differ by design between the two sides, such as a clock or a title naming the build.
       */
      ignoreRegions: z
        .array(
          z.object({
            x: z.number().int().min(0),
            y: z.number().int().min(0),
            width: z.number().int().min(1),
            height: z.number().int().min(1),
          }),
        )
        .max(20)
        .default([]),
    })
    .prefault({}),
  performance: z
    .object({
      mode: z.enum(['off', 'informative', 'blocking']).default('informative'),
      maxSlowdownPct: z.number().min(0).max(10_000).default(20),
    })
    .prefault({}),
});
export type ComparisonPolicy = z.infer<typeof ComparisonPolicySchema>;

/** The policy with every default filled in; an unreadable stored policy reads as the default. */
export function comparisonPolicyOf(value: unknown): ComparisonPolicy {
  const parsed = ComparisonPolicySchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : ComparisonPolicySchema.parse({});
}

/** The longest wait between the baseline's end and the candidate's start: two hours. */
export const MAX_CANDIDATE_DELAY_SECONDS = 7200;

/** The longest address a comparison side takes. */
export const MAX_COMPARISON_URL_LENGTH = 2048;

/**
 * An address a comparison side runs against: http or https, without credentials. Kept without
 * its trailing `/`, so `https://a/app/` and `https://a/app` are the same side.
 */
export const ComparisonUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_COMPARISON_URL_LENGTH)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, 'Enter an http or https address without a user name or password.')
  .transform(normalizeComparisonUrl);

/** An address as a comparison keeps it: trimmed, without trailing slashes. */
export function normalizeComparisonUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/**
 * What a request to start a comparison carries. Each side names an environment, an address, or
 * both; a candidate without an environment runs with the baseline's. The sides must differ.
 */
export const CreateComparisonSchema = z
  .object({
    baselineEnvironmentId: z.number().int().positive().nullable().optional(),
    candidateEnvironmentId: z.number().int().positive().nullable().optional(),
    baselineUrl: ComparisonUrlSchema.nullable().optional(),
    candidateUrl: ComparisonUrlSchema.nullable().optional(),
    /** Where the tests were recorded, when it is neither side: also replaced by each side's URL. */
    recordedUrl: ComparisonUrlSchema.nullable().optional(),
    mode: z.enum(COMPARISON_MODES).default('sequential'),
    /**
     * Sequential mode: how long the candidate waits after the baseline has ended. A system under
     * test that keeps working after a run (background calls, caches warming) would otherwise make
     * the candidate pay for the baseline's load.
     */
    candidateDelaySeconds: z.number().int().min(0).max(MAX_CANDIDATE_DELAY_SECONDS).optional(),
    name: z.string().trim().max(200).optional(),
    policy: ComparisonPolicySchema.optional(),
    /**
     * An ended run that was the baseline side of an earlier comparison, taken as this comparison's
     * baseline instead of running the reference side again (TD-047). Sequential mode only.
     */
    baselineRunId: z.string().trim().min(1).max(100).optional(),
  })
  .refine((body) => !body.baselineRunId || body.mode !== 'parallel', {
    message: 'A reused baseline run has already ended: it needs the sequential mode.',
    path: ['baselineRunId'],
  })
  .refine((body) => body.mode !== 'parallel' || !body.candidateDelaySeconds, {
    message: 'A delay before the candidate needs the sequential mode.',
    path: ['candidateDelaySeconds'],
  })
  .refine((body) => body.baselineEnvironmentId != null || !!body.baselineUrl, {
    message: 'Choose an environment or enter an address for the baseline.',
    path: ['baselineUrl'],
  })
  .refine((body) => body.candidateEnvironmentId != null || !!body.candidateUrl, {
    message: 'Choose an environment or enter an address for the candidate.',
    path: ['candidateUrl'],
  })
  .refine((body) => !body.recordedUrl || (!!body.baselineUrl && !!body.candidateUrl), {
    message: 'The address used in the tests needs an address on both sides.',
    path: ['recordedUrl'],
  })
  .superRefine((body, ctx) => {
    if (comparisonSidesDiffer(body)) return;
    ctx.addIssue({
      code: 'custom',
      message: 'The two sides must differ: another environment or another address.',
      // Two environments and no address: the field to change is the candidate environment.
      path: [body.baselineUrl || body.candidateUrl ? 'candidateUrl' : 'candidateEnvironmentId'],
    });
  });

/**
 * Whether two sides would run against something different. A candidate without an environment
 * runs with the baseline's, so the environments are compared as the runs will see them.
 */
export function comparisonSidesDiffer(body: {
  baselineEnvironmentId?: number | null;
  candidateEnvironmentId?: number | null;
  baselineUrl?: string | null;
  candidateUrl?: string | null;
}): boolean {
  const baselineEnvironment = body.baselineEnvironmentId ?? null;
  const candidateEnvironment = body.candidateEnvironmentId ?? baselineEnvironment;
  const baselineUrl = body.baselineUrl ? normalizeComparisonUrl(body.baselineUrl) : null;
  const candidateUrl = body.candidateUrl ? normalizeComparisonUrl(body.candidateUrl) : null;
  if (baselineUrl || candidateUrl)
    return baselineUrl !== candidateUrl || baselineEnvironment !== candidateEnvironment;
  return baselineEnvironment !== candidateEnvironment;
}
export type CreateComparisonInput = z.infer<typeof CreateComparisonSchema>;

/**
 * How a comparison names its baseline run wherever it is shown (API, CLI, reports): `reused` is
 * true when the run was first the baseline of another comparison, and then says when it ended and
 * which comparison it first ran for (TD-047).
 */
export interface ComparisonBaselineReuse {
  reused: boolean;
  endedAt: string | null;
  fromComparisonId: string | null;
}

/** How far a known difference reaches: the one test, its project, or the whole organization. */
export const KNOWN_DIFFERENCE_SCOPES = ['test', 'project', 'organization'] as const;
export type KnownDifferenceScope = (typeof KNOWN_DIFFERENCE_SCOPES)[number];

/** A known difference saved from a review: at most this many from one result. */
export const MAX_KNOWN_DIFFERENCES_PER_REVIEW = 50;

const futureDate = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Date.parse(value) > Date.now(), 'The expiry must be in the future.');

export const ReviewComparisonResultSchema = z
  .object({
    status: z.enum(COMPARISON_REVIEW_STATUSES),
    note: z.string().trim().max(2000).optional(),
    /** Accepted differences later comparisons should recognise; the note is the reason. */
    saveAsKnownDifference: z
      .object({
        scope: z.enum(KNOWN_DIFFERENCE_SCOPES).default('test'),
        reference: z.string().trim().max(500).optional(),
        expiresAt: futureDate.optional(),
        /** Positions in the result's differences; by default every blocking one not yet known. */
        differences: z
          .array(z.number().int().min(0))
          .min(1)
          .max(MAX_KNOWN_DIFFERENCES_PER_REVIEW)
          .optional(),
      })
      .optional(),
  })
  .refine((body) => body.status !== 'accepted' || !!body.note, {
    message: 'Accepting a difference needs a reason.',
    path: ['note'],
  })
  .refine((body) => !body.saveAsKnownDifference || body.status === 'accepted', {
    message: 'Only an accepted difference can be saved as known.',
    path: ['saveAsKnownDifference'],
  });
export type ReviewComparisonResultInput = z.infer<typeof ReviewComparisonResultSchema>;

export const CreateKnownDifferenceSchema = z.object({
  /** Null with no test: the whole organization. A test's project is taken from the test. */
  projectId: z.number().int().positive().nullable().optional(),
  uiTestId: z.number().int().positive().nullable().optional(),
  checkpointName: z.string().trim().min(1).max(200).nullable().optional(),
  kind: z.enum(DIFFERENCE_KINDS),
  /** A glob over the difference path, `*` for any characters; null for any path. */
  pathPattern: z.string().trim().min(1).max(500).nullable().optional(),
  reason: z.string().trim().min(1).max(2000),
  reference: z.string().trim().max(500).nullable().optional(),
  expiresAt: futureDate.nullable().optional(),
});
export type CreateKnownDifferenceInput = z.infer<typeof CreateKnownDifferenceSchema>;

export type VerdictCounts = Record<ComparisonResultVerdict, number>;

/** Counts kept on the comparison when it completes. */
export interface ComparisonSummary {
  total: number;
  byVerdict: VerdictCounts;
  /** Parity by module: the module name, or '' for tests that have none. */
  byModule: Array<{ module: string; total: number; byVerdict: VerdictCounts }>;
  /** Differences that were found but not stored because a test had too many. */
  droppedDifferences: number;
}

export function emptyVerdictCounts(): VerdictCounts {
  return Object.fromEntries(COMPARISON_RESULT_VERDICTS.map((v) => [v, 0])) as VerdictCounts;
}

/** What a run says about the comparison it belongs to, kept in its snapshot. */
export interface ExecutionComparisonRef {
  id: string;
  role: ComparisonRole;
  /** The address this side runs against, when the comparison names one (shared/comparison-target.ts). */
  target?: ComparisonTarget;
  /** The policy's `visual.ignoreRegions`, for the wait that settles a step's picture (TD-048). */
  ignoreRegions?: { x: number; y: number; width: number; height: number }[];
}

/**
 * Where one side of a comparison runs: `{{baseUrl}}` is `url`, and every address in
 * `rewriteFrom` found in a test's definition is replaced by `url` before the test runs.
 */
export interface ComparisonTarget {
  url: string;
  rewriteFrom: string[];
  /**
   * Query parameters this side adds over another address of the same origin and path: appended to
   * every address of `base` in a test, whatever its own query (TD-032).
   */
  addQuery?: { base: string; params: string[] };
}

export const ExecutionComparisonRefSchema = z.object({
  id: z.string().min(1),
  role: z.enum(COMPARISON_ROLES),
  ignoreRegions: z
    .array(
      z.object({
        x: z.number().int().min(0),
        y: z.number().int().min(0),
        width: z.number().int().min(1),
        height: z.number().int().min(1),
      }),
    )
    .max(20)
    .optional(),
  target: z
    .object({
      url: z.string().min(1),
      rewriteFrom: z.array(z.string().min(1)),
      addQuery: z
        .object({ base: z.string().min(1), params: z.array(z.string().min(1)).min(1) })
        .optional(),
    })
    .optional(),
});
