/**
 * The `queryDatabase` step: a SQL statement against the application's database, from inside a
 * web test.
 *
 * What a screen cannot show — the order row the checkout wrote, the flag an admin page set — or
 * what a test must prepare or clean up without clicking through ten screens. The connection is
 * an environment variable, `db.url` (or `db.<name>.url` for a second database), so each
 * environment points at its own database and the password is an encrypted secret like any
 * other. The scheme picks the driver: postgres://, mysql:// (or mariadb://), sqlserver://.
 *
 * The query runs from the WebFlowMaster runner, not from the browser: the runner has to reach
 * the database, also for a run on a local agent. Whatever the statement does, it does with the
 * rights of the user in the address; a read-only user is the safe choice where only reads are
 * needed.
 */

import net from 'node:net';
import {
  EgressDeniedError,
  egressPolicy,
  normalizeHostname,
  resolveVetted,
  type EgressPolicy,
} from '../platform/egress-policy';

export type DatabaseKind = 'postgres' | 'mysql' | 'sqlserver';

export interface DatabaseResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  /** Rows returned by a query, or changed by an INSERT, UPDATE or DELETE. */
  rowCount: number;
}

/** Runs one statement. A field so a test can stand in for the real drivers. */
export type DatabaseRunner = (
  kind: DatabaseKind,
  url: string,
  sql: string,
  timeoutMs: number,
  /** Where the egress policy allows the connection to go; see vetDatabaseTarget. */
  target?: DatabaseTarget,
) => Promise<DatabaseResult>;

/** The host of a database address after the egress policy accepted it. */
export interface DatabaseTarget {
  /** The name as written, kept for TLS server-name checks. */
  host: string;
  port?: number;
  /** The verified address the driver must connect to, so a second DNS answer cannot redirect it. */
  ip?: string;
}

const SOCKET_PARAMS = ['socketpath', 'socket', 'unix_socket', 'unixsocket'];
const HOST_PARAMS = ['host', 'hostaddr'];

/**
 * The egress check for a database address, before any driver is created. Covers postgres://,
 * mysql:// and sqlserver://host\instance, an overriding `?host=` / `?hostaddr=`, and unix sockets
 * (`socketPath`, a path as host, or no host), which are private by nature and refused when
 * EGRESS_PRIVATE_TARGETS is "deny". Throws EgressDeniedError, or an Error for an address that
 * cannot be read (fail closed). The returned `ip` is what the driver connects to.
 */
export async function vetDatabaseTarget(
  kind: DatabaseKind,
  url: string,
  policy: EgressPolicy = egressPolicy(),
): Promise<DatabaseTarget> {
  let parsed: URL;
  try {
    parsed = new URL(url.trim().replace(/\\/g, '%5C'));
  } catch {
    throw new Error('The database address cannot be read.');
  }
  const decode = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      throw new Error('The database address cannot be read.');
    }
  };
  const params = new Map<string, string>();
  for (const [key, value] of parsed.searchParams) params.set(key.toLowerCase(), value);
  const unixSocket = () => {
    if (policy.privateTargets === 'deny') throw new EgressDeniedError('a unix socket', 'private');
  };
  if (SOCKET_PARAMS.some((name) => params.get(name))) unixSocket();

  let host = decode(parsed.hostname);
  if (kind === 'sqlserver') host = host.split('\\')[0];
  for (const name of HOST_PARAMS) {
    const value = params.get(name);
    if (value) {
      if (value.includes(','))
        throw new Error(`The database address has several hosts in ?${name}=.`);
      host = value;
    }
  }
  if (host === '' || host.startsWith('/')) {
    unixSocket();
    return { host };
  }
  const port = parsed.port ? Number(parsed.port) : undefined;
  // Every answer was vetted by resolveVetted (one denied answer refuses the name); only vetted
  // addresses are probed or returned.
  const answers = await resolveVetted(normalizeHostname(host), policy);
  const candidates = databaseAddressCandidates(answers);
  let ip = candidates[0];
  if (candidates.length > 1) {
    const probePort = port ?? DEFAULT_PORTS[kind];
    for (const candidate of candidates) {
      if (await databaseProbeDeps.reachable(candidate, probePort, PROBE_TIMEOUT_MS)) {
        ip = candidate;
        break;
      }
    }
  }
  return { host, port, ip };
}

const DEFAULT_PORTS: Record<DatabaseKind, number> = {
  postgres: 5432,
  mysql: 3306,
  sqlserver: 1433,
};
const PROBE_TIMEOUT_MS = 3000;

/** A field so a test can stand in for the network. */
export const databaseProbeDeps = {
  reachable: (ip: string, port: number, timeoutMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      const socket = net.connect({ host: ip, port });
      const done = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    }),
};

/**
 * The addresses a name resolved to, in the order to try them: IPv4 first, then the other routable
 * ones; link-local IPv6 only when nothing else is left. A machine name can resolve to an adapter
 * that is down (a VirtualBox host-only 192.168.56.1) before the real one.
 */
export function databaseAddressCandidates(
  answers: readonly { address: string; family: number }[],
): string[] {
  const usable = answers.filter((a) => !(a.family === 6 && /^fe[89ab]/i.test(a.address)));
  const pool = usable.length ? usable : answers;
  return [...pool.filter((a) => a.family === 4), ...pool.filter((a) => a.family !== 4)].map(
    (a) => a.address,
  );
}

/**
 * The address the driver connects to, among those the name resolved to. A machine name often
 * resolves to an IPv6 link-local address (fe80::/10) first; without its zone index no driver can
 * reach it, so taking the first answer made the connection fail at random ("Failed to connect to
 * fe80::…:1433") while the same name worked on the next run. Link-local IPv6 is skipped and IPv4 is
 * preferred; when nothing else is left the first answer is kept, so the driver's own error shows.
 */
export function pickDatabaseAddress(
  answers: readonly { address: string; family: number }[],
): string | undefined {
  const usable = answers.filter((a) => !(a.family === 6 && /^fe[89ab]/i.test(a.address)));
  return (usable.find((a) => a.family === 4) ?? usable[0] ?? answers[0])?.address;
}

export const DATABASE_TIMEOUT_MS = 30_000;
/** The longest a statement may take, wherever it runs (also the agent's limit). */
export const MAX_DATABASE_TIMEOUT_MS = 5 * 60_000;

/** A timeout within 1 second and MAX_DATABASE_TIMEOUT_MS. */
export function boundedDatabaseTimeout(timeoutMs: number): number {
  return Number.isFinite(timeoutMs)
    ? Math.min(Math.max(Math.round(timeoutMs), 1000), MAX_DATABASE_TIMEOUT_MS)
    : DATABASE_TIMEOUT_MS;
}
/** Rows kept from a result. A step reads a value or a few rows, never a table. */
export const MAX_ROWS = 1000;
/** Rows written into {{db.json}}. */
export const JSON_ROWS = 100;

export interface DatabaseQuery {
  /** The connection's name, from "@name SELECT…"; null for db.url. */
  connection: string | null;
  sql: string;
}

/** "SELECT …" or "@orders SELECT …". */
export function parseDatabaseQuery(value: string): DatabaseQuery | { error: string } {
  const text = value.trim();
  const named = /^@([A-Za-z][\w-]*)\s+([\s\S]+)$/.exec(text);
  const query = named
    ? { connection: named[1], sql: named[2].trim() }
    : { connection: null, sql: text };
  if (query.sql === '' || query.sql.startsWith('@')) {
    return {
      error: `"${value}" is not a SQL statement. Write the statement, or @name and the statement for the database in db.name.url.`,
    };
  }
  return query;
}

/** The variable that holds the address of a connection. */
export function connectionVariable(connection: string | null): string {
  return connection ? `db.${connection}.url` : 'db.url';
}

export function databaseKind(url: string): DatabaseKind | null {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url.trim())?.[1]?.toLowerCase();
  if (scheme === 'postgres' || scheme === 'postgresql') return 'postgres';
  if (scheme === 'mysql' || scheme === 'mariadb') return 'mysql';
  if (scheme === 'sqlserver' || scheme === 'mssql') return 'sqlserver';
  return null;
}

/** The address with its password replaced, for a message: the password is a secret. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return '(the address in the environment)';
  }
}

/** A driver's error without the password, should the driver quote the address back. */
export function redactMessage(message: string, url: string): string {
  let out = message;
  try {
    const password = decodeURIComponent(new URL(url).password);
    if (password) out = out.split(password).join('***');
  } catch {
    // Not a URL: nothing of it to hide beyond what the driver said.
  }
  return out;
}

/** A cell as the text a later step types or compares. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('hex');
  if (typeof value === 'object')
    return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? String(v) : v));
  return String(value);
}

/**
 * The variables a result sets: {{db.rowCount}}, {{db.value}} (the first column of the first
 * row), {{db.<column>}} for each column of the first row, and {{db.json}} with the rows.
 */
export function resultVariables(result: DatabaseResult): Record<string, string> {
  const first = result.rows[0];
  const vars: Record<string, string> = {
    'db.rowCount': String(result.rowCount),
    'db.value': first && result.columns.length ? cellText(first[result.columns[0]]) : '',
    'db.json': JSON.stringify(
      result.rows
        .slice(0, JSON_ROWS)
        .map((row) =>
          Object.fromEntries(result.columns.map((c) => [c, row[c] === undefined ? null : row[c]])),
        ),
      (_key, v) => (typeof v === 'bigint' ? String(v) : Buffer.isBuffer(v) ? v.toString('hex') : v),
    ),
  };
  for (const column of result.columns) {
    // A name a placeholder can hold: letters, digits, _ and . — "count(*)" becomes "count___".
    const name = column.replace(/[^\w.]/g, '_');
    if (name && !(`db.${name}` in vars)) vars[`db.${name}`] = first ? cellText(first[column]) : '';
  }
  return vars;
}

/**
 * The pg config from the validated fields of the address only. The driver's own URL parser would
 * honour `sslcert`/`sslkey`/`sslrootcert` (files read from the server) and a query that overrides
 * host, port or user after the egress check; none of the query is passed on except the ssl mode.
 */
export function postgresConfig(url: string): {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
} {
  const parsed = new URL(url.trim());
  const mode = (parsed.searchParams.get('sslmode') ?? '').toLowerCase();
  const ssl =
    mode === 'disable'
      ? false
      : ['require', 'prefer', 'verify-ca', 'verify-full'].includes(mode) ||
          parsed.searchParams.get('ssl') === 'true'
        ? true
        : undefined;
  return {
    host: decodeURIComponent(parsed.hostname) || undefined,
    port: parsed.port ? Number(parsed.port) : undefined,
    user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')) || undefined,
    ...(ssl === undefined ? {} : { ssl }),
  };
}

/** A connected pg client for an address the egress policy accepted. The caller ends it. */
export async function connectPostgres(url: string, timeoutMs: number, target?: DatabaseTarget) {
  const { default: pg } = await import('pg');
  const ip = target?.ip;
  const client = new pg.Client({
    ...postgresConfig(url),
    ...(ip
      ? {
          // The socket goes to the verified address whatever the driver resolved from the URL.
          stream: () => {
            const socket = new net.Socket();
            const connect = socket.connect.bind(socket) as (...a: unknown[]) => net.Socket;
            socket.connect = ((port: number, _host: string, ...rest: unknown[]) =>
              connect(port, ip, ...rest)) as typeof socket.connect;
            return socket;
          },
        }
      : {}),
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs,
  });
  await client.connect();
  return client;
}

/** A pg result as a DatabaseResult. Several statements give one result each; the last counts. */
export function postgresResult(result: unknown): DatabaseResult {
  const last = (Array.isArray(result) ? result[result.length - 1] : result) as {
    fields?: Array<{ name: string }>;
    rows?: Array<Record<string, unknown>>;
    rowCount?: number | null;
  };
  const columns = (last.fields ?? []).map((f) => f.name);
  return {
    columns,
    rows: (last.rows ?? []).slice(0, MAX_ROWS),
    rowCount: last.rowCount ?? last.rows?.length ?? 0,
  };
}

const runPostgres = async (
  url: string,
  sql: string,
  timeoutMs: number,
  target?: DatabaseTarget,
): Promise<DatabaseResult> => {
  const client = await connectPostgres(url, timeoutMs, target);
  try {
    return postgresResult(await client.query(sql));
  } finally {
    await client.end().catch(() => {});
  }
};

/** A MySQL connection for an address the egress policy accepted. The caller ends it. */
export async function connectMysql(url: string, timeoutMs: number, target?: DatabaseTarget) {
  const mysql = await import('mysql2/promise');
  const ip = target?.ip;
  return mysql.createConnection({
    uri: url.replace(/^mariadb:/i, 'mysql:'),
    ...(ip ? { stream: () => net.connect({ host: ip, port: target?.port ?? 3306 }) } : {}),
    connectTimeout: timeoutMs,
  });
}

/** A mysql2 answer as a DatabaseResult: rows for a query, affected rows for a change. */
export function mysqlResult(result: unknown, fields: unknown): DatabaseResult {
  if (Array.isArray(result)) {
    const rows = result as Array<Record<string, unknown>>;
    const columns = ((fields as Array<{ name: string }> | undefined) ?? []).map((f) => f.name);
    return { columns, rows: rows.slice(0, MAX_ROWS), rowCount: rows.length };
  }
  return {
    columns: [],
    rows: [],
    rowCount: (result as { affectedRows?: number }).affectedRows ?? 0,
  };
}

const runMysql = async (
  url: string,
  sql: string,
  timeoutMs: number,
  target?: DatabaseTarget,
): Promise<DatabaseResult> => {
  const connection = await connectMysql(url, timeoutMs, target);
  try {
    const [result, fields] = await connection.query({ sql, timeout: timeoutMs });
    return mysqlResult(result, fields);
  } finally {
    await connection.end().catch(() => {});
  }
};

/**
 * sqlserver://user:password@host:1433/database, the URL form of an ADO.NET connection string.
 * `?encrypt=false` for a server without TLS; `trustServerCertificate=true` for a self-signed one.
 */
export function sqlServerConfig(url: string, timeoutMs: number, target?: DatabaseTarget) {
  const parsed = new URL(url);
  const flag = (name: string, fallback: boolean) => {
    const raw = parsed.searchParams.get(name);
    return raw === null ? fallback : /^(true|1|yes)$/i.test(raw);
  };
  const [server, instanceName] = decodeURIComponent(parsed.hostname).split('\\');
  return {
    server: target?.ip ?? server,
    port: parsed.port ? Number(parsed.port) : undefined,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')) || undefined,
    connectionTimeout: timeoutMs,
    requestTimeout: timeoutMs,
    options: {
      encrypt: flag('encrypt', true),
      trustServerCertificate: flag('trustServerCertificate', false),
      ...(instanceName ? { instanceName } : {}),
      // Connected by verified address; the certificate is still checked against the name.
      ...(target?.ip ? { serverName: server } : {}),
    },
  };
}

/** A connected mssql pool for an address the egress policy accepted. The caller closes it. */
export async function connectSqlServer(url: string, timeoutMs: number, target?: DatabaseTarget) {
  const { default: mssql } = await import('mssql');
  const pool = new mssql.ConnectionPool(sqlServerConfig(url, timeoutMs, target));
  await pool.connect();
  return pool;
}

/** An mssql answer as a DatabaseResult: the last result set, or the rows changed. */
export function sqlServerResult(result: {
  recordsets: unknown;
  rowsAffected: number[];
}): DatabaseResult {
  const sets = result.recordsets as unknown as Array<
    Array<Record<string, unknown>> & { columns?: Record<string, unknown> }
  >;
  const last = sets.length ? sets[sets.length - 1] : null;
  if (last) {
    const columns = last.columns ? Object.keys(last.columns) : Object.keys(last[0] ?? {});
    return { columns, rows: last.slice(0, MAX_ROWS), rowCount: last.length };
  }
  return { columns: [], rows: [], rowCount: result.rowsAffected.reduce((sum, n) => sum + n, 0) };
}

const runSqlServer = async (
  url: string,
  sql: string,
  timeoutMs: number,
  target?: DatabaseTarget,
): Promise<DatabaseResult> => {
  const pool = await connectSqlServer(url, timeoutMs, target);
  try {
    return sqlServerResult(await pool.request().query(sql));
  } finally {
    await pool.close().catch(() => {});
  }
};

export const runDatabaseQuery: DatabaseRunner = (kind, url, sql, requestedMs, target) => {
  const timeoutMs = boundedDatabaseTimeout(requestedMs);
  // Spelled out where the timer is made, so the bound is plain to read (and to CodeQL).
  if (!(timeoutMs <= MAX_DATABASE_TIMEOUT_MS))
    return Promise.reject(new Error('Invalid database timeout.'));
  const run = kind === 'postgres' ? runPostgres : kind === 'mysql' ? runMysql : runSqlServer;
  // Every driver has its own timeouts, and each covers only part of the way; this covers it all.
  return Promise.race([
    run(url, sql, timeoutMs, target),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`No answer within ${Math.round(timeoutMs / 1000)}s.`)),
        timeoutMs + 1000,
      ).unref(),
    ),
  ]);
};
