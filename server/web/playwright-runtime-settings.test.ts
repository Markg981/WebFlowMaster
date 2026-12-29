import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import type { Test } from '@shared/schema';
import type { StepRuntime } from '../runtime/run-policies';

/**
 * What the browser part of a run does with a plan's settings: which timeouts the page gets,
 * which screenshots are kept, and whether a failed step is tried again. The browser is a fake —
 * what is under test is the step loop, not Playwright.
 */

const mocks = vi.hoisted(() => ({
  executeStep: vi.fn(),
  screenshot: vi.fn(),
  setDefaultTimeout: vi.fn(),
  setDefaultNavigationTimeout: vi.fn(),
  getUserSettings: vi.fn(),
  newContext: vi.fn(),
  loadLoginState: vi.fn(),
}));

vi.mock('../runtime/browsers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/browsers')>();
  const page = {
    setDefaultTimeout: mocks.setDefaultTimeout,
    setDefaultNavigationTimeout: mocks.setDefaultNavigationTimeout,
    setViewportSize: vi.fn(),
    goto: vi.fn().mockResolvedValue(undefined),
    isClosed: () => false,
    close: vi.fn().mockResolvedValue(undefined),
    screenshot: mocks.screenshot,
  };
  const context = {
    // The __name shim every session page gets (TD-012).
    addInitScript: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn().mockResolvedValue(page),
    close: vi.fn().mockResolvedValue(undefined),
    // The egress policy routes every request and WebSocket of a local run's context.
    route: vi.fn().mockResolvedValue(undefined),
    routeWebSocket: vi.fn().mockResolvedValue(undefined),
  };
  // Navigation asks the page which context it is in, to apply the guarded profile.
  Object.assign(page, { context: () => context });
  mocks.newContext.mockResolvedValue(context);
  return {
    ...actual,
    launchBrowser: vi.fn(async () => ({
      newContext: mocks.newContext,
      isConnected: () => true,
      close: vi.fn().mockResolvedValue(undefined),
    })),
  };
});
vi.mock('../identity/storage', () => ({ storage: { getUserSettings: mocks.getUserSettings } }));
vi.mock('./step-executor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./step-executor')>()),
  executeStep: mocks.executeStep,
}));
vi.mock('../runtime/login-state', () => ({
  loadLoginState: mocks.loadLoginState,
  saveLoginState: vi.fn(),
}));
vi.mock('../http/websocket', () => ({ getWsEmitter: () => ({ emitExecutionLog: vi.fn() }) }));
vi.mock('./playwright-reporter', () => ({
  PlaywrightReporter: class {
    lastActionHealed = false;
    lastActionRca = undefined;
    setContext() {}
    resetStepState() {}
  },
}));

const { playwrightService } = await import('./playwright-service');

const oneStepTest = (actionId = 'click'): Test =>
  ({
    id: 1,
    userId: 1,
    organizationId: 1,
    name: 'One step',
    url: 'https://example.test',
    sequence: [{ id: 's1', action: { id: actionId, name: actionId } }],
    elements: [],
    dataset: null,
  }) as unknown as Test;

const runtime = (overrides: Partial<StepRuntime> = {}): StepRuntime => ({
  pageLoadTimeoutMs: 45_000,
  elementTimeoutMs: 12_000,
  screenshots: 'on_failed_steps',
  retryFailedStep: false,
  settledScreenshots: false,
  ...overrides,
});

const run = (options?: { runtime?: StepRuntime }, actionId?: string) =>
  playwrightService.executeTestSequence(
    oneStepTest(actionId),
    1,
    undefined,
    undefined,
    {},
    undefined,
    options,
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUserSettings.mockResolvedValue({
    playwrightDefaultTimeout: 90_000,
    playwrightHeadless: true,
  });
  mocks.screenshot.mockResolvedValue(Buffer.from('png'));
  mocks.executeStep.mockResolvedValue({ status: 'passed' });
});

describe('saved login', () => {
  const staging = { environmentId: 3, organizationId: 1 };
  const runIn = (options?: { locale?: string }) =>
    playwrightService.executeTestSequence(
      oneStepTest(),
      1,
      undefined,
      undefined,
      {},
      staging,
      options as any,
    );
  const contextOptions = () => mocks.newContext.mock.calls[0][0];

  it("sends the recorder's Accept-Language, which sites bind their session to", async () => {
    mocks.loadLoginState.mockResolvedValue({
      cookies: [{ name: 'rack.session' }],
      origins: [],
      acceptLanguage: 'en-US,en;q=0.9',
    });
    await runIn();
    expect(contextOptions().storageState).toEqual({
      cookies: [{ name: 'rack.session' }],
      origins: [],
    });
    expect(contextOptions().extraHTTPHeaders).toEqual({ 'Accept-Language': 'en-US,en;q=0.9' });
  });

  it("keeps a plan's own locale, which is what the plan tests", async () => {
    mocks.loadLoginState.mockResolvedValue({
      cookies: [],
      origins: [],
      acceptLanguage: 'en-US,en;q=0.9',
    });
    await runIn({ locale: 'it-IT' });
    expect(contextOptions().locale).toBe('it-IT');
    expect(contextOptions().extraHTTPHeaders).toBeUndefined();
  });

  it('adds no header for a login saved before the header was kept', async () => {
    mocks.loadLoginState.mockResolvedValue({ cookies: [], origins: [] });
    await runIn();
    expect(contextOptions().storageState).toEqual({ cookies: [], origins: [] });
    expect(contextOptions().extraHTTPHeaders).toBeUndefined();
  });
});

describe('timeouts', () => {
  it("gives the page the plan's element and page-load timeouts", async () => {
    await run({ runtime: runtime() });
    expect(mocks.setDefaultTimeout).toHaveBeenCalledWith(12_000);
    expect(mocks.setDefaultNavigationTimeout).toHaveBeenCalledWith(45_000);
  });

  it("keeps the user's own timeout for a run no plan drives", async () => {
    await run();
    expect(mocks.setDefaultTimeout).toHaveBeenCalledWith(90_000);
    expect(mocks.setDefaultNavigationTimeout).not.toHaveBeenCalled();
  });
});

describe('screenshots', () => {
  it('keeps none of a passing test under "on failed steps"', async () => {
    const result = await run({ runtime: runtime() });
    expect(result.success).toBe(true);
    expect(result.steps?.every((step) => step.screenshot === undefined)).toBe(true);
    expect(mocks.screenshot).not.toHaveBeenCalled();
  });

  it("keeps the failed step's", async () => {
    mocks.executeStep.mockResolvedValue({ status: 'failed', error: 'Button not found' });
    const result = await run({ runtime: runtime() });
    expect(result.steps?.[1]).toMatchObject({
      status: 'failed',
      screenshot: 'data:image/png;base64,cG5n',
    });
  });

  it('keeps every one under "always", and without a plan, as it always has', async () => {
    for (const options of [{ runtime: runtime({ screenshots: 'always' }) }, undefined]) {
      mocks.screenshot.mockClear();
      const result = await run(options);
      expect(result.steps?.map((step) => step.screenshot)).toEqual([
        'data:image/png;base64,cG5n',
        'data:image/png;base64,cG5n',
      ]);
    }
  });

  it('takes a settled picture of each passed step for one side of a comparison', async () => {
    const result = await run({
      runtime: runtime({ screenshots: 'always', settledScreenshots: true }),
    });
    expect(result.steps?.map((step) => step.screenshot)).toEqual([
      'data:image/png;base64,cG5n',
      'data:image/png;base64,cG5n',
    ]);
    // stableScreenshot: animations frozen, and repeated until two shots in a row agree.
    const settledShots = mocks.screenshot.mock.calls.filter(
      ([shot]) => shot?.animations === 'disabled',
    );
    expect(settledShots.length).toBe(mocks.screenshot.mock.calls.length);
    expect(settledShots.length).toBeGreaterThanOrEqual(4);
  });

  it('settles on pictures that differ only inside the comparison ignore regions (TD-048)', async () => {
    let n = 0;
    mocks.screenshot.mockImplementation(async () => {
      const image = new PNG({ width: 10, height: 10 });
      image.data.fill(255);
      image.data[(n++ % 5) * 4] = 0; // a dot moving along row 0
      return PNG.sync.write(image);
    });
    await run({
      runtime: runtime({
        screenshots: 'always',
        settledScreenshots: true,
        settleIgnoreRegions: [{ x: 0, y: 0, width: 10, height: 1 }],
      }),
    });
    // three pictures per passed step (two steps), not COMPARISON_SETTLE.maxAttempts (20) each
    expect(mocks.screenshot.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it('keeps the instant of failure for a failed step, comparison or not', async () => {
    mocks.executeStep.mockResolvedValue({ status: 'failed', error: 'Button not found' });
    await run({ runtime: runtime({ screenshots: 'always', settledScreenshots: true }) });
    expect(mocks.screenshot).toHaveBeenLastCalledWith({ type: 'png' });
  });

  it('takes the picture the instant the step returns outside a comparison', async () => {
    await run({ runtime: runtime({ screenshots: 'always' }) });
    expect(mocks.screenshot.mock.calls.every(([shot]) => shot?.animations === undefined)).toBe(
      true,
    );
  });

  it('keeps none under "never", failed or not', async () => {
    mocks.executeStep.mockResolvedValue({ status: 'failed', error: 'Button not found' });
    const result = await run({ runtime: runtime({ screenshots: 'never' }) });
    expect(result.steps?.every((step) => step.screenshot === undefined)).toBe(true);
  });
});

describe('a run that is stopping', () => {
  it('starts no further step, and says the test was stopped', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Not run: the run was cancelled.'));

    const result = await playwrightService.executeTestSequence(
      oneStepTest(),
      1,
      undefined,
      undefined,
      {},
      undefined,
      {
        runtime: runtime(),
        signal: controller.signal,
      },
    );

    expect(mocks.executeStep).not.toHaveBeenCalled();
    // Stopped before it began: no browser is opened at all (server/web/playwright/cancellation.test.ts).
    expect(mocks.newContext).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, interrupted: 'cancelled' });
    expect(result.steps?.[0]).toMatchObject({
      status: 'failed',
      error: 'Stopped: the run was cancelled.',
    });
  });
});

describe('"Retry Step"', () => {
  it('tries a failed step once more, and a pass on the second try is a pass', async () => {
    mocks.executeStep
      .mockResolvedValueOnce({ status: 'failed', error: 'not yet' })
      .mockResolvedValueOnce({ status: 'passed' });

    const result = await run({ runtime: runtime({ retryFailedStep: true }) }, 'waitForElement');

    expect(mocks.executeStep).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
  });

  it('retries a step that threw, and reports the second failure', async () => {
    mocks.executeStep
      .mockRejectedValueOnce(new Error('first throw'))
      .mockResolvedValueOnce({ status: 'failed', error: 'second outcome failed' });

    const result = await run({ runtime: runtime({ retryFailedStep: true }) }, 'assertTextContains');

    expect(mocks.executeStep).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(result.steps?.[1]).toMatchObject({ status: 'failed', error: 'second outcome failed' });
  });

  it.each(['click', 'uploadFile', 'queryDatabase'])(
    'runs a failed %s once: a second go could act twice (C-31)',
    async (actionId) => {
      mocks.executeStep.mockResolvedValue({ status: 'failed', error: 'boom' });
      const result = await run({ runtime: runtime({ retryFailedStep: true }) }, actionId);
      expect(mocks.executeStep).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
    },
  );

  it('does not retry without the setting', async () => {
    mocks.executeStep.mockResolvedValue({ status: 'failed', error: 'no' });
    await run({ runtime: runtime() });
    expect(mocks.executeStep).toHaveBeenCalledTimes(1);
  });
});
