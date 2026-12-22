import type { Request, Response } from 'express';
import { asyncRouter, type StringParams } from '../platform/middleware/async-router';
import { privilegedDb } from '../platform/db';
import { testPlanWebhooks, testPlans } from '@shared/schema';
import { eq } from 'drizzle-orm';
import { runTestPlan } from '../execution/test-execution-service';
import logger from '../platform/logger';
import { hashWebhookToken, webhookTokenFromRequest } from '../identity/webhook-tokens';

export const webhooksRouter = asyncRouter();

/** Webhooks already warned about, so the deprecation notice is logged once per webhook. */
const pathTokenWarned = new Set<number>();

/**
 * POST /api/webhooks/execute — start a test plan from a CI system.
 *
 * The token goes in `X-Webhook-Token` (or `Authorization: Bearer`). POST /execute/:token, the
 * URL every existing pipeline was given, still works; the request log masks the token in it.
 *
 * The token is matched by its hash: the table no longer holds any token, only what it hashes to.
 */
async function executeWebhook(req: Request<StringParams>, res: Response) {
  const token = webhookTokenFromRequest(
    req.headers as Record<string, string | string[] | undefined>,
    req.params.token,
  );

  if (!token) {
    return res
      .status(401)
      .json({ success: false, error: 'A webhook token is required (X-Webhook-Token header).' });
  }

  try {
    // The tenant-context boundary: the token is what says which organization and plan this
    // call is for, so it is looked up before there is one.
    const webhookResult = await privilegedDb
      .select()
      .from(testPlanWebhooks)
      .where(eq(testPlanWebhooks.tokenHash, hashWebhookToken(token)))
      .limit(1);

    if (webhookResult.length === 0) {
      // Never the token itself: a log line is not where a credential — or somebody's typo of
      // one — should be kept.
      logger.warn({
        message: 'Invalid webhook token used',
        tokenPrefix: token.slice(0, 12),
      });
      return res.status(401).json({ success: false, error: 'Invalid or revoked webhook token' });
    }

    const webhook = webhookResult[0];

    if (req.params.token && token === req.params.token.trim() && !pathTokenWarned.has(webhook.id)) {
      pathTokenWarned.add(webhook.id);
      logger.warn({
        message:
          'Webhook called with the token in the URL path (deprecated): send it in the X-Webhook-Token header',
        webhookId: webhook.id,
      });
    }

    await privilegedDb
      .update(testPlanWebhooks)
      .set({ lastUsedAt: new Date() })
      .where(eq(testPlanWebhooks.id, webhook.id));

    const planResult = await privilegedDb
      .select()
      .from(testPlans)
      .where(eq(testPlans.id, webhook.testPlanId))
      .limit(1);
    if (planResult.length === 0) {
      return res
        .status(404)
        .json({ success: false, error: 'Associated Test Plan no longer exists' });
    }

    // A webhook has no user behind it, so the run is requested on behalf of the plan's owner.
    // It used to be user 1 — whoever that was, in whichever organization — which put somebody
    // else's name on the run and, now that the requester must belong to the plan's
    // organization, would refuse every webhook outside the first one.
    logger.info({
      message: `Triggering test plan via webhook`,
      webhookId: webhook.id,
      testPlanId: webhook.testPlanId,
    });

    const idempotencyKey = req.get('Idempotency-Key')?.trim() || undefined;
    if (idempotencyKey && idempotencyKey.length > 255) {
      return res
        .status(400)
        .json({ success: false, error: 'Idempotency-Key must be at most 255 characters.' });
    }
    const executionData = await runTestPlan(webhook.testPlanId, planResult[0].userId, {
      trigger: 'webhook',
      idempotencyKey,
    });

    if ('error' in executionData) {
      return res
        .status(executionData.status || 500)
        .json({ success: false, error: executionData.error });
    }

    // The run's id, so CI can poll for its status if it wants to.
    res.status(202).json({
      success: true,
      message: 'Test Plan execution triggered successfully',
      testPlanRunId: executionData.id,
      status: executionData.status,
    });
  } catch (error: any) {
    logger.error({
      message: 'Webhook execution failed',
      error: error.message,
      stack: error.stack,
    });
    res
      .status(500)
      .json({ success: false, error: 'Internal server error during webhook execution' });
  }
}

webhooksRouter.post('/execute', executeWebhook);
webhooksRouter.post('/execute/:token', executeWebhook);
