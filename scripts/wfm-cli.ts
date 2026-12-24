/**
 * The command a pipeline actually runs.
 *
 * Everything needed to run a plan from CI existed as HTTP endpoints and nothing tied them
 * together: a build step had to POST a run, learn its id from the response body, poll an
 * endpoint it had to know about, decide for itself what counts as a failure, and fetch a
 * report in a format it could publish. Every team would have written the same hundred lines
 * of shell, slightly differently, and each one would have got the exit code wrong in its own
 * way — the failure mode that matters, because a pipeline step that exits 0 on a failed test
 * run is worse than no pipeline step.
 *
 * It speaks /api/v1 only, the API that promises to stay put and the only one a key with scopes
 * opens. It has no imports on purpose: the server hands out its own build of it at /cli/wfm.mjs,
 * so a pipeline downloads the CLI that matches the server it talks to and needs nothing else.
 *
 * Exit codes are the interface:
 *   0  the run passed
 *   1  the run finished and something in it failed
 *   2  the command could not be carried out (bad usage, no credentials, no server)
 */

export const EXIT_PASSED = 0;
export const EXIT_RUN_FAILED = 1;
export const EXIT_TOOL_ERROR = 2;

type Command =
  'run' | 'status' | 'junit' | 'export' | 'tests' | 'units' | 'compare' | 'hub' | 'help';

export interface CliOptions {
  command: Command;
  target?: string;
  baseUrl?: string;
  apiKey?: string;
  wait: boolean;
  timeoutSeconds: number;
  pollSeconds: number;
  junitPath?: string;
  htmlPath?: string;
  pdfPath?: string;
  allurePath?: string;
  environmentId?: number;
  updateBaselines: boolean;
  json: boolean;
  idempotencyKey?: string;
  /** Send the build, commit and branch read from the CI's environment. On unless --no-ci. */
  ci: boolean;
  /** `wfm tests export|import`: the tests as a file (server/integrations/test-bundle.ts). */
  testsAction?: 'export' | 'import';
  /** A project id, or `none` for tests in no project. */
  project?: string;
  format?: 'yaml' | 'json' | 'gherkin';
  outPath?: string;
  dryRun?: boolean;
  bddMode?: 'manual' | 'cucumber';
  bddProfile?: string;
  bddRevision?: string;
  /** run: only the tests the files changed since this git ref affect (server/execution/test-impact.ts). */
  changedSince?: string;
  /** run: the same, from a file listing the changed files one per line. */
  changedFilesPath?: string;
  /** `wfm units <runId> <unitId>`: the unit whose attempts and rows to show. */
  unitId?: string;
  /** `wfm compare`: the plan, the two environments, and what fails the step. */
  planId?: string;
  baselineEnvironmentId?: number;
  candidateEnvironmentId?: number;
  /** `wfm compare`: where each version answers, and where the tests were recorded. */
  baselineUrl?: string;
  candidateUrl?: string;
  recordedUrl?: string;
  compareMode?: 'sequential' | 'parallel';
  /** `wfm compare`: seconds the candidate waits after the baseline ended (sequential). */
  candidateDelaySeconds?: number;
  /** `wfm compare`: an ended run to take as the baseline instead of running the reference side again. */
  baselineRunId?: string;
  /** `wfm compare`: a JSON file with the comparison policy (tolerances and switches). */
  policyPath?: string;
  comparisonName?: string;
  failOn?: string[];
  /** `wfm hub import|audit|job`: the QA hub import (server/http/qa-hub-service.ts). */
  hubAction?: 'import' | 'audit' | 'job';
  hubModules?: string[];
  featureHighlights?: string[];
  sync?: boolean;
  includeDeprecated?: boolean;
  updateChanged?: boolean;
  limit?: number;
}

export interface CliIo {
  fetchImpl: typeof fetch;
  writeFile: (path: string, contents: string | Uint8Array) => Promise<void>;
  appendFile: (path: string, contents: string) => Promise<void>;
  log: (line: string) => void;
  error: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  env: Record<string, string | undefined>;
  /** For `wfm tests import` and `--changed-files`. */
  readFile?: (path: string) => Promise<string>;
  /** For `--changed-since`: the files changed between the ref and HEAD, from git. */
  changedFilesSince?: (ref: string) => Promise<string[]>;
}

export const USAGE = `wfm — run WebFlowMaster test plans from a pipeline

Usage:
  wfm run <planId> [--wait] [--junit <file>] [--html <file>] [--pdf <file>] [--allure <file>]
                   [--environment <id>] [--update-baselines]
                   [--changed-since <git ref> | --changed-files <file>]
  wfm status <runId>
  wfm junit <runId> [--junit <file>]
  wfm export <runId> [--html <file>] [--pdf <file>] [--allure <file>]
  wfm units <runId> [<unitId>] [--json]
  wfm compare --plan <planId> [--baseline <environmentId>] [--candidate <environmentId>]
              [--baseline-url <url>] [--candidate-url <url>] [--recorded-url <url>]
              [--wait] [--fail-on different,outcome_mismatch] [--mode sequential|parallel]
              [--candidate-delay <seconds>] [--baseline-run <runId>] [--policy <file>]
              [--name <name>]
              [--html <file>] [--pdf <file>]
  wfm tests export [--project <id|none>] [--format yaml|json|gherkin] [--out <file>]
  wfm tests import <file> [--project <id>] [--dry-run]
  wfm hub import <module>[,<module>...] [--project <id>] [--feature-highlights <page>[,<page>...]]
                 [--sync] [--include-deprecated] [--update-changed] [--wait]
  wfm hub audit [<module>[,<module>...]] [--project <id>] [--limit <n>] [--json]
  wfm hub job <jobId> [--wait]

Options:
  --url <url>            Server base URL (default: $WFM_URL)
  --key <key>            API key (default: $WFM_API_KEY). Needs runs:write to start a run, runs:read to read one.
  --wait                 Wait for the run to finish and exit non-zero if it failed
  --timeout <seconds>    How long to wait before giving up (default: 1800)
  --poll <seconds>       How often to ask whether it has finished (default: 5)
  --junit <file>         Write the run's JUnit XML here once it has finished
  --html <file>          Write the self-contained HTML report here once it has finished
  --pdf <file>           Write the PDF report here once it has finished
  --allure <file>        Write a zip of Allure results here once it has finished
  --environment <id>     Run against this environment
  --update-baselines     Accept this run's screenshots as the new visual baselines
  --idempotency-key <k>  Start at most one run for this key (default: $WFM_IDEMPOTENCY_KEY).
                         Pass the build id, and a re-run of the same step follows the run
                         it already started instead of starting another.
  --changed-since <ref>  Run only the tests the files changed since this git ref affect
                         (git diff <ref>...HEAD), by the organization's impact map
  --changed-files <file> The same, from a file listing the changed files, one per line
  --no-ci                Do not send the build, commit and branch read from the CI's environment
  --json                 Print the final run as JSON
  --project <id|none>    tests: the project to export, or where imported new tests go
  --format <format>      tests export: yaml, json or gherkin (default: yaml)
  --out <file>           tests export: where to write it (default: server filename, or tests.wfm.yaml / tests.feature)
  --dry-run              tests import: say what would change, change nothing
  --bdd-mode             tests import: manual or cucumber
  --bdd-profile          cucumber import: authorized destination profile UUID
  --bdd-revision         cucumber import: pinned destination support revision
  --feature-highlights   hub import: only cases of these pages (feature highlights), comma separated
  --sync                 hub import: also refresh the tests that exist (taxonomy, title, manual steps
                         text); never a recorded or automated sequence, fixtures, preconditions or cleanups
  --include-deprecated   hub import: also import cases deprecated in the hub (default: active only)
  --update-changed       hub import: rewrite imported manual tests whose case changed in the hub
  --limit <n>            hub audit: most items per list (default: 100)
  --plan <id>            compare: the plan to run on both environments
  --baseline <id>        compare: the environment that is the reference
  --candidate <id>       compare: the environment under judgement (default: the baseline's)
  --baseline-url <url>   compare: where the reference version answers
  --candidate-url <url>  compare: where the version under judgement answers
  --recorded-url <url>   compare: the address the tests were recorded on, replaced on both sides
  --mode <mode>          compare: sequential (default) or parallel
  --candidate-delay <s>  compare: seconds the candidate waits after the baseline has ended, for a
                         system that keeps working after a run (sequential only, up to 7200)
  --baseline-run <id>    compare: take this ended baseline run of an earlier comparison as the
                         baseline instead of running the reference side again (sequential only)
  --policy <file>        compare: a JSON file with the comparison policy, such as
                         {"performance":{"mode":"off"}}; what it leaves out keeps its default
  --name <name>          compare: a name for the comparison, such as the migration
  --fail-on <verdicts>   compare: the test verdicts that fail the step, comma separated, from
                         different, outcome_mismatch, both_failed, not_comparable, equivalent
                         (default: different,outcome_mismatch)

wfm hub imports whole QA hub modules as a background job (needs the qa-hub:write scope; audit and
job need qa-hub:read). It is idempotent: a case a test of the project already holds is reported as
already imported, a re-run only picks up what is left. Without --wait it prints the job id; with
--wait it polls, prints the summary and exits 1 when a case failed.

wfm units lists what a run expected — one unit per test, browser, language and device — and,
given a unit, every attempt at it and every dataset row of each, with links to their evidence.

wfm compare runs the plan on two environments and compares the results test by test. With --wait
it exits 1 when a test has a verdict in --fail-on, when nothing could be compared, or when the
comparison ended in error; --html and --pdf write the parity report.

wfm tests keeps a project's tests in a repository: export them in a pipeline and commit the file,
or import the file a pull request changed. It needs a full-access API key (one without scopes).
Gherkin exports web tests only; imported .feature prose becomes manual steps unless WFM metadata restores actions.

On GitHub Actions it also sets the step outputs run-id, status and report-url, and writes a
summary of the run to the job's page.

Exit codes: 0 passed · 1 the run (or the comparison) failed · 2 the command could not be carried out
`;

const defaults = (command: Command): CliOptions => ({
  command,
  wait: false,
  timeoutSeconds: 1800,
  pollSeconds: 5,
  updateBaselines: false,
  json: false,
  ci: true,
});

export function parseArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): CliOptions | { error: string } {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h')
    return defaults('help');
  if (
    command !== 'run' &&
    command !== 'status' &&
    command !== 'junit' &&
    command !== 'export' &&
    command !== 'tests' &&
    command !== 'units' &&
    command !== 'compare' &&
    command !== 'hub'
  ) {
    return { error: `Unknown command "${command}".` };
  }

  const options: CliOptions = {
    ...defaults(command),
    baseUrl: env.WFM_URL,
    apiKey: env.WFM_API_KEY,
    idempotencyKey: env.WFM_IDEMPOTENCY_KEY || undefined,
  };

  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const argument = rest[i];
    const value = () => rest[++i];
    switch (argument) {
      case '--url':
        options.baseUrl = value();
        break;
      case '--key':
        options.apiKey = value();
        break;
      case '--wait':
        options.wait = true;
        break;
      case '--update-baselines':
        options.updateBaselines = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--no-ci':
        options.ci = false;
        break;
      case '--junit':
        options.junitPath = value();
        break;
      case '--html':
        options.htmlPath = value();
        break;
      case '--pdf':
        options.pdfPath = value();
        break;
      case '--allure':
        options.allurePath = value();
        break;
      case '--timeout':
        options.timeoutSeconds = Number(value());
        break;
      case '--poll':
        options.pollSeconds = Number(value());
        break;
      case '--environment':
        options.environmentId = Number(value());
        break;
      case '--idempotency-key':
        options.idempotencyKey = value();
        break;
      case '--project':
        options.project = value();
        break;
      case '--format':
        options.format = value() as CliOptions['format'];
        break;
      case '--out':
        options.outPath = value();
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--bdd-mode':
        options.bddMode = value() as CliOptions['bddMode'];
        break;
      case '--bdd-profile':
        options.bddProfile = value();
        break;
      case '--bdd-revision':
        options.bddRevision = value();
        break;
      case '--changed-since':
        options.changedSince = value();
        break;
      case '--changed-files':
        options.changedFilesPath = value();
        break;
      case '--plan':
        options.planId = value();
        break;
      case '--baseline':
        options.baselineEnvironmentId = Number(value());
        break;
      case '--candidate':
        options.candidateEnvironmentId = Number(value());
        break;
      case '--baseline-url':
        options.baselineUrl = value();
        break;
      case '--candidate-url':
        options.candidateUrl = value();
        break;
      case '--recorded-url':
        options.recordedUrl = value();
        break;
      case '--mode':
        options.compareMode = value() as CliOptions['compareMode'];
        break;
      case '--candidate-delay':
        options.candidateDelaySeconds = Number(value());
        break;
      case '--baseline-run':
        options.baselineRunId = value();
        break;
      case '--policy':
        options.policyPath = value();
        break;
      case '--name':
        options.comparisonName = value();
        break;
      case '--feature-highlights':
        options.featureHighlights = (value() ?? '')
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        break;
      case '--sync':
        options.sync = true;
        break;
      case '--include-deprecated':
        options.includeDeprecated = true;
        break;
      case '--update-changed':
        options.updateChanged = true;
        break;
      case '--limit':
        options.limit = Number(value());
        break;
      case '--fail-on':
        options.failOn = (value() ?? '')
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        break;
      default:
        if (argument.startsWith('-')) return { error: `Unknown option "${argument}".` };
        positional.push(argument);
    }
  }

  if (command === 'tests') {
    const [action, file] = positional;
    if (action !== 'export' && action !== 'import')
      return { error: 'tests needs export or import. See --help.' };
    if (action === 'import' && !file) return { error: 'tests import needs the file. See --help.' };
    if (options.bddMode || options.bddProfile || options.bddRevision) {
      if (action !== 'import' || (options.bddMode !== 'manual' && options.bddMode !== 'cucumber'))
        return { error: 'BDD options require tests import and --bdd-mode manual or cucumber.' };
      if (options.bddMode === 'cucumber' && (!options.bddProfile || !options.bddRevision))
        return { error: 'Cucumber import requires --bdd-profile and --bdd-revision.' };
      if (options.bddMode === 'manual' && (options.bddProfile || options.bddRevision))
        return { error: 'Manual import does not use a Cucumber profile.' };
    }
    if (
      options.format &&
      options.format !== 'yaml' &&
      options.format !== 'json' &&
      options.format !== 'gherkin'
    )
      return { error: '--format is yaml, json or gherkin.' };
    if (
      options.project !== undefined &&
      options.project !== 'none' &&
      !/^\d+$/.test(options.project)
    ) {
      return { error: '--project is a project id, or none.' };
    }
    if (action === 'import' && options.project === 'none') options.project = undefined;
    return { ...options, testsAction: action, target: file };
  }

  if (command === 'compare') return compareOptions(options, positional);
  if (command === 'hub') return hubOptions(options, positional);

  options.target = positional[0];
  if (!options.target) return { error: `${command} needs an id. See --help.` };
  if (command === 'units') {
    if (positional[1] !== undefined && !/^u_[0-9a-f]{24}$/.test(positional[1]))
      return { error: 'A unit id is u_ and 24 hex characters, as wfm units lists them.' };
    options.unitId = positional[1];
  }
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0) {
    return { error: '--timeout must be a positive number of seconds.' };
  }
  if (!Number.isFinite(options.pollSeconds) || options.pollSeconds <= 0) {
    return { error: '--poll must be a positive number of seconds.' };
  }
  if (options.environmentId !== undefined && !Number.isFinite(options.environmentId)) {
    return { error: '--environment must be an environment id.' };
  }
  if (options.idempotencyKey !== undefined && !options.idempotencyKey.trim()) {
    return { error: '--idempotency-key needs a value.' };
  }
  if (options.changedSince !== undefined || options.changedFilesPath !== undefined) {
    if (options.command !== 'run')
      return { error: '--changed-since and --changed-files go with run.' };
    if (options.changedSince !== undefined && options.changedFilesPath !== undefined) {
      return { error: 'Use --changed-since or --changed-files, not both.' };
    }
    if (options.changedSince !== undefined && !options.changedSince.trim())
      return { error: '--changed-since needs a git ref.' };
    if (options.changedFilesPath !== undefined && !options.changedFilesPath.trim())
      return { error: '--changed-files needs a file.' };
  }
  if (
    options.command === 'export' &&
    !options.htmlPath &&
    !options.pdfPath &&
    !options.allurePath
  ) {
    return { error: 'export needs at least one of --html, --pdf or --allure.' };
  }
  // A report means knowing how the run ended, which means waiting for it.
  if (
    options.command === 'run' &&
    (options.junitPath || options.htmlPath || options.pdfPath || options.allurePath)
  ) {
    options.wait = true;
  }
  return options;
}

/** Test verdicts --fail-on accepts; `identical` never fails anything. Kept in step with shared/comparison.ts. */
export const FAIL_ON_VERDICTS = [
  'different',
  'outcome_mismatch',
  'both_failed',
  'not_comparable',
  'equivalent',
] as const;
export const DEFAULT_FAIL_ON = ['different', 'outcome_mismatch'];

function hubOptions(options: CliOptions, positional: string[]): CliOptions | { error: string } {
  const [action, arg] = positional;
  if (action !== 'import' && action !== 'audit' && action !== 'job')
    return { error: 'hub needs import, audit or job. See --help.' };
  const list = (arg ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (action === 'import' && list.length === 0)
    return { error: 'hub import needs the module name(s), comma separated. See --help.' };
  if (action === 'job' && !arg) return { error: 'hub job needs the job id. See --help.' };
  if (options.project !== undefined && !/^\d+$/.test(options.project))
    return { error: '--project is a project id.' };
  if (options.limit !== undefined && !(Number.isInteger(options.limit) && options.limit > 0))
    return { error: '--limit must be a positive number.' };
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0)
    return { error: '--timeout must be a positive number of seconds.' };
  if (!Number.isFinite(options.pollSeconds) || options.pollSeconds <= 0)
    return { error: '--poll must be a positive number of seconds.' };
  return {
    ...options,
    hubAction: action,
    hubModules: action === 'job' ? undefined : list,
    target: action === 'job' ? arg : undefined,
  };
}

function compareOptions(options: CliOptions, positional: string[]): CliOptions | { error: string } {
  if (positional.length)
    return { error: 'compare takes --plan and its sides as options. See --help.' };
  if (!options.planId?.trim()) return { error: 'compare needs --plan.' };
  const isId = (n: number | undefined) => n !== undefined && Number.isInteger(n) && n > 0;
  for (const [flag, id] of [
    ['--baseline', options.baselineEnvironmentId],
    ['--candidate', options.candidateEnvironmentId],
  ] as const)
    if (id !== undefined && !isId(id)) return { error: `${flag} takes an environment id.` };
  for (const [flag, url] of [
    ['--baseline-url', options.baselineUrl],
    ['--candidate-url', options.candidateUrl],
    ['--recorded-url', options.recordedUrl],
  ] as const)
    if (url !== undefined && !/^https?:\/\/\S+$/i.test(url.trim()))
      return { error: `${flag} takes an http or https address.` };
  if (options.baselineEnvironmentId === undefined && !options.baselineUrl)
    return { error: 'compare needs --baseline, --baseline-url, or both.' };
  if (options.candidateEnvironmentId === undefined && !options.candidateUrl)
    return { error: 'compare needs --candidate, --candidate-url, or both.' };
  if (options.recordedUrl && (!options.baselineUrl || !options.candidateUrl))
    return { error: '--recorded-url needs --baseline-url and --candidate-url.' };
  // As the server decides it (comparisonSidesDiffer in shared/comparison.ts): without its own
  // environment the candidate runs with the baseline's.
  const trimmed = (url: string | undefined) => url?.trim().replace(/\/+$/, '') || null;
  const baselineEnvironment = options.baselineEnvironmentId ?? null;
  const candidateEnvironment = options.candidateEnvironmentId ?? baselineEnvironment;
  if (
    baselineEnvironment === candidateEnvironment &&
    trimmed(options.baselineUrl) === trimmed(options.candidateUrl)
  )
    return { error: 'The two sides must differ: another environment or another URL.' };
  if (
    options.compareMode &&
    options.compareMode !== 'sequential' &&
    options.compareMode !== 'parallel'
  )
    return { error: '--mode is sequential or parallel.' };
  if (options.candidateDelaySeconds !== undefined) {
    const delay = options.candidateDelaySeconds;
    if (!Number.isInteger(delay) || delay < 0 || delay > 7200)
      return { error: '--candidate-delay takes whole seconds, from 0 to 7200.' };
    if (delay > 0 && options.compareMode === 'parallel')
      return { error: '--candidate-delay needs the sequential mode.' };
  }
  if (options.baselineRunId !== undefined) {
    if (!options.baselineRunId.trim()) return { error: '--baseline-run needs a run id.' };
    if (options.compareMode === 'parallel')
      return { error: '--baseline-run needs the sequential mode.' };
  }
  if (options.policyPath !== undefined && !options.policyPath.trim())
    return { error: '--policy needs a file.' };
  if (options.failOn) {
    if (!options.failOn.length) return { error: '--fail-on needs at least one verdict.' };
    const unknown = options.failOn.filter(
      (v) => !(FAIL_ON_VERDICTS as readonly string[]).includes(v),
    );
    if (unknown.length)
      return {
        error: `--fail-on does not know ${unknown.join(', ')}. Use ${FAIL_ON_VERDICTS.join(', ')}.`,
      };
  }
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0)
    return { error: '--timeout must be a positive number of seconds.' };
  if (!Number.isFinite(options.pollSeconds) || options.pollSeconds <= 0)
    return { error: '--poll must be a positive number of seconds.' };
  if (options.idempotencyKey !== undefined && !options.idempotencyKey.trim())
    return { error: '--idempotency-key needs a value.' };
  if (options.allurePath || options.junitPath)
    return { error: 'compare writes --html and --pdf only.' };
  // A verdict, or a report, means waiting for the comparison to end.
  if (options.failOn || options.htmlPath || options.pdfPath) options.wait = true;
  return { ...options, target: options.planId };
}

/**
 * A run is over when its status stops being one of these.
 *
 * Kept in step with IN_FLIGHT_EXECUTION_STATUSES in shared/execution-status.ts, written out here
 * because this script has no imports on purpose. A state missing from this list is not a
 * cosmetic slip: `queued` was, and a run that had only just been accepted looked finished, so the
 * pipeline reported before a single test had run.
 */
const IN_PROGRESS = new Set(['queued', 'pending', 'running', 'cancelling']);

/** A run as /api/v1 describes it, as far as this reads it. */
export interface RunRecord {
  id: string;
  status: string;
  planName?: string | null;
  durationMs?: number | null;
  tests?: {
    total?: number | null;
    passed?: number | null;
    failed?: number | null;
    skipped?: number | null;
    /** Failures of tests in quarantine: in the failed count, not in the verdict or the exit code. */
    quarantinedFailures?: number | null;
  };
  failure?: { code: string; message?: string | null } | null;
  links?: { report?: string | null };
  /** Present when the run was narrowed to what a change affects. */
  selection?: { mode: string; reason: string; selected: number; total: number } | null;
}

/** The build, commit and branch, as /api/v1 takes them (shared/ci.ts has the server's rules). */
export interface CiContext {
  provider: 'github' | 'gitlab' | 'jenkins' | 'azure' | 'bitbucket' | 'circleci' | 'other';
  repository?: string;
  commit?: string;
  branch?: string;
  pullRequest?: string;
  buildId?: string;
  buildUrl?: string;
  actor?: string;
}

/**
 * Where this pipeline is, read from the variables each CI system sets on every job.
 *
 * Cleaned to what the server accepts, field by field: a value it would refuse is dropped rather
 * than sent. The context is a courtesy to whoever reads the report, and must never be the reason
 * a run did not start.
 */
export function detectCi(env: Record<string, string | undefined>): CiContext | undefined {
  const v = (name: string) => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  let raw: CiContext | undefined;

  if (v('GITHUB_ACTIONS') === 'true') {
    const repository = v('GITHUB_REPOSITORY');
    const runId = v('GITHUB_RUN_ID');
    const attempt = v('GITHUB_RUN_ATTEMPT');
    const pr = /^refs\/pull\/(\d+)\//.exec(v('GITHUB_REF') ?? '')?.[1];
    raw = {
      provider: 'github',
      repository,
      commit: v('GITHUB_SHA'),
      branch: v('GITHUB_HEAD_REF') ?? v('GITHUB_REF_NAME'),
      pullRequest: pr,
      buildId: runId ? `${runId}${attempt && attempt !== '1' ? `.${attempt}` : ''}` : undefined,
      buildUrl:
        repository && runId
          ? `${v('GITHUB_SERVER_URL') ?? 'https://github.com'}/${repository}/actions/runs/${runId}${attempt && attempt !== '1' ? `/attempts/${attempt}` : ''}`
          : undefined,
      actor: v('GITHUB_ACTOR'),
    };
  } else if (v('GITLAB_CI')) {
    raw = {
      provider: 'gitlab',
      repository: v('CI_PROJECT_PATH'),
      commit: v('CI_COMMIT_SHA'),
      branch: v('CI_MERGE_REQUEST_SOURCE_BRANCH_NAME') ?? v('CI_COMMIT_REF_NAME'),
      pullRequest: v('CI_MERGE_REQUEST_IID'),
      buildId: v('CI_PIPELINE_ID'),
      buildUrl: v('CI_PIPELINE_URL') ?? v('CI_JOB_URL'),
      actor: v('GITLAB_USER_LOGIN'),
    };
  } else if (v('TF_BUILD')?.toLowerCase() === 'true') {
    const collection = v('SYSTEM_COLLECTIONURI');
    const project = v('SYSTEM_TEAMPROJECT');
    const buildId = v('BUILD_BUILDID');
    raw = {
      provider: 'azure',
      repository: v('BUILD_REPOSITORY_NAME'),
      commit: v('BUILD_SOURCEVERSION'),
      branch: (v('SYSTEM_PULLREQUEST_SOURCEBRANCH') ?? v('BUILD_SOURCEBRANCH'))?.replace(
        /^refs\/heads\//,
        '',
      ),
      pullRequest:
        v('SYSTEM_PULLREQUEST_PULLREQUESTNUMBER') ?? v('SYSTEM_PULLREQUEST_PULLREQUESTID'),
      buildId: v('BUILD_BUILDNUMBER') ?? buildId,
      buildUrl:
        collection && project && buildId
          ? `${collection.replace(/\/?$/, '/')}${encodeURIComponent(project)}/_build/results?buildId=${encodeURIComponent(buildId)}`
          : undefined,
      actor: v('BUILD_REQUESTEDFOR'),
    };
  } else if (v('BITBUCKET_BUILD_NUMBER')) {
    const repository = v('BITBUCKET_REPO_FULL_NAME');
    const number = v('BITBUCKET_BUILD_NUMBER');
    raw = {
      provider: 'bitbucket',
      repository,
      commit: v('BITBUCKET_COMMIT'),
      branch: v('BITBUCKET_BRANCH'),
      pullRequest: v('BITBUCKET_PR_ID'),
      buildId: number,
      buildUrl:
        repository && number
          ? `https://bitbucket.org/${repository}/pipelines/results/${number}`
          : undefined,
    };
  } else if (v('CIRCLECI') === 'true') {
    const owner = v('CIRCLE_PROJECT_USERNAME');
    const name = v('CIRCLE_PROJECT_REPONAME');
    raw = {
      provider: 'circleci',
      repository: owner && name ? `${owner}/${name}` : undefined,
      commit: v('CIRCLE_SHA1'),
      branch: v('CIRCLE_BRANCH'),
      pullRequest: v('CIRCLE_PR_NUMBER'),
      buildId: v('CIRCLE_BUILD_NUM'),
      buildUrl: v('CIRCLE_BUILD_URL'),
      actor: v('CIRCLE_USERNAME'),
    };
  } else if (v('JENKINS_URL')) {
    // Last: a Jenkins agent is sometimes a container that inherited other systems' variables.
    const job = v('JOB_NAME');
    const number = v('BUILD_NUMBER');
    raw = {
      provider: 'jenkins',
      repository: v('GIT_URL')
        ?.replace(/^[a-z]+:\/\/[^@/]*@/i, 'https://')
        .replace(/\.git$/, ''),
      commit: v('GIT_COMMIT'),
      branch: v('CHANGE_BRANCH') ?? v('BRANCH_NAME') ?? v('GIT_BRANCH')?.replace(/^origin\//, ''),
      pullRequest: v('CHANGE_ID'),
      buildId: job && number ? `${job} #${number}` : number,
      buildUrl: v('BUILD_URL'),
      actor: v('BUILD_USER_ID'),
    };
  }
  return raw ? cleanCi(raw) : undefined;
}

function cleanCi(raw: CiContext): CiContext {
  const clip = (value: string | undefined, max: number) =>
    value ? value.slice(0, max) : undefined;
  const ci: CiContext = {
    provider: raw.provider,
    repository: clip(raw.repository, 300),
    commit: raw.commit && /^[0-9a-f]{7,64}$/i.test(raw.commit) ? raw.commit : undefined,
    branch: clip(raw.branch, 300),
    pullRequest: clip(raw.pullRequest, 50),
    buildId: clip(raw.buildId, 200),
    buildUrl:
      raw.buildUrl && /^https?:\/\/\S+$/i.test(raw.buildUrl) && raw.buildUrl.length <= 2000
        ? raw.buildUrl
        : undefined,
    actor: clip(raw.actor, 200),
  };
  // An absent field is left out, not sent as undefined or empty.
  return Object.fromEntries(
    Object.entries(ci).filter(([, value]) => value !== undefined && value !== ''),
  ) as unknown as CiContext;
}

type Call = (path: string, init?: RequestInit) => Promise<Response>;

export async function runCli(options: CliOptions, io: CliIo): Promise<number> {
  if (options.command === 'help') {
    io.log(USAGE);
    return EXIT_PASSED;
  }
  if (!options.baseUrl) {
    io.error('No server URL. Pass --url or set WFM_URL.');
    return EXIT_TOOL_ERROR;
  }
  if (!options.apiKey) {
    io.error('No API key. Pass --key or set WFM_API_KEY.');
    return EXIT_TOOL_ERROR;
  }

  // A GET whose fetch rejects (network error, never an HTTP answer) is retried: one dropped
  // connection while polling must not throw away a long comparison. POST/PATCH are sent once
  // (a second one could start a second run).
  const retryWaitsMs = [2000, 5000, 10000, 20000, 30000];
  const call: Call = async (path, init = {}) => {
    const send = () =>
      io.fetchImpl(`${options.baseUrl!.replace(/\/+$/, '')}${path}`, {
        ...init,
        headers: {
          'X-API-Key': options.apiKey!,
          'Content-Type': 'application/json',
          ...((init.headers as Record<string, string> | undefined) ?? {}),
        },
      });
    const isGet = (init.method ?? 'GET').toUpperCase() === 'GET';
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send();
      } catch (error) {
        if (!isGet || attempt >= retryWaitsMs.length) throw error;
        io.error(
          `Network error on GET ${path} (${error instanceof Error ? error.message : String(error)}); retry ${attempt + 1} of ${retryWaitsMs.length} in ${retryWaitsMs[attempt] / 1000} s.`,
        );
        await io.sleep(retryWaitsMs[attempt]);
      }
    }
  };

  try {
    if (options.command === 'tests') return await testsFile(options, io, call);
    if (options.command === 'hub') return await hubCommand(options, io, call);
    if (options.command === 'junit') {
      return await download(
        io,
        call,
        options.target!,
        'junit',
        options.junitPath ?? `junit-${options.target}.xml`,
      );
    }
    if (options.command === 'export') {
      return await writeReports(options, io, call, options.target!);
    }
    if (options.command === 'units') return await showUnits(options, io, call);
    if (options.command === 'compare') return await runCompare(options, io, call);

    let runId = options.target!;
    if (options.command === 'run') {
      const ci = options.ci ? detectCi(io.env) : undefined;
      let changedFiles: string[] | undefined;
      if (options.changedSince !== undefined || options.changedFilesPath !== undefined) {
        try {
          changedFiles =
            options.changedSince !== undefined
              ? await (
                  io.changedFilesSince ??
                  (async () => {
                    throw new Error('This build cannot run git.');
                  })
                )(options.changedSince)
              : (
                  await (
                    io.readFile ??
                    (async () => {
                      throw new Error('This build cannot read files.');
                    })
                  )(options.changedFilesPath!)
                )
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter(Boolean);
        } catch (error) {
          // Never a narrower run than asked for by accident: without the list, nothing runs.
          io.error(`Could not list the changed files: ${(error as Error).message}`);
          return EXIT_TOOL_ERROR;
        }
        io.log(
          `${changedFiles.length} changed file(s): the run is narrowed to the tests they affect.`,
        );
      }
      const response = await call(`/api/v1/plans/${encodeURIComponent(options.target!)}/runs`, {
        method: 'POST',
        ...(options.idempotencyKey
          ? { headers: { 'Idempotency-Key': options.idempotencyKey } }
          : {}),
        body: JSON.stringify({
          ...(options.environmentId !== undefined ? { environmentId: options.environmentId } : {}),
          ...(options.updateBaselines ? { updateBaselines: true } : {}),
          ...(ci ? { ci } : {}),
          ...(changedFiles ? { changedFiles } : {}),
        }),
      });
      if (!response.ok) {
        io.error(`Could not start the plan: ${response.status} ${await errorText(response)}`);
        return EXIT_TOOL_ERROR;
      }
      const started: RunRecord = await response.json();
      runId = started?.id;
      if (!runId) {
        io.error('The server started a run but did not say which one.');
        return EXIT_TOOL_ERROR;
      }
      io.log(
        `Started run ${runId}${ci ? ` for ${ci.repository ?? ci.provider}${ci.commit ? `@${ci.commit.slice(0, 7)}` : ''}` : ''}.`,
      );
      if (started.selection) io.log(started.selection.reason);
      await githubOutputs(io, { id: runId, status: started.status, links: started.links });
      if (!options.wait) return EXIT_PASSED;
    }

    const run = await waitForRun(runId, options, io, call);
    if (!run) {
      io.error(`Timed out after ${options.timeoutSeconds}s waiting for run ${runId}.`);
      return EXIT_TOOL_ERROR;
    }

    // Written whether the run passed or not: a failed run is when they are read.
    if (options.junitPath) {
      // A failed download is warned about, not allowed to hide the verdict: in CI a failed run
      // must not look like a network problem.
      const written = await download(io, call, runId, 'junit', options.junitPath);
      if (written !== EXIT_PASSED) {
        io.error('Warning: the JUnit file was not written; the run verdict follows.');
      }
    }
    const reports = await writeReports(options, io, call, runId);
    if (reports !== EXIT_PASSED) return reports;

    if (options.json) io.log(JSON.stringify(run, null, 2));
    else io.log(describeRun(run));

    if (IN_PROGRESS.has(run.status)) return EXIT_PASSED;
    const passed = run.status === 'completed';
    await githubOutputs(io, run);
    await githubSummary(io, run);
    if (!passed && io.env.GITHUB_ACTIONS === 'true') {
      // An annotation on the job, so the failure is on the page the build fails on.
      io.log(`::error title=WebFlowMaster::${describeRun(run).replace(/[\r\n%]/g, ' ')}`);
    }
    return passed ? EXIT_PASSED : EXIT_RUN_FAILED;
  } catch (error: any) {
    io.error(`Could not reach ${options.baseUrl}: ${error?.message ?? String(error)}`);
    return EXIT_TOOL_ERROR;
  }
}

/** A comparison as /api/v1 describes it, as far as this reads it. */
export interface ComparisonRecord {
  id: string;
  status: string;
  verdict: string | null;
  planName?: string | null;
  name?: string | null;
  summary?: { total: number; byVerdict: Record<string, number> } | null;
  baseline?: { environmentName?: string; runId?: string | null };
  candidate?: { environmentName?: string; runId?: string | null };
  failure?: { code?: string | null; message?: string | null } | null;
  links?: { report?: string | null };
}

/** Kept in step with TERMINAL_COMPARISON_STATUSES in shared/comparison.ts. */
const COMPARISON_IN_PROGRESS = new Set(['queued', 'running', 'comparing']);

export function describeComparison(comparison: ComparisonRecord): string {
  const counts = comparison.summary?.byVerdict ?? {};
  const listed = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([verdict, n]) => `${n} ${verdict.replace(/_/g, ' ')}`)
    .join(', ');
  const sides = `${comparison.baseline?.environmentName ?? 'baseline'} → ${comparison.candidate?.environmentName ?? 'candidate'}`;
  const verdict = comparison.verdict ? comparison.verdict.replace(/_/g, ' ') : comparison.status;
  const failure = comparison.failure?.message ? ` (${comparison.failure.message})` : '';
  const link = comparison.links?.report ? ` — ${comparison.links.report}` : '';
  const name = comparison.name || comparison.planName || 'Comparison';
  return `${name} ${sides}: ${verdict}${failure}${listed ? ` — ${listed}` : ''}${link}`;
}

/**
 * The step's verdict from the comparison's: the tests whose verdict is in failOn. A comparison
 * that compared nothing, or ended in error or cancelled, proves no parity and fails too.
 */
export function comparisonExitCode(comparison: ComparisonRecord, failOn: string[]): number {
  if (comparison.status !== 'completed') return EXIT_RUN_FAILED;
  const summary = comparison.summary;
  if (!summary || summary.total === 0) return EXIT_RUN_FAILED;
  return failOn.some((verdict) => (summary.byVerdict[verdict] ?? 0) > 0)
    ? EXIT_RUN_FAILED
    : EXIT_PASSED;
}

/** `wfm compare`: start a comparison and, with --wait, turn its verdict into the exit code. */
async function runCompare(options: CliOptions, io: CliIo, call: Call): Promise<number> {
  let policy: unknown;
  if (options.policyPath) {
    try {
      if (!io.readFile) throw new Error('This build cannot read files.');
      policy = JSON.parse(await io.readFile(options.policyPath));
    } catch (e) {
      io.error(`Could not read the policy in ${options.policyPath}: ${(e as Error).message}`);
      return EXIT_TOOL_ERROR;
    }
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      io.error(`The policy in ${options.policyPath} must be a JSON object.`);
      return EXIT_TOOL_ERROR;
    }
  }
  const response = await call(`/api/v1/plans/${encodeURIComponent(options.planId!)}/comparisons`, {
    method: 'POST',
    ...(options.idempotencyKey ? { headers: { 'Idempotency-Key': options.idempotencyKey } } : {}),
    body: JSON.stringify({
      baselineEnvironmentId: options.baselineEnvironmentId,
      candidateEnvironmentId: options.candidateEnvironmentId,
      ...(options.baselineUrl ? { baselineUrl: options.baselineUrl.trim() } : {}),
      ...(options.candidateUrl ? { candidateUrl: options.candidateUrl.trim() } : {}),
      ...(options.recordedUrl ? { recordedUrl: options.recordedUrl.trim() } : {}),
      ...(options.compareMode ? { mode: options.compareMode } : {}),
      ...(options.candidateDelaySeconds
        ? { candidateDelaySeconds: options.candidateDelaySeconds }
        : {}),
      ...(options.baselineRunId ? { baselineRunId: options.baselineRunId.trim() } : {}),
      ...(policy ? { policy } : {}),
      ...(options.comparisonName ? { name: options.comparisonName } : {}),
    }),
  });
  if (!response.ok) {
    io.error(`Could not start the comparison: ${response.status} ${await errorText(response)}`);
    return EXIT_TOOL_ERROR;
  }
  const started: ComparisonRecord = await response.json();
  if (!started?.id) {
    io.error('The server started a comparison but did not say which one.');
    return EXIT_TOOL_ERROR;
  }
  io.log(`Started comparison ${started.id}.`);
  await comparisonOutputs(io, started);
  if (!options.wait) return EXIT_PASSED;

  const path = `/api/v1/comparisons/${encodeURIComponent(started.id)}`;
  const deadline = io.now() + options.timeoutSeconds * 1000;
  let lastStatus: string | undefined;
  let comparison: ComparisonRecord;
  for (;;) {
    const polled = await call(path);
    if (!polled.ok)
      throw new Error(
        `Asking about the comparison failed: ${polled.status} ${await errorText(polled)}`,
      );
    comparison = await polled.json();
    if (comparison.status !== lastStatus) {
      lastStatus = comparison.status;
      io.log(`Comparison ${started.id}: ${comparison.status}`);
    }
    if (!COMPARISON_IN_PROGRESS.has(comparison.status)) break;
    if (io.now() >= deadline) {
      io.error(`Timed out after ${options.timeoutSeconds}s waiting for comparison ${started.id}.`);
      return EXIT_TOOL_ERROR;
    }
    await io.sleep(options.pollSeconds * 1000);
  }

  // Written whatever the verdict: a failed comparison is when the parity report is read. A failed
  // download is warned about and does not hide the verdict.
  const wanted: Array<['html' | 'pdf', string | undefined]> = [
    ['html', options.htmlPath],
    ['pdf', options.pdfPath],
  ];
  for (const [format, target] of wanted) {
    if (!target) continue;
    const file = await call(`${path}/export/${format}`);
    if (!file.ok) {
      io.error(
        `Warning: the ${format.toUpperCase()} parity report was not written: ${file.status} ${await errorText(file)}`,
      );
      continue;
    }
    await io.writeFile(
      target,
      format === 'html' ? await file.text() : new Uint8Array(await file.arrayBuffer()),
    );
    io.log(`Wrote ${target}.`);
  }

  if (options.json) io.log(JSON.stringify(comparison, null, 2));
  else io.log(describeComparison(comparison));
  await comparisonOutputs(io, comparison);
  const exit = comparisonExitCode(comparison, options.failOn ?? DEFAULT_FAIL_ON);
  if (exit !== EXIT_PASSED && io.env.GITHUB_ACTIONS === 'true')
    io.log(
      `::error title=WebFlowMaster::${describeComparison(comparison).replace(/[\r\n%]/g, ' ')}`,
    );
  return exit;
}

/** Step outputs for a comparison: comparison-id, status, verdict, report-url. Only on GitHub Actions. */
async function comparisonOutputs(io: CliIo, comparison: ComparisonRecord): Promise<void> {
  const file = io.env.GITHUB_OUTPUT;
  if (io.env.GITHUB_ACTIONS !== 'true' || !file) return;
  const lines = [
    `comparison-id=${comparison.id}`,
    `status=${comparison.status}`,
    `verdict=${comparison.verdict ?? ''}`,
    `report-url=${comparison.links?.report ?? ''}`,
  ];
  await io.appendFile(file, lines.join('\n') + '\n');
}

/** A unit of a run as /api/v1 describes it, as far as this reads it. */
export interface UnitRecord {
  unitId: string;
  state: string;
  testType: string;
  browser?: string | null;
  locale?: string | null;
  device?: string | null;
  bddRow?: number | null;
  result?: { testName: string; status: string; attempts: number } | null;
}

interface EvidenceSlice {
  screenshotUrl?: string | null;
  videoUrl?: string | null;
  traceUrl?: string | null;
  harUrl?: string | null;
  restricted?: boolean;
}

/** One unit with its attempts, as /api/v1/runs/{runId}/units/{unitId} answers. */
export interface UnitDetailRecord extends UnitRecord {
  evidence: {
    decidingAttempt: number | null;
    attempts: Array<
      EvidenceSlice & {
        attempt: number;
        status: string | null;
        failureReason?: string | null;
        rows: Array<EvidenceSlice & { datasetRow: number; status: string; error?: string | null }>;
      }
    >;
  };
}

/** Where a unit ran, in a few words: browser, language, device, BDD row. */
function unitPlace(unit: UnitRecord): string {
  return (
    [
      unit.browser,
      unit.locale,
      unit.device,
      unit.bddRow !== null && unit.bddRow !== undefined ? `BDD row ${unit.bddRow + 1}` : null,
    ]
      .filter(Boolean)
      .join(' · ') || unit.testType
  );
}

function sliceLinks(base: string, slice: EvidenceSlice): string {
  const links = (['screenshotUrl', 'videoUrl', 'traceUrl', 'harUrl'] as const)
    .filter((key) => slice[key])
    .map((key) => `${key.replace('Url', '')} ${base}${slice[key]}`);
  if (slice.restricted) links.push('(trace/HAR withheld: needs editor role and runs:evidence)');
  return links.length ? `\n      ${links.join('\n      ')}` : '';
}

/** Lines describing a unit's attempts and rows, each with its own evidence. */
export function describeUnit(detail: UnitDetailRecord, base = ''): string {
  const lines = [
    `${detail.result?.testName ?? detail.unitId} — ${unitPlace(detail)} (${detail.unitId})`,
  ];
  for (const attempt of detail.evidence.attempts) {
    const deciding = attempt.attempt === detail.evidence.decidingAttempt ? ' [result]' : '';
    lines.push(
      `  attempt ${attempt.attempt}: ${attempt.status ?? 'running'}${deciding}` +
        (attempt.failureReason ? ` — ${attempt.failureReason}` : '') +
        sliceLinks(base, attempt),
    );
    for (const row of attempt.rows)
      lines.push(
        `    row ${row.datasetRow + 1}: ${row.status}${row.error ? ` — ${row.error}` : ''}` +
          sliceLinks(base, row).replace(/\n {6}/g, '\n        '),
      );
  }
  return lines.join('\n');
}

/** `wfm units`: a run's units, or one unit's attempts and rows with their evidence. */
async function showUnits(options: CliOptions, io: CliIo, call: Call): Promise<number> {
  const runPath = `/api/v1/runs/${encodeURIComponent(options.target!)}/units`;
  const base = options.baseUrl!.replace(/\/+$/, '');
  if (options.unitId) {
    const response = await call(`${runPath}/${encodeURIComponent(options.unitId)}`);
    if (!response.ok) {
      io.error(`Could not read the unit: ${response.status} ${await errorText(response)}`);
      return EXIT_TOOL_ERROR;
    }
    const detail: UnitDetailRecord = await response.json();
    io.log(options.json ? JSON.stringify(detail, null, 2) : describeUnit(detail, base));
    return EXIT_PASSED;
  }
  const units: UnitRecord[] = [];
  for (let offset = 0; ; offset += 100) {
    const response = await call(`${runPath}?limit=100&offset=${offset}`);
    if (!response.ok) {
      io.error(`Could not list the run's units: ${response.status} ${await errorText(response)}`);
      return EXIT_TOOL_ERROR;
    }
    const pageOf: { items: UnitRecord[]; total: number } = await response.json();
    units.push(...pageOf.items);
    if (!pageOf.items.length || units.length >= pageOf.total) break;
  }
  if (options.json) io.log(JSON.stringify(units, null, 2));
  else if (!units.length) io.log('This run has no units: it ran before runs kept a manifest.');
  else
    for (const unit of units)
      io.log(
        `${unit.unitId}  ${unit.result?.status ?? unit.state}` +
          `${(unit.result?.attempts ?? 1) > 1 ? ` after ${unit.result!.attempts} attempts` : ''}` +
          `  ${unit.result?.testName ?? unit.testType} — ${unitPlace(unit)}`,
      );
  return EXIT_PASSED;
}

async function waitForRun(
  runId: string,
  options: CliOptions,
  io: CliIo,
  call: Call,
): Promise<RunRecord | null> {
  const deadline = io.now() + options.timeoutSeconds * 1000;
  let lastStatus: string | undefined;

  for (;;) {
    const response = await call(`/api/v1/runs/${encodeURIComponent(runId)}`);
    if (response.status === 404) throw new Error(`Run ${runId} not found.`);
    if (!response.ok)
      throw new Error(
        `Asking about the run failed: ${response.status} ${await errorText(response)}`,
      );
    const run: RunRecord = await response.json();

    if (run.status !== lastStatus) {
      lastStatus = run.status;
      io.log(`Run ${runId}: ${run.status}`);
    }
    // `status` alone decides. A run is over when the worker says it is, not when the counts
    // look complete: a plan can legitimately finish with fewer results than tests.
    if (!IN_PROGRESS.has(run.status) || options.command === 'status') return run;
    if (io.now() >= deadline) return null;
    await io.sleep(options.pollSeconds * 1000);
  }
}

async function download(
  io: CliIo,
  call: Call,
  runId: string,
  what: 'junit' | 'html' | 'pdf' | 'allure',
  target: string,
): Promise<number> {
  const path =
    what === 'junit'
      ? `/api/v1/runs/${encodeURIComponent(runId)}/junit`
      : `/api/v1/runs/${encodeURIComponent(runId)}/export/${what}`;
  const response = await call(path);
  if (!response.ok) {
    io.error(
      `Could not fetch the ${what === 'junit' ? 'JUnit' : what.toUpperCase()} report: ${response.status} ${await errorText(response)}`,
    );
    return EXIT_TOOL_ERROR;
  }
  const contents =
    what === 'junit' || what === 'html'
      ? await response.text()
      : new Uint8Array(await response.arrayBuffer());
  await io.writeFile(target, contents);
  io.log(`Wrote ${target}.`);
  return EXIT_PASSED;
}

async function writeReports(
  options: CliOptions,
  io: CliIo,
  call: Call,
  runId: string,
): Promise<number> {
  const wanted: Array<['html' | 'pdf' | 'allure', string | undefined]> = [
    ['html', options.htmlPath],
    ['pdf', options.pdfPath],
    ['allure', options.allurePath],
  ];
  for (const [format, target] of wanted) {
    if (!target) continue;
    const written = await download(io, call, runId, format, target);
    if (written !== EXIT_PASSED) return written;
  }
  return EXIT_PASSED;
}

/** Step outputs a later step can use: `steps.<id>.outputs.report-url`. Only on GitHub Actions. */
async function githubOutputs(
  io: CliIo,
  run: Pick<RunRecord, 'id' | 'status' | 'links'>,
): Promise<void> {
  const file = io.env.GITHUB_OUTPUT;
  if (io.env.GITHUB_ACTIONS !== 'true' || !file) return;
  const lines = [
    `run-id=${run.id}`,
    `status=${run.status}`,
    `report-url=${run.links?.report ?? ''}`,
  ];
  await io.appendFile(file, lines.join('\n') + '\n');
}

/** The run on the job's summary page. Only on GitHub Actions. */
async function githubSummary(io: CliIo, run: RunRecord): Promise<void> {
  const file = io.env.GITHUB_STEP_SUMMARY;
  if (io.env.GITHUB_ACTIONS !== 'true' || !file) return;
  await io.appendFile(file, markdownSummary(run));
}

export function markdownSummary(run: RunRecord): string {
  const passed = run.status === 'completed';
  const t = run.tests ?? {};
  const cell = (value: number | null | undefined) => String(value ?? 0);
  const title = `${passed ? '✅' : '❌'} ${run.planName ?? 'Test plan'}: ${passed ? 'passed' : run.status.replace('_', ' ')}`;
  return [
    `### ${title}`,
    '',
    '| Tests | Passed | Failed | Skipped | Duration |',
    '| ---: | ---: | ---: | ---: | ---: |',
    `| ${cell(t.total)} | ${cell(t.passed)} | ${cell(t.failed)}${t.quarantinedFailures ? ` (${t.quarantinedFailures} in quarantine)` : ''} | ${cell(t.skipped)} | ${typeof run.durationMs === 'number' ? `${(run.durationMs / 1000).toFixed(1)} s` : '—'} |`,
    '',
    ...(run.failure?.message ? [`> ${run.failure.message}`, ''] : []),
    run.links?.report
      ? `[Open the report](${run.links.report}) · run \`${run.id}\``
      : `Run \`${run.id}\``,
    '',
  ].join('\n');
}

export function describeRun(run: RunRecord): string {
  const t = run.tests ?? {};
  const counts =
    typeof t.total === 'number' && t.total > 0
      ? `${t.passed ?? 0}/${t.total} passed` +
        (t.failed ? `, ${t.failed} failed` : '') +
        (t.quarantinedFailures ? ` (${t.quarantinedFailures} in quarantine)` : '') +
        (t.skipped ? `, ${t.skipped} skipped` : '')
      : 'no tests ran';
  const duration =
    typeof run.durationMs === 'number' ? ` in ${(run.durationMs / 1000).toFixed(1)}s` : '';
  const name = run.planName ? `${run.planName}: ` : '';
  const link = run.links?.report ? ` — ${run.links.report}` : '';
  return `${name}${run.status} — ${counts}${duration}${link}`;
}

/** /api/v1 errors are `{ error: { code, message } }`; anything else is shown as it came. */
async function errorText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.message)
        return `${parsed.error.code ? `${parsed.error.code}: ` : ''}${parsed.error.message}`;
    } catch {
      /* not JSON */
    }
    return text.slice(0, 300);
  } catch {
    return '';
  }
}

/** How a 401 reads for `wfm tests`: the usual cause is a key with scopes, which only opens /api/v1. */
const FULL_ACCESS_NEEDED =
  'The key was refused: wfm tests needs a full-access API key (one without scopes).';

/**
 * `wfm tests export` writes a project's tests as one file; `wfm tests import` reads one back (tests
 * of the same name updated, the others created). Exit 1 when the import left tests out.
 */
interface HubJobView {
  id: string;
  status: string;
  summary?: Record<string, unknown> | null;
  error?: string | null;
  progress?: Record<string, unknown> | null;
}

/** `wfm hub import|audit|job`: the QA hub import over /api/v1/qa-hub. */
async function hubCommand(options: CliOptions, io: CliIo, call: Call): Promise<number> {
  const fail = async (what: string, response: Response) => {
    io.error(`${what}: ${response.status} ${await errorText(response)}`);
    return EXIT_TOOL_ERROR;
  };
  const finish = (job: HubJobView): number => {
    if (options.json) io.log(JSON.stringify(job, null, 2));
    else {
      const s = (job.summary ?? {}) as Record<string, unknown>;
      io.log(`Job ${job.id}: ${job.status}`);
      for (const key of [
        'created',
        'alreadyImported',
        'updated',
        'unchanged',
        'skipped',
        'skippedDeprecated',
        'deprecatedMarked',
        'failed',
        'stepsKept',
      ])
        if (typeof s[key] === 'number') io.log(`  ${key}: ${s[key]}`);
      if (job.error) io.log(`  error: ${job.error}`);
      for (const m of (s.modules as Array<Record<string, unknown>> | undefined) ?? [])
        for (const f of (m.failures as Array<{ caseId: string; reason: string }> | undefined) ?? [])
          io.log(`  failed ${f.caseId}: ${f.reason}`);
    }
    const failed = Number((job.summary as Record<string, unknown> | null)?.failed ?? 0);
    return job.status === 'succeeded' && failed === 0 ? EXIT_PASSED : EXIT_RUN_FAILED;
  };
  const wait = async (id: string): Promise<number> => {
    const deadline = io.now() + options.timeoutSeconds * 1000;
    for (;;) {
      const response = await call(`/api/v1/qa-hub/jobs/${encodeURIComponent(id)}`);
      if (!response.ok) return fail('Could not read the job', response);
      const job = (await response.json()) as HubJobView;
      if (!['queued', 'running'].includes(job.status)) return finish(job);
      if (io.now() > deadline) {
        io.error(`Gave up waiting for job ${id}; it keeps running on the server.`);
        return EXIT_TOOL_ERROR;
      }
      await io.sleep(options.pollSeconds * 1000);
    }
  };

  if (options.hubAction === 'audit') {
    const query = new URLSearchParams({
      ...(options.hubModules?.length ? { modules: options.hubModules.join(',') } : {}),
      ...(options.project ? { projectId: options.project } : {}),
      ...(options.limit ? { limit: String(options.limit) } : {}),
    });
    const response = await call(`/api/v1/qa-hub/audit?${query}`);
    if (!response.ok) return fail('Could not audit', response);
    const audit = (await response.json()) as {
      modules: Array<Record<string, unknown>>;
      totals: Record<string, number>;
    };
    if (options.json) io.log(JSON.stringify(audit, null, 2));
    else {
      for (const m of audit.modules)
        io.log(
          `${m.module}: defined ${m.defined}, imported ${m.imported}, missing ${m.missing}, duplicates ${m.duplicateCases}, taxonomy differs ${m.taxonomyDiffers}`,
        );
      io.log(
        `Totals: ${audit.totals.duplicates} duplicate(s), ${audit.totals.taxonomyDifferences} taxonomy difference(s), ${audit.totals.orphans} test(s) with a QA id the hub no longer has.`,
      );
    }
    return EXIT_PASSED;
  }
  if (options.hubAction === 'job') {
    if (options.wait) return wait(options.target!);
    const response = await call(`/api/v1/qa-hub/jobs/${encodeURIComponent(options.target!)}`);
    if (!response.ok) return fail('Could not read the job', response);
    return finish((await response.json()) as HubJobView);
  }
  const response = await call('/api/v1/qa-hub/import/modules', {
    method: 'POST',
    body: JSON.stringify({
      modules: options.hubModules,
      projectId: options.project ? Number(options.project) : null,
      ...(options.featureHighlights?.length
        ? { featureHighlights: options.featureHighlights }
        : {}),
      sync: options.sync === true,
      includeDeprecated: options.includeDeprecated === true,
      updateChanged: options.updateChanged === true,
    }),
  });
  if (response.status !== 202) return fail('Could not start the import', response);
  const job = (await response.json()) as HubJobView;
  io.log(`Started job ${job.id}.`);
  return options.wait ? wait(job.id) : EXIT_PASSED;
}

async function testsFile(options: CliOptions, io: CliIo, call: Call): Promise<number> {
  if (options.testsAction === 'export') {
    const query = new URLSearchParams({
      format: options.format ?? 'yaml',
      ...(options.project ? { projectId: options.project } : {}),
    });
    const response = await call(`/api/tests/export?${query}`);
    if (response.status === 401) {
      io.error(FULL_ACCESS_NEEDED);
      return EXIT_TOOL_ERROR;
    }
    if (!response.ok) {
      io.error(`Could not export: ${response.status} ${await errorText(response)}`);
      return EXIT_TOOL_ERROR;
    }
    const named = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1];
    const target =
      options.outPath ??
      named ??
      (options.format === 'gherkin' ? 'tests.feature' : `tests.wfm.${options.format ?? 'yaml'}`);
    await io.writeFile(target, await response.text());
    const secrets = Number(response.headers.get('x-wfm-secrets-replaced') ?? 0);
    const references = Number(response.headers.get('x-wfm-tests-with-references') ?? 0);
    io.log(`Wrote ${target}.`);
    if (secrets > 0) io.log(`${secrets} secret(s) in API tests were written as variables.`);
    if (references > 0)
      io.log(
        `${references} test(s) use step groups, custom actions or shared elements by id: they import into this organization only.`,
      );
    return EXIT_PASSED;
  }

  if (!io.readFile) {
    io.error('This build cannot read files.');
    return EXIT_TOOL_ERROR;
  }
  const content = await io.readFile(options.target!);
  const response = await call('/api/tests/import-bundle', {
    method: 'POST',
    body: JSON.stringify({
      content,
      dryRun: options.dryRun === true,
      ...(options.project ? { projectId: Number(options.project) } : {}),
      ...(options.bddMode
        ? {
            bdd: {
              mode: options.bddMode,
              ...(options.bddMode === 'cucumber'
                ? { binding: { id: options.bddProfile, revision: options.bddRevision } }
                : {}),
            },
          }
        : {}),
    }),
  });
  if (response.status === 401) {
    io.error(FULL_ACCESS_NEEDED);
    return EXIT_TOOL_ERROR;
  }
  if (!response.ok) {
    io.error(`Could not import: ${response.status} ${await errorText(response)}`);
    return EXIT_TOOL_ERROR;
  }
  const body = (await response.json()) as {
    dryRun: boolean;
    results: Array<{ kind: string; name: string; outcome: string; reason?: string }>;
  };
  for (const r of body.results)
    io.log(
      `${r.outcome.padEnd(9)} ${r.kind === 'api_test' ? 'API ' : ''}${r.name}${r.reason ? ` — ${r.reason}` : ''}`,
    );
  const count = (o: string) => body.results.filter((r) => r.outcome === o).length;
  io.log(
    `${body.dryRun ? 'Would import' : 'Imported'}: ${count('created')} new, ${count('updated')} updated, ${count('unchanged')} unchanged, ${count('invalid')} left out.`,
  );
  return count('invalid') > 0 ? EXIT_RUN_FAILED : EXIT_PASSED;
}

/* c8 ignore start — the process wrapper; everything it calls is tested directly. */
export async function main(argv: string[]): Promise<number> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error(USAGE);
    return EXIT_TOOL_ERROR;
  }
  return runCli(parsed, {
    fetchImpl: fetch,
    writeFile: async (file, contents) => {
      await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
      await fs.writeFile(file, contents);
    },
    appendFile: (file, contents) => fs.appendFile(file, contents, 'utf8'),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    env: process.env,
    readFile: (file) => fs.readFile(file, 'utf8'),
    changedFilesSince: async (ref) => {
      const { execFile } = await import('node:child_process');
      const out = await new Promise<string>((resolve, reject) =>
        execFile(
          'git',
          ['diff', '--name-only', '--no-renames', `${ref}...HEAD`],
          { maxBuffer: 16 * 1024 * 1024 },
          (error, stdout, stderr) =>
            error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout),
        ),
      );
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    },
  });
}

// Only when run as a program, never when imported by a test.
if (process.argv[1] && /wfm(-cli)?(\.m?[tj]s)?$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
/* c8 ignore stop */
