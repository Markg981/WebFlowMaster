import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type RouterOptions,
} from 'express';
import { asyncHandler } from './async-handler';

const ROUTE_METHODS = ['all', 'get', 'post', 'put', 'patch', 'delete', 'options', 'head'] as const;

/** Route parameters as `:name` gives them. Only a wildcard is a list: read it with wildcardPath. */
export type StringParams = Record<string, string>;

type RouteHandler = (req: Request<StringParams>, res: Response, next: NextFunction) => unknown;

type RegisterRoute = (
  path: string | string[] | RegExp,
  ...handlers: Array<RouteHandler | RouteHandler[]>
) => Router;

export type AsyncRouter = Record<(typeof ROUTE_METHODS)[number], RegisterRoute> & Router;

/** The rest of the URL matched by a `{*name}` wildcard, empty when there is none. */
export function wildcardPath(req: { params: object }, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name] ?? '';
  return Array.isArray(value) ? value.join('/') : value;
}

/**
 * A Router whose route handlers may be async without each one guarding itself.
 *
 * Express 5 forwards a rejection by itself; the wrapper stays because it also gives handlers
 * the `{}` body Express 4 had when a request carries none, so a schema whose fields are all
 * optional still accepts a call without a body. Every server/http/routes/ module creates its router here instead
 * (server/tests/architecture.test.ts), so a rejection reaches incidentErrorHandler, which logs
 * it, records the incident and answers once.
 *
 * Only route registrations are wrapped. Error handlers (four parameters) are left as they are,
 * since Express tells them apart by arity. `use` is left alone too: what it mounts is a router
 * or a middleware, and a router is not a promise.
 */
export function asyncRouter(options?: RouterOptions): AsyncRouter {
  const router = Router(options);
  for (const method of ROUTE_METHODS) {
    const register = router[method].bind(router) as (...args: unknown[]) => Router;
    Object.assign(router, {
      [method]: (...args: unknown[]) => register(...args.map(wrapHandlers)),
    });
  }
  return router as AsyncRouter;
}

function wrapHandlers(arg: unknown): unknown {
  if (Array.isArray(arg)) return arg.map(wrapHandlers);
  if (typeof arg !== 'function' || arg.length >= 4) return arg;
  // The handler's own properties travel with it: a guard can carry what it checks
  // (requireScope's `scope`, read by the OpenAPI document's test).
  const handler = arg as RequestHandler;
  return Object.assign(
    asyncHandler<Request['params']>((req, res, next) => {
      req.body ??= {};
      return handler(req, res, next);
    }),
    arg,
  );
}
