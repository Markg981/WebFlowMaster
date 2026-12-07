import { describe, expect, it } from 'vitest';
import { ComparisonPolicySchema, type ComparisonDifference } from '@shared/comparison';
import { renderComparisonReportHtml, shownPair, stepWhere } from './comparison-report-html';
import type { ComparisonReportModel, ComparisonReportResult } from './comparison-report-model';

describe('equivalent results are explained (TD-030)', () => {
  const diff: ComparisonDifference = {
    stepId: 's7',
    stepIndex: 6,
    checkpoint: null,
    kind: 'visual',
    path: 'screenshot',
    baseline: { ratio: 0.034 },
    candidate: { ratio: 0.034 },
    severity: 'informative',
  };
  const result = (name: string, verdict: string, differences: ComparisonDifference[]) =>
    ({
      testName: name,
      testType: null,
      browser: null,
      module: null,
      component: null,
      verdict,
      reviewStatus: 'open',
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      baselineDurationMs: 1,
      candidateDurationMs: 1,
      hidden: false,
      differenceCount: differences.length,
      differences,
    }) as ComparisonReportResult;
  const side = {
    environmentName: 'e',
    url: null,
    executionId: null,
    status: null,
    startedAt: null,
    completedAt: null,
  };
  const model = (results: ComparisonReportResult[]) =>
    ({
      comparisonId: 'c',
      name: 'n',
      planId: 'p',
      planName: null,
      mode: 'm',
      status: 'completed',
      verdict: null,
      failureMessage: null,
      policy: ComparisonPolicySchema.parse({}),
      summary: null,
      requestedBy: null,
      createdAt: new Date(0),
      completedAt: null,
      baseline: side,
      candidate: side,
      recordedUrl: null,
      results,
      omittedResults: 0,
    }) as ComparisonReportModel;

  it('lists the informative differences of an equivalent test under it', () => {
    const html = renderComparisonReportHtml(model([result('T-equivalent', 'equivalent', [diff])]));
    expect(html).toContain('Differences and reviews (1)');
    expect(html).toContain('informative');
    expect(html).toContain('s7');
    expect(html).not.toContain('Every test behaved the same');
  });

  it('keeps an identical test out of the list', () => {
    const html = renderComparisonReportHtml(model([result('T-same', 'identical', [])]));
    expect(html).toContain('Differences and reviews (0)');
    expect(html).toContain('Every test behaved the same');
  });
});

describe('shownPair (TD-011)', () => {
  const head = 'x'.repeat(350);

  it('shows the first differing part when it lies beyond the 300-character clip', () => {
    const [a, b] = shownPair(`${head}AAAA`, `${head}BBBB`);
    expect(a).toContain('first difference at position 350');
    expect(a).toContain('AAAA');
    expect(b).toContain('BBBB');
    expect(a).not.toEqual(b);
  });

  it('keeps the plain clip when the difference is inside the first 300 characters', () => {
    const [a, b] = shownPair(`ab${head}`, `cd${head}`);
    expect(a.endsWith('…')).toBe(true);
    expect(a).not.toContain('first difference');
    expect(a).not.toEqual(b);
  });

  it('does not clip short values', () => {
    expect(shownPair('one', 'two')).toEqual(['one', 'two']);
  });

  it('handles a missing value', () => {
    expect(shownPair(undefined, 'x')).toEqual(['—', 'x']);
  });
});

describe('stepWhere (TD-035)', () => {
  const d = (step?: ComparisonDifference['step']): ComparisonDifference => ({
    stepId: null,
    stepIndex: 9,
    checkpoint: null,
    kind: 'outcome',
    path: 'status',
    baseline: 'passed',
    candidate: null,
    severity: 'blocking',
    ...(step ? { step } : {}),
  });
  it('names the step of an outcome row instead of "whole test"', () => {
    expect(
      stepWhere(
        d({
          key: '#s7@0',
          name: 'Cancel the wizard',
          type: 'click',
          stepIndex: 7,
          logIndex: 9,
          onlyIn: 'baseline',
        }),
      ),
    ).toBe('step 8 Cancel the wizard (click), only in the baseline log, key #s7@0');
    expect(
      stepWhere(
        d({
          key: '#3@0',
          name: 'Load Page',
          type: null,
          stepIndex: null,
          logIndex: 3,
          onlyIn: 'candidate',
        }),
      ),
    ).toBe('log entry 4 Load Page, only in the candidate log, key #3@0');
  });
  it('keeps nothing to say for a row recorded before the field', () => {
    expect(stepWhere(d())).toBeNull();
  });
});
