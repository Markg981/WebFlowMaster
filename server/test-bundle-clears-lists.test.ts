import { describe, it, expect, beforeAll, vi } from 'vitest';
import request from 'supertest';
import express, { type Application } from 'express';
import { eq } from 'drizzle-orm';
import { stringify as toYaml } from 'yaml';
import { privilegedDb } from './platform/db';
import { projects, tests, users, type User } from '@shared/schema';
import { createTestOrganization } from './tests/factories';
import { tenancyMiddleware } from './platform/middleware/tenancy';

vi.mock('./platform/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), http: vi.fn() },
  updateLogLevel: vi.fn(),
}));

/**
 * TD-049: a file pushed over a test of the same name replaces it. The export leaves out an empty
 * list, so a list the file does not have is an empty list: the old one must not survive.
 */

const call = {
  id: 'pre-1',
  type: 'api',
  name: 'Save check',
  method: 'POST',
  url: 'http://localhost/NetContentScale/SaveCheck',
};
const sequence = [{ id: 's1', action: { id: 'click', type: 'click', name: 'click' } }];

describe('importing a test file over an existing test', () => {
  let app: Application;
  let user: User;
  let projectId: number;

  beforeAll(async () => {
    app = express();
    app.use(express.json({ limit: '24mb' }));
    app.use((req, _res, next) => {
      req.user = user;
      req.isAuthenticated = (() => true) as typeof req.isAuthenticated;
      next();
    });
    app.use(tenancyMiddleware);
    app.use((await import('./http/routes/tests.routes')).default);
    const organizationId = await createTestOrganization('Td049');
    [user] = await privilegedDb
      .insert(users)
      .values({
        username: `td049-${Date.now()}-${Math.random()}`,
        password: 'x.y',
        organizationId,
        role: 'editor',
      })
      .returning();
    [{ id: projectId }] = await privilegedDb
      .insert(projects)
      .values({ name: 'Td049', userId: user.id, organizationId })
      .returning();
  });

  const file = (test: Record<string, unknown>) =>
    toYaml({ kind: 'webflowmaster/tests', version: 2, tests: [test] });

  it('clears the preconditions and cleanups the file no longer has', async () => {
    const base = { name: 'TD049 case', url: '{{baseUrl}}', sequence };
    await request(app)
      .post('/api/tests/import-bundle')
      .send({
        content: file({ ...base, preconditions: [call], cleanups: [call] }),
        projectId,
      })
      .expect(201);
    const [before] = await privilegedDb.select().from(tests).where(eq(tests.name, base.name));
    expect(before.preconditions).toHaveLength(1);

    // The same test, pushed again without the three lists.
    const res = await request(app)
      .post('/api/tests/import-bundle')
      .send({ content: file(base), projectId })
      .expect(201);
    expect(res.body.results[0]).toMatchObject({ name: base.name, outcome: 'updated' });
    const [after] = await privilegedDb.select().from(tests).where(eq(tests.name, base.name));
    expect(after.preconditions ?? []).toEqual([]);
    expect(after.cleanups ?? []).toEqual([]);
  });

  it('keeps a list the file still has', async () => {
    const base = { name: 'TD049 keeps', url: '{{baseUrl}}', sequence, preconditions: [call] };
    await request(app)
      .post('/api/tests/import-bundle')
      .send({ content: file(base), projectId });
    const again = await request(app)
      .post('/api/tests/import-bundle')
      .send({ content: file({ ...base, url: '{{baseUrl}}/v2' }), projectId })
      .expect(201);
    expect(again.body.results[0].outcome).toBe('updated');
    const [row] = await privilegedDb.select().from(tests).where(eq(tests.name, base.name));
    expect(row.preconditions).toHaveLength(1);
  });
});
