import { describe, it, expect } from 'vitest';
import { diffOutcome } from './diff-outcome';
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
