import { API_SCOPES, type ApiScope } from '@shared/api-scopes';
import { EXECUTION_STATUSES } from '@shared/execution-status';
import { CI_PROVIDERS } from '@shared/ci';
import { COMPARISON_MODES, COMPARISON_STATUSES, COMPARISON_VERDICTS } from '@shared/comparison';
import { authoringPaths, authoringSchemas } from './authoring-openapi';
import { managementPaths, managementSchemas } from './management-openapi';
import { qaHubPaths, qaHubSchemas } from './qa-hub-openapi';

/**
 * The description of /api/v1, served at /api/v1/openapi.json.
 *
 * Written by hand rather than generated, and held to the router by
 * server/http/api-v1/openapi.test.ts: every route is here with the scope its guard checks, and
 * nothing is here that the router does not serve. A document that drifts from the API is
 * worse than none, because a generated client believes it.
 */

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ref('Error') } },
});

const secured = (scope: ApiScope) => ({
  security: [{ bearerKey: [] }, { headerKey: [] }],
  'x-required-scope': scope,
});

const common = {
  '401': errorResponse('No usable API key was sent.'),
  '403': errorResponse(
    "The key lacks the scope, or its account's role is below what the scope needs.",
  ),
};

const paginated = [
  {
    name: 'limit',
    in: 'query',
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  },
  { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
];

const runId = { name: 'runId', in: 'path', required: true, schema: { type: 'string' } };
const comparisonId = {
  name: 'comparisonId',
  in: 'path',
  required: true,
  schema: { type: 'string' },
};

const comparisonSide = {
  type: 'object',
  properties: {
    environmentId: { type: ['integer', 'null'] },
    environmentName: {
      type: 'string',
      description: "The environment's name, or the URL's host when the side has no environment.",
    },
    url: {
      type: ['string', 'null'],
      description: 'The address this side ran against, when the comparison names one.',
    },
    runId: { type: ['string', 'null'], description: 'Null until the run is queued.' },
    reused: {
      type: 'boolean',
      description:
        'Only on a baseline that is a run reused from an earlier comparison (`baselineRunId`): true.',
    },
    endedAt: {
      type: ['string', 'null'],
      format: 'date-time',
      description: 'A reused baseline only: when that run ended.',
    },
    fromComparisonId: {
      type: 'string',
      description: 'A reused baseline only: the comparison the run first ran for.',
    },
  },
};

const scopeList = (Object.entries(API_SCOPES) as Array<[ApiScope, (typeof API_SCOPES)[ApiScope]]>)
  .map(
    ([scope, { minimumRole, description }]) =>
      `- \`${scope}\` (role ${minimumRole} or higher): ${description}`,
  )
  .join('\n');

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'WebFlowMaster API',
    version: '1.2.0',
    description:
      'Provision projects, tests, datasets, plans, schedules, environments, tags and webhooks, import/export suites, ' +
      'quarantine tests, start runs and collect their results and evidence.\n\n' +
      'Authenticate with an API key, as `Authorization: Bearer <key>` or `X-API-Key: <key>`. ' +
      'A key with scopes works only here, and on each endpoint only with the scope it names:\n\n' +
      `${scopeList}\n\n` +
      'Errors are always `{ "error": { "code", "message" } }`; branch on `code`.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: {
      bearerKey: { type: 'http', scheme: 'bearer', description: 'An API key, `wfm_…`.' },
      headerKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
    },
    schemas: {
      ...authoringSchemas,
      ...managementSchemas,
      ...qaHubSchemas,
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: {
                type: 'string',
                examples: ['insufficient_scope', 'plan_not_found', 'queue_quota_exceeded'],
              },
              message: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
      },
      Plan: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      CiContext: {
        type: 'object',
        description:
          "The build that asked for a run. The wfm CLI fills it in from the CI system's environment.",
        required: ['provider'],
        additionalProperties: false,
        properties: {
          provider: { type: 'string', enum: [...CI_PROVIDERS] },
          repository: { type: 'string', maxLength: 300, examples: ['acme/shop'] },
          commit: { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$' },
          branch: { type: 'string', maxLength: 300 },
          pullRequest: { type: 'string', maxLength: 50 },
          buildId: { type: 'string', maxLength: 200 },
          buildUrl: { type: 'string', format: 'uri', description: 'http or https only.' },
          actor: { type: 'string', maxLength: 200 },
        },
      },
      Comparison: {
        type: 'object',
        required: ['id', 'planId', 'status', 'baseline', 'candidate', 'links'],
        properties: {
          id: { type: 'string' },
          planId: { type: 'string' },
          planName: { type: ['string', 'null'] },
          name: { type: ['string', 'null'] },
          mode: { type: 'string', enum: [...COMPARISON_MODES] },
          candidateDelaySeconds: {
            type: 'integer',
            description: 'Seconds the candidate waits after the baseline has ended (sequential).',
          },
          status: { type: 'string', enum: [...COMPARISON_STATUSES] },
          verdict: {
            type: ['string', 'null'],
            enum: [...COMPARISON_VERDICTS, null],
            description: 'Null until both runs have ended and the comparison is computed.',
          },
          summary: {
            type: ['object', 'null'],
            description:
              'total, byVerdict (identical, equivalent, different, outcome_mismatch, both_failed, not_comparable), byModule and droppedDifferences.',
          },
          baseline: comparisonSide,
          candidate: comparisonSide,
          recordedUrl: {
            type: ['string', 'null'],
            description: 'The address the tests were recorded on, replaced on both sides.',
          },
          failure: {
            type: ['object', 'null'],
            properties: { code: { type: 'string' }, message: { type: ['string', 'null'] } },
          },
          createdAt: { type: 'string', format: 'date-time' },
          completedAt: { type: ['string', 'null'], format: 'date-time' },
          links: {
            type: 'object',
            properties: {
              self: { type: 'string' },
              html: { type: 'string' },
              pdf: { type: 'string' },
              report: {
                type: ['string', 'null'],
                description: 'The comparison page, when WEBFLOW_PUBLIC_URL is set.',
              },
            },
          },
        },
      },
      Run: {
        type: 'object',
        required: ['id', 'planId', 'status', 'trigger', 'links'],
        properties: {
          id: { type: 'string' },
          planId: { type: 'string' },
          planName: { type: ['string', 'null'] },
          status: { type: 'string', enum: [...EXECUTION_STATUSES] },
          trigger: { type: 'string', enum: ['manual', 'scheduled', 'webhook', 'api'] },
          attempt: { type: 'integer' },
          maxAttempts: { type: 'integer' },
          queuedAt: { type: 'string', format: 'date-time' },
          quotaDeferral: {
            type: ['object', 'null'],
            properties: {
              reason: {
                type: 'string',
                enum: ['execution_quota_exceeded', 'concurrent_run_quota'],
              },
              until: { type: ['string', 'null'], format: 'date-time' },
            },
          },
          startedAt: { type: ['string', 'null'], format: 'date-time' },
          completedAt: { type: ['string', 'null'], format: 'date-time' },
          durationMs: { type: ['integer', 'null'] },
          tests: {
            type: 'object',
            properties: {
              total: { type: ['integer', 'null'] },
              passed: { type: ['integer', 'null'] },
              failed: { type: ['integer', 'null'] },
              skipped: { type: ['integer', 'null'] },
              quarantinedFailures: {
                type: 'integer',
                description:
                  'Of the failed tests, those in quarantine. They are counted in failed but do not decide the status.',
              },
            },
          },
          runner: {
            type: ['string', 'null'],
            description: 'The runner that took the run, as host:pid:suffix.',
          },
          failure: {
            type: ['object', 'null'],
            properties: { code: { type: 'string' }, message: { type: ['string', 'null'] } },
          },
          ci: {
            oneOf: [ref('CiContext'), { type: 'null' }],
            description: 'The build that asked for the run, when a pipeline did.',
          },
          selection: {
            type: ['object', 'null'],
            description:
              'When the run was narrowed to the tests a change affects (changedFiles): what was decided and why.',
            properties: {
              mode: { type: 'string', enum: ['affected', 'all'] },
              reason: { type: 'string' },
              changedFiles: { type: 'integer' },
              affectedTags: { type: 'array', items: { type: 'string' } },
              selected: { type: 'integer' },
              total: { type: 'integer' },
            },
          },
          links: {
            type: 'object',
            properties: {
              self: { type: 'string' },
              junit: { type: 'string' },
              evidence: { type: 'string', description: 'The files the run left behind.' },
              report: {
                type: ['string', 'null'],
                description:
                  'The report page, absolute; null when the server does not know its own address.',
              },
            },
          },
        },
      },
    },
  },
  paths: {
    ...authoringPaths,
    ...managementPaths,
    ...qaHubPaths,
    '/api/v1/plans': {
      ...authoringPaths['/api/v1/plans'],
      get: {
        operationId: 'listPlans',
        summary: "The organization's test plans, by name.",
        ...secured('plans:read'),
        parameters: paginated,
        responses: {
          '200': {
            description: 'A page of plans.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    items: { type: 'array', items: ref('Plan') },
                    limit: { type: 'integer' },
                    offset: { type: 'integer' },
                  },
                },
              },
            },
          },
          ...common,
        },
      },
    },
    '/api/v1/plans/{planId}/runs': {
      post: {
        operationId: 'startRun',
        summary: 'Start a run of a plan.',
        description:
          'Queues the run and answers at once; poll `Location` until `status` is no longer queued, running or cancelling. ' +
          'Send an `Idempotency-Key` to make retrying the request safe: the same key returns the same run.',
        ...secured('runs:write'),
        parameters: [
          { name: 'planId', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            schema: { type: 'string', maxLength: 255 },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  environmentId: {
                    type: 'integer',
                    description: 'The environment to run against.',
                  },
                  updateBaselines: {
                    type: 'boolean',
                    description: "Make this run's screenshots the new visual baselines.",
                  },
                  ci: ref('CiContext'),
                  changedFiles: {
                    type: 'array',
                    items: { type: 'string' },
                    maxItems: 5000,
                    description:
                      "The files the change touched, relative to the repository root. The run is narrowed to the tests they affect, by the organization's impact map; a file no rule matches runs every test.",
                  },
                },
              },
            },
          },
        },
        responses: {
          '202': {
            description: 'Queued.',
            headers: { Location: { schema: { type: 'string' }, description: 'The run.' } },
            content: { 'application/json': { schema: ref('Run') } },
          },
          '400': errorResponse('The body or a header is not valid.'),
          ...common,
          '404': errorResponse('No such plan, or no such environment, in this organization.'),
          '429': errorResponse("The organization's queue is full (`queue_quota_exceeded`)."),
          '503': errorResponse(
            'The run could not be handed to a worker; retry with the same Idempotency-Key.',
          ),
        },
      },
    },
    '/api/v1/runs': {
      get: {
        operationId: 'listRuns',
        summary: 'Runs, most recent first.',
        ...secured('runs:read'),
        parameters: [
          ...paginated,
          { name: 'planId', in: 'query', schema: { type: 'string' } },
          {
            name: 'status',
            in: 'query',
            schema: { type: 'string', enum: [...EXECUTION_STATUSES] },
          },
        ],
        responses: {
          '200': {
            description: 'A page of runs.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    items: { type: 'array', items: ref('Run') },
                    limit: { type: 'integer' },
                    offset: { type: 'integer' },
                  },
                },
              },
            },
          },
          '400': errorResponse('An unknown status.'),
          ...common,
        },
      },
    },
    '/api/v1/runs/{runId}': {
      get: {
        operationId: 'getRun',
        summary: 'One run: its status and its counts.',
        ...secured('runs:read'),
        parameters: [runId],
        responses: {
          '200': {
            description: 'The run.',
            content: { 'application/json': { schema: ref('Run') } },
          },
          ...common,
          '404': errorResponse('No such run in this organization.'),
        },
      },
    },
    '/api/v1/runs/{runId}/cancel': {
      post: {
        operationId: 'cancelRun',
        summary: 'Stop a run.',
        description:
          'A queued run is cancelled at once (200); a running one is asked to stop (202) and ends at its next step.',
        ...secured('runs:write'),
        parameters: [runId],
        responses: {
          '200': {
            description: 'Cancelled.',
            content: { 'application/json': { schema: ref('Run') } },
          },
          '202': {
            description: 'Asked to stop.',
            content: { 'application/json': { schema: ref('Run') } },
          },
          ...common,
          '404': errorResponse('No such run in this organization.'),
          '409': errorResponse('The run has already ended.'),
        },
      },
    },
    '/api/v1/runs/{runId}/junit': {
      get: {
        operationId: 'getRunJUnit',
        summary: "The run as JUnit XML, for the build's own test report.",
        ...secured('runs:read'),
        parameters: [runId],
        responses: {
          '200': {
            description: 'JUnit XML.',
            content: { 'application/xml': { schema: { type: 'string' } } },
          },
          ...common,
          '404': errorResponse('No such run in this organization.'),
        },
      },
    },
    '/api/v1/runs/{runId}/export/{format}': {
      get: {
        operationId: 'exportRun',
        summary:
          'The run as a file to hand on: a self-contained HTML report, a PDF, or a zip of Allure results.',
        ...secured('runs:read'),
        parameters: [
          runId,
          {
            name: 'format',
            in: 'path',
            required: true,
            schema: { type: 'string', enum: ['html', 'pdf', 'allure', 'junit'] },
          },
        ],
        responses: {
          '200': {
            description: 'The file, as an attachment.',
            content: {
              'text/html': { schema: { type: 'string' } },
              'application/pdf': { schema: { type: 'string', format: 'binary' } },
              'application/zip': { schema: { type: 'string', format: 'binary' } },
            },
          },
          ...common,
          '400': errorResponse('Unknown format.'),
          '404': errorResponse('No such run in this organization.'),
          '503': errorResponse(
            'PDF was asked for and the server has no browser to render it; the HTML export has the same content.',
          ),
        },
      },
    },
    '/api/v1/plans/{planId}/comparisons': {
      post: {
        operationId: 'startComparison',
        summary: 'Run a plan on two environments and compare the two runs.',
        description:
          'Freezes the plan once, runs it on the baseline environment and replays the same inputs on the candidate one, then compares the stored results. ' +
          'Answers at once; poll `Location` until `status` is completed, cancelled or error, then read `verdict`. ' +
          'Send an `Idempotency-Key` to make retrying the request safe: the same key returns the same comparison.',
        ...secured('runs:write'),
        parameters: [
          { name: 'planId', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            schema: { type: 'string', maxLength: 255 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                description:
                  'Each side needs an environment, a URL, or both; the two sides must differ by one of them.',
                properties: {
                  baselineEnvironmentId: { type: ['integer', 'null'] },
                  candidateEnvironmentId: {
                    type: ['integer', 'null'],
                    description: "Without one, the candidate runs with the baseline's environment.",
                  },
                  baselineUrl: {
                    type: ['string', 'null'],
                    maxLength: 2048,
                    description:
                      'Where the baseline answers (http or https). `{{baseUrl}}` is this address, and the candidate URL and the recorded URL written in the tests are replaced by it.',
                  },
                  candidateUrl: {
                    type: ['string', 'null'],
                    maxLength: 2048,
                    description: 'Where the candidate answers; the same rewrite, the other way.',
                  },
                  recordedUrl: {
                    type: ['string', 'null'],
                    maxLength: 2048,
                    description:
                      'The address the tests were recorded on, when neither side: replaced on both. Needs both URLs.',
                  },
                  mode: { type: 'string', enum: [...COMPARISON_MODES], default: 'sequential' },
                  candidateDelaySeconds: {
                    type: 'integer',
                    minimum: 0,
                    maximum: 7200,
                    default: 0,
                    description:
                      'Sequential mode only: seconds the candidate waits after the baseline has ended, for a system that keeps working after a run.',
                  },
                  baselineRunId: {
                    type: 'string',
                    maxLength: 100,
                    description:
                      'An ended run that was the baseline side of an earlier comparison of this plan, taken as the baseline instead of running the reference side again. Sequential mode only. Refused (404 baseline_run_not_found; 409 baseline_run_not_ended, baseline_run_not_a_baseline, baseline_run_other_side, replay_unavailable, baseline_stale) when it cannot be reused. The comparison names it as `baseline.reused`, with `baseline.endedAt` and `baseline.fromComparisonId`.',
                  },
                  name: { type: 'string', maxLength: 200 },
                  policy: {
                    type: 'object',
                    description:
                      'Tolerances: text, numeric, network, visual and performance. Every field has a default; see the guide.',
                  },
                },
              },
            },
          },
        },
        responses: {
          '202': {
            description: 'Started, or found by its Idempotency-Key.',
            headers: { Location: { schema: { type: 'string' }, description: 'The comparison.' } },
            content: { 'application/json': { schema: ref('Comparison') } },
          },
          '400': errorResponse('The body or a header is not valid.'),
          ...common,
          '404': errorResponse('No such plan, or no such environment, in this organization.'),
          '429': errorResponse("The organization's queue is full (`queue_quota_exceeded`)."),
        },
      },
    },
    '/api/v1/comparisons/{comparisonId}': {
      get: {
        operationId: 'getComparison',
        summary: 'One comparison: its status, its overall verdict and its counts.',
        ...secured('runs:read'),
        parameters: [comparisonId],
        responses: {
          '200': {
            description: 'The comparison.',
            content: { 'application/json': { schema: ref('Comparison') } },
          },
          ...common,
          '404': errorResponse('No such comparison in this organization.'),
        },
      },
    },
    '/api/v1/comparisons/{comparisonId}/export/{format}': {
      get: {
        operationId: 'exportComparison',
        summary:
          'The parity report as a file: verdicts, tolerances, differences and who accepted them.',
        ...secured('runs:read'),
        parameters: [
          comparisonId,
          {
            name: 'format',
            in: 'path',
            required: true,
            schema: { type: 'string', enum: ['html', 'pdf'] },
          },
        ],
        responses: {
          '200': {
            description: 'The file, as an attachment.',
            content: {
              'text/html': { schema: { type: 'string' } },
              'application/pdf': { schema: { type: 'string', format: 'binary' } },
            },
          },
          ...common,
          '400': errorResponse('Unknown format.'),
          '404': errorResponse('No such comparison in this organization.'),
          '503': errorResponse(
            'PDF was asked for and the server has no browser to render it; the HTML export has the same content.',
          ),
        },
      },
    },
  },
} as const;
