import express from 'express';
import { mailProviderBodyParser } from './http/routes/mail-provider.routes';
import { billingWebhookBodyParser } from './http/routes/billing-webhooks.routes';
import { configureEgressProxy } from './platform/egress-proxy';
import { registerRoutes } from './routes';
import schedulerService from './execution/scheduler-service';
import { apiNotFound, serveDocs, serveStatic } from './static';
import 'dotenv/config';
import logger, { applyLogSettings, flushLogs } from './platform/logger';
import { privilegedDb, closeDb, assertTenancyPreconditions } from './platform/db';
import { assertOrganizationKeysReadable } from './platform/organization-keys';
import { systemSettings } from '@shared/schema';
import { eq, sql } from 'drizzle-orm';
import { closeWebSockets, setupWebSockets } from './http/websocket';
import { setupAgentRelay } from './runtime/agents/setup';
import { registerCommitStatus } from './integrations/commit-status';
import { correlationMiddleware } from './platform/middleware/correlation';
import { csrfOriginCheck } from './http/middleware/csrf';
import { connection as redisConnection, connectSessionRedis, sessionRedis } from './platform/redis';
import { resolvePort } from './platform/config';
import { assertStartupConfig, connectSessionStore, startupConfigWarnings } from './startup-config';
import { inspectSchemaState, describeSchemaState } from './platform/schema-state';
import { redactWebhookPath } from './identity/webhook-tokens';
import { healthRouter } from './health';
import { schedulerReadiness, startSchedulerWithRetry } from './execution/scheduler-boot';
import { installProcessErrorHandlers } from './platform/process-errors';
import scimRouter, { exceptScim, SCIM_BASE_PATH } from './http/routes/scim.routes';

import { startTracing } from '../shared/telemetry';
import { applicationMetrics, startMetricsServer } from './platform/observability/metrics';

let draining = false;
const stopTracing = startTracing('api');
configureEgressProxy();
const app = express();
// First: probes come every few seconds and would otherwise dominate the request metrics.
app.use(
  healthRouter({
    database: () => privilegedDb.execute(sql`SELECT 1`),
    redis: () => redisConnection.ping(),
    sessions: () => process.env.NODE_ENV === 'test' || sessionRedis.isReady,
    // 503 until the scheduler started, also after the retries ran out (audit A-08).
    scheduler: schedulerReadiness,
    // 503 as soon as a shutdown begins, so the balancer stops sending before the sockets close.
    draining: () => !draining,
  }),
);
// Express 5 parses queries flat unless told otherwise; keep the nested form it had in 4.
app.set('query parser', 'extended');
app.use(applicationMetrics.middleware);
app.use(mailProviderBodyParser);
app.use(billingWebhookBodyParser);
// The API tester sends form-data files and binary bodies inside its JSON, as base64, so its
// proxy gets a larger allowance than the 100KB default everything else keeps. Mounted first:
// the general parser below skips a body that has already been read.
app.use('/api/proxy-api-request', express.json({ limit: '20mb' }));
// An OpenAPI description or a Postman collection can be several megabytes (server/api-tests/api-import.ts).
app.use('/api/api-tests/import', express.json({ limit: '12mb' }));
// A project's tests as a file (server/integrations/test-bundle.ts) can be large.
app.use('/api/tests/import-bundle', express.json({ limit: '24mb' }));
// Not for SCIM, whose router parses its own bodies, up to 1 MB (server/http/routes/scim.routes.ts).
app.use(exceptScim(express.json()));
app.use(express.urlencoded({ extended: false }));

(async () => {
  // First, before the database or Redis is asked anything: a misspelt setting is reported by
  // name instead of hiding behind whichever connection happens to fail first.
  assertStartupConfig();
  for (const warning of startupConfigWarnings()) logger.warn(warning);

  // Before anything serves a request: confirm the database is actually configured for tenant
  // isolation. None of it can be checked by the test suite, which runs on PGlite as a
  // superuser, and a misconfiguration here does not fail loudly at the boundary — it either
  // 500s every request or, worse, stops isolating without saying so. Throws with what to fix.
  await assertTenancyPreconditions();

  // And confirm the schema came from the migrations rather than from `db:push`. This is the
  // half of the same question that the check above cannot answer on PGlite, where it returns
  // early: a pushed database has the tables from shared/schema.ts and none of the migrations
  // that are not derivable from it — row-level security among them — so it starts, serves
  // requests, and does not isolate tenants, without a word about any of it.
  const schemaState = await inspectSchemaState();
  if (schemaState.kind === 'unmanaged' || schemaState.kind === 'behind') {
    throw new Error(describeSchemaState(schemaState));
  }

  // The log level and retention an administrator saved, now that the table is known to exist.
  await applyLogSettings();

  // And that every organization's stored encryption key opens with ENCRYPTION_KEY or one of
  // ENCRYPTION_KEY_PREVIOUS. A master key changed without the old one listed would otherwise be
  // found by the first run that needs a secret, as a failed step (server/platform/organization-keys.ts).
  // After the schema check: on an unmigrated database that one explains what to do.
  await assertOrganizationKeysReadable();

  // A misconfigured artifact store fails here, not on the first screenshot of the first run.
  const { initializeQuotaDefaults } = await import('./tenancy/tenant-quotas');
  await initializeQuotaDefaults();
  // A half-configured billing provider is refused here, not at a customer's first checkout.
  const { assertBillingConfigured } = await import('./tenancy/billing/config');
  logger.info(`Billing provider: ${assertBillingConfigured().provider}`);
  const { artifactStore } = await import('./tenancy/artifact-store');
  logger.info(`Artifact store: ${artifactStore().kind}`);

  // ─── Correlation ID middleware (must be FIRST) ──────────────────────────
  // Generates a unique trace ID for each request and propagates it
  // through AsyncLocalStorage to all downstream async operations.
  app.use(correlationMiddleware);
  const metricsListener = await startMetricsServer('api', applicationMetrics, []);

  // ─── CSRF (Origin/Referer) check for state-changing requests ────────────
  // Layered on top of the SameSite=Lax session cookie. Rejects cross-origin
  // browser POST/PUT/PATCH/DELETE; server-to-server calls (no Origin) pass.
  app.use(csrfOriginCheck);

  // ─── Structured request logging middleware ──────────────────────────────
  app.use((req, res, next) => {
    const start = Date.now();
    // Masked: a webhook's token can be part of its path, and this line is written for every call.
    const requestPath = redactWebhookPath(req.path);

    res.on('finish', () => {
      const duration = Date.now() - start;
      if (requestPath.startsWith('/api')) {
        // Structured log: each field is a discrete, queryable property
        logger.http('[express] Request completed', {
          method: req.method,
          path: requestPath,
          statusCode: res.statusCode,
          durationMs: duration,
        });
      }
    });

    next();
  });

  // Ensure default system settings, including logRetentionDays
  async function ensureDefaultSystemSettings() {
    const settingsToEnsure = [
      { key: 'logRetentionDays', value: process.env.LOG_RETENTION_DAYS || '7' },
      { key: 'logLevel', value: process.env.LOG_LEVEL || 'info' },
      // Separate from logLevel on purpose: turning the server up to debug should not also
      // flood the ingest endpoint with browser traffic.
      { key: 'clientLogLevel', value: process.env.CLIENT_LOG_LEVEL || 'info' },
      // What the sidebar and the breadcrumb call this installation. It used to read "DMO"
      // in two places in AppShell.tsx, written by hand — which made a product meant to test
      // any web application present itself as the tool of a single customer.
      { key: 'workspaceName', value: process.env.WORKSPACE_NAME || 'WebFlowMaster' },
    ];

    for (const settingToEnsure of settingsToEnsure) {
      try {
        const existingSetting = await privilegedDb
          .select()
          .from(systemSettings)
          .where(eq(systemSettings.key, settingToEnsure.key))
          .limit(1);

        if (existingSetting.length === 0) {
          await privilegedDb.insert(systemSettings).values(settingToEnsure);
          logger.info(
            `Initialized default system setting: ${settingToEnsure.key}=${settingToEnsure.value}`,
          );
        }
      } catch (error) {
        // Use the resolved logger here, or console.error if logger itself might fail
        logger.error(`Failed to ensure default system setting for ${settingToEnsure.key}:`, error);
      }
    }
  }

  await ensureDefaultSystemSettings(); // Call during server startup

  // The express-session store needs its node-redis client connected before the first
  // request. Fatal in production, a warning in development (server/startup-config.ts).
  if (process.env.NODE_ENV !== 'test') {
    await connectSessionStore(
      () => connectSessionRedis(),
      (message) => logger.warn(message),
    );
  }

  // Rate limits counted in Redis, so every web process shares one budget (server/platform/middleware/rate-limit-store.ts).
  if (process.env.NODE_ENV !== 'test') {
    const { useRedisForRateLimits } = await import('./platform/middleware/rate-limit-store');
    useRedisForRateLimits(redisConnection);
  }

  const server = await registerRoutes(app);

  const { webhooksRouter } = await import('./integrations/webhooks');
  // Per client address (server/http/middleware/rate-limits.ts).
  const { webhookRateLimit } = await import('./http/middleware/rate-limits');
  app.use('/api/webhooks', webhookRateLimit(), webhooksRouter);
  // Text messages the organizations' test numbers receive, posted by their SMS provider (server/messaging/sms-inbox.ts).
  const { smsInboundRouter, SMS_INBOUND_PATH } = await import('./http/routes/sms-inbox.routes');
  app.use(SMS_INBOUND_PATH, webhookRateLimit(), smsInboundRouter);

  // Provisioning by the organizations' identity providers, with a bearer token of their own.
  app.use(SCIM_BASE_PATH, scimRouter);

  // Set up WebSockets for real-time logging
  await setupWebSockets(server);
  // Local agents dial in on the same address: see server/runtime/agents/relay.ts.
  const agentRelay = await setupAgentRelay(server);
  // Runs queued and cancelled from here report on their commit; the worker reports the rest.
  registerCommitStatus();
  // A run that ends lets its organization's next waiting run start at once (server/execution/run-promotion.ts).
  const { registerRunPromotion } = await import('./execution/run-promotion');
  registerRunPromotion();
  // A run of a comparison that ends moves the comparison on; the sweep catches what that missed.
  const { comparisonOrchestrator } = await import('./integrations/comparisons');
  const { registerComparisonFinalizer, startComparisonSweep } =
    await import('./execution/comparison-finalizer');
  registerComparisonFinalizer(comparisonOrchestrator);
  const stopComparisonSweep =
    process.env.NODE_ENV === 'test' ? () => {} : startComparisonSweep(comparisonOrchestrator);

  // Initialize the scheduler after routes are registered and DB is presumably ready
  // In a real app, ensure DB connection/migration is complete before this.
  // In the background: the API serves meanwhile and /readyz says 503 (scheduler) until it is up.
  void startSchedulerWithRetry(() => schedulerService.initializeScheduler(), { log: logger });

  // Ends runs whose worker has stopped answering — see server/execution/run-recovery.ts. Here rather than
  // in the worker: when every worker is gone, somebody still has to say their runs are over.
  const { startRunRecovery } = await import('./execution/run-recovery');
  const stopRunRecovery = process.env.NODE_ENV === 'test' ? () => {} : startRunRecovery();

  // Opt-in (RUNS_INLINE=true): this process also takes the plan runs, for a local setup on PGlite
  // where a second (worker) process cannot open the database. See server/runtime/inline-plan-runs.ts.
  const { inlinePlanRunsEnabled, startInlinePlanWorker } =
    await import('./runtime/inline-plan-runs');
  const stopInlinePlanWorker =
    process.env.NODE_ENV !== 'test' && inlinePlanRunsEnabled()
      ? startInlinePlanWorker(
          async () => (await import('./execution/test-execution-service')).processTestPlanJob,
        )
      : async () => {};

  // Publishes the jobs of runs whose request stopped between creating the run and handing it to
  // the queue — see server/execution/execution-outbox.ts. Here for the same reason as above.
  const { startOutboxDispatcher } = await import('./execution/execution-outbox');
  const stopOutboxDispatcher = process.env.NODE_ENV === 'test' ? () => {} : startOutboxDispatcher();

  // Retries notifications a run owes and could not deliver — see server/integrations/deliveries.ts.
  const { startDeliverySweep } = await import('./integrations/deliveries');
  const stopDeliverySweep = process.env.NODE_ENV === 'test' ? () => {} : startDeliverySweep();

  // Removes the screenshots, videos and traces of runs older than ARTIFACT_RETENTION_DAYS —
  // see server/tenancy/artifact-retention.ts.
  const { startArtifactRetention } = await import('./tenancy/artifact-retention');
  const stopArtifactRetention =
    process.env.NODE_ENV === 'test' ? () => {} : startArtifactRetention();

  // Runs the teardown of fixtures a crashed run applied and never took back — see
  // server/runtime/data-setup/fixture-ledger.ts. WFM_FIXTURE_TEARDOWN_STALE_MINUTES sets how old.
  const { startFixtureTeardownSweep } = await import('./runtime/data-setup/fixture-ledger');
  const stopFixtureTeardownSweep =
    process.env.NODE_ENV === 'test' ? () => {} : startFixtureTeardownSweep();

  // Optional: AUDIT_LOG_RETENTION_DAYS / EVIDENCE_RETENTION_DAYS (off when unset) — see
  // server/tenancy/data-retention.ts.
  const { startDataRetention } = await import('./tenancy/data-retention');
  const stopDataRetention = process.env.NODE_ENV === 'test' ? () => {} : startDataRetention();

  // Suspends past-due subscriptions past their grace and ends hand-set trials — see
  // server/tenancy/billing/service.ts.
  const { startBillingSweep } = await import('./tenancy/billing/sweep');
  const stopBillingSweep = process.env.NODE_ENV === 'test' ? () => {} : startBillingSweep();

  // An /api path nothing above answered is not a client route: without this the catch-all
  // below handed back index.html with 200, so a removed endpoint looked alive and a caller
  // parsing JSON got HTML (collaudo SEC-17).
  app.use('/api', apiNotFound);

  // Records an incident for every unhandled error, then answers as before.
  const { incidentErrorHandler } = await import('./http/observability/taps/express');
  app.use(incidentErrorHandler(logger));

  // The user manual, before either catch-all below would answer its paths with the client.
  serveDocs(app);

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get('env') === 'development') {
    // Imported here rather than at the top: server/vite.ts pulls in vite, a dev dependency
    // that is pruned from the production image, and a static import would be evaluated on
    // load whatever this branch decides.
    const { setupVite } = await import('./vite');
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // One process serves both the API and the client. PORT overrides the default of 5000,
  // which is what the Vite dev proxy and existing deployments assume.
  const port = resolvePort();
  server.listen(
    {
      port,
      host: '0.0.0.0',
    },
    () => {
      // Use the resolved logger for consistency, though the custom `log` was used before
      logger.info(`Server listening on port ${port}`);
    },
  );

  // ─── Graceful shutdown ──────────────────────────────────────────────────────
  // Stop accepting new connections, stop cron jobs, then close Redis and DB so
  // a redeploy/termination doesn't sever in-flight work or leak connections.
  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    draining = true;
    logger.info(`Received ${signal}, shutting down gracefully...`);

    // Force-exit if cleanup hangs.
    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit.');
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    // server.close() waits for every open connection and a WebSocket never ends by itself: end the
    // browser sockets and the agents' relay first, or the timer above forces exit 1 (audit C-26).
    await closeWebSockets();
    agentRelay.close();

    server.close(async () => {
      try {
        await schedulerService.shutdownScheduler();
        stopRunRecovery();
        stopOutboxDispatcher();
        stopDeliverySweep();
        stopArtifactRetention();
        stopFixtureTeardownSweep();
        stopDataRetention();
        stopBillingSweep();
        stopComparisonSweep();
        await stopInlinePlanWorker();
        const { closeBrowserTasks } = await import('./web/browser-tasks');
        await closeBrowserTasks();
        await redisConnection.quit();
        if (sessionRedis.isOpen) await sessionRedis.quit();
        await closeDb();
        await metricsListener?.close();
        await stopTracing();
        logger.info('Graceful shutdown complete.');
        await flushLogs();
        process.exit(exitCode);
      } catch (err) {
        logger.error('Error during graceful shutdown', err);
        process.exit(1);
      }
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  // What nothing caught: logged with its stack, and an exception takes the same way out as
  // SIGTERM, ending non-zero (server/platform/process-errors.ts).
  installProcessErrorHandlers(logger, shutdown);
})().catch((error) => {
  // Exit rather than linger: the Redis client retries forever, which would keep a process that
  // failed to start alive and printing connection errors over the one message that matters.
  console.error('[startup] The server did not start:', error);
  process.exit(1);
});
