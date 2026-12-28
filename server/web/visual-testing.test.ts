import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs-extra';
import { PNG } from 'pngjs';
import {
  baselinePathFor,
  compareStepScreenshot,
  diffPng,
  isVisualError,
  isVisualFailure,
  stableScreenshot,
  trackPendingRequests,
  type VisualContext,
} from './visual-testing';
import { createTestOrganization } from '../tests/factories';
import { setArtifactStoreForTest, type ArtifactStore } from '../tenancy/artifact-store';

/**
 * `visual_testing_enabled` was a column and a switch in the wizard with nothing behind it.
 * These are the rules of the thing now behind it.
 */

const workDir = path.join(os.tmpdir(), `visual-testing-test-${process.pid}`);
const baselineDir = path.join(workDir, 'baselines');
const artifactDir = path.join(workDir, 'run');
let organizationId: number;
beforeAll(async () => {
  organizationId = await createTestOrganization('Visual comparison');
});

process.env.VISUAL_BASELINE_DIR = baselineDir;

function png(
  width: number,
  height: number,
  colour: [number, number, number],
  mark?: { x: number; y: number; w: number; h: number },
): Buffer {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inMark =
        mark && x >= mark.x && x < mark.x + mark.w && y >= mark.y && y < mark.y + mark.h;
      const idx = (width * y + x) << 2;
      image.data[idx] = inMark ? 0 : colour[0];
      image.data[idx + 1] = inMark ? 0 : colour[1];
      image.data[idx + 2] = inMark ? 0 : colour[2];
      image.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(image);
}

const ctx = (overrides: Partial<VisualContext> = {}): VisualContext => ({
  testId: 7,
  organizationId,
  browser: 'chromium',
  artifactDir,
  ...overrides,
});

beforeEach(async () => {
  await fs.remove(workDir);
});

afterAll(async () => {
  await fs.remove(workDir);
});

describe('diffPng', () => {
  const decode = (buffer: Buffer) => PNG.sync.read(buffer);
  const white: [number, number, number] = [255, 255, 255];

  it('calls identical images a match with no differing pixels', () => {
    const result = diffPng(decode(png(10, 10, white)), decode(png(10, 10, white)), {
      threshold: 0,
    });
    expect(result).toMatchObject({ kind: 'match', diffRatio: 0, differingPixels: 0 });
  });

  it('measures the changed fraction against the threshold', () => {
    const a = decode(png(10, 10, white));
    const b = decode(png(10, 10, white, { x: 0, y: 0, w: 5, h: 5 }));
    expect(diffPng(a, b, { threshold: 0.01 })).toMatchObject({
      kind: 'diff',
      differingPixels: 25,
      totalPixels: 100,
    });
    expect(diffPng(a, b, { threshold: 0.25 }).kind).toBe('match');
  });

  it('does not count the pixels of an ignored region', () => {
    const a = decode(png(10, 10, white));
    const b = decode(png(10, 10, white, { x: 0, y: 0, w: 5, h: 5 }));
    const ignore = [{ x: 0, y: 0, width: 5, height: 3 }];
    expect(diffPng(a, b, { threshold: 0, ignore })).toMatchObject({
      kind: 'diff',
      differingPixels: 10,
    });
    expect(b.data.equals(decode(png(10, 10, white, { x: 0, y: 0, w: 5, h: 5 })).data)).toBe(true);
  });

  it('clips an ignored region that runs past the image', () => {
    const a = decode(png(10, 10, white));
    const b = decode(png(10, 10, white, { x: 0, y: 0, w: 5, h: 5 }));
    const result = diffPng(a, b, { threshold: 0, ignore: [{ x: 0, y: 0, width: 50, height: 50 }] });
    expect(result).toMatchObject({ kind: 'match', differingPixels: 0 });
  });

  it('reports a size change as fully different', () => {
    const result = diffPng(decode(png(10, 10, white)), decode(png(10, 12, white)), {
      threshold: 1,
    });
    expect(result).toEqual({ kind: 'size-mismatch', diffRatio: 1 });
  });
});

describe('compareStepScreenshot', () => {
  it('records a baseline on the first run instead of failing a step nobody could have approved yet', async () => {
    const outcome = await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

    expect(outcome.kind).toBe('baseline-created');
    expect(isVisualFailure(outcome)).toBe(false);
    expect(await fs.pathExists(baselinePathFor(ctx(), 0))).toBe(true);
  });

  it('passes when the page is unchanged', async () => {
    const shot = png(20, 20, [255, 255, 255]);
    await compareStepScreenshot(ctx(), 0, shot);

    const outcome = await compareStepScreenshot(ctx(), 0, shot);

    expect(outcome.kind).toBe('match');
    expect(isVisualFailure(outcome)).toBe(false);
  });

  it('fails the step when enough pixels changed, and keeps the three pictures for the report', async () => {
    await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

    const outcome = await compareStepScreenshot(
      ctx(),
      0,
      png(20, 20, [255, 255, 255], { x: 0, y: 0, w: 10, h: 10 }),
    );

    expect(outcome.kind).toBe('diff');
    if (outcome.kind !== 'diff') throw new Error('expected a diff');
    expect(outcome.diffRatio).toBeCloseTo(0.25, 2);
    expect(await fs.pathExists(outcome.artifacts.baseline!)).toBe(true);
    expect(await fs.pathExists(outcome.artifacts.actual!)).toBe(true);
    expect(await fs.pathExists(outcome.artifacts.diff!)).toBe(true);
  });

  it('tolerates a change below the threshold, so antialiasing is not a regression', async () => {
    await compareStepScreenshot(ctx(), 0, png(100, 100, [255, 255, 255]));

    // 25 pixels of 10,000 — a quarter of a percent, under the 1% default.
    const outcome = await compareStepScreenshot(
      ctx(),
      0,
      png(100, 100, [255, 255, 255], { x: 0, y: 0, w: 5, h: 5 }),
    );

    expect(outcome.kind).toBe('match');
  });

  it('treats a page that changed size as a difference, since it cannot be compared pixel by pixel', async () => {
    await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

    const outcome = await compareStepScreenshot(ctx(), 0, png(20, 40, [255, 255, 255]));

    expect(outcome.kind).toBe('diff');
    if (outcome.kind !== 'diff') throw new Error('expected a diff');
    expect(outcome.detail).toContain('different size');
  });

  it('keeps a separate baseline per browser, because two engines do not render one page alike', async () => {
    await compareStepScreenshot(ctx({ browser: 'chromium' }), 0, png(20, 20, [255, 255, 255]));

    const onFirefox = await compareStepScreenshot(
      ctx({ browser: 'firefox' }),
      0,
      png(20, 20, [0, 0, 0]),
    );

    expect(onFirefox.kind).toBe('baseline-created');
  });

  it('keeps a separate baseline per dataset row, so the dataset working is not a regression', async () => {
    await compareStepScreenshot(ctx({ variant: 'row_1' }), 0, png(20, 20, [255, 255, 255]));

    const secondRow = await compareStepScreenshot(
      ctx({ variant: 'row_2' }),
      0,
      png(20, 20, [0, 0, 0]),
    );

    expect(secondRow.kind).toBe('baseline-created');
  });

  it('keeps a separate baseline per step', async () => {
    await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

    const secondStep = await compareStepScreenshot(ctx(), 1, png(20, 20, [0, 0, 0]));

    expect(secondStep.kind).toBe('baseline-created');
  });

  it('replaces the baseline on request, which is how a legitimate redesign gets out of red', async () => {
    await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));
    const redesigned = png(20, 20, [0, 0, 0]);

    const updated = await compareStepScreenshot(ctx({ updateBaselines: true }), 0, redesigned);
    const afterwards = await compareStepScreenshot(ctx(), 0, redesigned);

    expect(updated.kind).toBe('baseline-updated');
    expect(afterwards.kind).toBe('match');
  });

  it('reports a corrupt baseline as an error with its cause, never as a match or a regression', async () => {
    const target = baselinePathFor(ctx(), 0);
    await fs.ensureDir(path.dirname(target));
    await fs.writeFile(target, Buffer.from('this is not a png'));

    const outcome = await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

    expect(outcome).toMatchObject({ kind: 'error', cause: 'baseline-corrupt' });
    expect(isVisualError(outcome)).toBe(true);
    expect(isVisualFailure(outcome)).toBe(false);
    if (outcome.kind !== 'error') throw new Error('expected an error');
    expect(outcome.detail).toMatch(/^Visual comparison could not run \(baseline-corrupt\)/);
    expect(outcome.detail).not.toMatch(/visual difference/i);
    // No implicit fallback: the broken baseline stays until someone accepts a new one.
    expect((await fs.readFile(target)).toString()).toBe('this is not a png');
  });

  it('replaces a corrupt baseline only when the run deliberately accepts new baselines', async () => {
    const target = baselinePathFor(ctx(), 0);
    await fs.ensureDir(path.dirname(target));
    await fs.writeFile(target, Buffer.from('this is not a png'));

    const accepted = await compareStepScreenshot(
      ctx({ updateBaselines: true }),
      0,
      png(20, 20, [255, 255, 255]),
    );
    const afterwards = await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

    expect(accepted.kind).toBe('baseline-updated');
    expect(afterwards.kind).toBe('match');
  });

  it('reports a screenshot that is not an image as an error, and records no baseline from it', async () => {
    const outcome = await compareStepScreenshot(ctx(), 0, Buffer.from('not an image'));

    expect(outcome).toMatchObject({ kind: 'error', cause: 'screenshot-unavailable' });
    expect(await fs.pathExists(baselinePathFor(ctx(), 0))).toBe(false);
  });

  describe('with the artifact store unavailable', () => {
    afterEach(() => setArtifactStoreForTest(undefined));
    const store = (overrides: Partial<ArtifactStore>): ArtifactStore => ({
      kind: 's3',
      read: async () => null,
      write: async () => {},
      open: async () => null,
      publishDirectory: async () => 0,
      deletePrefix: async () => 0,
      ...overrides,
    });

    it('errs when the baseline cannot be read, instead of treating it as missing', async () => {
      setArtifactStoreForTest(
        store({
          read: async () => {
            throw new Error('ECONNREFUSED');
          },
        }),
      );

      const outcome = await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

      expect(outcome).toMatchObject({ kind: 'error', cause: 'storage-unavailable' });
      if (outcome.kind !== 'error') throw new Error('expected an error');
      expect(outcome.detail).toContain('ECONNREFUSED');
    });

    it('errs when the first baseline cannot be written, rather than claiming one was recorded', async () => {
      setArtifactStoreForTest(
        store({
          write: async () => {
            throw new Error('bucket is read-only');
          },
        }),
      );

      const outcome = await compareStepScreenshot(ctx(), 0, png(20, 20, [255, 255, 255]));

      expect(outcome).toMatchObject({ kind: 'error', cause: 'storage-unavailable' });
    });
  });

  it('does not let a browser label escape the baseline directory', async () => {
    const outcome = await compareStepScreenshot(
      ctx({ browser: '../../etc' }),
      0,
      png(20, 20, [255, 255, 255]),
    );

    expect(outcome.kind).toBe('baseline-created');
    if (outcome.kind !== 'baseline-created') throw new Error('expected a baseline');
    expect(path.resolve(outcome.baselinePath).startsWith(path.resolve(baselineDir))).toBe(true);
  });
});

describe('a screenshot of the page once it has settled', () => {
  const pageTaking = (frames: string[]) => {
    const calls: string[] = [];
    let index = 0;
    return {
      calls,
      page: {
        waitForLoadState: async (state: string) => {
          calls.push(`wait:${state}`);
        },
        evaluate: async () => {
          calls.push('fonts');
          return true as any;
        },
        screenshot: async (options: { animations?: string; caret?: string }) => {
          calls.push(`shot:${options.animations}:${options.caret}`);
          return Buffer.from(frames[Math.min(index++, frames.length - 1)]);
        },
      },
    };
  };

  it('waits for the load, then keeps taking screenshots until two in a row are the same', async () => {
    const { page, calls } = pageTaking(['loading', 'half', 'done', 'done']);
    const shot = await stableScreenshot(page);
    expect(shot.toString()).toBe('done');
    expect(calls.slice(0, 3)).toEqual(['wait:load', 'wait:networkidle', 'fonts']);
    expect(calls.filter((c) => c.startsWith('shot:'))).toHaveLength(4);
    expect(calls).toContain('shot:disabled:hide');
  });

  it('gives up after a few tries with the last screenshot, for a page that never stops moving', async () => {
    const { page } = pageTaking(['1', '2', '3', '4', '5', '6', '7']);
    expect((await stableScreenshot(page, 3)).toString()).toBe('3');
  });

  it('with a pause between looks, waits until the page has looked the same several times', async () => {
    // A page still bootstrapping: blank twice in a row, then rendered.
    const { page, calls } = pageTaking(['blank', 'blank', 'app', 'app', 'app']);
    const shot = await stableScreenshot(page, { maxAttempts: 10, intervalMs: 1, stableFor: 3 });
    expect(shot.toString()).toBe('app');
    expect(calls.filter((c) => c.startsWith('shot:'))).toHaveLength(5);
    // network idle is re-awaited after every pause
    expect(calls.filter((c) => c === 'wait:networkidle')).toHaveLength(5);
  });

  it('does not look while a request the page started after loading is still running', async () => {
    // A click that expands a row: the page reached network-idle long ago, so only the counter
    // knows the server has not answered yet.
    const { page, calls } = pageTaking(['expanded', 'expanded', 'expanded']);
    let pending = 1;
    setTimeout(() => (pending = 0), 300);
    const shot = await stableScreenshot(page, {
      maxAttempts: 10,
      intervalMs: 1,
      stableFor: 3,
      pendingRequests: () => {
        calls.push(`pending:${pending}`);
        return pending;
      },
    });
    expect(shot.toString()).toBe('expanded');
    const beforeFirstShot = calls.slice(
      0,
      calls.findIndex((c) => c.startsWith('shot:')),
    );
    expect(beforeFirstShot).toContain('pending:1');
    expect(beforeFirstShot.filter((c) => c.startsWith('pending:')).at(-1)).toBe('pending:0');
  });

  it('stops waiting for requests after the timeout, and still compares the page', async () => {
    const { page } = pageTaking(['same', 'same']);
    const shot = await stableScreenshot(page, {
      maxAttempts: 5,
      intervalMs: 1,
      pendingRequests: () => 1,
      requestsTimeoutMs: 50,
    });
    expect(shot.toString()).toBe('same');
  });

  it('still compares a page that never goes network-idle', async () => {
    const { page } = pageTaking(['same', 'same']);
    page.waitForLoadState = async (state: string) => {
      if (state === 'networkidle') throw new Error('Timeout 5000ms exceeded');
    };
    expect((await stableScreenshot(page)).toString()).toBe('same');
  });
});

describe('a settled screenshot of a page with a clock in it (TD-048)', () => {
  // 10x10 white pictures; `clock` paints the pixel at (x, y) so two frames differ there only.
  const frame = (width: number, height: number, dots: [number, number][] = []) => {
    const image = new PNG({ width, height });
    image.data.fill(255);
    for (const [x, y] of dots) {
      const at = (y * width + x) * 4;
      image.data[at] = 0;
      image.data[at + 1] = 0;
      image.data[at + 2] = 0;
    }
    return PNG.sync.write(image);
  };
  const pageShowing = (frames: Buffer[]) => {
    let index = 0;
    const shots: Buffer[] = [];
    return {
      shots,
      page: {
        waitForLoadState: async () => {},
        evaluate: async () => true as any,
        screenshot: async () => {
          const shot = frames[Math.min(index++, frames.length - 1)];
          shots.push(shot);
          return shot;
        },
      },
    };
  };
  const clock = { x: 0, y: 0, width: 5, height: 2 };
  // A second hand: every picture differs from the one before, inside the clock's region.
  const ticking = (count = 30) =>
    Array.from({ length: count }, (_, i) => frame(10, 10, [[i % 5, i % 2]]));
  const options = { maxAttempts: 8, intervalMs: 1, stableFor: 3 };

  it('returns after stableFor pictures when they differ only inside an ignored region', async () => {
    const { page, shots } = pageShowing(ticking());
    await stableScreenshot(page, { ...options, ignoreRegions: [clock] });
    expect(shots).toHaveLength(3);
  });

  it('without the region it takes pictures up to maxAttempts', async () => {
    const { page, shots } = pageShowing(ticking());
    await stableScreenshot(page, options);
    expect(shots).toHaveLength(8);
  });

  it('keeps waiting when the page also changes outside the region', async () => {
    const frames = ticking().map((_, i) =>
      frame(10, 10, [
        [i % 5, 0],
        [9, 9 - (i % 3)],
      ]),
    );
    const { page, shots } = pageShowing(frames);
    await stableScreenshot(page, { ...options, ignoreRegions: [clock] });
    expect(shots).toHaveLength(8);
  });

  it('returns the whole picture, the clock included', async () => {
    const frames = ticking();
    const { page } = pageShowing(frames);
    const shot = await stableScreenshot(page, { ...options, ignoreRegions: [clock] });
    expect(shot.equals(frames[2])).toBe(true);
  });

  it('does not take pictures of different sizes for equal', async () => {
    const frames = Array.from({ length: 30 }, (_, i) => frame(10 + (i % 2), 10));
    const { page, shots } = pageShowing(frames);
    await stableScreenshot(page, { ...options, ignoreRegions: [clock] });
    expect(shots).toHaveLength(8);
  });

  it('with no regions, or an empty list, compares bytes as before', async () => {
    for (const ignoreRegions of [undefined, []]) {
      const { page, shots } = pageShowing(ticking());
      await stableScreenshot(page, { ...options, ignoreRegions });
      expect(shots).toHaveLength(8);
    }
  });
});

describe('the count of requests a page has in flight', () => {
  const fakeContext = () => {
    const listeners: Record<string, ((r: unknown) => void)[]> = {};
    return {
      on: (event: string, listener: (r: unknown) => void) => {
        (listeners[event] ??= []).push(listener);
      },
      emit: (event: string, request: unknown) => listeners[event]?.forEach((l) => l(request)),
    };
  };
  const request = (type: string) => ({ resourceType: () => type });

  it('counts a request until it finishes or fails', () => {
    const context = fakeContext();
    const pending = trackPendingRequests(context);
    const a = request('xhr');
    const b = request('fetch');
    context.emit('request', a);
    context.emit('request', b);
    expect(pending()).toBe(2);
    context.emit('requestfinished', a);
    context.emit('requestfailed', b);
    expect(pending()).toBe(0);
  });

  it('ignores streams that never finish, like websockets and server-sent events', () => {
    const context = fakeContext();
    const pending = trackPendingRequests(context);
    context.emit('request', request('websocket'));
    context.emit('request', request('eventsource'));
    context.emit('request', request('image'));
    expect(pending()).toBe(0);
  });

  it('stops counting a request pending for over a minute, which is a long poll', () => {
    const context = fakeContext();
    let now = 0;
    const pending = trackPendingRequests(context, () => now);
    context.emit('request', request('xhr'));
    expect(pending()).toBe(1);
    now = 61_000;
    expect(pending()).toBe(0);
  });
});

describe('the visual threshold from the environment', () => {
  it('keeps the default unless WFM_VISUAL_THRESHOLD is a fraction', async () => {
    const { visualThresholdFromEnv, DEFAULT_VISUAL_THRESHOLD } = await import('./visual-testing');
    expect(visualThresholdFromEnv({})).toBe(DEFAULT_VISUAL_THRESHOLD);
    expect(visualThresholdFromEnv({ WFM_VISUAL_THRESHOLD: '0.05' } as never)).toBe(0.05);
    expect(visualThresholdFromEnv({ WFM_VISUAL_THRESHOLD: '7' } as never)).toBe(
      DEFAULT_VISUAL_THRESHOLD,
    );
    expect(visualThresholdFromEnv({ WFM_VISUAL_THRESHOLD: 'abc' } as never)).toBe(
      DEFAULT_VISUAL_THRESHOLD,
    );
  });
});
