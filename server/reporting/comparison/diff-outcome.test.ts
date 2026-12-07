import { describe, it, expect } from 'vitest';
import { diffOutcome, unpairedSteps } from './diff-outcome';
import { stepsOfLog } from './steps';

const steps = (list: Array<[string, 'passed' | 'failed']>) =>
  stepsOfLog(JSON.stringify(list.map(([stepId, status]) => ({ stepId, status }))));

describe('diffOutcome', () => {
  it('reports nothing when every step ended alike', () => {
    expect(diffOutcome(steps([['a', 'passed']]), steps([['a', 'passed']]))).toEqual([]);
  });

  it('reports a step that passed on one side and failed on the other, and one run on one side only', () => {
    const differences = diffOutcome(
      steps([
        ['a', 'passed'],
        ['b', 'passed'],
      ]),
      steps([['a', 'failed']]),
    );
    expect(differences).toEqual([
      expect.objectContaining({
        stepId: 'a',
        kind: 'outcome',
        baseline: 'passed',
        candidate: 'failed',
        severity: 'blocking',
      }),
      expect.objectContaining({ stepId: 'b', stepIndex: 1, baseline: 'passed', candidate: null }),
    ]);
  });

  it('keeps a step run inside an if branch on one side only informative, a failure there blocking', () => {
    const branch = (inner: 'passed' | 'failed') =>
      stepsOfLog(
        JSON.stringify([
          { stepId: 'if', type: 'if', status: 'passed' },
          { stepId: 'wait', type: 'wait', status: inner },
          { stepId: 'end', type: 'endIf', status: 'passed' },
          { stepId: 'after', type: 'click', status: 'passed' },
        ]),
      );
    const skipped = stepsOfLog(
      JSON.stringify([
        { stepId: 'if', type: 'if', status: 'passed' },
        { stepId: 'after', type: 'click', status: 'passed' },
      ]),
    );
    expect(diffOutcome(branch('passed'), skipped).map((d) => [d.stepId, d.severity])).toEqual([
      ['wait', 'informative'],
      ['end', 'informative'],
    ]);
    expect(diffOutcome(branch('failed'), skipped)[0]).toMatchObject({
      stepId: 'wait',
      severity: 'blocking',
    });
  });
  it('TD-028: id-less steps still pair after an if branch only one side took (stepIndex)', () => {
    // As the runner logs it: a false `if` jumps past its endIf, so that side logs no endIf.
    const log = (modal: boolean) =>
      stepsOfLog(
        JSON.stringify([
          { type: 'waitForNetworkIdle', status: 'passed', stepIndex: 0 },
          { type: 'click', status: 'passed', stepIndex: 1 },
          { type: 'wait', status: 'passed', stepIndex: 2 },
          { type: 'if', status: 'passed', stepIndex: 3, condition: modal },
          ...(modal
            ? [
                { type: 'click', status: 'passed', stepIndex: 4 },
                { type: 'endIf', status: 'passed', stepIndex: 5 },
              ]
            : []),
          { type: 'click', status: 'passed', stepIndex: 6 },
          { type: 'checkpointTable', status: 'passed', stepIndex: 7 },
          { type: 'checkpointText', status: 'passed', stepIndex: 8 },
        ]),
      );
    const differences = diffOutcome(log(true), log(false));
    expect(differences.filter((d) => d.severity === 'blocking')).toEqual([]);
    expect(differences.map((d) => d.severity)).toEqual(['informative', 'informative']);
  });

  it('TD-028: logs without stepIndex read a false if from its detail and pair the tail', () => {
    const log = (modal: boolean) =>
      stepsOfLog(
        JSON.stringify([
          { type: 'waitForNetworkIdle', status: 'passed' },
          {
            type: 'if',
            status: 'passed',
            details: `.exception-message visible: ${modal ? 'true, running the steps below' : 'false, skipping them'}.`,
          },
          ...(modal
            ? [
                { type: 'click', status: 'passed' },
                { type: 'endIf', status: 'passed' },
              ]
            : []),
          { type: 'click', status: 'passed' },
          { type: 'checkpointTable', status: 'passed' },
        ]),
      );
    const differences = diffOutcome(log(true), log(false));
    expect(differences.filter((d) => d.severity === 'blocking')).toEqual([]);
  });
});

describe('diffOutcome — which step (TD-035)', () => {
  // gstd/wizard-step1, 2026-12-06: "Cancel closes the wizard" read "outcome · whole test · passed → null"
  // and nobody could say which step of the test had no partner without the two raw logs.
  const log = (list: Array<Record<string, unknown>>) => stepsOfLog(JSON.stringify(list));

  it('names the step that ran on one side only: name, type, definition index, log index, key and side', () => {
    const baseline = log([
      { name: 'Load Page', type: 'navigation', status: 'passed' },
      { name: 'Click edit', type: 'click', stepIndex: 0, status: 'passed' },
      { name: 'Cancel the wizard', type: 'click', stepIndex: 1, status: 'passed' },
    ]);
    const candidate = log([
      { name: 'Load Page', type: 'navigation', status: 'passed' },
      { name: 'Click edit', type: 'click', stepIndex: 0, status: 'passed' },
    ]);
    const [d] = diffOutcome(baseline, candidate);
    expect(d).toMatchObject({
      kind: 'outcome',
      stepId: null,
      baseline: 'passed',
      candidate: null,
      step: {
        key: '#s1@0',
        name: 'Cancel the wizard',
        type: 'click',
        stepIndex: 1,
        logIndex: 2,
        onlyIn: 'baseline',
      },
    });
  });

  it('says nothing about a side for a step on both sides that passed on one and failed on the other', () => {
    const [d] = diffOutcome(
      log([{ name: 'Save', type: 'click', stepIndex: 3, status: 'passed' }]),
      log([{ name: 'Save', type: 'click', stepIndex: 3, status: 'failed' }]),
    );
    expect(d.step).toEqual({
      key: '#s3@0',
      name: 'Save',
      type: 'click',
      stepIndex: 3,
      logIndex: 0,
    });
  });

  it('lists the steps with no partner on each side, for the log of the comparison', () => {
    const out = unpairedSteps(
      log([
        { name: 'A', type: 'click', stepIndex: 0, status: 'passed' },
        { name: 'B', type: 'wait', stepIndex: 1, status: 'passed' },
      ]),
      log([
        { name: 'A', type: 'click', stepIndex: 0, status: 'passed' },
        { name: 'C', type: 'navigation', status: 'passed' },
      ]),
    );
    expect(out.baseline.map((s) => s.key)).toEqual(['#s1@0']);
    expect(out.candidate).toEqual([
      expect.objectContaining({ name: 'C', onlyIn: 'candidate', stepIndex: null }),
    ]);
  });
});

describe('diffOutcome — data lines on one side (TD-035)', () => {
  // gstd F-087, 2026-12-06: the baseline run applied a fixture and logged its teardown after the
  // test; on the candidate the fixture found the data already right, applied nothing, so had no
  // teardown. Read as "outcome · whole test · passed → null", blocking.
  const log = (list: Array<Record<string, unknown>>) => stepsOfLog(JSON.stringify(list));
  const test = [
    { name: 'Load Page', type: 'navigation', status: 'passed' },
    { name: 'Cancel', type: 'click', stepIndex: 0, status: 'passed' },
  ];
  const teardown = (status: 'passed' | 'failed') => ({
    name: 'Data fixture teardown: Removes the empty forms',
    type: 'cleanup',
    status,
  });

  it('a teardown that passed on one side only is informative, named in the difference', () => {
    const [d] = diffOutcome(log([...test, teardown('passed')]), log(test));
    expect(d).toMatchObject({
      kind: 'outcome',
      baseline: 'passed',
      candidate: null,
      severity: 'informative',
      step: { type: 'cleanup', onlyIn: 'baseline' },
    });
  });

  it('a teardown that failed on one side only stays blocking', () => {
    const [d] = diffOutcome(log([...test, teardown('failed')]), log(test));
    expect(d.severity).toBe('blocking');
  });

  it('a fixture line before the test on one side does not shift the id-less steps after it', () => {
    const fixture = { name: 'Data fixture: seed forms', type: 'fixture', status: 'passed' };
    const differences = diffOutcome(log([fixture, ...test]), log(test));
    expect(differences).toEqual([
      expect.objectContaining({
        severity: 'informative',
        step: expect.objectContaining({ type: 'fixture' }),
      }),
    ]);
  });
});
