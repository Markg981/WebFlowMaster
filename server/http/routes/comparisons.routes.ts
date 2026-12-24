import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { and, asc, count, desc, eq, getTableColumns, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AUDIT_ACTIONS,
  apiTests,
  comparisonKnownDifferences,
  comparisonResults,
  comparisonRuns,
  projects,
  reportTestCaseResults,
  testPlanExecutions,
  testPlans,
  tests,
  type ComparisonKnownDifference,
  type ComparisonResult,
  type ComparisonRun,
} from '@shared/schema';
import {
  COMPARISON_RESULT_VERDICTS,
  COMPARISON_REVIEW_STATUSES,
  COMPARISON_STATUSES,
  CreateComparisonSchema,
  CreateKnownDifferenceSchema,
  MAX_KNOWN_DIFFERENCES_PER_REVIEW,
  ReviewComparisonResultSchema,
  type ComparisonBaselineReuse,
  type ComparisonDifference,
} from '@shared/comparison';
import { baselineReuseOf, loadBaselineReuse } from '../../execution/comparison-baseline';
import { asyncRouter } from '../../platform/middleware/async-router';
import { withTenantTransaction, type TenantTx } from '../../platform/middleware/tenancy';
import logger from '../../platform/logger';
import { auditActor, recordAudit } from '../../tenancy/audit';
import { runArtifactAccess, type RunArtifactAccess } from '../../tenancy/artifact-access';
import { publicExecution } from '../../execution/execution-provenance';
import { ComparisonError } from '../../execution/comparison-orchestrator';
import { comparisonOrchestrator } from '../../integrations/comparisons';
import { stepsOfLog, type ComparedStep } from '../../reporting/comparison/steps';
import {
  COMPARISON_EXPORT_FORMATS,
  isComparisonExportFormat,
} from '../../reporting/comparison/comparison-report-model';
import { exportComparison } from '../../reporting/comparison/comparison-export';
import { ReportExportError, sendExport } from '../../reporting/report-export';
import { flattenZodError } from '../zod-error';
import { sessionRateLimit } from '../middleware/rate-limits';
import { requireRole } from '../middleware/require-role';
import { evidencePrincipalOf } from '../middleware/require-scope';
import { artifactUrl } from './artifacts.routes';

/**
 * Run comparisons: one plan run on two environments and the two runs compared
 * (docs/superpowers/specs/2026-11-12-run-comparison-design.md).
 *
 * Reading is a viewer's right, as reading a run report is; starting and cancelling are an
 * editor's. Row-level security decides which comparisons a caller finds; a test of a restricted
 * project the caller is not on keeps its verdict but not its differences or steps, as in the run
 * report (resultForViewer).
 */

const router = asyncRouter();

// Every route reads the database on each call: bounded per user, like every session route.
const comparisonsLimit = sessionRateLimit();

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const page = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};
const listQuery = z.object({
  planId: z.string().min(1).max(200).optional(),
  status: z.enum(COMPARISON_STATUSES).optional(),
  ...page,
});
const resultsQuery = z.object({
  verdict: z.enum(COMPARISON_RESULT_VERDICTS).optional(),
  module: z.string().max(200).optional(),
  reviewStatus: z.enum(COMPARISON_REVIEW_STATUSES).optional(),
  ...page,
});

/** The comparison as the client sees it; the idempotency key is the caller's, not shown. */
function view(
  row: ComparisonRun,
  planName?: string | null,
  reuse?: ComparisonBaselineReuse | null,
) {
  return {
    id: row.id,
    planId: row.testPlanId,
    planName: planName ?? null,
    name: row.name,
    mode: row.mode,
    status: row.status,
    verdict: row.verdict,
    summary: row.summary,
    policy: row.policy,
    baseline: {
      environmentId: row.baselineEnvironmentId,
      environmentName: row.baselineEnvironmentName,
      url: row.baselineUrl,
      executionId: row.baselineExecutionId,
      // Only for a reused baseline run (TD-047): the default comparison reads as it always did.
      ...(reuse ?? {}),
    },
    candidate: {
      environmentId: row.candidateEnvironmentId,
      environmentName: row.candidateEnvironmentName,
      url: row.candidateUrl,
      executionId: row.candidateExecutionId,
    },
    recordedUrl: row.recordedUrl,
    candidateDelaySeconds: row.candidateDelaySeconds,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    requestedByUserId: row.requestedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
  };
}

function notFound(res: Response) {
  return res.status(404).json({ error: 'Comparison not found.', code: 'comparison_not_found' });
}

function invalid(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: 'Invalid request', details: flattenZodError(error) });
}

async function readComparison(tx: TenantTx, id: string) {
  const [row] = await tx
    .select({ comparison: comparisonRuns, planName: testPlans.name })
    .from(comparisonRuns)
    .leftJoin(testPlans, eq(testPlans.id, comparisonRuns.testPlanId))
    .where(eq(comparisonRuns.id, id))
    .limit(1);
  return row ?? null;
}

/** The caller's access to the files of each side's run; null for a side that has no run yet. */
async function accessOf(tx: TenantTx, req: Request, comparison: ComparisonRun) {
  const principal = evidencePrincipalOf(req);
  const side = (executionId: string | null) =>
    executionId
      ? runArtifactAccess(tx, {
          organizationId: comparison.organizationId,
          executionId,
          principal,
        })
      : Promise.resolve(null);
  return {
    baseline: await side(comparison.baselineExecutionId),
    candidate: await side(comparison.candidateExecutionId),
  };
}

/** A step of one side with its screenshot as a link the caller may open, or null. */
function stepView(step: ComparedStep, executionId: string, access: RunArtifactAccess) {
  return {
    key: step.key,
    index: step.index,
    stepId: step.stepId,
    name: step.name,
    status: step.status,
    screenshot: artifactUrl(executionId, step.screenshot, access.linkable),
    checkpoint: step.checkpoint,
  };
}

/** A visual difference names stored screenshots: they become links, or null when withheld. */
function differenceView(
  difference: ComparisonDifference,
  links: {
    baseline: (stored: string) => string | null;
    candidate: (stored: string) => string | null;
  },
): ComparisonDifference {
  if (difference.kind !== 'visual') return difference;
  const linked = (value: unknown, link: (stored: string) => string | null) => {
    const record = value as { screenshot?: unknown } | null;
    if (!record || typeof record.screenshot !== 'string') return value;
    return { ...record, screenshot: link(record.screenshot) };
  };
  return {
    ...difference,
    baseline: linked(difference.baseline, links.baseline),
    candidate: linked(difference.candidate, links.candidate),
  };
}

// The list leaves the differences out: they are read one test at a time.
const { differences: _differences, ...listColumns } = getTableColumns(comparisonResults);

function resultView(row: Omit<ComparisonResult, 'differences'>, differenceCount: number) {
  return {
    id: row.id,
    pairKey: row.pairKey,
    testType: row.testType,
    uiTestId: row.uiTestId,
    apiTestId: row.apiTestId,
    testName: row.testName,
    browser: row.browser,
    module: row.module,
    component: row.component,
    priority: row.priority,
    severity: row.severity,
    verdict: row.verdict,
    differenceCount,
    baselineResultId: row.baselineResultId,
    candidateResultId: row.candidateResultId,
    baselineDurationMs: row.baselineDurationMs,
    candidateDurationMs: row.candidateDurationMs,
    reviewStatus: row.reviewStatus,
    reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt,
    reviewNote: row.reviewNote,
  };
}

// POST /api/test-plans/:planId/comparisons { baselineEnvironmentId?, candidateEnvironmentId?, baselineUrl?, candidateUrl?, recordedUrl?, mode?, name?, policy? }
router.post(
  '/api/test-plans/:planId/comparisons',
  comparisonsLimit,
  requireRole('editor'),
  async (req, res) => {
    if (!req.isAuthenticated() || !req.user) return res.status(401).json({ error: 'Unauthorized' });
    const parsed = CreateComparisonSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    // A pipeline that retries after a timeout sends the same key and gets the same comparison.
    const idempotencyKey = req.get('Idempotency-Key')?.trim() || null;
    if (idempotencyKey && idempotencyKey.length > 255)
      return res.status(400).json({ error: 'Idempotency-Key must be at most 255 characters.' });

    const input = parsed.data;
    try {
      const { comparison, created } = await comparisonOrchestrator.create({
        planId: req.params.planId,
        requestedByUserId: req.user.id,
        input,
        idempotencyKey,
        onCreated: (tx, row) =>
          recordAudit(tx, {
            action: AUDIT_ACTIONS.COMPARISON_CREATED,
            actor: auditActor(req),
            targetType: 'comparison',
            targetId: row.id,
            metadata: {
              planId: row.testPlanId,
              baselineEnvironmentId: input.baselineEnvironmentId ?? null,
              candidateEnvironmentId: input.candidateEnvironmentId ?? null,
              baselineUrl: input.baselineUrl ?? null,
              candidateUrl: input.candidateUrl ?? null,
              mode: input.mode,
            },
          }),
      });
      res.status(202).json({ id: comparison.id, status: comparison.status, created });
    } catch (error) {
      if (error instanceof ComparisonError)
        return res.status(error.status).json({ error: error.message, code: error.code });
      // Refused before anything ran (a full queue, a suspended subscription): the caller is told.
      const status = (error as { status?: unknown } | null)?.status;
      if (typeof status === 'number' && status >= 400 && status < 500)
        return res.status(status).json({ error: (error as Error).message });
      logger.error({ message: 'Failed to start a comparison', error: String(error) });
      res.status(500).json({ error: 'Failed to start the comparison.' });
    }
  },
);

// GET /api/comparisons?planId=&status=&page=&pageSize=
router.get('/api/comparisons', comparisonsLimit, requireRole('viewer'), async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
  const parsed = listQuery.safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  const query = parsed.data;
  const conditions: SQL[] = [];
  if (query.planId) conditions.push(eq(comparisonRuns.testPlanId, query.planId));
  if (query.status) conditions.push(eq(comparisonRuns.status, query.status));
  const where = conditions.length ? and(...conditions) : undefined;
  const { rows, total, reuse } = await withTenantTransaction(async (tx) => {
    const found = await tx
      .select({ comparison: comparisonRuns, planName: testPlans.name })
      .from(comparisonRuns)
      .leftJoin(testPlans, eq(testPlans.id, comparisonRuns.testPlanId))
      .where(where)
      .orderBy(desc(comparisonRuns.createdAt), desc(comparisonRuns.id))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    const [{ value }] = await tx.select({ value: count() }).from(comparisonRuns).where(where);
    const reuse = await loadBaselineReuse(
      tx,
      found.map((r) => r.comparison),
    );
    return { rows: found, total: value, reuse };
  });
  res.json({
    rows: rows.map((r) => view(r.comparison, r.planName, reuse.get(r.comparison.id))),
    total,
    page: query.page,
    pageSize: query.pageSize,
  });
});

// GET /api/comparisons/:id — the comparison and the two runs.
router.get('/api/comparisons/:id', comparisonsLimit, requireRole('viewer'), async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
  if (!ID_PATTERN.test(req.params.id)) return notFound(res);
  const found = await withTenantTransaction(async (tx) => {
    const row = await readComparison(tx, req.params.id);
    if (!row) return null;
    const ids = [row.comparison.baselineExecutionId, row.comparison.candidateExecutionId].filter(
      (id): id is string => Boolean(id),
    );
    const runs = ids.length
      ? await tx.select().from(testPlanExecutions).where(inArray(testPlanExecutions.id, ids))
      : [];
    return { ...row, runs };
  });
  if (!found) return notFound(res);
  const run = (id: string | null) => {
    const execution = id ? found.runs.find((r) => r.id === id) : undefined;
    return execution ? publicExecution(execution) : null;
  };
  res.json({
    ...view(
      found.comparison,
      found.planName,
      baselineReuseOf(
        found.comparison,
        found.runs.find((r) => r.id === found.comparison.baselineExecutionId),
      ),
    ),
    baselineRun: run(found.comparison.baselineExecutionId),
    candidateRun: run(found.comparison.candidateExecutionId),
  });
});

// GET /api/comparisons/:id/results?verdict=&module=&reviewStatus=&page=&pageSize=
router.get(
  '/api/comparisons/:id/results',
  comparisonsLimit,
  requireRole('viewer'),
  async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
    if (!ID_PATTERN.test(req.params.id)) return notFound(res);
    const parsed = resultsQuery.safeParse(req.query);
    if (!parsed.success) return invalid(res, parsed.error);
    const query = parsed.data;
    const found = await withTenantTransaction(async (tx) => {
      const row = await readComparison(tx, req.params.id);
      if (!row) return null;
      const conditions: SQL[] = [eq(comparisonResults.comparisonRunId, req.params.id)];
      if (query.verdict) conditions.push(eq(comparisonResults.verdict, query.verdict));
      // '' is how the summary names tests without a module.
      if (query.module !== undefined)
        conditions.push(
          query.module === ''
            ? sql`coalesce(${comparisonResults.module}, '') = ''`
            : eq(comparisonResults.module, query.module),
        );
      if (query.reviewStatus)
        conditions.push(eq(comparisonResults.reviewStatus, query.reviewStatus));
      const where = and(...conditions);
      const rows = await tx
        .select({
          ...listColumns,
          differenceCount: sql<number>`jsonb_array_length(${comparisonResults.differences})`,
        })
        .from(comparisonResults)
        .where(where)
        .orderBy(
          asc(comparisonResults.module),
          asc(comparisonResults.testName),
          asc(comparisonResults.id),
        )
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize);
      const [{ value }] = await tx.select({ value: count() }).from(comparisonResults).where(where);
      return { rows, total: value };
    });
    if (!found) return notFound(res);
    res.json({
      rows: found.rows.map(({ differenceCount, ...result }) =>
        resultView(result, Number(differenceCount)),
      ),
      total: found.total,
      page: query.page,
      pageSize: query.pageSize,
    });
  },
);

// GET /api/comparisons/:id/results/:resultId — the differences and the steps of both sides.
router.get(
  '/api/comparisons/:id/results/:resultId',
  comparisonsLimit,
  requireRole('viewer'),
  async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
    const { id, resultId } = req.params;
    if (!ID_PATTERN.test(id) || !ID_PATTERN.test(resultId)) return notFound(res);
    const found = await withTenantTransaction(async (tx) => {
      const row = await readComparison(tx, id);
      if (!row) return null;
      const [result] = await tx
        .select()
        .from(comparisonResults)
        .where(and(eq(comparisonResults.id, resultId), eq(comparisonResults.comparisonRunId, id)))
        .limit(1);
      if (!result) return null;
      const resultIds = [result.baselineResultId, result.candidateResultId].filter(
        (r): r is string => Boolean(r),
      );
      const logs = resultIds.length
        ? await tx
            .select({
              id: reportTestCaseResults.id,
              detailedLog: reportTestCaseResults.detailedLog,
            })
            .from(reportTestCaseResults)
            .where(inArray(reportTestCaseResults.id, resultIds))
        : [];
      return {
        comparison: row.comparison,
        result,
        logs,
        access: await accessOf(tx, req, row.comparison),
      };
    });
    if (!found)
      return res.status(404).json({ error: 'Result not found.', code: 'result_not_found' });

    const { comparison, result, logs, access } = found;
    const hidden =
      (access.baseline?.hiddenResult(result) ?? false) ||
      (access.candidate?.hiddenResult(result) ?? false);
    const base = resultView(result, result.differences.length);
    if (hidden) return res.json({ ...base, hidden: true, differences: [], steps: null });

    const sideOf = (side: 'baseline' | 'candidate') => {
      const executionId =
        side === 'baseline' ? comparison.baselineExecutionId : comparison.candidateExecutionId;
      const sideAccess = access[side];
      const resultRow = side === 'baseline' ? result.baselineResultId : result.candidateResultId;
      const log = logs.find((l) => l.id === resultRow)?.detailedLog ?? null;
      const link = (stored: string) =>
        executionId && sideAccess ? artifactUrl(executionId, stored, sideAccess.linkable) : null;
      const steps =
        executionId && sideAccess && resultRow
          ? stepsOfLog(log).map((step) => stepView(step, executionId, sideAccess))
          : null;
      return { link, steps };
    };
    const baseline = sideOf('baseline');
    const candidate = sideOf('candidate');
    res.json({
      ...base,
      hidden: false,
      differences: result.differences.map((d) =>
        differenceView(d, { baseline: baseline.link, candidate: candidate.link }),
      ),
      steps: { baseline: baseline.steps, candidate: candidate.steps },
    });
  },
);

// GET /api/comparisons/:id/export/:format — the parity report as a file: html or pdf.
router.get(
  '/api/comparisons/:id/export/:format',
  comparisonsLimit,
  requireRole('viewer'),
  async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
    const { id, format } = req.params;
    if (!isComparisonExportFormat(format))
      return res.status(400).json({
        error: `Unknown format "${format}". Use one of: ${COMPARISON_EXPORT_FORMATS.join(', ')}.`,
      });
    if (!ID_PATTERN.test(id)) return notFound(res);
    try {
      const exported = await exportComparison(id, format, evidencePrincipalOf(req));
      if (!exported) return notFound(res);
      sendExport(res, exported);
    } catch (error) {
      if (error instanceof ReportExportError)
        return res.status(error.status).json({ error: error.message, code: error.code });
      logger.error({
        message: 'Failed to export the parity report',
        comparisonId: id,
        format,
        error: String(error),
      });
      res.status(500).json({ error: 'Failed to export the parity report.' });
    }
  },
);

// POST /api/comparisons/:id/cancel — stops the comparison and both its runs.
router.post(
  '/api/comparisons/:id/cancel',
  comparisonsLimit,
  requireRole('editor'),
  async (req, res) => {
    if (!req.isAuthenticated() || !req.user) return res.status(401).json({ error: 'Unauthorized' });
    if (!ID_PATTERN.test(req.params.id)) return notFound(res);
    const who = (req.user as { username?: string }).username ?? `user ${req.user.id}`;
    const result = await comparisonOrchestrator.cancel(
      req.params.id,
      `Comparison cancelled by ${who}.`,
      (tx, comparison) =>
        recordAudit(tx, {
          action: AUDIT_ACTIONS.COMPARISON_CANCELLED,
          actor: auditActor(req),
          targetType: 'comparison',
          targetId: comparison.id,
          metadata: { planId: comparison.testPlanId },
        }),
    );
    switch (result.outcome) {
      case 'not_found':
        return notFound(res);
      case 'already_ended':
        return res.status(409).json({
          error: `The comparison has already ended (${result.status}).`,
          status: result.status,
        });
      case 'cancelled':
        return res.json({
          status: 'cancelled',
          comparison: view(
            result.comparison,
            undefined,
            (await withTenantTransaction((tx) => loadBaselineReuse(tx, [result.comparison]))).get(
              result.comparison.id,
            ),
          ),
        });
    }
  },
);

/** A write the row-level security of a restricted project refused (migration 0111). */
function refusedByProject(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '42501' || e?.cause?.code === '42501';
}

function projectRefusal(res: Response) {
  return res.status(403).json({
    error: 'Only an editor of the project can change its known differences.',
    code: 'project_not_editable',
  });
}

/** The project of the result's test; null when the test has none or is gone. */
async function projectOfResult(
  tx: TenantTx,
  result: Pick<ComparisonResult, 'uiTestId' | 'apiTestId'>,
): Promise<number | null> {
  if (result.uiTestId) {
    const [row] = await tx
      .select({ projectId: tests.projectId })
      .from(tests)
      .where(eq(tests.id, result.uiTestId))
      .limit(1);
    return row?.projectId ?? null;
  }
  if (result.apiTestId) {
    const [row] = await tx
      .select({ projectId: apiTests.projectId })
      .from(apiTests)
      .where(eq(apiTests.id, result.apiTestId))
      .limit(1);
    return row?.projectId ?? null;
  }
  return null;
}

function knownDifferenceView(
  row: ComparisonKnownDifference,
  names: { projectName?: string | null; testName?: string | null } = {},
) {
  return {
    id: row.id,
    projectId: row.projectId,
    projectName: names.projectName ?? null,
    uiTestId: row.uiTestId,
    testName: names.testName ?? null,
    checkpointName: row.checkpointName,
    kind: row.kind,
    pathPattern: row.pathPattern,
    reason: row.reason,
    reference: row.reference,
    approvedByUserId: row.approvedByUserId,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

type ReviewOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'refused'; status: number; error: string; code: string }
  | {
      outcome: 'reviewed';
      result: ComparisonResult;
      knownDifferences: ComparisonKnownDifference[];
    };

// POST /api/comparisons/:id/results/:resultId/review { status, note?, saveAsKnownDifference? }
router.post(
  '/api/comparisons/:id/results/:resultId/review',
  comparisonsLimit,
  requireRole('editor'),
  async (req, res) => {
    if (!req.isAuthenticated() || !req.user) return res.status(401).json({ error: 'Unauthorized' });
    const { id, resultId } = req.params;
    if (!ID_PATTERN.test(id) || !ID_PATTERN.test(resultId))
      return res.status(404).json({ error: 'Result not found.', code: 'result_not_found' });
    const parsed = ReviewComparisonResultSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    const input = parsed.data;
    const userId = req.user.id;
    const refused = (status: number, code: string, error: string): ReviewOutcome => ({
      outcome: 'refused',
      status,
      code,
      error,
    });

    let outcome: ReviewOutcome;
    try {
      outcome = await withTenantTransaction(async (tx): Promise<ReviewOutcome> => {
        const row = await readComparison(tx, id);
        if (!row) return { outcome: 'not_found' };
        const [result] = await tx
          .select()
          .from(comparisonResults)
          .where(and(eq(comparisonResults.id, resultId), eq(comparisonResults.comparisonRunId, id)))
          .limit(1);
        if (!result) return { outcome: 'not_found' };
        // A test the caller cannot see is not theirs to review: as if it did not exist.
        const access = await accessOf(tx, req, row.comparison);
        if (access.baseline?.hiddenResult(result) || access.candidate?.hiddenResult(result))
          return { outcome: 'not_found' };

        let knownDifferences: ComparisonKnownDifference[] = [];
        const save = input.saveAsKnownDifference;
        if (save) {
          const chosen = save.differences
            ? save.differences.map((i) => result.differences[i])
            : result.differences.filter((d) => d.severity === 'blocking' && !d.knownDifferenceId);
          if (chosen.some((d) => !d))
            return refused(400, 'difference_not_found', 'The result has no such difference.');
          if (chosen.length === 0)
            return refused(409, 'nothing_to_save', 'The result has no open blocking difference.');
          if (chosen.length > MAX_KNOWN_DIFFERENCES_PER_REVIEW)
            return refused(
              422,
              'too_many_differences',
              `At most ${MAX_KNOWN_DIFFERENCES_PER_REVIEW} differences can be saved at once: choose them.`,
            );
          if (save.scope === 'test' && !result.uiTestId)
            return refused(422, 'no_test', 'Only a UI test can have its own known differences.');
          const projectId =
            save.scope === 'organization' ? null : await projectOfResult(tx, result);
          if (save.scope === 'project' && projectId === null)
            return refused(422, 'no_project', 'The test belongs to no project.');
          // One entry per place: the same path twice in the result is one known difference.
          const unique = new Map(chosen.map((d) => [`${d.kind}|${d.checkpoint}|${d.path}`, d]));
          knownDifferences = await tx
            .insert(comparisonKnownDifferences)
            .values(
              [...unique.values()].map((d) => ({
                id: randomUUID(),
                organizationId: row.comparison.organizationId,
                projectId,
                uiTestId: save.scope === 'test' ? result.uiTestId : null,
                checkpointName: d.checkpoint,
                kind: d.kind,
                pathPattern: d.path || null,
                reason: input.note ?? '',
                reference: save.reference || null,
                approvedByUserId: userId,
                expiresAt: save.expiresAt ? new Date(save.expiresAt) : null,
              })),
            )
            .returning();
          for (const known of knownDifferences)
            await recordAudit(tx, {
              action: AUDIT_ACTIONS.COMPARISON_KNOWN_DIFFERENCE_CREATED,
              actor: auditActor(req),
              targetType: 'comparison_known_difference',
              targetId: known.id,
              metadata: {
                comparisonId: id,
                resultId,
                scope: save.scope,
                projectId: known.projectId,
                uiTestId: known.uiTestId,
                kind: known.kind,
                checkpointName: known.checkpointName,
                pathPattern: known.pathPattern,
              },
            });
        }

        const [reviewed] = await tx
          .update(comparisonResults)
          .set({
            reviewStatus: input.status,
            reviewNote: input.note || null,
            reviewedByUserId: input.status === 'open' ? null : userId,
            reviewedAt: input.status === 'open' ? null : new Date(),
          })
          .where(eq(comparisonResults.id, resultId))
          .returning();
        await recordAudit(tx, {
          action: AUDIT_ACTIONS.COMPARISON_DIFFERENCE_REVIEWED,
          actor: auditActor(req),
          targetType: 'comparison_result',
          targetId: resultId,
          metadata: {
            comparisonId: id,
            testName: result.testName,
            from: result.reviewStatus,
            to: input.status,
            knownDifferences: knownDifferences.length,
          },
        });
        return { outcome: 'reviewed', result: reviewed, knownDifferences };
      });
    } catch (error) {
      if (refusedByProject(error)) return projectRefusal(res);
      throw error;
    }

    switch (outcome.outcome) {
      case 'not_found':
        return res.status(404).json({ error: 'Result not found.', code: 'result_not_found' });
      case 'refused':
        return res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
      case 'reviewed':
        return res.json({
          result: resultView(outcome.result, outcome.result.differences.length),
          knownDifferences: outcome.knownDifferences.map((k) => knownDifferenceView(k)),
        });
    }
  },
);

const knownDifferencesQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  uiTestId: z.coerce.number().int().positive().optional(),
  ...page,
});

// GET /api/comparison-known-differences?projectId=&uiTestId=&page=&pageSize=
router.get(
  '/api/comparison-known-differences',
  comparisonsLimit,
  requireRole('viewer'),
  async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
    const parsed = knownDifferencesQuery.safeParse(req.query);
    if (!parsed.success) return invalid(res, parsed.error);
    const query = parsed.data;
    const conditions: SQL[] = [];
    if (query.projectId) conditions.push(eq(comparisonKnownDifferences.projectId, query.projectId));
    if (query.uiTestId) conditions.push(eq(comparisonKnownDifferences.uiTestId, query.uiTestId));
    const where = conditions.length ? and(...conditions) : undefined;
    // Row-level security leaves out a restricted project's entries the caller is not on.
    const { rows, total } = await withTenantTransaction(async (tx) => {
      const found = await tx
        .select({
          known: comparisonKnownDifferences,
          projectName: projects.name,
          testName: tests.name,
        })
        .from(comparisonKnownDifferences)
        .leftJoin(projects, eq(projects.id, comparisonKnownDifferences.projectId))
        .leftJoin(tests, eq(tests.id, comparisonKnownDifferences.uiTestId))
        .where(where)
        .orderBy(desc(comparisonKnownDifferences.createdAt), desc(comparisonKnownDifferences.id))
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize);
      const [{ value }] = await tx
        .select({ value: count() })
        .from(comparisonKnownDifferences)
        .where(where);
      return { rows: found, total: value };
    });
    res.json({
      rows: rows.map((r) => knownDifferenceView(r.known, r)),
      total,
      page: query.page,
      pageSize: query.pageSize,
    });
  },
);

// POST /api/comparison-known-differences { projectId?, uiTestId?, checkpointName?, kind, pathPattern?, reason, reference?, expiresAt? }
router.post(
  '/api/comparison-known-differences',
  comparisonsLimit,
  requireRole('editor'),
  async (req, res) => {
    if (!req.isAuthenticated() || !req.user) return res.status(401).json({ error: 'Unauthorized' });
    const parsed = CreateKnownDifferenceSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    const input = parsed.data;
    const organizationId = req.user.organizationId;
    const userId = req.user.id;
    type Created =
      | { outcome: 'refused'; code: string; error: string }
      | { outcome: 'created'; known: ComparisonKnownDifference };
    let created: Created;
    try {
      created = await withTenantTransaction(async (tx): Promise<Created> => {
        let projectId = input.projectId ?? null;
        if (input.uiTestId) {
          // A test's entry belongs to the test's project, whatever the body says.
          const [test] = await tx
            .select({ projectId: tests.projectId })
            .from(tests)
            .where(eq(tests.id, input.uiTestId))
            .limit(1);
          if (!test) return { outcome: 'refused', code: 'test_not_found', error: 'No such test.' };
          if (input.projectId && input.projectId !== test.projectId)
            return {
              outcome: 'refused',
              code: 'project_mismatch',
              error: 'The test belongs to another project.',
            };
          projectId = test.projectId;
        } else if (projectId) {
          const [project] = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, projectId))
            .limit(1);
          if (!project)
            return { outcome: 'refused', code: 'project_not_found', error: 'No such project.' };
        }
        const [known] = await tx
          .insert(comparisonKnownDifferences)
          .values({
            id: randomUUID(),
            organizationId,
            projectId,
            uiTestId: input.uiTestId ?? null,
            checkpointName: input.checkpointName ?? null,
            kind: input.kind,
            pathPattern: input.pathPattern ?? null,
            reason: input.reason,
            reference: input.reference || null,
            approvedByUserId: userId,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
          })
          .returning();
        await recordAudit(tx, {
          action: AUDIT_ACTIONS.COMPARISON_KNOWN_DIFFERENCE_CREATED,
          actor: auditActor(req),
          targetType: 'comparison_known_difference',
          targetId: known.id,
          metadata: {
            projectId: known.projectId,
            uiTestId: known.uiTestId,
            kind: known.kind,
            checkpointName: known.checkpointName,
            pathPattern: known.pathPattern,
          },
        });
        return { outcome: 'created', known };
      });
    } catch (error) {
      if (refusedByProject(error)) return projectRefusal(res);
      throw error;
    }
    if (created.outcome === 'refused')
      return res.status(422).json({ error: created.error, code: created.code });
    res.status(201).json(knownDifferenceView(created.known));
  },
);

// DELETE /api/comparison-known-differences/:id — later comparisons report the difference again.
router.delete(
  '/api/comparison-known-differences/:id',
  comparisonsLimit,
  requireRole('editor'),
  async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: 'Unauthorized' });
    const missing = () =>
      res
        .status(404)
        .json({ error: 'Known difference not found.', code: 'known_difference_not_found' });
    if (!ID_PATTERN.test(req.params.id)) return missing();
    const found = await withTenantTransaction(async (tx) => {
      const [visible] = await tx
        .select()
        .from(comparisonKnownDifferences)
        .where(eq(comparisonKnownDifferences.id, req.params.id))
        .limit(1);
      if (!visible) return 'not_found' as const;
      // Row-level security keeps the row when the caller may see the project but not edit it.
      const [deleted] = await tx
        .delete(comparisonKnownDifferences)
        .where(eq(comparisonKnownDifferences.id, req.params.id))
        .returning();
      if (!deleted) return 'not_editable' as const;
      await recordAudit(tx, {
        action: AUDIT_ACTIONS.COMPARISON_KNOWN_DIFFERENCE_DELETED,
        actor: auditActor(req),
        targetType: 'comparison_known_difference',
        targetId: deleted.id,
        metadata: {
          projectId: deleted.projectId,
          uiTestId: deleted.uiTestId,
          kind: deleted.kind,
          checkpointName: deleted.checkpointName,
          pathPattern: deleted.pathPattern,
          reason: deleted.reason,
        },
      });
      return 'deleted' as const;
    });
    if (found === 'not_found') return missing();
    if (found === 'not_editable') return projectRefusal(res);
    res.status(204).end();
  },
);

export default router;
