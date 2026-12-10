import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { ADHOC_ACTION_IDS, type AdhocActionId, type MappedTestStep } from '@shared/recording';
import { chromium } from 'playwright';
import { RunStoppedError } from '../execution/run-watch';
import {
  ASSERTION_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  executeStep,
  runBounded,
  STEP_DEADLINE_MS,
  stepDeadlineMs,
  StepInterruptedError,
} from './step-executor';

/**
 * The step executor, exercised through the *persisted* path.
 *
 * `executeAdhocSequence` (the "Execute Test" button) and `executeTestSequence` (a saved
 * test, a test plan, every schedule) each carried their own copy of the action switch, and
 * they had already drifted: the persisted copy has no `navigate` case, so a recorded
 * multi-page test passes when previewed and fails when replayed. These tests run the
 * persisted path, because that is the one that was broken.
 */

let server: http.Server;
let baseUrl: string;
let savedBaseUrlEnv: string | undefined;

const PAGES: Record<string, string> = {
  // `#echo` mirrors what was actually typed, so an assertion can read the value that
  // reached the page rather than trusting the step's own report of itself.
  '/': `<!doctype html><title>First</title><h1 id="title">First page</h1>
        <a id="go" href="/second">go</a>
        <input id="field" type="text" oninput="document.getElementById('echo').textContent = this.value">
        <span id="echo"></span>
        <select id="native"><option value="a">A</option><option value="b">B</option></select>`,
  '/second': `<!doctype html><title>Second</title><h1 id="title">Second page</h1>`,

  // Everything here appears *after* a delay, which is the shape of a DMO page: the shell
  // renders, then SignalR pushes the content. A fixed `wait` can only guess how long.
  // TD-040: a hidden input comes BEFORE the visible one in DOM order, both match the list.
  '/hidden-first': `<!doctype html><title>Hidden first</title>
    <div class="dlg"><input type="hidden" name="h"><input id="shown" type="text"></div>`,

  '/late': `<!doctype html><title>Late</title>
    <h1 id="title">Loading…</h1>
    <div id="panel" style="display:none">ready</div>
    <ul id="rows"></ul>
    <script>
      setTimeout(function () {
        document.getElementById('panel').style.display = 'block';
        document.getElementById('title').textContent = 'Order 4711 confirmed';
        var rows = document.getElementById('rows');
        for (var i = 0; i < 3; i++) {
          var li = document.createElement('li');
          li.className = 'row';
          li.textContent = 'Row ' + (i + 1);
          rows.appendChild(li);
        }
      }, 700);
    </script>`,

  // Controls in the two shapes an application actually uses: a real <input type=checkbox>,
  // and the Angular Material arrangement DMO has — a div with a role and aria-checked, no
  // input anywhere. A state assertion that only understood the first would be useless on
  // the application it was written for.
  '/controls': `<!doctype html><title>Controls</title>
    <h1 id="title">Controls</h1>
    <input id="native-on" type="checkbox" checked>
    <input id="native-off" type="checkbox">
    <div id="mat-toggle-on" role="switch" aria-checked="true" tabindex="0">NetContentMachine</div>
    <div id="mat-toggle-off" role="switch" aria-checked="false" tabindex="0">NCC_RCP2</div>
    <button id="live">Enabled</button>
    <button id="dead" disabled>Disabled</button>
    <input id="typable" type="text">
    <input id="locked" type="text" readonly>
    <input id="dead-input" type="text" disabled>
    <script>
      // Flips late, so the assertion has to be willing to look again.
      setTimeout(function () {
        document.getElementById('mat-toggle-off').setAttribute('aria-checked', 'true');
      }, 700);
    </script>`,

  // The precondition screen, in the two shapes that matter and with the toggles actually
  // wired, because ensureState has to be able to change them and then read the change back.
  //
  // `#fn-already-on` is the case the whole action exists for: a function that someone — or
  // a previous run of the same test — has already switched on. A `click` step here turns it
  // off and the test then fails on a tab that never appears.
  '/setup': `<!doctype html><title>Setup</title>
    <h1 id="title">Machine setup</h1>
    <div id="fn-already-on" role="switch" aria-checked="true" tabindex="0">NetContentMachine</div>
    <div id="fn-off" role="switch" aria-checked="false" tabindex="0">NCC_RCP2</div>
    <input id="box-on" type="checkbox" checked>
    <input id="box-off" type="checkbox">
    <span id="label">not a control</span>
    <div id="tab" hidden>Static Scale Check</div>
    <script>
      // The switches behave like the real ones: a click flips aria-checked.
      ['fn-already-on', 'fn-off'].forEach(function (id) {
        var el = document.getElementById(id);
        el.addEventListener('click', function () {
          var on = el.getAttribute('aria-checked') === 'true';
          el.setAttribute('aria-checked', on ? 'false' : 'true');
          // The tab under test appears only while both functions are on — the same coupling
          // the application has, so a setup step that toggles one off is visible in the result.
          var both =
            document.getElementById('fn-already-on').getAttribute('aria-checked') === 'true' &&
            document.getElementById('fn-off').getAttribute('aria-checked') === 'true';
          document.getElementById('tab').hidden = !both;
        });
      });
    </script>`,

  // A mat-select in miniature: the trigger is a div, and the options are mounted in a
  // CDK-style overlay that is a sibling of the trigger's container, not a child of it.
  // page.selectOption() cannot see any of this.
  '/material': `<!doctype html><title>Material</title>
    <h1 id="title">Material page</h1>
    <div id="site-select" role="combobox" tabindex="0" class="mat-mdc-select">
      <span id="site-value" class="mat-mdc-select-value">Choose a site</span>
    </div>
    <div id="overlay-root"></div>
    <script>
      document.getElementById('site-select').addEventListener('click', function () {
        var root = document.getElementById('overlay-root');
        if (root.childElementCount > 0) { root.innerHTML = ''; return; }
        ['Henniez', 'Nespresso', 'Zoegas'].forEach(function (name) {
          var opt = document.createElement('div');
          opt.setAttribute('role', 'option');
          opt.className = 'mat-mdc-option';
          opt.textContent = name;
          opt.addEventListener('click', function () {
            document.getElementById('site-value').textContent = name;
            root.innerHTML = '';
          });
          root.appendChild(opt);
        });
      });
    </script>`,

  // One control per interaction a click and a typed value cannot stand in for. Each writes
  // what it received into #out, so a step is judged by what reached the page.
  '/interactions': `<!doctype html><title>Interactions</title>
    <h1 id="title">Interactions</h1>
    <form id="search"><input id="q" type="text"></form>
    <button id="dbl">double me</button>
    <button id="ctx">right-click me</button>
    <div id="src" draggable="true">drag me</div>
    <div id="dst" style="width:120px;height:60px;border:1px solid">drop here</div>
    <input id="file" type="file">
    <button id="pick">Choose a file</button>
    <button id="ask">Delete</button>
    <button id="prompt">Rename</button>
    <a id="open" href="/second" target="_blank">open in a new tab</a>
    <span id="order">Order 4711</span>
    <span id="out"></span>
    <script>
      function out(text) { document.getElementById('out').textContent = text; }
      document.getElementById('search').addEventListener('submit', function (e) {
        e.preventDefault();
        out('searched ' + document.getElementById('q').value);
      });
      document.getElementById('dbl').addEventListener('dblclick', function () { out('double'); });
      document.getElementById('ctx').addEventListener('contextmenu', function (e) { e.preventDefault(); out('context'); });
      var dst = document.getElementById('dst');
      dst.addEventListener('dragover', function (e) { e.preventDefault(); });
      dst.addEventListener('drop', function (e) { e.preventDefault(); out('dropped'); });
      document.getElementById('file').addEventListener('change', function () {
        var f = this.files[0];
        f.text().then(function (t) { out('file ' + f.name + ' ' + f.type + ' ' + t.trim()); });
      });
      document.getElementById('pick').addEventListener('click', function () { document.getElementById('file').click(); });
      document.getElementById('ask').addEventListener('click', function () { out(confirm('Sure?') ? 'confirmed' : 'cancelled'); });
      document.getElementById('prompt').addEventListener('click', function () { out('name ' + prompt('Name?')); });
    </script>`,
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const body = PAGES[(req.url ?? '/').split('?')[0]];
    if (body === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // `{{baseUrl}}` is the one variable the persisted path could already resolve, so using it
  // keeps this test about the executor rather than about variable plumbing.
  savedBaseUrlEnv = process.env.DMO_BASE_URL;
  process.env.DMO_BASE_URL = baseUrl;
});

afterAll(async () => {
  if (savedBaseUrlEnv === undefined) delete process.env.DMO_BASE_URL;
  else process.env.DMO_BASE_URL = savedBaseUrlEnv;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const step = (
  id: AdhocActionId,
  opts: { selector?: string; value?: string } = {},
): MappedTestStep => ({
  id: `step-${id}`,
  action: { id, type: id, name: id, icon: 'x', description: id },
  targetElement: opts.selector
    ? { id: 'e1', type: 'element', selector: opts.selector, text: '', tag: 'div', attributes: {} }
    : undefined,
  value: opts.value,
});

const savedTest = (sequence: MappedTestStep[], path = '/') =>
  ({
    id: 1,
    userId: 1,
    organizationId: 1,
    projectId: null,
    name: 'persisted-path',
    url: `${baseUrl}${path}`,
    sequence,
    elements: [],
    preconditions: null,
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
    module: null,
    featureArea: null,
    scenario: null,
    component: null,
    priority: 'Medium',
    severity: 'Major',
  }) as never;

describe('a saved test replayed through executeTestSequence', () => {
  it('runs a navigate step instead of rejecting it as unsupported', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest([
        step('navigate', { value: '{{baseUrl}}/second' }),
        step('assertTextContains', { selector: '#title', value: 'Second page' }),
      ]),
      1,
    );

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => f.error)).toEqual([]);
    expect(result.success).toBe(true);
  }, 60_000);

  it('substitutes variables in an input value', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest([
        step('input', { selector: '#field', value: '{{baseUrl}}/typed' }),
        // Reads what the page received. A literal `{{baseUrl}}` typed into a field is
        // exactly how recorded `{{secret_…}}` passwords used to reach the app under test.
        step('assertTextContains', { selector: '#echo', value: `${baseUrl}/typed` }),
      ]),
      1,
    );

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => `${f.type}: ${f.error}`)).toEqual([]);
    expect(result.success).toBe(true);
  }, 60_000);
});

describe('unresolved variables', () => {
  it('fails the step instead of typing the placeholder into the page', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest([step('input', { selector: '#field', value: '{{secret_password}}' })]),
      1,
    );

    const inputStep = (result.steps ?? []).find((s) => s.type === 'input');
    expect(inputStep?.status).toBe('failed');
    // The message has to name what to define: the tester's fix is to pick an environment
    // that carries this secret, and "the step failed" does not say that.
    expect(inputStep?.error).toContain('secret_password');
    expect(result.success).toBe(false);
  }, 60_000);

  it('resolves an environment secret handed to it by the caller', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest([
        step('input', { selector: '#field', value: '{{secret_password}}' }),
        step('assertTextContains', { selector: '#echo', value: 'hunter2' }),
      ]),
      1,
      undefined,
      undefined,
      { baseUrl, secret_password: 'hunter2' },
    );

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => `${f.type}: ${f.error}`)).toEqual([]);
    expect(result.success).toBe(true);
  }, 60_000);

  it('reports an unresolved URL in a navigate step the same way', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest([step('navigate', { value: '{{missingHost}}/orders' })]),
      1,
    );

    const navStep = (result.steps ?? []).find((s) => s.type === 'navigate');
    expect(navStep?.status).toBe('failed');
    expect(navStep?.error).toContain('Unresolved variable(s) missingHost');
  }, 60_000);
});

describe('waiting for something to happen instead of for a duration', () => {
  const runOnLatePage = async (sequence: MappedTestStep[]) => {
    const { playwrightService } = await import('./playwright-service');
    return playwrightService.executeTestSequence(savedTest(sequence, '/late'), 1);
  };

  it('waits for an element to become visible', async () => {
    const result = await runOnLatePage([
      step('waitForElement', { selector: '#panel', value: 'visible' }),
      step('assert', { selector: '#panel' }),
    ]);

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => `${f.type}: ${f.error}`)).toEqual([]);
    // Not redundant. "No step failed" is also true of a run that produced no steps at all,
    // so on a machine with no browser installed this test passed in 18ms while proving
    // nothing — which is how it stayed green in CI for as long as CI had no browsers.
    expect(result.success).toBe(true);
  }, 60_000);

  it('TD-040: a visible wait passes when a later match of the selector list is visible', async () => {
    const { playwrightService } = await import('./playwright-service');
    const result = await playwrightService.executeTestSequence(
      savedTest(
        [step('waitForElement', { selector: 'input[name="none"], .dlg input', value: 'visible' })],
        '/hidden-first',
      ),
      1,
    );
    const waitStep = (result.steps ?? []).find((s) => s.type === 'waitForElement');
    expect(waitStep?.error ?? '').toBe('');
    expect(waitStep?.status).toBe('passed');
  }, 60_000);

  it('TD-041: a timed-out visible wait reports how many matches the list had and how many were visible', async () => {
    const { playwrightService } = await import('./playwright-service');
    const result = await playwrightService.executeTestSequence(
      savedTest(
        [step('waitForElement', { selector: '.dlg input[type="hidden"]', value: 'visible' })],
        '/hidden-first',
      ),
      1,
    );
    const waitStep = (result.steps ?? []).find((s) => s.type === 'waitForElement');
    expect(waitStep?.status).toBe('failed');
    expect(waitStep?.error).toContain('1 match');
    expect(waitStep?.error).toContain('0 visible');
    expect(waitStep?.error).toContain('Dialog-like elements on the page: 0.');
  }, 60_000);

  it('waits for an element to contain text', async () => {
    const result = await runOnLatePage([
      step('waitForText', { selector: '#title', value: 'Order 4711 confirmed' }),
    ]);

    const waitStep = (result.steps ?? []).find((s) => s.type === 'waitForText');
    expect(waitStep?.status).toBe('passed');
  }, 60_000);

  it('names the selector and the state when the wait times out', async () => {
    const result = await runOnLatePage([
      step('waitForElement', { selector: '#never-appears', value: 'visible' }),
    ]);

    const waitStep = (result.steps ?? []).find((s) => s.type === 'waitForElement');
    expect(waitStep?.status).toBe('failed');
    // A bare Playwright timeout says nothing about what the test was waiting for.
    expect(waitStep?.error).toContain('#never-appears');
    expect(waitStep?.error).toContain('visible');
  }, 60_000);

  it('rejects a waitForElement state it does not know instead of waiting for visible', async () => {
    const result = await runOnLatePage([
      step('waitForElement', { selector: '#panel', value: 'hiden' }),
    ]);

    const waitStep = (result.steps ?? []).find((s) => s.type === 'waitForElement');
    expect(waitStep?.status).toBe('failed');
    expect(waitStep?.error).toContain('Unknown state');
  }, 60_000);

  it('waits for the network to settle', async () => {
    const result = await runOnLatePage([step('waitForNetworkIdle')]);

    const waitStep = (result.steps ?? []).find((s) => s.type === 'waitForNetworkIdle');
    expect(waitStep?.status).toBe('passed');
  }, 60_000);
});

describe('a dropdown that is not a <select>', () => {
  it('opens a Material-style combobox and picks the option by text', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest(
        [
          step('selectByText', { selector: '#site-select', value: 'Nespresso' }),
          step('assertTextContains', { selector: '#site-value', value: 'Nespresso' }),
        ],
        '/material',
      ),
      1,
    );

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => `${f.type}: ${f.error}`)).toEqual([]);
    expect(result.success).toBe(true);
  }, 60_000);

  it('reports the options it could see when the wanted one is absent', async () => {
    const { playwrightService } = await import('./playwright-service');

    const result = await playwrightService.executeTestSequence(
      savedTest(
        [step('selectByText', { selector: '#site-select', value: 'Konolfingen' })],
        '/material',
      ),
      1,
    );

    const selectStep = (result.steps ?? []).find((s) => s.type === 'selectByText');
    expect(selectStep?.status).toBe('failed');
    expect(selectStep?.error).toContain('Konolfingen');
  }, 60_000);
});

describe('action coverage', () => {
  it('handles every action the builder and recorder can produce', async () => {
    const { HANDLED_ACTION_IDS } = await import('./step-executor');

    // The real guarantee is a compile-time one: the executor's handler map is typed
    // `Record<AdhocActionId, …>`, so declaring an action without writing its handler fails
    // `npm run check`. This asserts the same thing at runtime, and exists because the
    // previous version of it derived the set from ADHOC_ACTION_IDS and so proved nothing.
    expect([...HANDLED_ACTION_IDS].sort()).toEqual([...ADHOC_ACTION_IDS].sort());
  });
});

/**
 * Assertions on a screen that has not finished rendering.
 *
 * None of the three waited. Replaying a recorded DMO test, the click on a tab returned, the
 * assertion on the tab's content ran against the DOM as it was that instant, and the step
 * failed in 16ms — against a tab that was there a moment later. That is not flakiness, it is
 * an assertion that reports the wrong answer whenever the application renders after the fact,
 * which an Angular application does constantly. The fix cost a `waitForElement` inserted by
 * hand in front of every assertion, which is not something a recording can be expected to do.
 */
describe('an assertion on a screen that is still rendering', () => {
  const runOnLatePage = async (sequence: MappedTestStep[]) => {
    const { playwrightService } = await import('./playwright-service');
    return playwrightService.executeTestSequence(savedTest(sequence, '/late'), 1);
  };

  it('waits for an element to become visible instead of judging it at once', async () => {
    // #panel is display:none for 700ms. No explicit wait in front of it — that is the point.
    const result = await runOnLatePage([step('assert', { selector: '#panel' })]);

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => f.error)).toEqual([]);
    expect(result.success).toBe(true);
  }, 60_000);

  it('waits for the text to arrive', async () => {
    const result = await runOnLatePage([
      step('assertTextContains', { selector: '#title', value: 'Order 4711 confirmed' }),
    ]);

    expect(result.success).toBe(true);
  }, 60_000);

  it('waits for the rows to be rendered before counting them', async () => {
    const result = await runOnLatePage([
      step('assertElementCount', { selector: '.row', value: '==3' }),
    ]);

    expect(result.success).toBe(true);
  }, 60_000);

  it('still fails when the thing never arrives, and says it waited', async () => {
    const started = Date.now();
    const result = await runOnLatePage([step('assert', { selector: '#never-there' })]);
    const elapsed = Date.now() - started;

    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    expect(failure?.error).toContain('#never-there');
    // Patience is not the same as hanging: a genuine failure has to stay quick enough that a
    // suite full of them still finishes, which is why assertions wait for less time than the
    // explicit waits do. Read from what the step says it waited, not from the wall clock: the
    // clock also counts starting the browser, which under a full suite's load took long enough
    // to fail this test while the assertion itself behaved exactly as it should.
    expect(failure?.error).toContain(`within ${ASSERTION_TIMEOUT_MS}ms`);
    expect(ASSERTION_TIMEOUT_MS).toBeLessThan(DEFAULT_WAIT_TIMEOUT_MS);
    // And it did wait, which a lower bound can say whatever the machine's load.
    expect(elapsed).toBeGreaterThanOrEqual(ASSERTION_TIMEOUT_MS);
  }, 60_000);

  it('does not turn a wrong expectation into a passing one by waiting', async () => {
    // The text does change, but never to this. Waiting must not become "eventually accept
    // whatever is there".
    const result = await runOnLatePage([
      step('assertTextContains', { selector: '#title', value: 'Order 9999 confirmed' }),
    ]);

    expect(result.success).toBe(false);
    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    // And the message reports what was actually on screen, not only what was wanted.
    expect(failure?.error).toContain('Order 4711 confirmed');
  }, 60_000);
});

/**
 * The table the builder draws its fields from, against what the runner actually demands.
 *
 * Three copies of "which actions need an element, which need a value" had drifted: the
 * builder node's two arrays, the schema's two refines, and the handlers themselves. The
 * conditional waits and the Material dropdown were added to the action list and only the
 * handlers learned about them, so `waitForElement` could be dragged into a sequence, drawn
 * with no element to drop onto and no value to type, accepted by validation, and then fail at
 * run time. Now there is one table — and this is the test that it tells the truth, because a
 * shared table that nobody checks is just the same lie in one place.
 */
describe('what each action needs', () => {
  const bare = (id: AdhocActionId): MappedTestStep => ({
    id: `step-${id}`,
    action: { id, type: id, name: id, icon: 'x', description: id },
    targetElement: undefined,
    value: undefined,
  });

  const withTarget = (id: AdhocActionId): MappedTestStep => ({
    ...bare(id),
    targetElement: {
      id: 'e1',
      type: 'element',
      selector: '#title',
      text: '',
      tag: 'h1',
      attributes: {},
    },
  });

  /**
   * "It refused, and said why" — however the handler chose to say it.
   *
   * Some return a failed outcome and some throw: `assert` and the wait actions return,
   * `click` and `input` throw. Both end up as a failed step because the callers wrap each
   * one, so the difference is cosmetic — but it is a difference, and a test that knew about
   * only one of them would have called the other a passing step.
   */
  const refusal = async (step: MappedTestStep, page: unknown): Promise<string | null> => {
    const { executeStep } = await import('./step-executor');
    try {
      const outcome = await executeStep({ page } as never, step as never);
      return outcome.status === 'failed' ? (outcome.error ?? '') : null;
    } catch (error) {
      return (error as Error).message;
    }
  };

  it('refuses a step with no element, for exactly the actions the table marks as needing one', async () => {
    const { ACTION_REQUIREMENTS } = await import('@shared/recording');
    const { chromium } = await import('playwright');

    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/`);

    const disagreed: string[] = [];
    for (const id of ADHOC_ACTION_IDS) {
      if (!ACTION_REQUIREMENTS[id].target) continue;
      const error = await refusal(bare(id), page);
      // In the runner's own words, so the message a tester reads is the one under test.
      if (error === null || !/selector|element/i.test(error)) {
        disagreed.push(`${id}: ${error === null ? 'passed' : error}`);
      }
    }

    await browser.close();
    expect(disagreed).toEqual([]);
  }, 120_000);

  it('refuses a step with no value, for exactly the actions the table marks as requiring one', async () => {
    const { ACTION_REQUIREMENTS } = await import('@shared/recording');
    const { chromium } = await import('playwright');

    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/`);

    const disagreed: string[] = [];
    for (const id of ADHOC_ACTION_IDS) {
      if (!ACTION_REQUIREMENTS[id].valueRequired) continue;
      // Given the element it needs, so what is left is the missing value and nothing else.
      const step = ACTION_REQUIREMENTS[id].target ? withTarget(id) : bare(id);
      const error = await refusal(step, page);
      if (error === null || !/value|url/i.test(error)) {
        disagreed.push(`${id}: ${error === null ? 'passed' : error}`);
      }
    }

    await browser.close();
    expect(disagreed).toEqual([]);
  }, 120_000);

  it('lets waitForElement run without a value, which the table says is optional', async () => {
    const { executeStep } = await import('./step-executor');
    const { chromium } = await import('playwright');

    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/`);

    // It takes a value — "visible" or "hidden" — and means visible when left empty. The
    // difference between `value` and `valueRequired` exists for this, and the builder has to
    // draw the field without validation demanding it be filled.
    const outcome = await executeStep({ page }, withTarget('waitForElement') as never);

    await browser.close();
    expect(outcome.status).toBe('passed');
  }, 120_000);
});

/**
 * Asserting the state of a control.
 *
 * Before this action existed the only way to check one was to fold the state into the
 * selector — `[aria-checked="true"]` appended to whatever identified the element. That works
 * and reports badly: when the toggle is off the selector matches nothing and the step says
 * the element was not found, sending the tester to look for a control that is on screen in
 * front of them. NCC_TC_00085 needs exactly this, to turn "enable the function" from a
 * configuration change into a check that it is still enabled.
 */
describe('asserting the state of a control', () => {
  const runOnControls = async (sequence: MappedTestStep[]) => {
    const { playwrightService } = await import('./playwright-service');
    return playwrightService.executeTestSequence(savedTest(sequence, '/controls'), 1);
  };

  const stateStep = (selector: string, value: string) => step('assertState', { selector, value });

  it('reads a native checkbox', async () => {
    const result = await runOnControls([
      stateStep('#native-on', 'checked'),
      stateStep('#native-off', 'unchecked'),
    ]);

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => f.error)).toEqual([]);
  }, 90_000);

  it('reads an Angular Material toggle, which has no input at all', async () => {
    // A div with role=switch and aria-checked. This is the shape DMO uses for a function on
    // a machine node, and the reason this action goes through Playwright's accessors rather
    // than looking for a checked property.
    const result = await runOnControls([stateStep('#mat-toggle-on', 'checked')]);

    expect(result.success).toBe(true);
  }, 90_000);

  it('reads enabled, disabled, editable and readonly', async () => {
    const result = await runOnControls([
      stateStep('#live', 'enabled'),
      stateStep('#dead', 'disabled'),
      stateStep('#typable', 'editable'),
      stateStep('#locked', 'readonly'),
    ]);

    const failures = (result.steps ?? []).filter((s) => s.status === 'failed');
    expect(failures.map((f) => `${f.type}: ${f.error}`)).toEqual([]);
  }, 90_000);

  it('does not call a disabled control read-only', async () => {
    const result = await runOnControls([stateStep('#dead-input', 'readonly')]);

    expect(result.success).toBe(false);
    expect((result.steps ?? []).find((s) => s.status === 'failed')).toBeDefined();
  }, 90_000);

  it('says the control was off, not that it was missing', async () => {
    const result = await runOnControls([stateStep('#native-off', 'checked')]);

    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    // The whole point of the action. The old way — a selector with [aria-checked="true"] —
    // could only ever report "not found".
    expect(failure?.error).toContain('was not checked');
    expect(failure?.error).not.toMatch(/not found|no element/i);
  }, 90_000);

  it('waits for a state that arrives late', async () => {
    // #mat-toggle-off flips to checked after 700ms, with no explicit wait in front of it.
    const result = await runOnControls([stateStep('#mat-toggle-off', 'checked')]);

    expect(result.success).toBe(true);
  }, 90_000);

  it('names a state it does not understand instead of calling it false', async () => {
    const result = await runOnControls([stateStep('#native-on', 'ticked')]);

    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    // A typo must not read as "the control is not in that state", which would send someone
    // looking at the application instead of at their test.
    expect(failure?.error).toContain('Unknown state');
    expect(failure?.error).toContain('checked');
  }, 90_000);

  it('distinguishes "cannot be read" from "is off"', async () => {
    // A heading is not a checkable thing. Reporting that as "unchecked" would hide a step
    // pointed at the wrong element.
    const result = await runOnControls([stateStep('#title', 'checked')]);

    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    expect(failure?.error).toContain('could not read');
  }, 90_000);
});

/**
 * A precondition that is already satisfied.
 *
 * The case that prompted this: NCC_TC_00085 begins by enabling two functions on a machine,
 * and on the machine it was to run against both were already enabled. Written with `click`
 * — the only thing the builder could express — the setup step is a toggle, so it turned the
 * first function back OFF, and the test then failed on a tab that legitimately was not
 * there. The failure named the tab, which is three screens away from the mistake.
 *
 * The fix is not a smarter click. It is being able to say what state the test needs, and
 * letting the runner decide whether anything has to happen.
 */
describe('a precondition that is already satisfied', () => {
  const runOnSetup = async (sequence: MappedTestStep[]) => {
    const { playwrightService } = await import('./playwright-service');
    return playwrightService.executeTestSequence(savedTest(sequence, '/setup'), 1);
  };

  const ensure = (selector: string, value: string) => step('ensureState', { selector, value });

  /** The sequence's own steps: result.steps opens with the navigation to the page. */
  const details = (result: { steps?: Array<{ type?: string; details?: string }> }) =>
    (result.steps ?? []).filter((s) => s.type === 'ensureState').map((s) => s.details);

  it('leaves a control that is already in the wanted state alone', async () => {
    const result = await runOnSetup([
      ensure('#fn-already-on', 'checked'),
      // If the step above had toggled, this assertion is what notices.
      step('assertState', { selector: '#fn-already-on', value: 'checked' }),
    ]);

    expect(result.success).toBe(true);
    expect(details(result)[0]).toContain('Already checked');
  }, 90_000);

  it('is what `click` cannot be: clicking the same control turns it off', async () => {
    // The defect, reproduced. Without this the test above proves nothing — a control that
    // ignored clicks would pass it just as well.
    const result = await runOnSetup([
      step('click', { selector: '#fn-already-on' }),
      step('assertState', { selector: '#fn-already-on', value: 'checked' }),
    ]);

    expect(result.success).toBe(false);
    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    expect(failure?.error).toContain('not checked');
  }, 90_000);

  it('changes a control that is in the wrong state, and says so', async () => {
    const result = await runOnSetup([
      ensure('#fn-off', 'checked'),
      step('assertState', { selector: '#fn-off', value: 'checked' }),
    ]);

    expect(result.success).toBe(true);
    expect(details(result)[0]).toContain('Set to checked');
  }, 90_000);

  it('reaches the same state whether the setup had been done or not', async () => {
    // The whole point, in one sequence: the two functions the test needs, one already on and
    // one off, then the same two steps again. A toggle would have undone itself; this ends
    // with the tab visible either way.
    const result = await runOnSetup([
      ensure('#fn-already-on', 'checked'),
      ensure('#fn-off', 'checked'),
      ensure('#fn-already-on', 'checked'),
      ensure('#fn-off', 'checked'),
      step('assert', { selector: '#tab' }),
    ]);

    expect(result.success).toBe(true);
    expect(details(result)).toEqual([
      expect.stringContaining('Already checked'),
      expect.stringContaining('Set to checked'),
      expect.stringContaining('Already checked'),
      expect.stringContaining('Already checked'),
    ]);
  }, 90_000);

  it('works on a native checkbox too, in both directions', async () => {
    const result = await runOnSetup([
      ensure('#box-on', 'unchecked'),
      ensure('#box-off', 'checked'),
      step('assertState', { selector: '#box-on', value: 'unchecked' }),
      step('assertState', { selector: '#box-off', value: 'checked' }),
    ]);

    expect(result.success).toBe(true);
  }, 90_000);

  it('refuses a state the application decides, naming it', async () => {
    // "enabled" is not something a test sets — it follows from permissions and from the
    // record. Clicking and hoping would report whatever happened next as the outcome.
    const result = await runOnSetup([ensure('#fn-off', 'enabled')]);

    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    expect(failure?.error).toContain('assertState');
    expect(failure?.error).toContain('checked, unchecked');
  }, 90_000);

  it('says it cannot read the control rather than clicking a guess', async () => {
    const result = await runOnSetup([ensure('#label', 'checked')]);

    const failure = (result.steps ?? []).find((s) => s.status === 'failed');
    expect(failure?.error).toContain('Could not read the checked state');
    // And it must not have clicked anything in the meantime.
    expect(failure?.error).not.toContain('after being clicked');
  }, 90_000);
});

describe('interactions a click and a typed value cannot stand in for', () => {
  const run = async (sequence: MappedTestStep[], vars?: Record<string, string>) => {
    const { playwrightService } = await import('./playwright-service');
    const result = await playwrightService.executeTestSequence(
      savedTest(sequence, '/interactions'),
      1,
      undefined,
      undefined,
      vars,
    );
    const failures = (result.steps ?? [])
      .filter((s) => s.status === 'failed')
      .map((f) => `${f.type}: ${f.error}`);
    return { result, failures };
  };

  it('submits a form with Enter, after the value it submits', async () => {
    const { failures } = await run([
      step('input', { selector: '#q', value: 'invoices' }),
      step('pressKey', { selector: '#q', value: 'Enter' }),
      step('assertTextContains', { selector: '#out', value: 'searched invoices' }),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('double-clicks, right-clicks and drags', async () => {
    const { failures } = await run([
      step('doubleClick', { selector: '#dbl' }),
      step('assertTextContains', { selector: '#out', value: 'double' }),
      step('rightClick', { selector: '#ctx' }),
      step('assertTextContains', { selector: '#out', value: 'context' }),
      step('dragAndDrop', { selector: '#src', value: '#dst' }),
      step('assertTextContains', { selector: '#out', value: 'dropped' }),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('uploads a file through the input, and through the button that opens the chooser', async () => {
    const { failures } = await run([
      step('uploadFile', { selector: '#file', value: 'orders.csv|a,b,c' }),
      step('assertTextContains', { selector: '#out', value: 'file orders.csv text/csv a,b,c' }),
      step('uploadFile', { selector: '#pick', value: 'notes.txt|hello' }),
      step('assertTextContains', { selector: '#out', value: 'file notes.txt text/plain hello' }),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('answers dialogs in the order given, and dismisses one nobody answered', async () => {
    const { failures } = await run([
      step('handleDialog', { value: 'accept' }),
      step('handleDialog', { value: 'accept:Ada' }),
      step('click', { selector: '#ask' }),
      step('assertTextContains', { selector: '#out', value: 'confirmed' }),
      step('click', { selector: '#prompt' }),
      step('assertTextContains', { selector: '#out', value: 'name Ada' }),
      step('click', { selector: '#ask' }),
      step('assertTextContains', { selector: '#out', value: 'cancelled' }),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('stores a text for later steps without writing into the variables it was given', async () => {
    const vars = { baseUrl };
    const { failures } = await run(
      [
        step('storeText', { selector: '#order', value: 'orderNo' }),
        step('input', { selector: '#q', value: '{{orderNo}}' }),
        step('pressKey', { selector: '#q', value: 'Enter' }),
        step('assertTextContains', { selector: '#out', value: 'searched Order 4711' }),
      ],
      vars,
    );
    expect(failures).toEqual([]);
    expect(vars).toEqual({ baseUrl });
  }, 60_000);

  it('follows a link into a new tab and comes back when it is closed', async () => {
    const { failures } = await run([
      step('click', { selector: '#open' }),
      step('switchTab'),
      step('assertTextContains', { selector: '#title', value: 'Second page' }),
      step('closeTab'),
      step('assertTextContains', { selector: '#title', value: 'Interactions' }),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('sets cookies and localStorage, and runs a script that checks them', async () => {
    const { failures } = await run([
      step('setCookie', { value: 'flavour=oat' }),
      step('executeScript', { value: "return document.cookie.includes('flavour=oat')" }),
      step('setLocalStorage', { value: 'k=v=w' }),
      step('executeScript', { value: "localStorage.getItem('k') === 'v=w'" }),
      step('clearCookies'),
      step('executeScript', { value: "document.cookie === ''" }),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('fails a script that returns false or throws', async () => {
    // Separate runs: a saved test stops at its first failed step.
    const returnedFalse = await run([step('executeScript', { value: 'false' })]);
    expect(returnedFalse.failures).toEqual(['executeScript: The script returned false.']);
    const threw = await run([step('executeScript', { value: "throw new Error('boom')" })]);
    expect(threw.failures).toEqual([expect.stringContaining('boom')]);
  }, 60_000);
});

describe('parsing the values of the new actions', () => {
  it('reads uploads, dialog answers and assignments', async () => {
    const { parseUploadValue, parseDialogAnswer, parseAssignment } =
      await import('./step-executor');
    expect(parseUploadValue('../etc/passwd')).toHaveProperty('error');
    expect(parseUploadValue('a.json|{}')).toMatchObject({
      name: 'a.json',
      mimeType: 'application/json',
    });
    expect(parseDialogAnswer('')).toEqual({ accept: true });
    expect(parseDialogAnswer('Dismiss')).toEqual({ accept: false });
    expect(parseDialogAnswer('accept:a:b')).toEqual({ accept: true, promptText: 'a:b' });
    expect(parseDialogAnswer('maybe')).toBeNull();
    expect(parseAssignment('a=b=c')).toEqual({ name: 'a', value: 'b=c' });
    expect(parseAssignment('=x')).toBeNull();
  });
});

describe('conditions, loops and generated values', () => {
  const run = async (sequence: MappedTestStep[]) => {
    const { playwrightService } = await import('./playwright-service');
    const result = await playwrightService.executeTestSequence(
      savedTest(sequence, '/interactions'),
      1,
    );
    const failures = (result.steps ?? [])
      .filter((s) => s.status === 'failed')
      .map((f) => `${f.type}: ${f.error}`);
    return { result, failures };
  };

  it('takes the else branch for an element that is not on the page, without waiting for it', async () => {
    const started = Date.now();
    const { result, failures } = await run([
      step('if', { selector: '#cookie-banner', value: 'visible' }),
      step('click', { selector: '#cookie-banner' }),
      step('else'),
      step('input', { selector: '#q', value: 'no banner' }),
      step('endIf'),
      step('pressKey', { selector: '#q', value: 'Enter' }),
      step('assertTextContains', { selector: '#out', value: 'searched no banner' }),
    ]);
    expect(failures).toEqual([]);
    expect(result.success).toBe(true);
    // The missing element answered "false" at once; a wait would have cost the full timeout.
    expect(Date.now() - started).toBeLessThan(DEFAULT_WAIT_TIMEOUT_MS + 10_000);
    expect((result.steps ?? []).some((s) => s.type === 'click')).toBe(false);
  }, 60_000);

  it('repeats a body with loopIndex, and runs a condition on values', async () => {
    const { result, failures } = await run([
      step('repeat', { value: '3' }),
      step('input', { selector: '#q', value: 'row {{loopIndex}}' }),
      step('pressKey', { selector: '#q', value: 'Enter' }),
      step('endLoop'),
      step('assertTextContains', { selector: '#out', value: 'searched row 3' }),
      step('storeText', { selector: '#out', value: 'last' }),
      step('if', { value: '{{last}} contains row 3' }),
      step('input', { selector: '#q', value: 'matched' }),
      step('endIf'),
    ]);
    expect(failures).toEqual([]);
    expect((result.steps ?? []).filter((s) => s.type === 'pressKey')).toHaveLength(3);
    expect((result.steps ?? []).filter((s) => s.type === 'input').at(-1)?.status).toBe('passed');
  }, 60_000);

  it('makes up a value once and uses it twice', async () => {
    const { failures } = await run([
      step('setVariable', { value: 'email={{$randomEmail}}' }),
      step('input', { selector: '#q', value: '{{email}}' }),
      step('pressKey', { selector: '#q', value: 'Enter' }),
      step('storeText', { selector: '#out', value: 'shown' }),
      step('if', { value: '{{shown}} == searched {{email}}' }),
      step('else'),
      step('executeScript', { value: 'false' }),
      step('endIf'),
    ]);
    expect(failures).toEqual([]);
  }, 60_000);

  it('refuses a test whose blocks do not close, before running anything', async () => {
    const { result } = await run([
      step('if', { value: 'true' }),
      step('click', { selector: '#dbl' }),
    ]);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Step 1: this "if" has no "endIf".');
    expect(result.steps ?? []).toEqual([]);
  }, 60_000);
});

describe('compareValues', () => {
  it('compares strings, numbers and flags', async () => {
    const { compareValues } = await import('./step-executor');
    expect(compareValues('Paid == Paid')).toEqual({ value: true });
    expect(compareValues('Paid != Paid')).toEqual({ value: false });
    expect(compareValues('10 > 9')).toEqual({ value: true });
    expect(compareValues('Order 4711 contains 4711')).toEqual({ value: true });
    expect(compareValues('Order 4711 not contains 4711')).toEqual({ value: false });
    expect(compareValues('true')).toEqual({ value: true });
    expect(compareValues('abc > 3')).toHaveProperty('error');
    expect(compareValues('just words')).toHaveProperty('error');
  });
});

describe('runBounded: a step the run can stop', () => {
  it('does not start the work when the run had already stopped', async () => {
    const controller = new AbortController();
    controller.abort(new RunStoppedError('cancelled', 'Not run: the run was cancelled.'));
    const work = vi.fn(async () => 'ran');
    const teardown = vi.fn(async () => {});

    await expect(runBounded(work, { signal: controller.signal, teardown })).rejects.toMatchObject({
      kind: 'cancelled',
      message: 'the run was cancelled.',
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('on a stop, tears the session down and waits for the abandoned work before answering', async () => {
    const controller = new AbortController();
    const order: string[] = [];
    let release!: () => void;
    // The work holds until the teardown, the way a page.evaluate holds until its page closes.
    const work = () =>
      new Promise<string>((_, reject) => {
        release = () => {
          order.push('work ended');
          reject(new Error('Target page, context or browser has been closed'));
        };
      });
    const teardown = vi.fn(async () => {
      order.push('teardown');
      setTimeout(() => release(), 20);
    });

    const bounded = runBounded(work, { signal: controller.signal, teardown });
    setTimeout(
      () => controller.abort(new RunStoppedError('timed_out', 'Not run: past its limit.')),
      10,
    );

    await expect(bounded).rejects.toBeInstanceOf(StepInterruptedError);
    await expect(bounded).rejects.toMatchObject({ kind: 'timed_out' });
    expect(order).toEqual(['teardown', 'work ended']);
  });

  it('ends a step at its own deadline, with no run signal at all', async () => {
    const teardown = vi.fn(async () => {});
    const started = Date.now();

    await expect(
      runBounded(() => new Promise(() => {}), { deadlineMs: 50, teardown, settleMs: 10 }),
    ).rejects.toMatchObject({ kind: 'timed_out', message: expect.stringMatching(/deadline/) });
    expect(teardown).toHaveBeenCalledTimes(1);
    // The work ignores the teardown, so the answer comes at deadline + settle, not never.
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('leaves a step that ends in time alone, and lets go of the signal', async () => {
    const controller = new AbortController();
    const teardown = vi.fn(async () => {});
    const remove = vi.spyOn(controller.signal, 'removeEventListener');

    await expect(
      runBounded(async () => 'done', { signal: controller.signal, deadlineMs: 1_000, teardown }),
    ).resolves.toBe('done');
    await expect(
      runBounded(
        async () => {
          throw new Error('the step failed on its own');
        },
        { signal: controller.signal, teardown },
      ),
    ).rejects.toThrow('the step failed on its own');
    controller.abort();

    expect(teardown).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it('makes room for a wait the test declared longer than the default deadline', () => {
    expect(stepDeadlineMs({})).toBe(STEP_DEADLINE_MS);
    expect(stepDeadlineMs({ 'mailpit.timeout': '30' })).toBe(STEP_DEADLINE_MS);
    const long = STEP_DEADLINE_MS / 1000 + 600;
    expect(stepDeadlineMs({ 'db.timeout': String(long) })).toBe(long * 1000 + 30_000);
  });

  it('ends a custom action whose script never settles by closing its own browser', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<p id="x">x</p>');
      const started = Date.now();
      // The custom-action path of executeScript: a function body with args and element.
      const step = {
        id: 's1',
        action: { id: 'executeScript', name: 'Hangs' },
        value: 'return new Promise(() => {});',
        args: { who: 'me' },
        targetElement: { selector: '#x' },
      } as unknown as MappedTestStep;

      await expect(
        runBounded(() => executeStep({ page }, step), {
          deadlineMs: 300,
          teardown: () => browser.close(),
        }),
      ).rejects.toMatchObject({ kind: 'timed_out' });

      expect(browser.isConnected()).toBe(false);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointText on a chart drawn as SVG or as canvas (TD-010)', () => {
  it('reads the same text for an SVG chart, a canvas chart and a plain wrapper', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<svg id="svg" width="100" height="40"><text x="5" y="20">25.0 Weight Average (g)</text></svg>' +
          '<div id="wrap"><svg width="100" height="40"><text x="5" y="20">25.0</text></svg> Title</div>' +
          '<div id="cv"><canvas width="100" height="40"></canvas> Title</div>' +
          '<div id="cv0"><canvas width="100" height="40"></canvas></div>' +
          '<p id="plain">Plain text</p>',
      );
      const read = async (selector: string) => {
        const step = {
          id: 's1',
          action: { id: 'checkpointText', name: 'Checkpoint text' },
          value: 'chart',
          targetElement: { selector },
        } as unknown as MappedTestStep;
        const outcome = await executeStep({ page }, step);
        return (outcome.checkpoint?.data as { texts: string[] }).texts;
      };
      const svg = await read('#svg');
      const cv0 = await read('#cv0');
      expect(svg.map((t) => t.trim())).toEqual(cv0.map((t) => t.trim()));
      expect((await read('#wrap')).map((t) => t.trim())).toEqual(
        (await read('#cv')).map((t) => t.trim()),
      );
      expect(await read('#plain')).toEqual(['Plain text']);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointText keeps the spacing the page renders when it holds an svg (TD-034)', () => {
  it('reads a step number and its label as innerText does, with or without an icon', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<ol id="plain" style="display:flex;gap:4px"><li><span>1</span><span style="display:block">Link Existing</span></li></ol>' +
          '<ol id="icon" style="display:flex;gap:4px"><li><span>1</span><span style="display:block">Link Existing</span><svg width="10" height="10"><text>x</text></svg></li></ol>',
      );
      const read = async (selector: string) => {
        const step = {
          id: 's1',
          action: { id: 'checkpointText', name: 'Checkpoint text' },
          value: 'steps',
          targetElement: { selector },
        } as unknown as MappedTestStep;
        const outcome = await executeStep({ page }, step);
        return (outcome.checkpoint?.data as { texts: string[] }).texts;
      };
      const plain = await read('#plain');
      const icon = await read('#icon');
      expect(plain[0].replace(/\s+/g, ' ').trim()).toBe('1 Link Existing');
      expect(icon[0].replace(/\s+/g, ' ').trim()).toBe('1 Link Existing');
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointTable reads every cell with one text rule (TD-009)', () => {
  it('a cell with an svg and a cell without read the same text', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<table id="t"><tr>' +
          '<td><svg width="10" height="10"><text>lbl</text></svg><span style="display:none">g</span>a</td>' +
          '<td><span style="display:none">g</span>a</td>' +
          '<td><svg width="10" height="10"></svg>  b\n  c </td>' +
          '<td>  b\n  c </td>' +
          '</tr></table>',
      );
      const step = {
        id: 's1',
        action: { id: 'checkpointTable', name: 'Checkpoint table' },
        value: 'tbl',
        targetElement: { selector: '#t' },
      } as unknown as MappedTestStep;
      const outcome = await executeStep({ page }, step);
      const rows = (outcome.checkpoint?.data as { rows: string[][] }).rows;
      expect(rows[0][0]).toBe(rows[0][1]);
      expect(rows[0][2]).toBe(rows[0][3]);
      expect(rows[0][0]).not.toContain('g');
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointTable counts only displayed rows (TD-037)', () => {
  it('leaves out rows that are display:none, visibility:hidden or inside a hidden parent', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<table id="t"><tbody>' +
          '<tr><td>shown</td></tr>' +
          '<tr style="display:none"><td>gone</td></tr>' +
          '<tr style="visibility:hidden"><td>ghost</td></tr>' +
          '</tbody><tbody style="display:none"><tr><td>nested</td></tr></tbody></table>',
      );
      const step = {
        id: 's1',
        action: { id: 'checkpointTable', name: 'Checkpoint table' },
        value: 'tbl',
        targetElement: { selector: '#t' },
      } as unknown as MappedTestStep;
      const outcome = await executeStep({ page }, step);
      const rows = (outcome.checkpoint?.data as { rows: string[][] }).rows;
      expect(rows).toEqual([['shown']]);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointTable waits for the rows to settle (TD-039)', () => {
  it('reads the rows left after a refresh that replaces them, not the ones being replaced', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<table id="t"><tbody id="b">' +
          Array.from({ length: 8 }, (_, i) => `<tr><td>old${i}</td></tr>`).join('') +
          '</tbody></table>' +
          // The refresh after an edit: the rows are replaced a moment after the step starts.
          '<script>setTimeout(function(){document.getElementById("b").innerHTML="<tr><td>new</td></tr>";},300);</script>',
      );
      const step = {
        id: 's1',
        action: { id: 'checkpointTable', name: 'Checkpoint table' },
        value: 'tbl',
        targetElement: { selector: '#t' },
      } as unknown as MappedTestStep;
      const outcome = await executeStep({ page }, step);
      const rows = (outcome.checkpoint?.data as { rows: string[][] }).rows;
      expect(rows).toEqual([['new']]);
    } finally {
      await browser.close().catch(() => {});
    }
  });

  it('waits for the reload request when the old rows stay unchanged while it is in flight', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      // The listing reload answers after 1.5 s: until then the old rows sit still, longer than
      // the 500 ms the rows alone must be unchanged.
      await page.route('**/listing', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await route.fulfill({ status: 200, contentType: 'text/plain', body: 'new' });
      });
      await page.goto('about:blank');
      await page.setContent(
        '<table id="t"><tbody id="b">' +
          Array.from({ length: 8 }, (_, i) => `<tr><td>old${i}</td></tr>`).join('') +
          '</tbody></table>',
      );
      const step = {
        id: 's1',
        action: { id: 'checkpointTable', name: 'Checkpoint table' },
        value: 'tbl',
        targetElement: { selector: '#t' },
      } as unknown as MappedTestStep;
      // The tracker starts with the first step of a test, before the edit fires the reload.
      const run = executeStep({ page }, step);
      await page.evaluate(() => {
        void fetch('http://wfm.test/listing')
          .then((r) => r.text())
          .then((text) => {
            document.getElementById('b')!.innerHTML = `<tr><td>${text}</td></tr>`;
          });
      });
      const outcome = await run;
      const rows = (outcome.checkpoint?.data as { rows: string[][] }).rows;
      expect(rows).toEqual([['new']]);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointText on a selector that also matches hidden nodes (TD-008)', () => {
  it('records only what a person can see', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<div class="t">Visible header</div>' +
          '<div style="display:none"><div class="t">Release</div></div>' +
          '<div class="t" style="display:none">Tare</div>' +
          '<div class="t" style="visibility:hidden">Ghost</div>',
      );
      const step = {
        id: 's1',
        action: { id: 'checkpointText', name: 'Checkpoint text' },
        value: 'detail',
        targetElement: { selector: '.t' },
      } as unknown as MappedTestStep;
      const outcome = await executeStep({ page }, step);
      const texts = (outcome.checkpoint?.data as { texts: string[] }).texts;
      expect(texts.filter((t) => t.trim() !== '')).toEqual(['Visible header']);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointText on a <select> (TD-021)', () => {
  it('records the label of the chosen option, not its value attribute', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      // AngularJS gives the option it picks for a model it does not know the value "?"; another
      // framework gives "" or an id. The page shows the same label either way.
      await page.setContent(
        '<select id="a"><option value="?" selected>[Report] RJ test</option></select>' +
          '<select id="b"><option value="">other</option><option value="94" selected>[Report] RJ test</option></select>' +
          '<select id="c"><option value="1">first</option></select>',
      );
      const read = async (selector: string) => {
        const step = {
          id: 's1',
          action: { id: 'checkpointText', name: 'Checkpoint text' },
          value: 'sel',
          targetElement: { selector },
        } as unknown as MappedTestStep;
        const outcome = await executeStep({ page }, step);
        return (outcome.checkpoint?.data as { texts: string[] }).texts;
      };
      expect(await read('#a')).toEqual(['[Report] RJ test']);
      expect(await read('#b')).toEqual(['[Report] RJ test']);
      expect(await read('#c')).toEqual(['first']);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('checkpointText on a node that is attached before it is shown (TD-023)', () => {
  it('waits for the text to be visible instead of recording []', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      // A date trigger the framework attaches empty and hidden, then fills and shows.
      await page.setContent(
        '<button id="d" style="display:none"></button>' +
          '<script>setTimeout(() => {' +
          'const b = document.getElementById("d"); b.textContent = " 7D "; b.style.display = "";' +
          '}, 600);</script>',
      );
      const step = {
        id: 's1',
        action: { id: 'checkpointText', name: 'Checkpoint text' },
        value: 'date-filter',
        targetElement: { selector: '#d' },
      } as unknown as MappedTestStep;
      const outcome = await executeStep({ page }, step);
      const texts = (outcome.checkpoint?.data as { texts: string[] }).texts;
      expect(texts.map((t) => t.trim())).toEqual(['7D']);
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

describe('queued dialog answers nobody consumed', () => {
  it('are counted so the run can report them', async () => {
    const { queueDialogAnswer, unusedDialogAnswers } = await import('./step-executor');
    const page = { on: () => undefined } as never;
    expect(unusedDialogAnswers(page)).toBe(0);
    queueDialogAnswer(page, { accept: true } as never);
    expect(unusedDialogAnswers(page)).toBe(1);
  });
});
